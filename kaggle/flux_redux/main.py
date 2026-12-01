from __future__ import annotations

"""
CloneCinema — Multi-Reference Generative Studio Kernel (OmniGen2 + FLUX.1 Kontext 4-bit).
Motor gratuito de Multi-Referencia Real en Kaggle GPU (T4 x2):
1. Primario (Apache 2.0, sin token): OmniGen2/OmniGen2 — soporta múltiples imágenes
   simultáneas (Actor + Set + Prop/Vestuario) con cambio real de pose, vestuario,
   interacción con objetos y preservación de identidad facial.
2. Alternativo (con HF_TOKEN): FLUX.1-Kontext-dev cuantizado en 4-bit NF4 (bitsandbytes)
   para edición contextual fotorrealista en 16 GB VRAM.
"""

import base64
import gc
import io
import json
import os
import subprocess
import sys
import time
import urllib.request

os.environ["PYTORCH_CUDA_ALLOC_CONF"] = "expandable_segments:True"

import numpy as np
from PIL import Image, ImageOps


def ensure_diffusers_multiref():
    """Garantiza que diffusers tenga OmniGen2Pipeline / FluxKontextPipeline disponible."""
    try:
        import torch  # noqa: F401
        from diffusers import OmniGen2Pipeline  # noqa: F401
        return
    except Exception:
        print("[clonecinema-multiref] Actualizando diffusers/transformers para soporte OmniGen2 + FLUX Kontext...")
        subprocess.run(
            [
                sys.executable, "-m", "pip", "install", "-U",
                "diffusers", "transformers", "accelerate", "safetensors",
                "sentencepiece", "protobuf", "pillow", "huggingface_hub", "-q",
            ],
            check=True,
        )


ensure_diffusers_multiref()
import torch
from diffusers import DiffusionPipeline

READY_FILE = "/kaggle/working/result.json"
OUTPUT_FILE = "/kaggle/working/output_image.png"

RAW_B64 = "__PAYLOAD_B64__"

DEFAULT_PAYLOAD = {
    "job_id": "multiref_keyframe",
    "engine": "omnigen2",  # 'omnigen2' (default Apache 2.0) o 'flux_kontext' (4-bit con HF_TOKEN)
    "prompt": "Photorealistic editorial portrait, cinematic natural lighting, 8k masterpiece",
    "negative_prompt": "ugly, deformed, blurry, distorted anatomy, extra limbs, fused fingers, low quality, watermark, text, collage, split screen",
    "aspect_ratio": "9:16",
    "steps": 28,
    "text_guidance_scale": 5.0,
    "image_guidance_scale": 2.0,
    "seed": 42,
}

try:
    if RAW_B64 and not RAW_B64.startswith("__"):
        PAYLOAD = json.loads(base64.b64decode(RAW_B64).decode("utf-8"))
    else:
        PAYLOAD = DEFAULT_PAYLOAD
except Exception as e:
    print(f"[clonecinema-multiref] Error decodificando payload: {e}. Usando default.")
    PAYLOAD = DEFAULT_PAYLOAD

RATIOS = {
    "9:16": (768, 1280),
    "16:9": (1280, 768),
    "1:1": (1024, 1024),
}


def decode_image(b64_or_url: str | None) -> Image.Image | None:
    if not b64_or_url or not isinstance(b64_or_url, str):
        return None
    s = b64_or_url.strip()
    if not s:
        return None
    try:
        if s.startswith("http://") or s.startswith("https://"):
            req = urllib.request.Request(s, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=25) as resp:
                img = Image.open(io.BytesIO(resp.read()))
        else:
            if s.startswith("data:") and "," in s:
                s = s.split(",", 1)[1]
            img = Image.open(io.BytesIO(base64.b64decode(s)))
        return img.convert("RGB")
    except Exception as e:
        print(f"[clonecinema-multiref] Aviso decodificando referencia: {e}")
        return None


def is_same_image(a_ref: str | None, b_ref: str | None, a_img: Image.Image | None, b_img: Image.Image | None) -> bool:
    if not a_img or not b_img:
        return False
    if a_ref and b_ref and a_ref.strip() == b_ref.strip():
        return True
    try:
        ta = np.array(a_img.resize((32, 32))).astype(np.float32)
        tb = np.array(b_img.resize((32, 32))).astype(np.float32)
        return float(np.abs(ta - tb).mean()) < 8.0
    except Exception:
        return False


