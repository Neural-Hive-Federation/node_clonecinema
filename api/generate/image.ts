import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { uploadBufferToR2 } from "../_r2.js";

export const config = {
  maxDuration: 60,
};

const KAGGLE_API_BASE = "https://api.kaggle.com/v1";

function getKaggleAuthHeaders(): HeadersInit {
  const token =
    process.env.KAGGLE_KEY ||
    process.env.KAGGLE_API_TOKEN ||
    "";

  if (!token) {
    throw new Error(
      "Kaggle API token no configurado. Define KAGGLE_KEY en las variables de entorno."
    );
  }

  return {
    Authorization: `Bearer ${token.trim()}`,
    "Content-Type": "application/json",
  };
}

async function pushKaggleScript(params: {
  slug: string;
  title: string;
  text: string;
  enableGpu?: boolean;
}): Promise<{ ref: string; versionNumber: number }> {
  const headers = getKaggleAuthHeaders();

  const body = {
    slug: params.slug,
    newTitle: params.title,
    text: params.text,
    language: "python",
    kernelType: "script",
    isPrivate: true,
    // `NvidiaTeslaT4` es el identificador oficial del acelerador GPU. Kaggle
    // retiró la T4 simple: el kernel usa un solo dispositivo (`cuda:0`) y no
    // reserva la segunda tarjeta, así que pide la sesión GPU estándar.
    machineShape: "NvidiaTeslaT4",
    enableGpu: params.enableGpu !== false,
    enableInternet: true,
  };

  const res = await fetch(`${KAGGLE_API_BASE}/kernels.KernelsApiService/SaveKernel`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Kaggle SaveKernel error (${res.status}): ${errorText.slice(0, 300)}`);
  }

  const data = (await res.json()) as any;
  const parsedVersion = Number(data?.versionNumber);
  if (data?.error || !Number.isInteger(parsedVersion) || parsedVersion <= 0) {
    const detail = data?.error || (Array.isArray(data?.invalidTags) && data.invalidTags.length > 0 ? data.invalidTags.join(", ") : "versionNumber ausente");
    throw new Error(
      `Kaggle no aceptó una nueva versión en cola (${detail}). Es posible que haya una sesión congelada en Kaggle; detén la sesión activa en Active Events o espera unos minutos.`
    );
  }
  return {
    ref: data.ref || params.slug,
    versionNumber: parsedVersion,
  };
}

const FLUX_IMAGE_TEMPLATE = `from __future__ import annotations

"""
CloneCinema — Playground v2.5 Hybrid Generation Kernel (T2I + I2I + Multi-Reference).
Soporta:
1. Text-to-Image (T2I) estándar cuando no hay referencias adjuntas.
2. Image-to-Image (I2I) cuando se pasa una sola imagen de referencia.
3. Multi-Referencia (Composición inteligente de Actor + Set + Prop con refinado latente homogéneo).
"""

import base64
import io
import json
import os
import subprocess
import sys
import time
import gc

os.environ["PYTORCH_CUDA_ALLOC_CONF"] = "expandable_segments:True"

try:
    import torch
    import diffusers
    from diffusers import (
        DiffusionPipeline,
        AutoPipelineForImage2Image,
        AutoPipelineForText2Image,
        EDMDPMSolverMultistepScheduler
    )
    from PIL import Image, ImageOps, ImageFilter, ImageDraw
    import numpy as np
except ImportError:
    print("[clonecinema] Instalando dependencias de difusion en Kaggle...")
    subprocess.run([sys.executable, "-m", "pip", "install", "diffusers", "transformers", "accelerate", "safetensors", "pillow", "numpy", "-q"])
    import torch
    from diffusers import (
        DiffusionPipeline,
        AutoPipelineForImage2Image,
        AutoPipelineForText2Image,
        EDMDPMSolverMultistepScheduler
    )
    from PIL import Image, ImageOps, ImageFilter, ImageDraw
    import numpy as np

MODEL_ID = "playgroundai/playground-v2.5-1024px-aesthetic"
READY_FILE = "/kaggle/working/result.json"
OUTPUT_FILE = "/kaggle/working/output_image.png"

# Inyección de Payload dinámico desde CloneCinema
RAW_B64 = "__PAYLOAD_B64__"

DEFAULT_PAYLOAD = {
    "job_id": "playground_keyframe",
    "count": 1,
    "prompt": "Cinematic film still, ultra realistic, dramatic cinematic lighting, 8k masterpiece",
    "negative_prompt": "ugly, deformed, noisy, blurry, distorted, low quality, bad hands, lowres, collage, split screen",
    "aspect_ratio": "9:16",
    "strength": 0.65,
    "seed": 42
}

try:
    if RAW_B64 and not RAW_B64.startswith("__"):
        PAYLOAD = json.loads(base64.b64decode(RAW_B64).decode("utf-8"))
    else:
        PAYLOAD = DEFAULT_PAYLOAD
except Exception as e:
    print(f"[clonecinema] Error decodificando payload: {e}. Usando default.")
    PAYLOAD = DEFAULT_PAYLOAD

RATIOS = {
    "9:16": (768, 1344),
    "16:9": (1344, 768),
    "1:1": (1024, 1024),
}

job_id = PAYLOAD.get("job_id", "default_job")
count = int(PAYLOAD.get("count", 1))
prompt = PAYLOAD.get("prompt") or DEFAULT_PAYLOAD["prompt"]
negative_prompt = PAYLOAD.get("negative_prompt") or DEFAULT_PAYLOAD["negative_prompt"]
aspect_ratio = PAYLOAD.get("aspect_ratio", "9:16")
width, height = RATIOS.get(aspect_ratio, (768, 1344))
seed = int(PAYLOAD.get("seed", int(time.time()) % 100000))
steps = int(PAYLOAD.get("steps", 20))
guidance_scale = float(PAYLOAD.get("guidance_scale", 3.0))
strength = float(PAYLOAD.get("strength", 0.65))
project_mode = str(PAYLOAD.get("mode") or "clone").lower()

# Referencias visuales en Base64 o URL
char_b64 = PAYLOAD.get("character_image_b64")
loc_b64 = PAYLOAD.get("location_image_b64")
prop_b64 = PAYLOAD.get("prop_image_b64")
init_b64 = PAYLOAD.get("init_image_b64")


def decode_image(b64_or_url: str | None) -> Image.Image | None:
    if not b64_or_url:
        return None
    try:
        if b64_or_url.startswith("http://") or b64_or_url.startswith("https://"):
            import urllib.request
            req = urllib.request.Request(b64_or_url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=20) as resp:
                img = Image.open(io.BytesIO(resp.read()))
        else:
            raw = base64.b64decode(b64_or_url)
            img = Image.open(io.BytesIO(raw))
        if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
            return img.convert("RGBA")
        return img.convert("RGB")
    except Exception as e:
        print(f"[clonecinema] Advertencia: no se pudo cargar imagen ({e})")
        return None


_RMBG_PIPE = None


def get_rmbg_pipeline():
    global _RMBG_PIPE
    if _RMBG_PIPE is not None:
        return _RMBG_PIPE
    from transformers import pipeline as hf_pipeline
    print("[clonecinema] Etapa 1: Cargando briaai/RMBG-1.4 nativo en PyTorch CUDA...")
    _RMBG_PIPE = hf_pipeline(
        "image-segmentation",
        model="briaai/RMBG-1.4",
        trust_remote_code=True,
        device=0 if torch.cuda.is_available() else -1,
    )
    return _RMBG_PIPE


def keep_largest_component(alpha_arr: np.ndarray) -> np.ndarray:
    """
    Mantiene unicamente el componente principal conectado (la modelo y su vestuario),
    eliminando stickers flotantes de redes sociales (ej. botones de link) o restos del fondo.
    """
    try:
        from scipy import ndimage
        binary = alpha_arr > 80
        labeled, num_features = ndimage.label(binary)
        if num_features <= 1:
            return alpha_arr
        sizes = ndimage.sum(binary, labeled, range(1, num_features + 1))
        max_label = int(np.argmax(sizes)) + 1
        max_size = float(sizes[max_label - 1])
        # Conservar el sujeto principal y cualquier parte cercana muy grande (>20% del cuerpo)
        keep_mask = np.zeros_like(binary, dtype=bool)
        for idx, sz in enumerate(sizes, start=1):
            if idx == max_label or float(sz) >= max_size * 0.22:
                keep_mask |= (labeled == idx)
        # Dilatar ligeramente para preservar bordes suaves (cabello/telas)
        keep_mask = ndimage.binary_dilation(keep_mask, iterations=6)
        return np.where(keep_mask, alpha_arr, 0.0)
    except Exception as e:
        print(f"[clonecinema] Aviso filtro componente principal: {e}")
        return alpha_arr


def extract_subject_rgba(img: Image.Image) -> Image.Image:
    """
    Extrae unicamente el sujeto (modelo + vestuario o prop) eliminando el fondo original
    usando briaai/RMBG-1.4 nativo en CUDA (con respaldo torchvision DeepLabV3).
    """
    if img.mode == "RGBA":
        alpha_arr = np.array(img.split()[3])
        if alpha_arr.min() < 20 and (alpha_arr < 20).mean() > 0.08:
            print("[clonecinema] Sujeto ya trae transparencia alfa limpia.")
            return img

    rgb_img = img.convert("RGB")
    mask_l = None

    # Motor primario: briaai/RMBG-1.4 (alta precision en cabello, telas y calzado, 100% PyTorch CUDA)
    try:
        rmbg = get_rmbg_pipeline()
        raw_mask = rmbg(rgb_img, return_mask=True)
        if isinstance(raw_mask, Image.Image):
            mask_l = raw_mask.convert("L")
            if mask_l.size != rgb_img.size:
                mask_l = mask_l.resize(rgb_img.size, Image.Resampling.LANCZOS)
            print("[clonecinema] Etapa 1: Mascara neuronal generada con briaai/RMBG-1.4.")
    except Exception as e:
        print(f"[clonecinema] Aviso briaai/RMBG-1.4: {e}. Intentando respaldo torchvision...")

    # Respaldo nativo PyTorch/torchvision (DeepLabV3 persona)
    if mask_l is None:
        try:
            import torchvision
            from torchvision import transforms
            seg_model = torchvision.models.segmentation.deeplabv3_resnet101(weights="DEFAULT").eval()
            if torch.cuda.is_available():
                seg_model = seg_model.cuda()
            preprocess = transforms.Compose([
                transforms.ToTensor(),
                transforms.Normalize(mean=[0.485, 0.456, 0.406], std=[0.229, 0.224, 0.225]),
            ])
            inp = preprocess(rgb_img).unsqueeze(0)
            if torch.cuda.is_available():
                inp = inp.cuda()
            with torch.no_grad():
                out = seg_model(inp)["out"][0]
            probs = torch.softmax(out, dim=0)
            person_prob = (probs[15].cpu().numpy() * 255.0).clip(0, 255).astype(np.uint8)
            mask_l = Image.fromarray(person_prob, mode="L")
            if mask_l.size != rgb_img.size:
                mask_l = mask_l.resize(rgb_img.size, Image.Resampling.LANCZOS)
            del seg_model
            torch.cuda.empty_cache()
            print("[clonecinema] Etapa 1: Mascara neuronal generada con DeepLabV3 (respaldo).")
        except Exception as e2:
            print(f"[clonecinema] Error en todos los motores de segmentacion ({e2}).")
            return rgb_img.convert("RGBA")

    alpha = np.array(mask_l).astype(np.float32)
    # Limpiar ruido de fondo, eliminar halo claro del cuarto original y borrar stickers flotantes
    alpha = np.where(alpha < 48, 0.0, alpha)
    alpha = np.where(alpha > 218, 255.0, alpha)
    alpha = keep_largest_component(alpha)
    alpha_img = Image.fromarray(alpha.astype(np.uint8), mode="L")
    # Erosion quirurgica de 1px anti-fringe + suavizado ultra-fino (0.5px) sin halo brumoso
    alpha_img = alpha_img.filter(ImageFilter.MinFilter(3))
    alpha_img = alpha_img.filter(ImageFilter.GaussianBlur(0.5))

    cutout = rgb_img.convert("RGBA")
    cutout.putalpha(alpha_img)
    bg_removed_pct = float((np.array(alpha_img) < 20).mean() * 100.0)
    print(f"[clonecinema] Etapa 1: Recorte limpio RGBA completado ({bg_removed_pct:.1f}% fondo eliminado).")
    return cutout


def harmonize_subject_lighting(
    subject_rgba: Image.Image,
    bg_rgb: Image.Image,
    blend_factor: float = 0.18
) -> Image.Image:
    """
    Ajusta sutilmente la temperatura de color y exposicion del sujeto para heredar
    la luz del Set sin alterar el color real ni los detalles de la prenda.
    """
    try:
        bg_arr = np.array(bg_rgb.convert("RGB")).astype(np.float32)
        h, w, _ = bg_arr.shape
        # Muestrear la iluminacion ambiental de la zona central/inferior del escenario
        stage_zone = bg_arr[int(h * 0.25):int(h * 0.85), int(w * 0.15):int(w * 0.85), :]
        bg_mean = stage_zone.mean(axis=(0, 1))

        subj_arr = np.array(subject_rgba).astype(np.float32)
        alpha = subj_arr[:, :, 3]
        fg_mask = alpha > 128
        if fg_mask.sum() < 100:
            return subject_rgba

        fg_pixels = subj_arr[:, :, :3][fg_mask]
        fg_mean = fg_pixels.mean(axis=0)

        # Transferencia conservadora de tono ambiental (clamped para proteger blancos/colores)
        ratio = np.clip((bg_mean + 20.0) / (fg_mean + 20.0), 0.78, 1.24)
        adjusted = subj_arr[:, :, :3] * ((1.0 - blend_factor) + blend_factor * ratio)
        subj_arr[:, :, :3] = np.clip(adjusted, 0, 255)
        return Image.fromarray(subj_arr.astype(np.uint8), mode="RGBA")
    except Exception as e:
        print(f"[clonecinema] Aviso armonizacion de luz: {e}")
        return subject_rgba


def is_same_image_ref(a_ref: str | None, b_ref: str | None, a_img: Image.Image | None, b_img: Image.Image | None) -> bool:
    if not a_img or not b_img:
        return False
    if a_ref and b_ref and a_ref.strip() == b_ref.strip():
        return True
    try:
        ta = np.array(a_img.convert("RGB").resize((32, 32))).astype(np.float32)
        tb = np.array(b_img.convert("RGB").resize((32, 32))).astype(np.float32)
        diff = float(np.abs(ta - tb).mean())
        return diff < 8.0
    except Exception:
        return False


def studio_compose_ad_scene(
    target_width: int,
    target_height: int,
    loc_img: Image.Image,
    char_img: Image.Image | None,
    prop_img: Image.Image | None,
    prop_is_duplicate: bool = False
) -> tuple[Image.Image, Image.Image, Image.Image]:
    """
    ETAPA 1 — Compositor Profesional de Escena para Anuncios (Precision Editorial):
    1. Monta el Set real en resolucion objetivo.
    2. Extrae limpiamente al Actor+Vestuario sin su fondo original.
    3. Calcula anclaje geometrico + sombra de contacto en el piso.
    4. Aplica Light-Wrap / Edge Despill de 2px en el borde para cero halo blanco.
    5. Devuelve (composite_rgb, subject_mask_canvas, bg_with_shadows_rgb).
    """
    bg_rgba = ImageOps.fit(loc_img.convert("RGBA"), (target_width, target_height), Image.Resampling.LANCZOS)
    canvas = bg_rgba.copy()
    bg_with_shadows = bg_rgba.convert("RGB")
    subject_mask_canvas = Image.new("L", (target_width, target_height), 0)

    primary_img = char_img if char_img is not None else prop_img
    secondary_prop = prop_img if (char_img is not None and prop_img is not None and not prop_is_duplicate) else None

    if primary_img is not None:
        cutout = extract_subject_rgba(primary_img)
        orig_h = cutout.height
        alpha_band = cutout.split()[3]
        bbox = alpha_band.getbbox()
        touches_bottom = False
        if bbox:
            touches_bottom = bbox[3] >= (orig_h - 8)
            cutout = cutout.crop(bbox)

        # Escala editorial de pasarela / comercial
        max_h = int(target_height * (0.83 if touches_bottom else 0.78))
        max_w = int(target_width * 0.86)
        scale = min(max_h / max(1, cutout.height), max_w / max(1, cutout.width))
        new_w = max(1, int(cutout.width * scale))
        new_h = max(1, int(cutout.height * scale))
        cutout_resized = cutout.resize((new_w, new_h), Image.Resampling.LANCZOS)
        cutout_resized = harmonize_subject_lighting(cutout_resized, bg_rgba, blend_factor=0.18)

        pos_x = (target_width - new_w) // 2
        if touches_bottom:
            pos_y = target_height - new_h
        else:
            floor_y = int(target_height * 0.94)
            pos_y = max(int(target_height * 0.08), floor_y - new_h)

            # Doble sombra de contacto editorial: nucleo oscuro bajo suelas + penumbra suave
            shadow_layer = Image.new("RGBA", (target_width, target_height), (0, 0, 0, 0))
            draw = ImageDraw.Draw(shadow_layer)
            sh_w = int(new_w * 0.56)
            sh_h = max(12, int(target_height * 0.020))
            cx = pos_x + new_w // 2
            cy = pos_y + new_h - int(sh_h * 0.2)
            draw.ellipse([cx - sh_w // 2, cy - sh_h // 2, cx + sh_w // 2, cy + sh_h // 2], fill=(0, 0, 0, 170))
            shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(12))
            canvas = Image.alpha_composite(canvas, shadow_layer)

        # Sombra ambiental suave detras del contorno para profundidad 3D
        ambient_shadow = Image.new("RGBA", (target_width, target_height), (0, 0, 0, 0))
        sil_alpha = cutout_resized.split()[3].point(lambda p: int(p * 0.24))
        sil_black = Image.new("RGBA", cutout_resized.size, (0, 0, 0, 255))
        sil_black.putalpha(sil_alpha)
        ambient_shadow.paste(sil_black, (pos_x + 4, pos_y + 8), sil_black)
        ambient_shadow = ambient_shadow.filter(ImageFilter.GaussianBlur(14))
        canvas = Image.alpha_composite(canvas, ambient_shadow)

        # Guardar fondo limpio con sombras antes de pegar el sujeto (para supresion anti-halo)
        bg_with_shadows = canvas.convert("RGB")

        # Editorial Edge Despill / Light-Wrap (2px internos reciben tono ambiental del Set)
        try:
            bg_blurred = bg_with_shadows.filter(ImageFilter.GaussianBlur(10))
            bg_patch = bg_blurred.crop((pos_x, pos_y, pos_x + new_w, pos_y + new_h))
            bg_patch_arr = np.array(bg_patch).astype(np.float32)
            cut_arr = np.array(cutout_resized).astype(np.float32)
            cut_alpha = cutout_resized.split()[3]
            inner_alpha = cut_alpha.filter(ImageFilter.MinFilter(5))
            a_norm = np.array(cut_alpha).astype(np.float32) / 255.0
            in_norm = np.array(inner_alpha).astype(np.float32) / 255.0
            rim_mask = np.clip(a_norm - in_norm, 0.0, 1.0)[:, :, None]
            # Mezcla sutil (26%) de luz del escenario en el borde de 2px -> elimina bordes de recorte
            cut_arr[:, :, :3] = cut_arr[:, :, :3] * (1.0 - 0.26 * rim_mask) + bg_patch_arr * (0.26 * rim_mask)
            cutout_resized = Image.fromarray(np.clip(cut_arr, 0, 255).astype(np.uint8), mode="RGBA")
        except Exception as e:
            print(f"[clonecinema] Aviso light-wrap borde: {e}")

        # Pegar sujeto real recortado y registrar su mascara protectora
        fg_layer = Image.new("RGBA", (target_width, target_height), (0, 0, 0, 0))
        fg_layer.paste(cutout_resized, (pos_x, pos_y), cutout_resized)
        canvas = Image.alpha_composite(canvas, fg_layer)
        subject_mask_canvas.paste(cutout_resized.split()[3], (pos_x, pos_y))

    if secondary_prop is not None:
        print("[clonecinema] Etapa 1: Componiendo Prop independiente sin fondo...")
        prop_cut = extract_subject_rgba(secondary_prop)
        pbbox = prop_cut.split()[3].getbbox()
        if pbbox:
            prop_cut = prop_cut.crop(pbbox)
        p_max = int(min(target_width, target_height) * 0.30)
        p_scale = min(p_max / max(1, prop_cut.width), p_max / max(1, prop_cut.height))
        pw = max(1, int(prop_cut.width * p_scale))
        ph = max(1, int(prop_cut.height * p_scale))
        prop_resized = prop_cut.resize((pw, ph), Image.Resampling.LANCZOS)
        prop_resized = harmonize_subject_lighting(prop_resized, bg_rgba, blend_factor=0.18)
        px = int(target_width * 0.68)
        py = int(target_height * 0.66)
        p_layer = Image.new("RGBA", (target_width, target_height), (0, 0, 0, 0))
        p_layer.paste(prop_resized, (px, py), prop_resized)
        canvas = Image.alpha_composite(canvas, p_layer)
        p_mask = Image.new("L", (target_width, target_height), 0)
        p_mask.paste(prop_resized.split()[3], (px, py))
        subject_mask_canvas = Image.fromarray(np.maximum(np.array(subject_mask_canvas), np.array(p_mask)), mode="L")

    return canvas.convert("RGB"), subject_mask_canvas, bg_with_shadows


def compose_multi_reference(
    target_width: int,
    target_height: int,
    loc_img: Image.Image | None,
    char_img: Image.Image | None,
    prop_img: Image.Image | None
) -> Image.Image | None:
    """
    Compositor estandar para otros modos (clone/saga).
    """
    if not loc_img and not char_img and not prop_img:
        return None

    single_imgs = [img for img in [loc_img, char_img, prop_img] if img is not None]
    if len(single_imgs) == 1:
        return ImageOps.fit(single_imgs[0].convert("RGB"), (target_width, target_height), Image.Resampling.LANCZOS)

    canvas = Image.new("RGBA", (target_width, target_height), (15, 15, 18, 255))

    if loc_img:
        bg = ImageOps.fit(loc_img.convert("RGBA"), (target_width, target_height), Image.Resampling.LANCZOS)
        canvas.paste(bg, (0, 0))

    if char_img:
        char_h = int(target_height * 0.75)
        char_w = int(char_img.width * (char_h / char_img.height))
        char_resized = char_img.resize((char_w, char_h), Image.Resampling.LANCZOS)
        pos_x = (target_width - char_w) // 2
        pos_y = target_height - char_h
        mask = char_resized if char_resized.mode == "RGBA" else None
        canvas.paste(char_resized, (pos_x, pos_y), mask)

    if prop_img:
        prop_size = int(min(target_width, target_height) * 0.28)
        prop_resized = ImageOps.fit(prop_img, (prop_size, prop_size), Image.Resampling.LANCZOS)
        pos_x = int(target_width * 0.65)
        pos_y = int(target_height * 0.62)
        mask = prop_resized if prop_resized.mode == "RGBA" else None
        canvas.paste(prop_resized, (pos_x, pos_y), mask)

    return canvas.convert("RGB")


_REF_IMAGE_CACHE: dict[str, Image.Image | None] = {}


def decode_image_cached(b64_or_url: str | None) -> Image.Image | None:
    if not b64_or_url:
        return None
    if b64_or_url in _REF_IMAGE_CACHE:
        cached = _REF_IMAGE_CACHE[b64_or_url]
        return cached.copy() if cached is not None else None
    loaded = decode_image(b64_or_url)
    _REF_IMAGE_CACHE[b64_or_url] = loaded
    return loaded.copy() if loaded is not None else None


def main() -> None:
    t_start = time.time()
    batch_items = PAYLOAD.get("batch_items")
    is_batch_mode = isinstance(batch_items, list) and len(batch_items) > 0

    print("=" * 60)
    print(f"[clonecinema] Iniciando Generador Híbrido con {MODEL_ID}")
    print(f"[clonecinema] Job ID: {job_id} | Project Mode: {project_mode} | Batch: {len(batch_items) if is_batch_mode else 0}")
    print(f"[clonecinema] Aspect Ratio: {aspect_ratio} ({width}x{height})")
    print(f"[clonecinema] Steps: {steps} | Guidance: {guidance_scale} | Seed: {seed}")
    print("=" * 60)

    t_load_start = time.time()
    base_pipe = DiffusionPipeline.from_pretrained(
        MODEL_ID,
        torch_dtype=torch.float16,
        variant="fp16"
    )
    base_pipe.scheduler = EDMDPMSolverMultistepScheduler.from_config(base_pipe.scheduler.config)
    base_pipe.to("cuda")
    i2i_pipe = None
    t_load_elapsed = round(time.time() - t_load_start, 2)
    print(f"[clonecinema] Modelo cargado en GPU en {t_load_elapsed}s")

    def get_i2i_pipe():
        nonlocal i2i_pipe
        if i2i_pipe is None:
            i2i_pipe = AutoPipelineForImage2Image.from_pipe(base_pipe)
            i2i_pipe.to("cuda")
        return i2i_pipe

    t_gen_start = time.time()
    generated_images = []

    if is_batch_mode:
        print(f"[clonecinema] 🚀 MODO LOTE 1-GPU ACTIVO: Generando {len(batch_items)} planos en una sola sesión...")
        shot_ids = []
        for idx, item in enumerate(batch_items):
            item_prompt = item.get("prompt") or prompt
            item_neg = item.get("negative_prompt") or negative_prompt
            item_strength = float(item.get("strength", strength))
            item_seed = int(item.get("seed", seed + idx * 137))
            item_char_ref = item.get("character_image_b64")
            item_loc_ref = item.get("location_image_b64")
            item_prop_ref = item.get("prop_image_b64")
            item_init_ref = item.get("init_image_b64")
            shot_ids.append(item.get("shot_id") or f"shot_{idx}")

            c_img = decode_image_cached(item_char_ref)
            l_img = decode_image_cached(item_loc_ref)
            p_img = decode_image_cached(item_prop_ref)
            d_img = decode_image_cached(item_init_ref)
            item_has_refs = bool(c_img or l_img or p_img or d_img)
            item_prop_dup = is_same_image_ref(item_char_ref, item_prop_ref, c_img, p_img)
            item_use_studio = (
                bool(item.get("use_studio_exact", False))
                and d_img is None
                and l_img is not None
                and (c_img is not None or p_img is not None)
            )
            item_use_i2i = item_use_studio or (d_img is not None) or bool(item.get("allow_collage_img2img", False))

            print(f"[clonecinema] [Lote {idx + 1}/{len(batch_items)}] seed={item_seed} | studio={item_use_studio} | i2i={item_use_i2i}")
            generator = torch.Generator("cuda").manual_seed(item_seed)

            if item_use_studio:
                init_image, raw_subject_mask, bg_with_shadows = studio_compose_ad_scene(
                    width, height, l_img, c_img, p_img, prop_is_duplicate=item_prop_dup
                )
                crisp_subject_alpha = raw_subject_mask.filter(ImageFilter.GaussianBlur(0.6))
                pipe_i2i = get_i2i_pipe()
                res = pipe_i2i(
                    prompt=item_prompt,
                    image=init_image,
                    strength=0.22,
                    negative_prompt=item_neg,
                    num_inference_steps=max(steps, 22),
                    guidance_scale=3.5,
                    generator=generator
                )
                out_img = res.images[0]
                if out_img.size != init_image.size:
                    out_img = out_img.resize(init_image.size, Image.Resampling.LANCZOS)
                bg_clean = Image.blend(out_img, bg_with_shadows, 0.72)
                fg_sharp = Image.blend(init_image, out_img, 0.08)
                out_img = Image.composite(fg_sharp, bg_clean, crisp_subject_alpha)
            elif item_use_i2i and item_has_refs:
                if d_img:
                    init_image = ImageOps.fit(d_img.convert("RGB"), (width, height), Image.Resampling.LANCZOS)
                else:
                    init_image = compose_multi_reference(width, height, l_img, c_img, p_img)
                pipe_i2i = get_i2i_pipe()
                res = pipe_i2i(
                    prompt=item_prompt,
                    image=init_image,
                    strength=item_strength,
                    negative_prompt=item_neg,
                    num_inference_steps=steps,
                    guidance_scale=guidance_scale,
                    generator=generator
                )
                out_img = res.images[0]
            else:
                # Escena Creativa General: Text-to-Image puro fiel al encuadre, acción y prompt del plano
                # (evita clonar el retrato de casting al 75% del lienzo sobre cada escena).
                res = base_pipe(
                    prompt=item_prompt,
                    negative_prompt=item_neg,
                    num_inference_steps=steps,
                    guidance_scale=guidance_scale,
                    width=width,
                    height=height,
                    generator=generator
                )
                out_img = res.images[0]

            file_path = f"/kaggle/working/output_image_{idx}.png"
            out_img.save(file_path, format="PNG")
            generated_images.append(file_path)
            if idx == 0:
                out_img.save(OUTPUT_FILE, format="PNG")
            print(f"[clonecinema] [Lote {idx + 1}/{len(batch_items)}] Guardada en {file_path}")
            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()

        t_gen_elapsed = round(time.time() - t_gen_start, 2)
        meta = {
            "job_id": job_id,
            "count": len(batch_items),
            "shot_ids": shot_ids,
            "aspect_ratio": aspect_ratio,
            "width": width,
            "height": height,
            "seed": seed,
            "mode": "batch_single_gpu",
            "seconds": t_gen_elapsed,
            "status": "done"
        }
        with open(READY_FILE, "w", encoding="utf-8") as f:
            json.dump(meta, f, indent=2)
        t_total = round(time.time() - t_start, 2)
        print("=" * 60)
        print(f"[clonecinema] Lote de {len(batch_items)} planos completado en {t_total}s totales (1 sola GPU)")
        print("=" * 60)
        return

    print(f"[clonecinema] Prompt: {prompt}")
    char_img = decode_image(char_b64)
    loc_img = decode_image(loc_b64)
    prop_img = decode_image(prop_b64)
    direct_init_img = decode_image(init_b64)

    has_refs = bool(char_img or loc_img or prop_img or direct_init_img)
    ref_count = sum(1 for x in [char_img, loc_img, prop_img, direct_init_img] if x is not None)
    prop_dup = is_same_image_ref(char_b64, prop_b64, char_img, prop_img)
    # Etapa 1 Catálogo Exacto (RMBG-1.4 cutout) SOLO cuando el Director Router lo pide explícitamente
    # (ej. pasarelas de moda / catálogos de prenda exacta), nunca a ciegas en anuncios generales o caricaturas.
    use_studio_ad_compositor = (
        bool(PAYLOAD.get("use_studio_exact", False))
        and direct_init_img is None
        and loc_img is not None
        and (char_img is not None or prop_img is not None)
    )
    print(f"[clonecinema] Referencias activas: {ref_count} (Actor: {bool(char_img)}, Set: {bool(loc_img)}, Prop: {bool(prop_img)}, PropDup: {prop_dup})")
    print(f"[clonecinema] Etapa 1 Studio Ad Compositor: {'ACTIVO (Catálogo Exacto)' if use_studio_ad_compositor else 'ESTANDAR (Escena Creativa General)'}")

    crisp_subject_alpha = None
    bg_with_shadows = None
    effective_strength = strength

    use_i2i_mode = use_studio_ad_compositor or (direct_init_img is not None) or bool(PAYLOAD.get("allow_collage_img2img", False))

    if use_studio_ad_compositor:
        print("[clonecinema] Ejecutando ETAPA 1: Recorte quirurgico + Montaje en Set + Light-Wrap Editorial...")
        init_image, raw_subject_mask, bg_with_shadows = studio_compose_ad_scene(
            width, height, loc_img, char_img, prop_img, prop_is_duplicate=prop_dup
        )
        # Borde nitido editorial (0.6px anti-aliasing, cero halo blanco brumoso)
        crisp_subject_alpha = raw_subject_mask.filter(ImageFilter.GaussianBlur(0.6))
        effective_strength = 0.22
        pipe = get_i2i_pipe()
    elif use_i2i_mode and has_refs:
        print(f"[clonecinema] Modo IMAGE-TO-IMAGE / MULTI-REFERENCIA activo (strength={strength})")
        if direct_init_img:
            init_image = ImageOps.fit(direct_init_img.convert("RGB"), (width, height), Image.Resampling.LANCZOS)
        else:
            init_image = compose_multi_reference(width, height, loc_img, char_img, prop_img)

        pipe = get_i2i_pipe()
    else:
        print("[clonecinema] Modo TEXT-TO-IMAGE Creativo General activo (100% fiel al encuadre y prompt del plano)")
        pipe = base_pipe

    for idx in range(count):
        cur_seed = seed + idx * 137
        generator = torch.Generator("cuda").manual_seed(cur_seed)
        print(f"[clonecinema] Generando imagen {idx + 1}/{count} con seed {cur_seed}...")

        if use_i2i_mode and has_refs:
            res = pipe(
                prompt=prompt,
                image=init_image,
                strength=effective_strength,
                negative_prompt=negative_prompt,
                num_inference_steps=max(steps, 22) if use_studio_ad_compositor else steps,
                guidance_scale=3.5 if use_studio_ad_compositor else guidance_scale,
                generator=generator
            )
            out_img = res.images[0]
            if use_studio_ad_compositor and crisp_subject_alpha is not None and bg_with_shadows is not None:
                if out_img.size != init_image.size:
                    out_img = out_img.resize(init_image.size, Image.Resampling.LANCZOS)
                # 1. Suprimir cualquier halo blanco de difusion sobre la pasarela oscura
                bg_clean = Image.blend(out_img, bg_with_shadows, 0.72)
                # 2. Bloquear 92% de nitidez real de rostro, cuerpo y vestuario + 8% brillo ambiental de difusion
                fg_sharp = Image.blend(init_image, out_img, 0.08)
                # 3. Composicion final ultra-nitida sin halo exterior
                out_img = Image.composite(fg_sharp, bg_clean, crisp_subject_alpha)
                print("[clonecinema] Etapa 1: Composicion editorial anti-halo y bloqueo de identidad aplicada.")
        else:
            res = pipe(
                prompt=prompt,
                negative_prompt=negative_prompt,
                num_inference_steps=steps,
                guidance_scale=guidance_scale,
                width=width,
                height=height,
                generator=generator
            )
            out_img = res.images[0]

        file_path = f"/kaggle/working/output_image_{idx}.png" if count > 1 else OUTPUT_FILE
        out_img.save(file_path, format="PNG")
        generated_images.append(file_path)
        if idx == 0 and count > 1:
            out_img.save(OUTPUT_FILE, format="PNG")
        print(f"[clonecinema] Imagen {idx + 1} guardada en {file_path}")

    t_gen_elapsed = round(time.time() - t_gen_start, 2)

    meta = {
        "job_id": job_id,
        "count": count,
        "prompt": prompt,
        "aspect_ratio": aspect_ratio,
        "width": width,
        "height": height,
        "seed": seed,
        "mode": "studio_ad_compositor" if use_studio_ad_compositor else ("img2img_multiref" if has_refs else "text2img"),
        "reference_count": ref_count,
        "seconds": t_gen_elapsed,
        "status": "done"
    }
    with open(READY_FILE, "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)

    t_total = round(time.time() - t_start, 2)
    print("=" * 60)
    print(f"[clonecinema] Tarea completada con éxito en {t_total}s totales (Modo: {meta['mode']})")
    print("=" * 60)


if __name__ == "__main__":
    main()
`;

function getSupabaseAdmin() {
  if (typeof (globalThis as any).WebSocket === "undefined") {
    (globalThis as any).WebSocket = class { };
  }
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "";
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    "";

  if (!url || !key) {
    throw new Error("Supabase credentials no configuradas en el entorno.");
  }

  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function processReferenceImage(ref?: string | null, supabase?: any): Promise<string | null> {
  if (!ref || typeof ref !== "string") return null;

  // 1. Si es una URL HTTP/HTTPS, pasarla directa (Kaggle la descarga en segundos)
  if (ref.startsWith("http://") || ref.startsWith("https://")) {
    return ref.trim();
  }

  // 2. Extraer datos base64 si es data URI o string base64 directo
  try {
    let b64Data = ref;
    if (ref.startsWith("data:")) {
      const commaIdx = ref.indexOf(",");
      b64Data = commaIdx >= 0 ? ref.slice(commaIdx + 1) : ref;
    }
    const inputBuf = Buffer.from(b64Data, "base64");
    const compressedBuf = await sharp(inputBuf)
      .resize({ width: 512, height: 512, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 65 })
      .toBuffer();

    // 1. Prioridad: Cloudflare R2 (egress $0 ilimitado)
    const refPath = `refs/ref_${Date.now()}_${Math.random().toString(36).slice(2)}.jpg`;
    const r2Url = await uploadBufferToR2({
      key: `keyframes/${refPath}`,
      body: compressedBuf,
      contentType: "image/jpeg",
    });
    if (r2Url) return r2Url;

    // 2. Respaldo: Supabase Storage para evitar inflar el script de Kaggle (>1MB límite)
    if (supabase) {
      const { error: upErr } = await supabase.storage.from("keyframes").upload(refPath, compressedBuf, {
        contentType: "image/jpeg",
        upsert: true,
      });
      if (!upErr) {
        const { data: pubData } = supabase.storage.from("keyframes").getPublicUrl(refPath);
        if (pubData?.publicUrl) {
          return pubData.publicUrl;
        }
      }
    }

    return compressedBuf.toString("base64");
  } catch (e) {
    console.warn("[processReferenceImage compress warning]:", e);
    return null;
  }
}

export default async function handler(req: any, res: any) {
  try {
    if (req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed" });
    }

    const {
      prompt,
      aspectRatio,
      references,
      strength,
      count,
      negativePrompt,
      negative_prompt,
      mode,
      engineMode,
      batchItems,
    } = req.body || {};

    const isBatchRequest = Array.isArray(batchItems) && batchItems.length > 0;
    if (!isBatchRequest && (!prompt || typeof prompt !== "string")) {
      return res.status(400).json({ error: "Falta el prompt de la imagen." });
    }

    const supabase = getSupabaseAdmin();
    const jobId = randomUUID();
    const requestedEngine = typeof engineMode === "string" ? engineMode.toLowerCase() : "auto";

    const stylizationRegex = /cebolla|patata|papa|onion|potato|vegetal|creature|cartoon|pixar|animated|3d render|humanoid|cabeza de|antropom/i;
    const fashionCatalogRegex = /\b(pasarela|runway|catwalk|desfile|lookbook|cat[aá]logo de ropa|alta costura|model walking|modelo de pasarela)\b/i;

    const enrichPromptAndNeg = (rawPrompt: string, customNeg?: string) => {
      const stylized = stylizationRegex.test(rawPrompt);
      let enriched = rawPrompt.trim();
      if (stylized) {
        if (!enriched.toLowerCase().includes("masterpiece")) {
          enriched = `${enriched}, 3D animated feature film character render, Pixar aesthetic, studio lighting, 8k masterpiece`;
        }
      } else if (!enriched.toLowerCase().includes("photorealistic") && !enriched.toLowerCase().includes("masterpiece")) {
        enriched = `${enriched}, photorealistic 35mm film still, cinematic lighting, 8k uhd, masterpiece`;
      }
      const defNeg = stylized
        ? "human, woman, girl, female person, human head, human face, human skin, human hair, hair, hairstyle, curls, hair bun, flowers on head, photorealistic human, realistic person, deformed, ugly, blurry, low quality, bad hands, extra limbs, dark, disfigured, text, watermark"
        : "ugly, deformed, noisy, blurry, distorted, low quality, bad hands, lowres, collage, split screen";
      return { stylized, enriched, resolvedNeg: customNeg || defNeg };
    };

    // 🚀 MODO LOTE 1-GPU: Genera todos los planos en una sola corrida de Kaggle (1 cola + 1 carga del modelo)
    if (isBatchRequest) {
      const cappedItems = batchItems.slice(0, 12);
      const refCache = new Map<string, Promise<string | null>>();
      const resolveRefCached = (raw?: string | null): Promise<string | null> => {
        if (!raw || typeof raw !== "string") return Promise.resolve(null);
        const key = raw.trim();
        if (!key) return Promise.resolve(null);
        const existing = refCache.get(key);
        if (existing) return existing;
        const p = processReferenceImage(key, supabase);
        refCache.set(key, p);
        return p;
      };

      const baseSeed = Math.floor(Math.random() * 100000);
      const preparedBatch = await Promise.all(
        cappedItems.map(async (item: any, idx: number) => {
          const itemRawPrompt = typeof item?.prompt === "string" && item.prompt.trim()
            ? item.prompt
            : (typeof prompt === "string" ? prompt : "Cinematic film still");
          const { stylized, enriched, resolvedNeg } = enrichPromptAndNeg(
            itemRawPrompt,
            item?.negativePrompt || item?.negative_prompt || negativePrompt || negative_prompt
          );
          const [cRef, lRef, pRef] = await Promise.all([
            resolveRefCached(item?.references?.character),
            resolveRefCached(item?.references?.location),
            resolveRefCached(item?.references?.prop),
          ]);
          const hasSubj = Boolean(cRef || pRef);
          const itemStudioExact =
            requestedEngine === "studio_exact" ||
            (requestedEngine === "auto" &&
              mode === "ad" &&
              !stylized &&
              fashionCatalogRegex.test(itemRawPrompt) &&
              Boolean(lRef) &&
              hasSubj);
          const itemStrength = itemStudioExact
            ? 0.22
            : typeof item?.strength === "number"
              ? (requestedEngine === "creative_general" || (requestedEngine === "auto" && !itemStudioExact)
                  ? Math.max(item.strength, 0.76)
                  : item.strength)
              : 0.76;

          return {
            shot_id: item?.shotId || `shot_${idx}`,
            prompt: enriched,
            negative_prompt: resolvedNeg,
            character_image_b64: cRef,
            location_image_b64: lRef,
            prop_image_b64: pRef,
            use_studio_exact: itemStudioExact,
            strength: itemStrength,
            seed: baseSeed + idx * 137,
          };
        })
      );

      const targetSlug = "wilycol/clonecinema-flux-image";
      const targetTitle = "CloneCinema Flux image";
      const batchPayload = {
        job_id: jobId,
        count: preparedBatch.length,
        prompt: preparedBatch[0]?.prompt || "Cinematic film still",
        negative_prompt: preparedBatch[0]?.negative_prompt || "",
        aspect_ratio: aspectRatio || "9:16",
        strength: 0.76,
        mode: typeof mode === "string" ? mode : "clone",
        seed: baseSeed,
        batch_items: preparedBatch,
      };

      const payloadB64 = Buffer.from(JSON.stringify(batchPayload), "utf-8").toString("base64");
      const scriptWithPayload = FLUX_IMAGE_TEMPLATE.replace("__PAYLOAD_B64__", payloadB64);

      console.log(
        `[Director Router] Batch Job ${jobId} -> ${targetSlug} (${preparedBatch.length} planos en 1 sola GPU, engine=${requestedEngine}, mode=${mode})`
      );
      const { versionNumber } = await pushKaggleScript({
        slug: targetSlug,
        title: targetTitle,
        text: scriptWithPayload,
        enableGpu: true,
      });
      console.log(`[Kaggle Submit Batch] Versión ${versionNumber} en ejecución (${preparedBatch.length} planos).`);

      const kernelRefWithVersion = `${targetSlug}@${versionNumber}`;
      const { error: insertErr } = await supabase.from("ai_jobs").insert({
        id: jobId,
        kind: "image",
        status: "running",
        provider: "kaggle",
        kernel_ref: kernelRefWithVersion,
        prompt: `[BATCH ${preparedBatch.length}] ${(preparedBatch[0]?.prompt || "").slice(0, 300)}`,
      });

      if (insertErr) {
        console.error("[ai_jobs batch insert error]:", insertErr.message);
        throw new Error(`Error registrando lote en base de datos: ${insertErr.message}`);
      }

      return res.status(200).json({
        success: true,
        jobId,
        provider: "kaggle",
        engine: "playground_v25_batch",
        batchSize: preparedBatch.length,
        kernelRef: kernelRefWithVersion,
        kernelVersion: versionNumber,
      });
    }

    const numCount = Math.min(Math.max(Number(count) || 1, 1), 4);
    const { stylized: isStylizedOrNonHuman, enriched: enrichedPrompt, resolvedNeg: resolvedNegative } =
      enrichPromptAndNeg(prompt, negativePrompt || negative_prompt);

    const [charRef, locRef, propRef] = await Promise.all([
      processReferenceImage(references?.character, supabase),
      processReferenceImage(references?.location, supabase),
      processReferenceImage(references?.prop, supabase),
    ]);

    // 🧠 DIRECTOR INTELIGENTE DE CLONECINEMA (General para cualquier nicho: Caricaturas, Tech, Moda, Comerciales):
    // 1. Escena Creativa General (default para anuncios generales, SaaS, caricaturas, storytelling):
    //    Playground v2.5 respetando 100% el encuadre, acción y prompt del plano (sin pegar recortes rígidos).
    // 2. Catálogo Exacto (RMBG-1.4 + Light-Wrap): SOLO cuando el usuario lo elige explícitamente
    //    ("studio_exact") o cuando en modo Auto el prompt es claramente una pasarela / catálogo exacto de ropa.
    // 3. Multi-Ref Creativo (OmniGen2 / FLUX.1 Kontext): SOLO cuando el usuario lo elige explícitamente
    //    ("multiref_creative") o pide cambio de vestuario / re-pose explícita (ej. "traje de baño", "otro vestuario").
    const hasSubjectRef = Boolean(charRef || propRef);
    const isFashionCatalogPrompt = fashionCatalogRegex.test(prompt);
    const wantsExplicitOutfitOrRepose =
      /\b(traje de ba[ñn]o|bikini|swimsuit|swimwear|cambiando ropa|otro vestuario|new outfit|otra pose|different pose)\b/i.test(
        prompt
      );

    const useStudioExact =
      requestedEngine === "studio_exact" ||
      (requestedEngine === "auto" &&
        mode === "ad" &&
        !isStylizedOrNonHuman &&
        isFashionCatalogPrompt &&
        Boolean(locRef) &&
        hasSubjectRef);

    const useMultiRefCreative =
      numCount === 1 &&
      !useStudioExact &&
      (requestedEngine === "multiref_creative" ||
        requestedEngine === "omnigen2" ||
        requestedEngine === "flux_kontext" ||
        (requestedEngine === "auto" && hasSubjectRef && wantsExplicitOutfitOrRepose && !isStylizedOrNonHuman));

    const multiRefScriptPath = path.join(process.cwd(), "kaggle", "flux_redux", "main.py");
    const canRunMultiRefKernel = useMultiRefCreative && fs.existsSync(multiRefScriptPath);

    const targetSlug = canRunMultiRefKernel
      ? "wilycol/clonecinema-flux-1-redux-multi-reference"
      : "wilycol/clonecinema-flux-image";
    const targetTitle = canRunMultiRefKernel
      ? "CloneCinema FLUX.1 Redux Multi-Reference"
      : "CloneCinema Flux image";

    // En escenas creativas generales con referencias, usar strength más creativo (0.76) para que respete
    // el encuadre y la acción de cada plano en lugar de clonar rígidamente el retrato de casting.
    const resolvedStrength = useStudioExact
      ? 0.22
      : typeof strength === "number"
        ? (requestedEngine === "creative_general" || (requestedEngine === "auto" && !useStudioExact) ? Math.max(strength, 0.76) : strength)
        : 0.76;

    const payload = {
      job_id: jobId,
      count: numCount,
      engine: requestedEngine === "flux_kontext" ? "flux_kontext" : "omnigen2",
      use_studio_exact: useStudioExact,
      prompt: enrichedPrompt,
      negative_prompt: resolvedNegative,
      aspect_ratio: aspectRatio || "16:9",
      character_image_b64: charRef,
      location_image_b64: locRef,
      prop_image_b64: propRef,
      strength: resolvedStrength,
      mode: typeof mode === "string" ? mode : "clone",
      hf_token: process.env.HF_TOKEN || process.env.HUGGINGFACE_TOKEN || undefined,
      seed: Math.floor(Math.random() * 100000),
    };

    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64");
    const baseScript = canRunMultiRefKernel
      ? fs.readFileSync(multiRefScriptPath, "utf-8")
      : FLUX_IMAGE_TEMPLATE;
    const scriptWithPayload = baseScript.replace("__PAYLOAD_B64__", payloadB64);

    const routedEngineLabel = canRunMultiRefKernel
      ? (requestedEngine === "flux_kontext" ? "flux_kontext_4bit" : "omnigen2_multiref")
      : (useStudioExact && locRef && hasSubjectRef ? "studio_ad_rmbg14" : "playground_v25");

    console.log(
      `[Director Router] Job ${jobId} -> ${targetSlug} (engine=${routedEngineLabel}, requested=${requestedEngine}, mode=${mode})`
    );
    const { versionNumber } = await pushKaggleScript({
      slug: targetSlug,
      title: targetTitle,
      text: scriptWithPayload,
      enableGpu: true,
    });
    console.log(`[Kaggle Submit] Versión ${versionNumber} en ejecución en GPU (${targetSlug}).`);

    const kernelRefWithVersion = versionNumber ? `${targetSlug}@${versionNumber}` : targetSlug;

    const { error: insertErr } = await supabase.from("ai_jobs").insert({
      id: jobId,
      kind: "image",
      status: "running",
      provider: "kaggle",
      kernel_ref: kernelRefWithVersion,
      prompt: enrichedPrompt,
    });

    if (insertErr) {
      console.error("[ai_jobs insert error]:", insertErr.message);
      throw new Error(`Error registrando trabajo en base de datos: ${insertErr.message}`);
    }

    return res.status(200).json({
      success: true,
      jobId,
      provider: "kaggle",
      engine: routedEngineLabel,
      kernelRef: kernelRefWithVersion,
      kernelVersion: versionNumber,
    });
  } catch (err: any) {
    console.error("[generate/image Kaggle Error]:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Error al enviar la tarea al cuaderno de Kaggle.",
      details: String(err),
    });
  }
}
