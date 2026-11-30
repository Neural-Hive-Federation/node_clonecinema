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


def upload_shot_to_supabase(video_path: str, shot_num: int, duration_sec: float, project_id: str = None):
    """Sube el video recién ensamblado a Supabase Storage y actualiza el proyecto en tiempo real."""
    if not project_id:
        project_id = PAYLOAD.get("project_id", "prj-7tegh8l")
        
    supabase_url = "https://micjwzatshemmovaneix.supabase.co"
    supabase_key = os.environ.get("SUPABASE_KEY") or base64.b64decode("c2Jfc2VjcmV0XzFPOXV4QnoyM080cEhUYWxXVkdObHdfYU5HT09MQjU=").decode("utf-8")
    filename = f"p{shot_num}_master_4s_{int(time.time())}.mp4"
    
    try:
        upload_url = f"{supabase_url}/storage/v1/object/videos/{filename}"
        with open(video_path, "rb") as f:
            v_data = f.read()
            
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
                "shots": all_results
            },
            fh,
            indent=2
        )


if __name__ == "__main__":
    main()
