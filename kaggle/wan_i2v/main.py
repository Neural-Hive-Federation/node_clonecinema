"""
CloneCinema — Kernel Wan 2.1 I2V con Frame Chaining (Micro-Storyboards Continuos).
Motor Universal Dinámico: Procesa cualquier lista arbitraria de planos seleccionada por el usuario.
"""

import subprocess
import sys
import os

try:
    import ftfy  # pyrefly: ignore[missing-import] # type: ignore
except ImportError:
    subprocess.run([sys.executable, "-m", "pip", "install", "ftfy", "-q"])
    import ftfy  # pyrefly: ignore[missing-import] # type: ignore

import builtins
builtins.ftfy = ftfy

try:
    import diffusers.pipelines.wan.pipeline_wan_i2v as _wan_i2v_mod  # pyrefly: ignore[missing-import] # type: ignore
    _wan_i2v_mod.ftfy = ftfy
except Exception:
    pass

import base64
import gc
import io
import json
import time
import urllib.request

os.environ["PYTORCH_CUDA_ALLOC_CONF"] = "expandable_segments:True"

try:
    import torch  # pyrefly: ignore[missing-import] # type: ignore
    from diffusers import WanImageToVideoPipeline  # pyrefly: ignore[missing-import] # type: ignore
    from diffusers.utils import export_to_video, load_image  # pyrefly: ignore[missing-import] # type: ignore
    from PIL import Image  # pyrefly: ignore[missing-import] # type: ignore
    import numpy as np  # pyrefly: ignore[missing-import] # type: ignore
except ImportError:
    torch = None  # type: ignore
    WanImageToVideoPipeline = None  # type: ignore

# 📦 PAYLOAD INYECTADO DINÁMICAMENTE POR LA API SEGÚN SELECCIÓN DEL USUARIO
INJECTED_PAYLOAD = {
    "batch_id": "wan_batch_default",
    "project_id": "prj-7tegh8l",
    "mode": "batch_shots",
    "aspect_ratio": "safe_9:16",
    "fps": 16,
    "total_shots": 1,
    "shots": [
        {
            "shot_number": 7,
            "title": "Plano de Referencia",
            "image_url": "https://micjwzatshemmovaneix.supabase.co/storage/v1/object/public/keyframes/kaggle_d7fb987b-cb09-49dd-af17-eb531a682642_1795664086554.png",
            "chain_prompts": [
                "Onion woman looking straight ahead with sudden resolve, nodding slowly., opening dynamic movement, cinematic camera push, natural momentum, high temporal coherence",
                "Onion woman looking straight ahead with sudden resolve, nodding slowly., resolving motion into steady composition, smooth deceleration, cinematic finish, phase 2"
            ],
            "steps": 20,
            "fps": 16,
            "target_duration_sec": 4.06
        }
    ]
}


