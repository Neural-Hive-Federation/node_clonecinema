"""
CloneCinema — Kernel RPG Episode Orchestrator (T4).

Compila un episodio completo del modo RPG en la nube:
  1. assets   — retratos, sets y props que falten (reusa `gameState.assetUrls`).
  2. audio    — voz TTS de Gemini + música/SFX con `rpg_ai_audio.py`.
  3. video    — SadTalker (si hay nodo online) o Wan I2V encadenado en la GPU.
  4. assembly — `rpg_compositor.py` genera `episode_master.mp4`, se sube a R2
                (respaldo Supabase) y se publica en `projects.game_state`.

El despachador inyecta `INJECTED_PAYLOAD` por REST (SaveKernel). El kernel
reporta fase y progreso en `ai_jobs` para que `GET /api/modes/rpg/status/:id`
responda aunque Vercel recicle la función.

Sin credenciales hardcodeadas: todo viene del payload o del entorno.
"""

from __future__ import annotations

import base64
import gc
import io
import json
import math
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
import wave
from pathlib import Path

WORK = Path("/kaggle/working")
WORK.mkdir(parents=True, exist_ok=True)

os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

# El despachador reemplaza este marcador por el JSON real del episodio.
INJECTED_PAYLOAD = {}


# ---------------------------------------------------------------------------
# Payload y utilidades HTTP
# ---------------------------------------------------------------------------


def resolve_payload() -> dict:
    for candidate in [WORK / "payload.json", Path("payload.json"), Path("/kaggle/input/payload.json")]:
        try:
            if candidate.exists():
                with candidate.open("r", encoding="utf-8") as fh:
                    data = json.load(fh)
                print(f"[rpg] Payload cargado desde {candidate}")
                return data
        except Exception as exc:  # pragma: no cover - defensivo
            print(f"[rpg] Aviso leyendo {candidate}: {exc}")

    raw_b64 = os.environ.get("RPG_PAYLOAD_B64")
    if raw_b64:
        try:
            return json.loads(base64.b64decode(raw_b64).decode("utf-8"))
        except Exception as exc:  # pragma: no cover - defensivo
            print(f"[rpg] Aviso decodificando RPG_PAYLOAD_B64: {exc}")

    return INJECTED_PAYLOAD


PAYLOAD = resolve_payload()
JOB_ID = str(PAYLOAD.get("job_id") or "rpg-episode")
PROJECT_ID = str(PAYLOAD.get("project_id") or "")
EPISODE = PAYLOAD.get("episode_plan") or {}
GAME_STATE = PAYLOAD.get("game_state") or {}
PLAN_CAMPAIGN = EPISODE.get("campaignState") or GAME_STATE or {}

SUPABASE_URL = (PAYLOAD.get("supabase_url") or os.environ.get("SUPABASE_URL") or "").rstrip("/")
SUPABASE_KEY = (
    PAYLOAD.get("supabase_key")
    or os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
    or os.environ.get("SUPABASE_KEY")
    or ""
).strip()
GEMINI_KEY = (PAYLOAD.get("gemini_api_key") or os.environ.get("GEMINI_API_KEY") or "").strip()
GEMINI_TTS_MODEL = PAYLOAD.get("gemini_tts_model") or "gemini-2.5-flash-preview-tts"

ASPECT = str(EPISODE.get("seoSocial", {}).get("aspectRatio") or PAYLOAD.get("aspect_ratio") or "9:16")
FPS = int(PAYLOAD.get("fps") or 16)
WAN_FRAMES = int(PAYLOAD.get("wan_num_frames") or 33)
MAX_TOTAL_CLIPS = max(1, int(PAYLOAD.get("max_total_clips") or 10))
DEADLINE = time.time() + float(PAYLOAD.get("render_deadline_sec") or 1500)
STORY_PLACEHOLDER = "cinematic keyframe"


def supabase_headers(content_type: bool = False) -> dict:
    """Las llaves nuevas (`sb_secret_`) no son JWT: van solo en `apikey`."""
    headers = {"apikey": SUPABASE_KEY}
    if SUPABASE_KEY.startswith("eyJ"):
        headers["Authorization"] = f"Bearer {SUPABASE_KEY}"
    if content_type:
        headers["Content-Type"] = "application/json"
    return headers