def resize_reference(img: Image.Image, max_side: int = 768) -> Image.Image:
    w, h = img.size
    if max(w, h) <= max_side:
        return img
    scale = max_side / float(max(w, h))
    return img.resize((max(64, int(w * scale)), max(64, int(h * scale))), Image.Resampling.LANCZOS)


def run_omnigen2(
    prompt: str,
    negative_prompt: str,
    input_images: list[Image.Image],
    width: int,
    height: int,
    steps: int,
    text_guidance: float,
    image_guidance: float,
    seed: int,
) -> Image.Image:
    from diffusers import OmniGen2Pipeline

    dtype = torch.bfloat16 if torch.cuda.is_available() and torch.cuda.is_bf16_supported() else torch.float16
    print(f"[clonecinema-multiref] Cargando OmniGen2/OmniGen2 (dtype={dtype}, refs={len(input_images)})...")
    t0 = time.time()
    pipe = OmniGen2Pipeline.from_pretrained(
        "OmniGen2/OmniGen2",
        torch_dtype=dtype,
    )
    pipe.enable_model_cpu_offload()
    print(f"[clonecinema-multiref] OmniGen2 cargado en {round(time.time() - t0, 1)}s")

    gen_device = "cuda" if torch.cuda.is_available() else "cpu"
    generator = torch.Generator(device=gen_device).manual_seed(seed)

    print(f"[clonecinema-multiref] Generando con OmniGen2 ({width}x{height}, steps={steps}, text_cfg={text_guidance}, img_cfg={image_guidance})...")
    result = pipe(
        prompt=prompt,
        input_images=input_images if input_images else None,
        width=width,
        height=height,
        num_inference_steps=steps,
        text_guidance_scale=text_guidance,
        image_guidance_scale=image_guidance,
        negative_prompt=negative_prompt,
        generator=generator,
    ).images[0]

    del pipe
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    return result


def run_flux_kontext_4bit(
    prompt: str,
    primary_image: Image.Image,
    width: int,
    height: int,
    steps: int,
    seed: int,
    hf_token: str | None,
) -> Image.Image:
    try:
        import bitsandbytes  # noqa: F401
    except ImportError:
        print("[clonecinema-multiref] Instalando bitsandbytes para FLUX.1-Kontext 4-bit...")
        subprocess.run([sys.executable, "-m", "pip", "install", "-U", "bitsandbytes", "-q"], check=True)

    from diffusers import (
        BitsAndBytesConfig as DiffusersBitsAndBytesConfig,
        FluxKontextPipeline,
        FluxTransformer2DModel,
    )

    compute_dtype = torch.bfloat16 if torch.cuda.is_available() and torch.cuda.is_bf16_supported() else torch.float16
    model_id = "black-forest-labs/FLUX.1-Kontext-dev"
    print(f"[clonecinema-multiref] Cargando {model_id} cuantizado en 4-bit NF4 ({compute_dtype})...")

    quant_cfg = DiffusersBitsAndBytesConfig(
        load_in_4bit=True,
        bnb_4bit_quant_type="nf4",
        bnb_4bit_compute_dtype=compute_dtype,
    )
    transformer = FluxTransformer2DModel.from_pretrained(
        model_id,
        subfolder="transformer",
        quantization_config=quant_cfg,
        torch_dtype=compute_dtype,
        token=hf_token,
    )
    pipe = FluxKontextPipeline.from_pretrained(
        model_id,
        transformer=transformer,
        torch_dtype=compute_dtype,
        token=hf_token,
    )
    pipe.enable_model_cpu_offload()

    generator = torch.Generator(device="cuda" if torch.cuda.is_available() else "cpu").manual_seed(seed)
    ref_fit = ImageOps.fit(primary_image, (width, height), Image.Resampling.LANCZOS)
    result = pipe(
        image=ref_fit,
        prompt=prompt,
        width=width,
        height=height,
        guidance_scale=2.5,
        num_inference_steps=steps,
        generator=generator,
    ).images[0]

    del pipe, transformer
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    return result