def resolve_payload():
    """Detecta y carga dinámicamente el payload sin acoplamiento a números de plano fijos."""
    for p in ["/kaggle/working/payload.json", "payload.json", "/kaggle/input/payload.json"]:
        if os.path.exists(p):
            try:
                with open(p, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    print(f"📦 [clonecinema] Payload cargado desde {p} ({len(data.get('shots', []))} planos seleccionados).")
                    return data
            except Exception as e:
                print(f"⚠️ Error cargando {p}: {e}")

    if os.environ.get("WAN_PAYLOAD_B64"):
        try:
            raw = base64.b64decode(os.environ["WAN_PAYLOAD_B64"]).decode("utf-8")
            data = json.loads(raw)
            print(f"📦 [clonecinema] Payload cargado desde WAN_PAYLOAD_B64 ({len(data.get('shots', []))} planos seleccionados).")
            return data
        except Exception as e:
            print(f"⚠️ Error decodificando WAN_PAYLOAD_B64: {e}")

    return INJECTED_PAYLOAD


PAYLOAD = resolve_payload()

I2V_MODEL = PAYLOAD.get("model_id") or os.environ.get(
    "WAN_MODEL_ID", "engineerA314/Wan2.1-Fun-V1.1-1.3B-InP-Diffusers"
)

SIZES = {
    "9:16": (480, 832),
    "16:9": (832, 480),
    "1:1": (480, 480),
    "safe_16:9": (640, 384),
    "safe_9:16": (480, 832),
}

NEGATIVE_PROMPT = (
    "dancing, fighting, martial arts, erratic motion, rapid jerky movements, violent gestures, "
    "flailing arms, jumping, exaggerated swinging, deformed limbs, floating clothes, sudden pose changes, "
    "twitching, unnatural morphing, chaotic motion, club dancing, kung fu, boxing, combat, "
    "Bright tones, overexposed, static, blurred details, subtitles, watermark, "
    "worst quality, low quality, JPEG artifacts, deformed body, disfigured face, "
    "extra limbs, fused fingers, still picture, messy background"
)


def clamp_frames(frames: int) -> int:
    frames = max(17, min(int(frames), 41))
    return frames - ((frames - 1) % 4)


def load_pipeline():
    print(f"[clonecinema] Cargando modelo Wan I2V ({I2V_MODEL}) en torch.float16...")
    try:
        pipe = WanImageToVideoPipeline.from_pretrained(
            I2V_MODEL, torch_dtype=torch.float16
        )
    except Exception as e:
        print(f"[clonecinema] Fallback carga modular: {e}")
        from diffusers import AutoencoderKLWan, WanTransformer3DModel
        transformer = WanTransformer3DModel.from_pretrained(
            I2V_MODEL, subfolder="transformer", torch_dtype=torch.float16
        )
        pipe = WanImageToVideoPipeline.from_pretrained(
            I2V_MODEL, transformer=transformer, torch_dtype=torch.float16
        )

    if hasattr(pipe, "enable_vae_tiling"):
        pipe.enable_vae_tiling()
    if hasattr(pipe, "enable_vae_slicing"):
        pipe.enable_vae_slicing()

    pipe.enable_sequential_cpu_offload()
    gc.collect()
    torch.cuda.empty_cache()
    return pipe


def upload_bytes_to_r2(object_key: str, data: bytes, content_type: str = "video/mp4") -> str | None:
    """Sube un archivo a Cloudflare R2 vía Worker Gateway ($0 egress ilimitado)."""
    gateway = (PAYLOAD.get("r2_gateway_url") or os.environ.get("R2_GATEWAY_URL") or "").rstrip("/")
    secret = PAYLOAD.get("r2_upload_secret") or os.environ.get("R2_UPLOAD_SECRET") or ""
    bucket = PAYLOAD.get("r2_bucket_name") or os.environ.get("R2_BUCKET_NAME") or "clonecinema-media"
    if not gateway or not secret:
        return None
    try:
        clean_key = object_key.lstrip("/")
        req = urllib.request.Request(
            f"{gateway}/upload/{bucket}/{clean_key}",
            data=data,
            headers={
                "X-Upload-Key": secret,
                "Content-Type": content_type,
                "User-Agent": "CloneCinema/1.0",
            },
            method="PUT",
        )
        with urllib.request.urlopen(req, timeout=120) as resp:
            info = json.loads(resp.read().decode("utf-8"))
            if info.get("publicUrl"):
                print(f"☁️ [Cloudflare R2 Upload] {clean_key} -> {info['publicUrl']}")
                return info["publicUrl"]
    except Exception as e:
        print(f"⚠️ [Cloudflare R2 Warning] fallback a Supabase: {e}")
    return None


def upload_shot_to_supabase(video_path: str, shot_num: int, duration_sec: float, project_id: str = None):
    """Sube el video recién ensamblado a Cloudflare R2 (o Supabase Storage fallback) y actualiza el proyecto en tiempo real."""
    if not project_id:
        project_id = PAYLOAD.get("project_id", "prj-7tegh8l")
        
    supabase_url = PAYLOAD.get("supabase_url") or os.environ.get("SUPABASE_URL") or "https://micjwzatshemmovaneix.supabase.co"
    supabase_key = PAYLOAD.get("supabase_key") or os.environ.get("SUPABASE_KEY") or os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or ""
    filename = f"p{shot_num}_master_4s_{int(time.time())}.mp4"
    
    try:
        with open(video_path, "rb") as f:
            v_data = f.read()

        # 1. Prioridad: Cloudflare R2 ($0 egress)
        public_url = upload_bytes_to_r2(f"videos/{filename}", v_data, "video/mp4")

        # 2. Respaldo: Supabase Storage
        if not public_url and supabase_key:
            upload_url = f"{supabase_url}/storage/v1/object/videos/{filename}"
            req = urllib.request.Request(
                upload_url,
                data=v_data,
                headers={
                    "apikey": supabase_key,
                    "Authorization": f"Bearer {supabase_key}",
                    "Content-Type": "video/mp4"
                },
                method="POST"
            )
            try:
                with urllib.request.urlopen(req) as resp:
                    print(f"🚀 [Supabase Upload] Plano {shot_num} subido exitosamente: {resp.status}")
            except Exception:
                req.method = "PUT"
                with urllib.request.urlopen(req) as resp:
                    print(f"🚀 [Supabase Upload PUT] Plano {shot_num} subido: {resp.status}")
            public_url = f"{supabase_url}/storage/v1/object/public/videos/{filename}"

        if not public_url or not supabase_key:
            return public_url
        
        # Actualizar el proyecto en la base de datos de forma dinámica
        get_req = urllib.request.Request(
            f"{supabase_url}/rest/v1/projects?id=eq.{project_id}&select=*",
            headers={"apikey": supabase_key, "Authorization": f"Bearer {supabase_key}"}
        )
        with urllib.request.urlopen(get_req) as g_resp:
            p_data = json.loads(g_resp.read().decode("utf-8"))
            if p_data:
                shots = p_data[0].get("shots", [])
                for s in shots:
                    if s.get("number") == shot_num:
                        s["status"] = "ready"
                        s["videoUrl"] = public_url
                        s["duration"] = duration_sec
                        s["seconds"] = int(round(duration_sec))
                        s["error"] = None
                        s["operationName"] = None
                
                patch_req = urllib.request.Request(
                    f"{supabase_url}/rest/v1/projects?id=eq.{project_id}",
                    data=json.dumps({"shots": shots}).encode("utf-8"),
                    headers={
                        "apikey": supabase_key,
                        "Authorization": f"Bearer {supabase_key}",
                        "Content-Type": "application/json"
                    },
                    method="PATCH"
                )
                with urllib.request.urlopen(patch_req) as p_resp:
                    print(f"✅ [Supabase DB] ¡Plano {shot_num} guardado en READY en Supabase!")
        return public_url
    except Exception as e:
        print(f"⚠️ [Supabase Auto-Sync Warning] Error sincronizando plano {shot_num}: {e}")
        return None


def process_single_shot(pipe, shot_cfg: dict, width: int, height: int, fps: int) -> dict:
    shot_num = shot_cfg.get("shot_number", 1)
    chain_prompts = shot_cfg.get("chain_prompts") or [shot_cfg.get("prompt") or "Cinematic motion"]
    frames_per_clip = clamp_frames(shot_cfg.get("num_frames") or 33)
    num_steps = int(shot_cfg.get("steps") or 20)

    print(f"\n=======================================================")
    print(f"🎬 [PROCESANDO PLANO {shot_num}] ({len(chain_prompts)} clips encadenados, {num_steps} steps, {width}x{height})")
    print(f"=======================================================")

    initial_b64 = shot_cfg.get("initial_image_b64") or shot_cfg.get("image_b64")
    initial_url = shot_cfg.get("initial_image_url") or shot_cfg.get("image_url")

    if initial_b64:
        raw_img = Image.open(io.BytesIO(base64.b64decode(initial_b64))).convert("RGB")
    elif initial_url:
        req = urllib.request.Request(initial_url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req) as resp:
            raw_img = Image.open(io.BytesIO(resp.read())).convert("RGB")
    else:
        raw_img = Image.new("RGB", (width, height), color=(20, 20, 25))

    from PIL import ImageOps
    current_image = load_image(ImageOps.fit(raw_img, (width, height), method=Image.Resampling.LANCZOS, centering=(0.5, 0.4)))

    master_frames = []
    clip_records = []
    t_shot_start = time.time()
    neg_prompt = shot_cfg.get("negative_prompt") or PAYLOAD.get("negative_prompt") or NEGATIVE_PROMPT

    for idx, prompt in enumerate(chain_prompts):
        clip_num = idx + 1
        t_start = time.time()
        print(f"\n--- Plano {shot_num} [Clip {clip_num}/{len(chain_prompts)}] ---")
        print(f"Prompt: {prompt[:200]}")

        output = pipe(
            image=current_image,
            prompt=prompt,
            negative_prompt=neg_prompt,
            height=height,
            width=width,
            num_frames=frames_per_clip,
            num_inference_steps=num_steps,
            guidance_scale=4.5,
        )

        clip_frames = output.frames[0]
        clip_path = f"/kaggle/working/shot_{shot_num}_clip_{clip_num}.mp4"
        export_to_video(clip_frames, clip_path, fps=fps)

        dur_clip = round(time.time() - t_start, 1)
        print(f"[clonecinema] Plano {shot_num} Clip {clip_num} completado en {dur_clip}s -> {clip_path}")

        if idx == 0:
            master_frames.extend(clip_frames)
        else:
            master_frames.extend(clip_frames[1:])

        last_frame_raw = clip_frames[-1]
        if isinstance(last_frame_raw, Image.Image):
            last_frame_pil = last_frame_raw
        else:
            arr = np.array(last_frame_raw)
            if arr.dtype in [np.float32, np.float64]:
                arr = (np.clip(arr, 0.0, 1.0) * 255.0).astype(np.uint8)
            last_frame_pil = Image.fromarray(arr)
        
        current_image = load_image(last_frame_pil.resize((width, height), Image.Resampling.LANCZOS))
        current_image.save(f"/kaggle/working/last_frame_shot_{shot_num}_clip_{clip_num}.png")

        clip_records.append({
            "clip": clip_num,
            "seconds": dur_clip,
            "prompt": prompt,
            "frames": len(clip_frames)
        })

        gc.collect()
        torch.cuda.empty_cache()

    shot_video_path = f"/kaggle/working/output_video_shot_{shot_num}.mp4"
    export_to_video(master_frames, shot_video_path, fps=fps)
    dur_shot_total = round(time.time() - t_shot_start, 1)
    duration_sec = round(len(master_frames) / fps, 2)

    print(f"\n🎉 [PLANO {shot_num}] ENSAMBLADO en {dur_shot_total}s -> {shot_video_path}")
    print(f"Total fotogramas: {len(master_frames)} (~{round(len(master_frames)/fps, 1)}s)")

    # 🚀 Sincronización Automática con Supabase Storage y Base de Datos
    public_url = upload_shot_to_supabase(shot_video_path, shot_num, duration_sec)

    return {
        "shot_number": shot_num,
        "video_path": shot_video_path,
        "public_url": public_url,
        "duration_sec": duration_sec,
        "total_frames": len(master_frames),
        "render_seconds": dur_shot_total,
        "clips": clip_records
    }


def render_subtitle_overlay_png(text: str, width: int, height: int, out_path: str) -> bool:
    """
    Genera una imagen PNG transparente (RGBA) del tamaño exacto del video con el subtítulo
    estilo viral-yellow (caja negra redondeada + borde amarillo + texto amarillo negrita).
    100% compatible con UTF-8/español y sin depender de libass/freetype en FFmpeg.
    """
    clean = " ".join((text or "").strip().split()).upper()
    if not clean:
        return False

    try:
        from PIL import Image, ImageDraw, ImageFont
        import textwrap

        img = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        draw = ImageDraw.Draw(img)

        is_vertical = height >= width
        font_size = max(18, int(width * (0.044 if is_vertical else 0.032)))
        font = None
        font_candidates = [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
            "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf",
            "C:/Windows/Fonts/arialbd.ttf",
            "C:/Windows/Fonts/segoeuib.ttf",
        ]
        for fp in font_candidates:
            if os.path.exists(fp):
                try:
                    font = ImageFont.truetype(fp, font_size)
                    break
                except Exception:
                    pass
        if font is None:
            font = ImageFont.load_default()

        pad_x = int(font_size * 0.85)
        pad_y = int(font_size * 0.55)
        max_text_w = int(width * 0.84) - pad_x * 2

        # Word wrap basado en ancho real en píxeles
        words = clean.split(" ")
        lines = []
        curr = ""
        for w in words:
            cand = f"{curr} {w}".strip()
            bbox = draw.textbbox((0, 0), cand, font=font)
            if (bbox[2] - bbox[0]) <= max_text_w or not curr:
                curr = cand
            else:
                lines.append(curr)
                curr = w
        if curr:
            lines.append(curr)

        if not lines:
            lines = textwrap.wrap(clean, width=26)

        line_heights = []
        line_widths = []
        for ln in lines:
            bb = draw.textbbox((0, 0), ln, font=font)
            line_widths.append(bb[2] - bb[0])
            line_heights.append(max(font_size, bb[3] - bb[1]))

        line_gap = int(font_size * 0.30)
        total_text_h = sum(line_heights) + line_gap * max(0, len(lines) - 1)
        box_w = min(int(width * 0.92), max(line_widths) + pad_x * 2)
        box_h = total_text_h + pad_y * 2
        box_x = (width - box_w) // 2
        box_y = height - box_h - int(height * 0.08)
        radius = max(10, int(font_size * 0.55))

        draw.rounded_rectangle(
            [box_x, box_y, box_x + box_w, box_y + box_h],
            radius=radius,
            fill=(0, 0, 0, 218),
            outline=(250, 204, 21, 235),
            width=max(2, int(width * 0.004)),
        )

        y_cursor = box_y + pad_y
        for idx, ln in enumerate(lines):
            lw = line_widths[idx]
            tx = (width - lw) // 2
            draw.text(
                (tx, y_cursor),
                ln,
                font=font,
                fill=(253, 224, 71, 255),
                stroke_width=2,
                stroke_fill=(0, 0, 0, 235),
            )
            y_cursor += line_heights[idx] + line_gap

        img.save(out_path, "PNG")
        return True
    except Exception as e:
        print(f"⚠️ [Subtitle PNG Warning]: {e}")
        return False


def assemble_and_upload_master_video(width: int, height: int, fps: int = 16) -> str | None:
    """
    Ensambla automáticamente la película Master completa del proyecto en Supabase
    uniendo TODOS los planos renderizados en orden + subtítulos virales quemados + locución + música de fondo,
    y guarda publish.masterVideoUrl + publish.masterShotsHash + publish.masterHasSubtitles para que la pestaña
    Publicar y su botón Descargar siempre entreguen la obra maestra con subtítulos.
    """
    project_id = PAYLOAD.get("project_id")
    supabase_url = PAYLOAD.get("supabase_url") or os.environ.get("SUPABASE_URL") or "https://micjwzatshemmovaneix.supabase.co"
    supabase_key = PAYLOAD.get("supabase_key") or os.environ.get("SUPABASE_KEY") or os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or ""
    if not project_id or not supabase_key:
        return None

    try:
        print("\n🎬 [MASTER AUTO-ASSEMBLY] Ensamblando película Master completa con todos los planos y subtítulos...")
        get_req = urllib.request.Request(
            f"{supabase_url}/rest/v1/projects?id=eq.{project_id}&select=*",
            headers={"apikey": supabase_key, "Authorization": f"Bearer {supabase_key}"}
        )
        with urllib.request.urlopen(get_req, timeout=20) as resp:
            rows = json.loads(resp.read().decode("utf-8"))
        if not rows:
            return None

        proj = rows[0]
        shots = sorted(proj.get("shots") or [], key=lambda s: s.get("number", 0))
        audio = proj.get("audio") or {}
        shots_hash = "|".join((s.get("videoUrl") or "").strip() for s in shots)
        rendered = [s for s in shots if (s.get("videoUrl") or "").strip()]
        if not rendered:
            return None

        work_dir = "/kaggle/working/master_build"
        os.makedirs(work_dir, exist_ok=True)
        concat_lines = []
        burned_any_subtitle = False

        for s in rendered:
            num = s.get("number", 0)
            url = (s.get("videoUrl") or "").strip()
            local_raw = f"/kaggle/working/output_video_shot_{num}.mp4"
            if not os.path.exists(local_raw):
                local_raw = os.path.join(work_dir, f"dl_shot_{num}.mp4")
                dl_req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
                with urllib.request.urlopen(dl_req, timeout=60) as r, open(local_raw, "wb") as f:
                    f.write(r.read())

            sub_text = (
                s.get("dialogue")
                or s.get("voiceover")
                or s.get("onScreenText")
                or s.get("action")
                or ""
            ).strip()
            sub_png = os.path.join(work_dir, f"sub_shot_{num}.png")
            has_sub = render_subtitle_overlay_png(sub_text, width, height, sub_png) if sub_text else False

            norm_path = os.path.join(work_dir, f"norm_shot_{num}.mp4")
            if has_sub:
                burned_any_subtitle = True
                subprocess.run([
                    "ffmpeg", "-y", "-i", local_raw, "-i", sub_png,
                    "-filter_complex",
                    f"[0:v]scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,fps={fps}[base];[base][1:v]overlay=0:0[vout]",
                    "-map", "[vout]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "20", "-an", norm_path
                ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                subprocess.run([
                    "ffmpeg", "-y", "-i", local_raw,
                    "-vf", f"scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,fps={fps}",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "20", "-an", norm_path
                ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            concat_lines.append(f"file '{norm_path}'")

        concat_txt = os.path.join(work_dir, "concat.txt")
        with open(concat_txt, "w", encoding="utf-8") as f:
            f.write("\n".join(concat_lines))

        video_only = os.path.join(work_dir, "master_video_only.mp4")
        subprocess.run(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", concat_txt, "-c", "copy", video_only],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        final_master = os.path.join(work_dir, "master_final.mp4")
        narr_url = (audio.get("narrationUrl") or "").strip()
        music_url = (audio.get("musicUrl") or "").strip()

        voice_file = os.path.join(work_dir, "voice.mp3")
        music_file = os.path.join(work_dir, "music.mp3")
        has_voice = False
        has_music = False

        if narr_url.startswith("http"):
            try:
                with urllib.request.urlopen(urllib.request.Request(narr_url, headers={"User-Agent": "Mozilla/5.0"}), timeout=40) as r, open(voice_file, "wb") as f:
                    f.write(r.read())
                has_voice = os.path.getsize(voice_file) > 1024
            except Exception:
                has_voice = False

        if music_url.startswith("http"):
            try:
                with urllib.request.urlopen(urllib.request.Request(music_url, headers={"User-Agent": "Mozilla/5.0"}), timeout=40) as r, open(music_file, "wb") as f:
                    f.write(r.read())
                has_music = os.path.getsize(music_file) > 1024
            except Exception:
                has_music = False

        if has_voice and has_music:
            subprocess.run([
                "ffmpeg", "-y", "-i", video_only, "-i", voice_file, "-stream_loop", "-1", "-i", music_file,
                "-filter_complex", "[1:a]volume=1.0[voice];[2:a]volume=0.22[music];[voice][music]amix=inputs=2:duration=longest:dropout_transition=2[aout]",
                "-map", "0:v:0", "-map", "[aout]", "-c:v", "copy", "-c:a", "aac", "-b:a", "128k",
                "-movflags", "+faststart", "-shortest", final_master
            ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        elif has_voice:
            subprocess.run([
                "ffmpeg", "-y", "-i", video_only, "-i", voice_file,
                "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "128k",
                "-movflags", "+faststart", "-shortest", final_master
            ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        elif has_music:
            subprocess.run([
                "ffmpeg", "-y", "-i", video_only, "-stream_loop", "-1", "-i", music_file,
                "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "128k",
                "-movflags", "+faststart", "-shortest", final_master
            ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            final_master = video_only

        master_filename = f"master_{project_id}_{int(time.time())}.mp4"
        with open(final_master, "rb") as f:
            m_data = f.read()

        # 1. Prioridad: Cloudflare R2 ($0 egress ilimitado)
        master_public_url = upload_bytes_to_r2(f"videos/{master_filename}", m_data, "video/mp4")

        # 2. Respaldo: Supabase Storage
        if not master_public_url:
            up_req = urllib.request.Request(
                f"{supabase_url}/storage/v1/object/videos/{master_filename}",
                data=m_data,
                headers={
                    "apikey": supabase_key,
                    "Authorization": f"Bearer {supabase_key}",
                    "Content-Type": "video/mp4",
                    "x-upsert": "true",
                },
                method="POST"
            )
            with urllib.request.urlopen(up_req, timeout=90) as resp:
                print(f"🚀 [Master Upload] {master_filename} subido con éxito: {resp.status}")
            master_public_url = f"{supabase_url}/storage/v1/object/public/videos/{master_filename}"
        publish = proj.get("publish") or {}
        publish["masterVideoUrl"] = master_public_url
        publish["masterShotsHash"] = shots_hash
        publish["masterHasSubtitles"] = burned_any_subtitle
        publish["masterSubtitleStyle"] = "viral-yellow"

        patch_req = urllib.request.Request(
            f"{supabase_url}/rest/v1/projects?id=eq.{project_id}",
            data=json.dumps({"publish": publish}).encode("utf-8"),
            headers={
                "apikey": supabase_key,
                "Authorization": f"Bearer {supabase_key}",
                "Content-Type": "application/json"
            },
            method="PATCH"
        )
        with urllib.request.urlopen(patch_req, timeout=20) as p_resp:
            print(f"✅ [Master DB Sync] publish.masterVideoUrl actualizado -> {master_public_url}")
        return master_public_url
    except Exception as e:
        print(f"⚠️ [Master Auto-Assembly Warning]: {e}")
        return None


def main() -> None:
    started_total = time.time()
    aspect = PAYLOAD.get("aspect_ratio") or "safe_9:16"
    width, height = SIZES.get(aspect, SIZES["safe_9:16"])
    fps = int(PAYLOAD.get("fps") or 16)

    pipe = load_pipeline()

    mode = PAYLOAD.get("mode", "single_shot")
    if mode == "batch_shots" and "shots" in PAYLOAD:
        shot_list = PAYLOAD["shots"]
    else:
        shot_list = [PAYLOAD]

    print(f"🚀 Iniciando procesamiento dinámico de {len(shot_list)} plano(s) seleccionados...")
    all_results = []
    for shot_item in shot_list:
        res = process_single_shot(pipe, shot_item, width, height, fps)
        all_results.append(res)
        gc.collect()
        torch.cuda.empty_cache()

    if len(all_results) == 1:
        import shutil
        shutil.copyfile(all_results[0]["video_path"], "/kaggle/working/output_video.mp4")

    # Ensamblar automáticamente el Video Master actualizado del proyecto con todos sus planos y audios
    master_url = assemble_and_upload_master_video(width, height, fps)

    total_time = round(time.time() - started_total, 1)
    print(f"\n=======================================================")
    print(f"🎉🎉 BATCH COMPLETO: {len(all_results)} PLANO(S) PROCESADOS EN {total_time}s!")
    print(f"=======================================================")

    with open("/kaggle/working/result.json", "w", encoding="utf-8") as fh:
        json.dump(
            {
                "job_id": PAYLOAD.get("job_id") or PAYLOAD.get("batch_id"),
                "mode": mode,
                "shots_count": len(all_results),
                "total_batch_seconds": total_time,
                "master_video_url": master_url,
                "shots": all_results
            },
            fh,
            indent=2
        )


if __name__ == "__main__":
    main()