def patch_job(**fields) -> None:
    if not (SUPABASE_URL and SUPABASE_KEY and JOB_ID):
        return
    body = json.dumps(fields).encode("utf-8")
    req = urllib.request.Request(
        f"{SUPABASE_URL}/rest/v1/ai_jobs?id=eq.{JOB_ID}",
        data=body,
        headers={**supabase_headers(content_type=True), "Prefer": "return=minimal"},
        method="PATCH",
    )
    try:
        with urllib.request.urlopen(req, timeout=20):
            return
    except Exception as exc:
        print(f"[rpg] Aviso: no se pudo actualizar ai_jobs ({exc})")


def set_phase(name: str, progress: int, message: str) -> None:
    print(f"[rpg] {name} {progress}% — {message}", flush=True)
    patch_job(
        phase=name,
        progress=int(progress),
        status="running",
        updated_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    )


def download_bytes(url: str, timeout: int = 120) -> bytes:
    if not url or not isinstance(url, str):
        raise ValueError("URL vacía")
    if url.startswith("data:"):
        return base64.b64decode(url.split(",", 1)[1])
    req = urllib.request.Request(url.strip(), headers={"User-Agent": "CloneCinema/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def http_json(url: str, payload: dict | None = None, timeout: int = 180) -> dict:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json", "User-Agent": "CloneCinema/1.0"},
        method="POST" if data is not None else "GET",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def upload_bytes(object_key: str, data: bytes, content_type: str) -> str | None:
    """Sube a Cloudflare R2 (gateway) y cae a Supabase Storage."""
    gateway = (PAYLOAD.get("r2_gateway_url") or "").rstrip("/")
    secret = PAYLOAD.get("r2_upload_key") or PAYLOAD.get("r2_upload_secret") or ""
    bucket = PAYLOAD.get("r2_bucket_name") or "clonecinema-media"
    key = object_key.lstrip("/")

    if gateway and secret:
        try:
            req = urllib.request.Request(
                f"{gateway}/upload/{bucket}/{key}",
                data=data,
                headers={
                    "X-Upload-Key": secret,
                    "Content-Type": content_type,
                    "User-Agent": "CloneCinema/1.0",
                },
                method="PUT",
            )
            with urllib.request.urlopen(req, timeout=180) as resp:
                info = json.loads(resp.read().decode("utf-8"))
                if info.get("publicUrl"):
                    print(f"[rpg] R2 upload {key} -> {info['publicUrl']}")
                    return info["publicUrl"]
        except Exception as exc:
            print(f"[rpg] Aviso R2 ({exc}); respaldo Supabase Storage")

    if not (SUPABASE_URL and SUPABASE_KEY):
        return None

    bucket_name = "videos" if content_type.startswith("video") else "keyframes"
    body = data
    try:
        req = urllib.request.Request(
            f"{SUPABASE_URL}/storage/v1/object/{bucket_name}/{key}",
            data=body,
            headers={
                **supabase_headers(),
                "Content-Type": content_type,
                "cache-control": "3600",
                "x-upsert": "true",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=180) as resp:
            print(f"[rpg] Supabase upload {key}: {resp.status}")
    except Exception as exc:
        print(f"[rpg] Aviso Supabase Storage ({exc})")
        return None

    return f"{SUPABASE_URL}/storage/v1/object/public/{bucket_name}/{key}"


def read_project() -> dict | None:
    if not (SUPABASE_URL and SUPABASE_KEY and PROJECT_ID):
        return None
    try:
        req = urllib.request.Request(
            f"{SUPABASE_URL}/rest/v1/projects?id=eq.{PROJECT_ID}&select=*",
            headers={**supabase_headers(), "Accept": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=20) as resp:
            rows = json.loads(resp.read().decode("utf-8"))
        return rows[0] if rows else None
    except Exception as exc:
        print(f"[rpg] Aviso leyendo proyecto: {exc}")
        return None


# ---------------------------------------------------------------------------
# Dependencias
# ---------------------------------------------------------------------------


def ensure_python_deps() -> None:
    needed = [
        ("numpy", "numpy"),
        ("PIL", "pillow"),
        ("imageio_ffmpeg", "imageio-ffmpeg"),
    ]
    missing = []
    for module, package in needed:
        try:
            __import__(module)
        except Exception:
            missing.append(package)
    if missing:
        print(f"[rpg] Instalando dependencias: {missing}")
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", *missing], check=False)


def install_tools() -> tuple[Path, Path]:
    """Escribe los scripts embebidos por el despachador en /kaggle/working."""
    audio_path = WORK / "rpg_ai_audio.py"
    compositor_path = WORK / "rpg_compositor.py"

    for path, key in ((audio_path, "rpg_ai_audio_b64"), (compositor_path, "rpg_compositor_b64")):
        encoded = PAYLOAD.get(key) or ""
        if encoded:
            path.write_bytes(base64.b64decode(encoded))
        elif not path.exists():
            raise RuntimeError(f"Falta el script {path.name} en el payload ({key}).")

    print(f"[rpg] Herramientas listas: {audio_path.name}, {compositor_path.name}")
    return audio_path, compositor_path


# ---------------------------------------------------------------------------
# Fase 1: activos visuales
# ---------------------------------------------------------------------------

IMAGE_MODEL = PAYLOAD.get("image_model_id") or "playgroundai/playground-v2.5-1024px-aesthetic"
IMAGE_SIZES = {"9:16": (768, 1344), "16:9": (1344, 768), "1:1": (1024, 1024)}

_image_pipe = None


def load_image_pipeline():
    global _image_pipe
    if _image_pipe is not None:
        return _image_pipe

    import torch
    from diffusers import DiffusionPipeline

    print(f"[rpg] Cargando generador de imágenes {IMAGE_MODEL}...")
    pipe = DiffusionPipeline.from_pretrained(
        IMAGE_MODEL,
        torch_dtype=torch.float16,
        variant="fp16",
    )
    pipe.to("cuda")
    _image_pipe = pipe
    return pipe


def release_image_pipeline() -> None:
    global _image_pipe
    if _image_pipe is None:
        return
    try:
        import torch

        _image_pipe.to("cpu")
        del _image_pipe
        _image_pipe = None
        gc.collect()
        torch.cuda.empty_cache()
    except Exception:
        _image_pipe = None


def generate_image(prompt: str, variant: str, reference_url: str | None = None, strength: float = 0.62) -> bytes:
    import torch
    from PIL import Image, ImageOps
    from diffusers import AutoPipelineForImage2Image

    pipe = load_image_pipeline()
    width, height = IMAGE_SIZES.get(ASPECT, IMAGE_SIZES["9:16"])
    if variant == "prop":
        width, height = (1024, 1024)
    seed = int(time.time()) % 1_000_000

    reference = None
    if reference_url:
        try:
            reference = Image.open(io.BytesIO(download_bytes(reference_url, 60))).convert("RGB")
            reference = ImageOps.fit(reference, (width, height), Image.Resampling.LANCZOS)
        except Exception as exc:
            print(f"[rpg] Aviso con la referencia visual ({exc}); se genera desde texto")

    generator = torch.Generator("cuda").manual_seed(seed)
    negative = (
        "ugly, deformed, noisy, blurry, distorted, low quality, bad hands, lowres, "
        "collage, split screen, text, watermark, logo"
    )

    if reference is not None:
        img2img = AutoPipelineForImage2Image.from_pipe(pipe)
        result = img2img(
            prompt=prompt,
            image=reference,
            strength=strength,
            negative_prompt=negative,
            num_inference_steps=22,
            guidance_scale=3.0,
            generator=generator,
        )
        del img2img
    else:
        result = pipe(
            prompt=prompt,
            negative_prompt=negative,
            num_inference_steps=24,
            guidance_scale=3.0,
            width=width,
            height=height,
            generator=generator,
        )

    buffer = io.BytesIO()
    result.images[0].save(buffer, format="PNG")
    torch.cuda.empty_cache()
    return buffer.getvalue()


def run_assets(asset_urls: dict) -> dict:
    manifest = EPISODE.get("assetsManifest") or {}
    style = PLAN_CAMPAIGN.get("globalVisualStyle") or "cinematic, ultra detailed"
    urls = {
        "characters": dict(asset_urls.get("characters") or {}),
        "sets": dict(asset_urls.get("sets") or {}),
        "props": dict(asset_urls.get("props") or {}),
    }

    total = (
        len(manifest.get("characters") or [])
        + len(manifest.get("sets") or [])
        + len(manifest.get("props") or [])
    )
    done = 0
    set_phase("assets", 3, f"Preparando {total} activos del episodio.")

    def step(label: str) -> None:
        nonlocal done
        done += 1
        pct = 3 + int(21 * (done / max(total, 1)))
        set_phase("assets", pct, f"Activo {done}/{total} listo ({label}).")

    for character in manifest.get("characters") or []:
        cid = character.get("id")
        if not cid or urls["characters"].get(cid):
            step(f"retrato {cid} en caché")
            continue
        prompt = character.get("imagePrompt") or (
            f"{style} Cinematic portrait of {character.get('name')}, {character.get('description')}, "
            f"{character.get('wardrobe') or ''} original character design, ultra detailed."
        )
        data = generate_image(prompt, "character")
        url = upload_bytes(f"rpg/{JOB_ID}/char_{cid}.png", data, "image/png")
        if url:
            urls["characters"][cid] = url
        step(f"retrato {cid}")

    for item in manifest.get("sets") or []:
        sid = item.get("id")
        if not sid or urls["sets"].get(sid):
            step(f"set {sid} en caché")
            continue
        prompt = item.get("imagePrompt") or (
            f"{style} Empty {item.get('name')}: {item.get('description')}, no people, "
            "establishing shot, ultra detailed."
        )
        data = generate_image(prompt, "set")
        url = upload_bytes(f"rpg/{JOB_ID}/set_{sid}.png", data, "image/png")
        if url:
            urls["sets"][sid] = url
        step(f"set {sid}")

    for item in manifest.get("props") or []:
        pid = item.get("id")
        if not pid or urls["props"].get(pid):
            step(f"prop {pid} en caché")
            continue
        prompt = item.get("imagePrompt") or (
            f"{style} Cinematic hero prop shot of {item.get('name')}: {item.get('description')}, "
            "macro, dramatic rim light."
        )
        data = generate_image(prompt, "prop")
        url = upload_bytes(f"rpg/{JOB_ID}/prop_{pid}.png", data, "image/png")
        if url:
            urls["props"][pid] = url
        step(f"prop {pid}")

    set_phase("assets", 24, f"{done} activos disponibles.")
    return urls


# ---------------------------------------------------------------------------
# Fase 2: audio
# ---------------------------------------------------------------------------


def pcm_to_wav(pcm: bytes, rate: int = 24000, channels: int = 1, bits: int = 16) -> bytes:
    header = bytearray(44)
    block_align = channels * bits // 8
    header[0:4] = b"RIFF"
    header[4:8] = (36 + len(pcm)).to_bytes(4, "little")
    header[8:12] = b"WAVE"
    header[12:16] = b"fmt "
    header[16:20] = (16).to_bytes(4, "little")
    header[20:22] = (1).to_bytes(2, "little")
    header[22:24] = channels.to_bytes(2, "little")
    header[24:28] = rate.to_bytes(4, "little")
    header[28:32] = (rate * block_align).to_bytes(4, "little")
    header[32:34] = block_align.to_bytes(2, "little")
    header[34:36] = bits.to_bytes(2, "little")
    header[36:40] = b"data"
    header[40:44] = len(pcm).to_bytes(4, "little")
    return bytes(header) + pcm


def gemini_tts(text: str, voice: str) -> bytes:
    if not GEMINI_KEY:
        raise RuntimeError("Sin gemini_api_key en el payload")

    body = {
        "contents": [{"parts": [{"text": text}]}],
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": voice}}},
        },
    }
    models = [GEMINI_TTS_MODEL, "gemini-2.5-flash-preview-tts"]
    last_error = ""
    for model in models:
        try:
            data = http_json(
                f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={GEMINI_KEY}",
                body,
            )
            part = data["candidates"][0]["content"]["parts"][0]
            encoded = part.get("inlineData", {}).get("data") or part.get("inline_data", {}).get("data")
            if not encoded:
                raise RuntimeError("respuesta sin audio")
            return pcm_to_wav(base64.b64decode(encoded))
        except Exception as exc:
            last_error = str(exc)
            print(f"[rpg] Aviso TTS con {model}: {last_error}")
    raise RuntimeError(f"Gemini TTS falló: {last_error}")


def wav_duration(path: Path) -> float:
    try:
        with wave.open(str(path), "rb") as fh:
            return fh.getnframes() / float(fh.getframerate())
    except Exception:
        return 0.0


def run_tool(script: Path, args: list[str], label: str) -> None:
    result = subprocess.run([sys.executable, str(script), *args], capture_output=True, text=True)
    if result.returncode != 0:
        tail = (result.stderr or result.stdout or "")[-1200:]
        raise RuntimeError(f"{label} falló: {tail}")


def run_audio(audio_script: Path, manifest: dict) -> list[dict]:
    scenes = EPISODE.get("scenes") or []
    characters = {c.get("id"): c for c in (manifest.get("characters") or [])}
    audio_dir = WORK / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    prepared = []

    for index, scene in enumerate(scenes, start=1):
        audio = scene.get("audio") or {}
        pct = 25 + int(14 * (index / max(len(scenes), 1)))
        set_phase("audio", pct, f"Voz y música de la escena {index}/{len(scenes)}.")

        voice_path = None
        voice_seconds = 0.0
        text = (audio.get("spokenText") or "").strip()
        if audio.get("voiceType") != "silence" and text:
            speaker = characters.get(scene.get("speakingCharacterId")) if audio.get("voiceType") == "character" else None
            voice_id = (speaker or {}).get("voiceId") or PAYLOAD.get("narrator_voice") or "Charon"
            try:
                wav_bytes = gemini_tts(text, voice_id)
                voice_path = audio_dir / f"scene{index}_voice.wav"
                voice_path.write_bytes(wav_bytes)
                voice_seconds = wav_duration(voice_path)
            except Exception as exc:
                print(f"[rpg] Aviso sin voz en escena {index}: {exc}")
                voice_path = None

        music_path = audio_dir / f"scene{index}_music.wav"
        duration = max(float(scene.get("durationSec") or 6), voice_seconds + 0.6)
        try:
            run_tool(
                audio_script,
                [
                    "--mode", "music",
                    "--mood", str(audio.get("musicMood") or "neutro"),
                    "--prompt", str(audio.get("aiMusicPrompt") or "original atmospheric score"),
                    "--duration", f"{duration:.2f}",
                    "--output", str(music_path),
                    "--seed", str(index),
                ],
                f"Música de la escena {index}",
            )
        except Exception as exc:
            print(f"[rpg] Aviso de música en escena {index}: {exc}")

        sfx_path = None
        tags = audio.get("sfxTags") or []
        if tags:
            sfx_path = audio_dir / f"scene{index}_sfx.wav"
            try:
                run_tool(
                    audio_script,
                    [
                        "--mode", "sfx",
                        "--tags", json.dumps(tags),
                        "--duration", f"{min(8.0, max(2.0, duration / 2)):.2f}",
                        "--output", str(sfx_path),
                        "--seed", str(index + 5),
                    ],
                    f"SFX de la escena {index}",
                )
            except Exception as exc:
                print(f"[rpg] Aviso de SFX en escena {index}: {exc}")
                sfx_path = None

        prepared.append(
            {
                "voicePath": str(voice_path) if voice_path and voice_path.exists() else None,
                "voiceDuration": voice_seconds,
                "musicPath": str(music_path) if music_path.exists() else None,
                "sfxPath": str(sfx_path) if sfx_path and sfx_path.exists() else None,
                "durationSec": duration,
            }
        )

    set_phase("audio", 40, "Pista de audio completa.")
    return prepared


# ---------------------------------------------------------------------------
# Fase 3: video
# ---------------------------------------------------------------------------

VIDEO_SIZES = {"9:16": (480, 832), "16:9": (832, 480), "1:1": (480, 480)}
WAN_MODEL = (
    PAYLOAD.get("model_id")
    or os.environ.get("WAN_MODEL_ID")
    or "engineerA314/Wan2.1-Fun-V1.1-1.3B-Inp-Diffusers"
)
WAN_NEGATIVE = (
    "dancing, fighting, martial arts, erratic motion, rapid jerky movements, violent gestures, "
    "flailing arms, jumping, exaggerated swinging, deformed limbs, floating clothes, "
    "sudden pose changes, twitching, unnatural morphing, chaotic motion, static, blurred details, "
    "subtitles, watermark, worst quality, low quality, deformed body, disfigured face, extra limbs"
)

_wan_pipe = None


def load_wan_pipeline():
    global _wan_pipe
    if _wan_pipe is not None:
        return _wan_pipe

    import torch
    from diffusers import WanImageToVideoPipeline

    print(f"[rpg] Cargando Wan I2V ({WAN_MODEL}) en fp16...")
    pipe = WanImageToVideoPipeline.from_pretrained(WAN_MODEL, torch_dtype=torch.float16)
    if hasattr(pipe, "enable_vae_tiling"):
        pipe.enable_vae_tiling()
    if hasattr(pipe, "enable_vae_slicing"):
        pipe.enable_vae_slicing()
    pipe.enable_sequential_cpu_offload()
    gc.collect()
    torch.cuda.empty_cache()
    _wan_pipe = pipe
    return pipe


def frame_to_pil(frame):
    import numpy as np
    from PIL import Image

    if isinstance(frame, Image.Image):
        return frame
    array = np.array(frame)
    if array.dtype in (np.float32, np.float64):
        array = (np.clip(array, 0.0, 1.0) * 255.0).astype("uint8")
    return Image.fromarray(array)


def render_wan_clip(frame_url: str, prompt: str, out_path: Path) -> bool:
    import torch
    from PIL import Image, ImageOps
    from diffusers.utils import export_to_video, load_image

    pipe = load_wan_pipeline()
    width, height = VIDEO_SIZES.get(ASPECT, VIDEO_SIZES["9:16"])
    raw = Image.open(io.BytesIO(download_bytes(frame_url))).convert("RGB")
    start = load_image(ImageOps.fit(raw, (width, height), method=Image.Resampling.LANCZOS, centering=(0.5, 0.4)))

    frames = max(17, min(WAN_FRAMES, 49))
    frames -= (frames - 1) % 4
    output = pipe(
        image=start,
        prompt=prompt,
        negative_prompt=WAN_NEGATIVE,
        height=height,
        width=width,
        num_frames=frames,
        num_inference_steps=int(PAYLOAD.get("wan_steps") or 18),
        guidance_scale=4.5,
    )
    export_to_video(output.frames[0], str(out_path), fps=FPS)
    torch.cuda.empty_cache()
    return out_path.exists()


def extract_last_frame(video_path: Path, out_path: Path) -> bool:
    ffmpeg = ffmpeg_exe()
    result = subprocess.run(
        [ffmpeg, "-y", "-sseof", "-0.2", "-i", str(video_path), "-frames:v", "1", str(out_path)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return result.returncode == 0 and out_path.exists()


def still_video(image_url: str, seconds: float, out_path: Path) -> bool:
    ffmpeg = ffmpeg_exe()
    width, height = VIDEO_SIZES.get(ASPECT, VIDEO_SIZES["9:16"])
    still = out_path.with_suffix(".png")
    try:
        still.write_bytes(download_bytes(image_url))
    except Exception as exc:
        print(f"[rpg] Aviso sin keyframe para respaldo ({exc})")
        return False
    result = subprocess.run(
        [
            ffmpeg, "-y", "-loop", "1", "-i", str(still),
            "-t", f"{max(1.0, seconds):.2f}", "-r", str(FPS),
            "-vf", f"scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height}",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", str(out_path),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return result.returncode == 0 and out_path.exists()


def ffmpeg_exe() -> str:
    try:
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return "ffmpeg"


def concat_clips(clips: list[Path], out_path: Path) -> bool:
    if len(clips) == 1:
        out_path.write_bytes(clips[0].read_bytes())
        return True
    listing = WORK / f"{out_path.stem}_concat.txt"
    listing.write_text("\n".join(f"file '{c.as_posix()}'" for c in clips), encoding="utf-8")
    result = subprocess.run(
        [ffmpeg_exe(), "-y", "-f", "concat", "-safe", "0", "-i", str(listing), "-c", "copy", str(out_path)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return result.returncode == 0 and out_path.exists()


def sadtalker_node() -> str | None:
    if not PAYLOAD.get("allow_sadtalker", True):
        return None
    if not (SUPABASE_URL and SUPABASE_KEY):
        return None
    try:
        req = urllib.request.Request(
            f"{SUPABASE_URL}/rest/v1/system_nodes?node_type=eq.sadtalker&status=eq.online"
            "&select=node_id,url,status&order=last_heartbeat.desc&limit=1",
            headers={**supabase_headers(), "Accept": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            rows = json.loads(resp.read().decode("utf-8"))
        if not rows:
            return None
        url = str(rows[0].get("url") or "").rstrip("/")
        if not url:
            return None
        with urllib.request.urlopen(urllib.request.Request(f"{url}/", headers={"User-Agent": "CloneCinema/1.0"}), timeout=8):
            return url
    except Exception as exc:
        print(f"[rpg] SadTalker no disponible ({exc})")
        return None


def run_sadtalker(node_url: str, image_url: str, voice_path: Path, out_path: Path) -> bool:
    try:
        image_b64 = base64.b64encode(download_bytes(image_url, 60)).decode("ascii")
        audio_b64 = base64.b64encode(voice_path.read_bytes()).decode("ascii")
        submitted = http_json(
            f"{node_url}/jobs/submit",
            {"image_b64": image_b64, "audio_b64": audio_b64, "meta": {"jobId": JOB_ID}},
            timeout=120,
        )
        remote_id = submitted.get("job_id")
        if not remote_id:
            return False

        deadline = time.time() + 420
        while time.time() < deadline:
            time.sleep(6)
            try:
                status = http_json(f"{node_url}/jobs/{remote_id}/status", timeout=20)
            except Exception:
                continue
            state = str(status.get("status") or "")
            if state == "completed":
                out_path.write_bytes(download_bytes(f"{node_url}/jobs/{remote_id}/download", 180))
                return out_path.exists()
            if state == "failed":
                print(f"[rpg] SadTalker falló: {status.get('error')}")
                return False
        return False
    except Exception as exc:
        print(f"[rpg] Aviso SadTalker ({exc})")
        return False


def build_keyframe(scene: dict, urls: dict) -> str | None:
    set_url = (urls.get("sets") or {}).get(scene.get("setId"))
    frame_prompt = scene.get("initialImagePrompt") or f"{PLAN_CAMPAIGN.get('globalVisualStyle')} {STORY_PLACEHOLDER}"
    try:
        data = generate_image(frame_prompt, "scene", reference_url=set_url, strength=0.58)
        return upload_bytes(f"rpg/{JOB_ID}/scene_{scene.get('sceneNum')}_frame.png", data, "image/png")
    except Exception as exc:
        print(f"[rpg] Aviso generando keyframe ({exc}); se usa el set")
        return set_url


def run_video(scene_inputs: list[dict], urls: dict) -> list[str]:
    scenes = EPISODE.get("scenes") or []
    node = sadtalker_node()
    if node:
        print(f"[rpg] Nodo SadTalker online: {node}")

    videos: list[str] = []
    clip_budget = MAX_TOTAL_CLIPS

    for index, scene in enumerate(scenes):
        audio = scene_inputs[index]
        out_final = WORK / f"scene_{scene.get('sceneNum')}_video.mp4"
        pct = 42 + int(38 * (index / max(len(scenes), 1)))
        set_phase("video", pct, f"Escena {index + 1}/{len(scenes)}: keyframe.")

        frame_url = build_keyframe(scene, urls)
        if not frame_url:
            raise RuntimeError(f"Escena {index + 1}: no hay keyframe ni set disponible.")

        seconds = float(audio.get("durationSec") or scene.get("durationSec") or 6)

        if scene.get("renderMode") == "talking_portrait" and node and audio.get("voicePath"):
            set_phase("video", pct, f"Escena {index + 1}/{len(scenes)}: SadTalker.")
            if run_sadtalker(node, frame_url, Path(audio["voicePath"]), out_final):
                videos.append(str(out_final))
                continue
            print("[rpg] SadTalker no terminó; respaldo Wan I2V")

        motions = scene.get("chainMotionPrompts") or [scene.get("cameraMotion") or "slow cinematic camera push-in"]
        wanted = 1 if scene.get("renderMode") == "talking_portrait" else int(scene.get("wanClipsCount") or 1)
        wanted = max(1, min(wanted, 6, clip_budget))

        if time.time() > DEADLINE:
            wanted = 0

        clips: list[Path] = []
        current_frame = frame_url
        try:
            for clip_index in range(wanted):
                clip_path = WORK / f"scene_{scene.get('sceneNum')}_clip{clip_index}.mp4"
                prompt = motions[clip_index % len(motions)]
                set_phase(
                    "video",
                    pct,
                    f"Escena {index + 1}/{len(scenes)}: clip {clip_index + 1}/{wanted}.",
                )
                if not render_wan_clip(current_frame, prompt, clip_path):
                    break
                clips.append(clip_path)

                last_frame = WORK / f"scene_{scene.get('sceneNum')}_last_{clip_index}.png"
                if extract_last_frame(clip_path, last_frame):
                    chained = upload_bytes(
                        f"rpg/{JOB_ID}/scene_{scene.get('sceneNum')}_chain_{clip_index}.png",
                        last_frame.read_bytes(),
                        "image/png",
                    )
                    if chained:
                        current_frame = chained
                clip_budget -= 1
        except Exception as exc:
            print(f"[rpg] Aviso generando clips de la escena {index + 1}: {exc}")

        if not clips:
            print(f"[rpg] Escena {index + 1}: respaldo de imagen fija")
            if not still_video(frame_url, seconds, out_final):
                raise RuntimeError(f"Escena {index + 1}: no se pudo crear el video de respaldo.")
            videos.append(str(out_final))
            continue

        if concat_clips(clips, out_final):
            videos.append(str(out_final))
        else:
            videos.append(str(clips[0]))

    set_phase("video", 80, "Clips de todas las escenas listos.")
    return videos


# ---------------------------------------------------------------------------
# Fase 4: ensamblaje y publicación
# ---------------------------------------------------------------------------


def publish_game_state(master_url: str, asset_urls: dict) -> None:
    project = read_project()
    if not project:
        return

    state = project.get("game_state") or {}
    current_job = state.get("renderJobId")
    if current_job and current_job != JOB_ID:
        print(f"[rpg] game_state pertenece a un render más nuevo ({current_job}); no se sobrescribe.")
        return

    state["masterVideoUrl"] = master_url
    state["renderJobId"] = JOB_ID
    state["assetUrls"] = asset_urls

    req = urllib.request.Request(
        f"{SUPABASE_URL}/rest/v1/projects?id=eq.{PROJECT_ID}",
        data=json.dumps(
            {"game_state": state, "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
        ).encode("utf-8"),
        headers={**supabase_headers(content_type=True), "Prefer": "return=minimal"},
        method="PATCH",
    )
    try:
        with urllib.request.urlopen(req, timeout=30):
            print("[rpg] projects.game_state actualizado con el MP4 maestro.")
    except Exception as exc:
        print(f"[rpg] Aviso publicando game_state: {exc}")


def run_assembly(compositor: Path, scene_inputs: list[dict], videos: list[str]) -> str:
    scenes = EPISODE.get("scenes") or []
    set_phase("assembly", 84, "Ensamblando HUD, subtítulos y clímax A/B/C.")

    manifest_scenes = []
    for index, scene in enumerate(scenes):
        prepared = scene_inputs[index]
        video_path = videos[index] if index < len(videos) else None
        if not video_path or not Path(video_path).exists():
            raise RuntimeError(f"Escena {index + 1}: falta el video para ensamblar.")
        manifest_scenes.append(
            {
                "sceneNum": scene.get("sceneNum"),
                "act": scene.get("act"),
                "renderMode": scene.get("renderMode"),
                "durationSec": prepared.get("durationSec") or scene.get("durationSec"),
                "videoPath": str(video_path),
                "voicePath": prepared.get("voicePath"),
                "musicPath": prepared.get("musicPath"),
                "sfxPath": prepared.get("sfxPath"),
                "spokenText": (scene.get("audio") or {}).get("spokenText"),
                "hudNotification": scene.get("hudNotification"),
                "audio": scene.get("audio"),
            }
        )

    manifest = {
        "aspectRatio": ASPECT,
        "fps": 30,
        "episodeTitle": EPISODE.get("episodeTitle"),
        "campaignState": {"hudStats": (EPISODE.get("campaignState") or {}).get("hudStats") or []},
        "choices": EPISODE.get("choices") or [],
        "scenes": manifest_scenes,
    }
    manifest_path = WORK / "rpg_manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    output = WORK / "episode_master.mp4"
    run_tool(compositor, ["--manifest", str(manifest_path), "--output", str(output)], "Compositor RPG")
    if not output.exists() or output.stat().st_size < 1024:
        raise RuntimeError("El compositor no generó episode_master.mp4.")

    set_phase("assembly", 94, "Subiendo el MP4 maestro.")
    data = output.read_bytes()
    url = upload_bytes(f"rpg/{JOB_ID}/episode_master.mp4", data, "video/mp4")
    if not url:
        raise RuntimeError("No se pudo subir el MP4 maestro a R2 ni a Supabase Storage.")
    return url


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def main() -> None:
    started = time.time()
    print(f"[rpg] Episodio {EPISODE.get('episodeTitle')} · job {JOB_ID} · {len(EPISODE.get('scenes') or [])} escenas")

    result_path = WORK / "result.json"
    asset_urls = {"characters": {}, "sets": {}, "props": {}}
    try:
        ensure_python_deps()
        audio_script, compositor = install_tools()

        patch_job(status="running", phase="assets", progress=1, updated_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))

        cached = (GAME_STATE.get("assetUrls") or {}) if isinstance(GAME_STATE, dict) else {}
        asset_urls = run_assets(cached)
        release_image_pipeline()

        scene_inputs = run_audio(audio_script, EPISODE.get("assetsManifest") or {})
        videos = run_video(scene_inputs, asset_urls)
        master_url = run_assembly(compositor, scene_inputs, videos)

        publish_game_state(master_url, asset_urls)
        patch_job(
            status="done",
            phase="completed",
            progress=100,
            output_url=master_url,
            updated_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        )

        result_path.write_text(
            json.dumps(
                {
                    "job_id": JOB_ID,
                    "master_video_url": master_url,
                    "asset_urls": asset_urls,
                    "scenes": len(videos),
                    "seconds": round(time.time() - started, 1),
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        print(f"[rpg] Episodio listo en {round(time.time() - started, 1)}s -> {master_url}")
    except Exception as exc:
        message = str(exc)[:800]
        print(f"[rpg] ERROR: {message}")
        patch_job(
            status="error",
            phase="failed",
            error=message,
            updated_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        )
        result_path.write_text(
            json.dumps({"job_id": JOB_ID, "error": message}, indent=2),
            encoding="utf-8",
        )
        raise


if __name__ == "__main__":
    main()