def main() -> None:
    t_start = time.time()
    job_id = str(PAYLOAD.get("job_id") or "multiref_keyframe")
    engine = str(PAYLOAD.get("engine") or "omnigen2").lower()
    raw_prompt = str(PAYLOAD.get("prompt") or DEFAULT_PAYLOAD["prompt"]).strip()
    negative_prompt = str(PAYLOAD.get("negative_prompt") or DEFAULT_PAYLOAD["negative_prompt"]).strip()
    aspect_ratio = str(PAYLOAD.get("aspect_ratio") or "9:16")
    width, height = RATIOS.get(aspect_ratio, (768, 1280))
    steps = int(PAYLOAD.get("steps") or 28)
    text_guidance = float(PAYLOAD.get("text_guidance_scale") or 5.0)
    image_guidance = float(PAYLOAD.get("image_guidance_scale") or 2.0)
    seed = int(PAYLOAD.get("seed") or (int(time.time()) % 100000))
    hf_token = PAYLOAD.get("hf_token") or os.environ.get("HF_TOKEN") or os.environ.get("HUGGINGFACE_TOKEN")

    char_ref = PAYLOAD.get("character_image_b64")
    loc_ref = PAYLOAD.get("location_image_b64")
    prop_ref = PAYLOAD.get("prop_image_b64")
    init_ref = PAYLOAD.get("init_image_b64")

    char_img = decode_image(char_ref)
    loc_img = decode_image(loc_ref)
    prop_img = decode_image(prop_ref)
    init_img = decode_image(init_ref)

    prop_dup = is_same_image(char_ref, prop_ref, char_img, prop_img)
    if prop_dup:
        prop_img = None

    print("=" * 68)
    print(f"[clonecinema-multiref] MOTOR MULTI-REFERENCIA GENERATIVO (Engine: {engine})")
    print(f"[clonecinema-multiref] Job ID: {job_id} | {width}x{height} ({aspect_ratio}) | Steps: {steps} | Seed: {seed}")
    print(f"[clonecinema-multiref] Referencias: Actor={bool(char_img)}, Set={bool(loc_img)}, Prop={bool(prop_img)} (dup={prop_dup})")
    print(f"[clonecinema-multiref] Prompt base: {raw_prompt[:160]}...")
    print("=" * 68)

    # Construir lista ordenada de referencias e instrucciones explicitas <|image_k|> para OmniGen2
    input_images: list[Image.Image] = []
    directive_parts: list[str] = []

    if char_img is not None:
        input_images.append(resize_reference(char_img))
        idx = len(input_images)
        directive_parts.append(
            f"Keep the exact person, face, smile, hair, skin tone and body proportions of the person in <img><|image_{idx}|></img>."
        )
    elif init_img is not None:
        input_images.append(resize_reference(init_img))
        idx = len(input_images)
        directive_parts.append(f"Use <img><|image_{idx}|></img> as primary visual subject reference.")

    if loc_img is not None:
        input_images.append(resize_reference(loc_img))
        idx = len(input_images)
        directive_parts.append(
            f"Place the subject naturally inside the scene, architecture and lighting of <img><|image_{idx}|></img> with realistic ground shadows."
        )

    if prop_img is not None:
        input_images.append(resize_reference(prop_img))
        idx = len(input_images)
        directive_parts.append(
            f"Ensure the subject is wearing or naturally interacting with the exact garment/object from <img><|image_{idx}|></img>."
        )

    composed_prompt = " ".join(directive_parts + [raw_prompt]).strip()
    used_engine = engine
    out_img: Image.Image | None = None

    if engine == "flux_kontext" and hf_token and len(input_images) >= 1:
        try:
            out_img = run_flux_kontext_4bit(
                prompt=raw_prompt,
                primary_image=input_images[0],
                width=width,
                height=height,
                steps=steps,
                seed=seed,
                hf_token=hf_token,
            )
            used_engine = "flux_kontext_4bit"
        except Exception as fk_err:
            print(f"[clonecinema-multiref] Aviso FLUX.1-Kontext ({fk_err}). Usando OmniGen2...")
            out_img = None

    if out_img is None:
        out_img = run_omnigen2(
            prompt=composed_prompt,
            negative_prompt=negative_prompt,
            input_images=input_images,
            width=width,
            height=height,
            steps=steps,
            text_guidance=text_guidance,
            image_guidance=image_guidance,
            seed=seed,
        )
        used_engine = "omnigen2"

    out_img.save(OUTPUT_FILE, format="PNG")
    t_total = round(time.time() - t_start, 2)

    meta = {
        "job_id": job_id,
        "engine": used_engine,
        "prompt": composed_prompt,
        "aspect_ratio": aspect_ratio,
        "width": width,
        "height": height,
        "seed": seed,
        "reference_count": len(input_images),
        "seconds": t_total,
        "status": "done",
    }
    with open(READY_FILE, "w", encoding="utf-8") as fh:
        json.dump(meta, fh, indent=2)

    print("=" * 68)
    print(f"[clonecinema-multiref] ✅ Completado en {t_total}s con {used_engine} -> {OUTPUT_FILE}")
    print("=" * 68)


if __name__ == "__main__":
    main()
