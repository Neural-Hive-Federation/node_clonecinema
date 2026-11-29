"""
CloneCinema — Kernel Wan 2.1 I2V con Frame Chaining (Micro-Storyboards Continuos).
Genera múltiples escenas consecutivas tomando el último frame del clip precedente como semilla.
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

PAYLOAD = {
    "batch_id": "wan_batch_5_6_1795930162",
    "mode": "batch_shots",
    "aspect_ratio": "9:16",
    "fps": 16,
    "total_shots": 2,
    "shots": [
        {
            "shot_number": 5,
            "image_url": "https://micjwzatshemmovaneix.supabase.co/storage/v1/object/public/keyframes/user_upload_1795506871169_yrin1h.png",
            "chain_prompts": [
                "Boy potato character taking a bite of french fry, amazed eyes, crunchy sound effect visual rhythm, opening dynamic movement, cinematic camera push, natural momentum, high temporal coherence",
                "Boy potato character taking a bite of french fry, amazed eyes, crunchy sound effect visual rhythm, resolving motion into steady composition, smooth deceleration, cinematic finish, phase 2"
            ],
            "steps": 20,
            "fps": 16,
            "target_duration_sec": 4.06
        },
        {
            "shot_number": 6,
            "image_url": "https://micjwzatshemmovaneix.supabase.co/storage/v1/object/public/keyframes/kaggle_178b64e8-384d-40ba-acb0-96d32464f95d_1795663973417.png",
            "chain_prompts": [
                "Onion mother shedding a single tear, switching from sadness to grateful smile, opening dynamic movement, cinematic camera push, natural momentum, high temporal coherence",
                "Onion mother shedding a single tear, switching from sadness to grateful smile, resolving motion into steady composition, smooth deceleration, cinematic finish, phase 2"
            ],
            "steps": 20,
            "fps": 16,
            "target_duration_sec": 4.06
        }
    ]
}

I2V_MODEL = PAYLOAD.get("model_id") or os.environ.get(
    "WAN_MODEL_ID", "engineerA314/Wan2.1-Fun-V1.1-1.3B-InP-Diffusers"
)

SIZES = {
    "9:16": (480, 832),
    "16:9": (832, 480),
    "1:1": (480, 480),
    "safe_16:9": (640, 384),
    "safe_9:16": (384, 640),
}

NEGATIVE_PROMPT = (
    "Bright tones, overexposed, static, blurred details, subtitles, watermark, "
    "worst quality, low quality, JPEG artifacts, deformed, disfigured, "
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
        from diffusers import AutoencoderKLWan  # pyrefly: ignore[missing-import] # type: ignore
        from transformers import CLIPVisionModel  # pyrefly: ignore[missing-import] # type: ignore
        image_encoder = CLIPVisionModel.from_pretrained(
            I2V_MODEL, subfolder="image_encoder", torch_dtype=torch.float16
        )
        vae = AutoencoderKLWan.from_pretrained(I2V_MODEL, subfolder="vae", torch_dtype=torch.float16)
        pipe = WanImageToVideoPipeline.from_pretrained(
            I2V_MODEL, vae=vae, image_encoder=image_encoder, torch_dtype=torch.float16
        )

    if hasattr(pipe, "enable_vae_tiling"):
        pipe.enable_vae_tiling()
    if hasattr(pipe, "enable_vae_slicing"):
        pipe.enable_vae_slicing()

    pipe.enable_sequential_cpu_offload()
    gc.collect()
    torch.cuda.empty_cache()
    return pipe


def process_single_shot(pipe, shot_data: dict, default_width: int, default_height: int, default_fps: int) -> dict:
    shot_num = shot_data.get("shot_number") or shot_data.get("number") or 1
    chain_prompts = shot_data.get("chain_prompts")
    if not chain_prompts:
        chain_prompts = [shot_data.get("prompt") or shot_data.get("videoPrompt") or "A cinematic scene"]

    frames_per_clip = clamp_frames(shot_data.get("num_frames") or 33)
    fps = int(shot_data.get("fps") or default_fps)
    steps = int(shot_data.get("steps") or 20)
    width = shot_data.get("width") or default_width
    height = shot_data.get("height") or default_height

    # Imagen inicial (descarga por streaming desde Supabase o decode base64)
    image_url = shot_data.get("image_url") or shot_data.get("imageUrl")
    initial_b64 = shot_data.get("initial_image_b64") or shot_data.get("image_b64")
    if image_url and not initial_b64:
        import urllib.request
        req = urllib.request.Request(image_url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req) as resp:
            initial_b64 = base64.b64encode(resp.read()).decode("utf-8")
    if not initial_b64:
        raise SystemExit(f"Se requiere initial_image_b64 o image_url para Shot {shot_num}.")

    raw_img = Image.open(io.BytesIO(base64.b64decode(initial_b64))).convert("RGB")
    current_image = load_image(raw_img.resize((width, height), Image.Resampling.LANCZOS))

    master_frames = []
    clip_records = []
    t_shot_start = time.time()

    print(f"\n=======================================================")
    print(f"🎬 [PLANO {shot_num}] Iniciando Frame Chaining de {len(chain_prompts)} clips ({width}x{height}, {fps}fps, {steps} steps)...")
    print(f"=======================================================")

    for idx, prompt in enumerate(chain_prompts):
        clip_num = idx + 1
        t_start = time.time()
        print(f"\n--- [Plano {shot_num} | Clip {clip_num}/{len(chain_prompts)}] ---")
        print(f"Prompt: {prompt[:180]}")

        output = pipe(
            image=current_image,
            prompt=prompt,
            negative_prompt=NEGATIVE_PROMPT,
            height=height,
            width=width,
            num_frames=frames_per_clip,
            num_inference_steps=steps,
            guidance_scale=5.0,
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

    print(f"\n🎉 [PLANO {shot_num}] ENSAMBLADO en {dur_shot_total}s -> {shot_video_path}")
    print(f"Total fotogramas: {len(master_frames)} (~{round(len(master_frames)/fps, 1)}s)")

    return {
        "shot_number": shot_num,
        "video_path": shot_video_path,
        "duration_sec": round(len(master_frames) / fps, 2),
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

    all_results = []
    for shot_item in shot_list:
        res = process_single_shot(pipe, shot_item, width, height, fps)
        all_results.append(res)
        gc.collect()
        torch.cuda.empty_cache()

    # Si hay un único shot o para compatibilidad retroactiva, creamos output_video.mp4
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
