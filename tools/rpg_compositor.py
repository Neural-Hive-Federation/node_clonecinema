"""
CloneCinema — RPG Compositor (Pillow + FFmpeg).

Ensambla un episodio completo del modo RPG a partir de un manifiesto JSON:
  1. Normaliza y concatena los clips renderizados por escena (libx264 -crf 20).
  2. Dibuja el HUD RPG (estadísticas + aviso temporal) como overlay superior.
  3. Quema subtítulos limpios en el tercio inferior.
  4. En el clímax de decisión: congela el último fotograma, aplica viñeta,
     superpone las tarjetas A/B/C y anima la barra de cuenta regresiva.
  5. Mezcla audio 100% IA: voz 100%, SFX 45%, música con ducking (18% con voz,
     60% en acción y clímax). Si falta música, la sintetiza tools/rpg_ai_audio.py.

Uso:
  python tools/rpg_compositor.py --manifest scratch/rpg_manifest.json --output out.mp4
  python tools/rpg_compositor.py --dry-run
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parent))
import rpg_ai_audio  # noqa: E402  (herramienta hermana del mismo directorio)

try:
    import imageio_ffmpeg

    FFMPEG_EXE = imageio_ffmpeg.get_ffmpeg_exe()
except Exception:  # pragma: no cover
    FFMPEG_EXE = "ffmpeg"

ACCENT = (200, 250, 90)
INK = (12, 14, 16)
PANEL = (22, 24, 28)
MUTED = (168, 172, 180)
WHITE = (245, 246, 248)

VOICE_GAIN = 1.0
SFX_GAIN = 0.45
MUSIC_DUCKED = 0.18
MUSIC_ACTION = 0.60
CLIMAX_SECONDS = 12.0


# --------------------------------------------------------------------------
# Utilidades
# --------------------------------------------------------------------------


def run(cmd: list[str], label: str = "") -> None:
    result = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode != 0:
        tail = result.stderr.decode("utf-8", "ignore")[-1500:]
        raise RuntimeError(f"FFmpeg falló{(' en ' + label) if label else ''}: {tail}")


def load_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    """Carga una fuente en Windows y en Linux/Kaggle, con respaldo seguro."""
    weight = "Bold" if bold else "Regular"
    candidates = []
    if os.name == "nt":
        base = Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts"
        candidates += [base / ("arialbd.ttf" if bold else "arial.ttf"), base / "segoeuib.ttf", base / "segoeui.ttf"]
    else:
        # Rutas habituales en las imágenes de Kaggle (Ubuntu) y Debian.
        candidates += [
            Path(f"/usr/share/fonts/truetype/dejavu/DejaVuSans-{weight}.ttf"),
            Path(f"/usr/share/fonts/truetype/liberation/LiberationSans-{weight}.ttf"),
            Path(f"/usr/share/fonts/truetype/freefont/FreeSansBold.ttf") if bold else Path("/usr/share/fonts/truetype/freefont/FreeSans.ttf"),
            Path(f"/usr/share/fonts/opentype/noto/NotoSans-{weight}.ttf"),
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
        ]
        for root in ("/usr/share/fonts", "/kaggle/usr/share/fonts"):
            try:
                candidates += sorted(Path(root).rglob("*Sans*Bold.ttf" if bold else "*Sans*.ttf"))
            except Exception:
                pass
    candidates += [
        Path(__file__).resolve().parent / "assets" / ("Inter-Bold.ttf" if bold else "Inter-Regular.ttf"),
        Path(f"/usr/share/fonts/truetype/dejavu/DejaVuSans-{weight}.ttf"),
    ]
    seen = set()
    for path in candidates:
        try:
            key = str(path)
            if key in seen or not Path(key).exists():
                continue
            seen.add(key)
            return ImageFont.truetype(key, size)
        except Exception:
            continue
    for name in ("DejaVuSans-Bold.ttf" if bold else "DejaVuSans.ttf", "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except Exception:
            continue
    try:
        return ImageFont.load_default(size)
    except Exception:
        return ImageFont.load_default()


def text_width(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.FreeTypeFont) -> int:
    box = draw.textbbox((0, 0), text, font=font)
    return box[2] - box[0]


def wrap(text: str, font: ImageFont.FreeTypeFont, max_width: int, draw: ImageDraw.ImageDraw) -> list[str]:
    words = str(text).split()
    lines: list[str] = []
    current = ""
    for word in words:
        probe = f"{current} {word}".strip()
        if text_width(draw, probe, font) <= max_width:
            current = probe
        else:
            if current:
                lines.append(current)
            current = word
    if current:
        lines.append(current)
    return lines


def rounded(draw: ImageDraw.ImageDraw, box, radius: int, fill, outline=None, width: int = 2) -> None:
    draw.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=width)


def dims_for_ratio(ratio: str) -> tuple[int, int]:
    if ratio == "16:9":
        return 1920, 1080
    if ratio == "1:1":
        return 1080, 1080
    return 1080, 1920


def duration_of_audio(path: Path) -> float:
    try:
        import wave

        with wave.open(str(path), "rb") as fh:
            return fh.getnframes() / float(fh.getframerate())
    except Exception:
        return 0.0


# --------------------------------------------------------------------------
# Capa 1: HUD
# --------------------------------------------------------------------------


def apply_hud_notification(stats: list[dict], notification: dict | None) -> list[dict]:
    if not notification:
        return stats
    key = notification.get("statKey")
    delta = float(notification.get("delta") or 0)
    out = []
    for stat in stats:
        if stat.get("key") == key:
            nxt = dict(stat)
            value = float(stat.get("value") or 0) + delta
            max_value = stat.get("maxValue")
            if max_value:
                value = max(0.0, min(value, float(max_value)))
            nxt["value"] = int(value) if float(value).is_integer() else round(value, 1)
            out.append(nxt)
        else:
            out.append(dict(stat))
    return out or stats


def fit_text(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.FreeTypeFont, max_w: int) -> str:
    """Recorta con puntos suspensivos si el texto no entra en el ancho dado."""
    if text_width(draw, text, font) <= max_w:
        return text
    trimmed = text
    while trimmed and text_width(draw, trimmed + "…", font) > max_w:
        trimmed = trimmed[:-1]
    return (trimmed + "…") if trimmed else ""


def render_hud(stats: list[dict], out_png: Path, w: int, h: int, notification: dict | None = None) -> Path:
    canvas = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)
    pad = int(w * 0.035)
    font_label = load_font(int(h * 0.017), bold=True)
    font_value = load_font(int(h * 0.019), bold=True)
    font_icon = load_font(int(h * 0.021), bold=True)

    # Zona segura: la UI nativa de TikTok/Shorts/Reels tapa el borde superior.
    top_y = max(110, int(h * 0.062))

    y = top_y
    for stat in stats[:6]:
        icon = str(stat.get("icon") or "*")
        label = str(stat.get("label") or stat.get("key") or "")
        value = stat.get("value", 0)
        max_value = stat.get("maxValue")
        text = f"{value}/{max_value}" if max_value else str(value)

        chip_w = int(w * 0.38)
        chip_h = int(h * 0.044)
        x = pad
        right_pad = int(chip_h * 0.34)
        gap = int(w * 0.022)
        icon_x = x + int(chip_h * 0.32)
        label_x = x + int(chip_h * 1.05)
        value_x = x + chip_w - right_pad
        label_max = max(0, value_x - gap - label_x)

        rounded(draw, (x, y, x + chip_w, y + chip_h), int(chip_h * 0.42), (10, 12, 14, 165), (255, 255, 255, 40), 1)
        draw.text((icon_x, y + chip_h // 2), icon, font=font_icon, fill=ACCENT + (255,), anchor="lm")
        draw.text(
            (label_x, y + chip_h // 2),
            fit_text(draw, label.upper(), font_label, label_max),
            font=font_label,
            fill=(220, 224, 230, 235),
            anchor="lm",
        )
        # El valor va alineado a la derecha con separación fija respecto al nombre.
        draw.text((value_x, y + chip_h // 2), text, font=font_value, fill=WHITE + (255,), anchor="rm")

        if max_value:
            bar_y = y + chip_h + int(h * 0.006)
            bar_w = chip_w
            ratio = max(0.0, min(float(value) / float(max_value), 1.0))
            draw.rounded_rectangle((x, bar_y, x + bar_w, bar_y + int(h * 0.004)), radius=4, fill=(255, 255, 255, 40))
            if ratio > 0:
                draw.rounded_rectangle((x, bar_y, x + bar_w * ratio, bar_y + int(h * 0.004)), radius=4, fill=ACCENT + (230,))
            y = bar_y + int(h * 0.016)
        else:
            y += chip_h + int(h * 0.010)

    if notification and notification.get("label"):
        text = str(notification["label"])
        font_banner = load_font(int(h * 0.020), bold=True)
        bw = text_width(draw, text, font_banner) + int(w * 0.06)
        bh = int(h * 0.05)
        bx = (w - bw) // 2
        # Debajo del bloque de estadísticas, nunca encima de la última barra.
        by = max(int(h * 0.30), y + int(h * 0.018))
        rounded(draw, (bx, by, bx + bw, by + bh), int(bh * 0.34), (200, 250, 90, 225), None)
        draw.text((w // 2, by + bh // 2), text, font=font_banner, fill=(10, 12, 8, 255), anchor="mm")

    out_png.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_png)
    return out_png


# --------------------------------------------------------------------------
# Capa 3: subtítulos
# --------------------------------------------------------------------------


def render_subtitle(text: str, out_png: Path, w: int, h: int) -> Path:
    canvas = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    if not text.strip():
        canvas.save(out_png)
        return out_png

    draw = ImageDraw.Draw(canvas)
    font = load_font(int(h * 0.026), bold=True)
    max_width = int(w * 0.82)
    lines = wrap(text.strip(), font, max_width, draw)[:3]
    line_h = int(h * 0.036)
    # Respiro vertical: 14 px extra arriba y abajo del bloque de texto.
    extra_pad_y = max(14, int(h * 0.007))
    block_h = line_h * len(lines) + extra_pad_y * 2
    bottom = int(h * 0.86)
    top = bottom - block_h
    mid = w // 2

    max_line_w = max(text_width(draw, line, font) for line in lines) if lines else 0
    pad_x = int(w * 0.03)
    rounded(
        draw,
        (mid - max_line_w // 2 - pad_x, top, mid + max_line_w // 2 + pad_x, bottom),
        int(h * 0.012),
        (0, 0, 0, 135),
        None,
    )

    y = top + extra_pad_y
    for line in lines:
        draw.text((mid, y), line, font=font, fill=(255, 255, 255, 255), anchor="ma", stroke_width=3, stroke_fill=(0, 0, 0, 235))
        y += line_h

    canvas.save(out_png)
    return out_png


# --------------------------------------------------------------------------
# Capa 4: viñeta + tarjetas A/B/C del clímax
# --------------------------------------------------------------------------


def render_climax_overlay(
    choices: list[dict],
    stats: list[dict],
    out_png: Path,
    w: int,
    h: int,
    episode_title: str = "",
    countdown_seconds: float = CLIMAX_SECONDS,
) -> Path:
    canvas = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)

    # Viñeta en la mitad inferior: degradado oscuro progresivo.
    vignette = Image.new("L", (w, h // 2), 0)
    vdraw = ImageDraw.Draw(vignette)
    for i in range(h // 2):
        vdraw.line([(0, i), (w, i)], fill=int(235 * (i / (h / 2)) ** 0.85))
    shade = Image.new("RGBA", (w, h // 2), (4, 5, 7, 255))
    shade.putalpha(vignette)
    canvas.paste(shade, (0, h // 2), shade)

    font_title = load_font(int(h * 0.019), bold=True)
    font_card = load_font(int(h * 0.021), bold=True)
    font_desc = load_font(int(h * 0.0155))
    font_letter = load_font(int(h * 0.024), bold=True)
    font_tag = load_font(int(h * 0.0135), bold=True)

    if episode_title:
        draw.text((w // 2, int(h * 0.505)), episode_title.upper(), font=font_title, fill=ACCENT + (255,), anchor="ma")

    stat_map = {s.get("key"): s.get("value") for s in stats}
    card_h = int(h * 0.076)
    gap = int(h * 0.012)
    card_w = int(w * 0.9)
    x0 = (w - card_w) // 2
    y = int(h * 0.545)

    for choice in choices[:3]:
        letter = str(choice.get("letter") or "?")
        requirement = choice.get("requirement") or {}
        unlocked = bool(requirement.get("unlocked", True))
        border = ACCENT + (255,) if unlocked else (110, 110, 118, 255)
        bg = (18, 20, 22, 225) if unlocked else (16, 16, 18, 200)

        rounded(draw, (x0, y, x0 + card_w, y + card_h), int(card_h * 0.22), bg, border, 3)

        circle_r = int(card_h * 0.30)
        cx = x0 + int(card_h * 0.46)
        cy = y + card_h // 2
        draw.ellipse((cx - circle_r, cy - circle_r, cx + circle_r, cy + circle_r), fill=ACCENT + (255,) if unlocked else (70, 72, 78, 255))
        draw.text((cx, cy), letter, font=font_letter, fill=(8, 10, 6, 255) if unlocked else (220, 220, 224, 255), anchor="mm")

        text_x = cx + circle_r + int(card_h * 0.28)
        inner_w = x0 + card_w - text_x - int(w * 0.03)
        draw.text((text_x, y + int(card_h * 0.16)), str(choice.get("title") or "")[:48], font=font_card, fill=WHITE + (255,), anchor="la")
        desc_lines = wrap(str(choice.get("shortDescription") or ""), font_desc, inner_w, draw)[:2]
        dy = y + int(card_h * 0.50)
        for line in desc_lines:
            draw.text((text_x, dy), line, font=font_desc, fill=(196, 200, 208, 235), anchor="la")
            dy += int(h * 0.020)

        stat_key = requirement.get("statKey")
        if stat_key:
            value = stat_map.get(stat_key)
            tag = f"{stat_key} {value if value is not None else '?'} >= {requirement.get('minValue', 0)}"
            tag_text = ("LISTO · " if unlocked else "BLOQUEADO · ") + tag
            tw = text_width(draw, tag_text, font_tag) + int(w * 0.03)
            tx = x0 + card_w - tw - int(w * 0.012)
            ty = y + card_h - int(h * 0.030)
            rounded(draw, (tx, ty, tx + tw, ty + int(h * 0.024)), int(h * 0.008), (0, 0, 0, 120), border, 1)
            draw.text((tx + tw // 2, ty + int(h * 0.012)), tag_text, font=font_tag, fill=border, anchor="mm")

        y += card_h + gap

    # Riel de la barra de cuenta regresiva (el relleno lo anima FFmpeg).
    rail_y = int(h * 0.935)
    rail_h = int(h * 0.008)
    rounded(draw, (x0, rail_y, x0 + card_w, rail_y + rail_h), rail_h // 2, (255, 255, 255, 55), None)
    draw.text((w // 2, rail_y - int(h * 0.014)), f"ELIGE EN {int(countdown_seconds)}s", font=font_tag, fill=(220, 224, 230, 230), anchor="mb")

    out_png.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_png)
    return out_png


# --------------------------------------------------------------------------
# Clips: normalización, audio y ensamblaje
# --------------------------------------------------------------------------


def normalize_clip(src: Path, dst: Path, w: int, h: int, duration: float, fps: int = 30, last_frame_only: bool = False) -> Path:
    dst.parent.mkdir(parents=True, exist_ok=True)
    vf = f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},fps={fps},format=yuv420p"

    if last_frame_only:
        run([FFMPEG_EXE, "-y", "-sseof", "-0.6", "-i", str(src), "-frames:v", "1", str(dst.with_suffix(".png"))], "último fotograma")
        run(
            [
                FFMPEG_EXE, "-y", "-loop", "1", "-i", str(dst.with_suffix(".png")),
                "-t", f"{duration:.3f}", "-vf", vf,
                "-c:v", "libx264", "-crf", "20", "-preset", "veryfast", "-pix_fmt", "yuv420p", str(dst),
            ],
            "congelado del clímax",
        )
        return dst

    run(
        [
            FFMPEG_EXE, "-y", "-i", str(src), "-t", f"{duration:.3f}", "-vf", vf,
            "-c:v", "libx264", "-crf", "20", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-an", str(dst),
        ],
        "normalización de escena",
    )
    return dst


def ensure_music(scene: dict, tmp_dir: Path, index: int) -> Path | None:
    explicit = scene.get("musicPath")
    if explicit and Path(explicit).exists():
        return Path(explicit)
    if explicit and not Path(explicit).exists():
        explicit = None

    audio = scene.get("audio") or {}
    mood = audio.get("musicMood") or scene.get("musicMood") or "neutro"
    prompt = audio.get("aiMusicPrompt") or scene.get("aiMusicPrompt") or ""
    duration = float(scene.get("durationSec") or 0) or 12.0
    try:
        signal = rpg_ai_audio.synth_music(duration + 0.5, mood, prompt, seed=index + 1)
        out = tmp_dir / f"scene{index}_music.wav"
        rpg_ai_audio.write_wav(out, signal)
        return out
    except Exception as exc:
        print(f"[compositor] Música procedural no disponible: {exc}")
        return None


def ensure_sfx(scene: dict, tmp_dir: Path, index: int) -> Path | None:
    explicit = scene.get("sfxPath")
    if explicit and Path(explicit).exists():
        return Path(explicit)
    tags = (scene.get("audio") or {}).get("sfxTags") or scene.get("sfxTags") or []
    if not tags:
        return None
    duration = min(6.0, float(scene.get("durationSec") or 3) or 3.0)
    try:
        signal = rpg_ai_audio.synth_sfx([str(t) for t in tags], duration, seed=index + 3)
        out = tmp_dir / f"scene{index}_sfx.wav"
        rpg_ai_audio.write_wav(out, signal)
        return out
    except Exception as exc:
        print(f"[compositor] SFX no disponibles: {exc}")
        return None


def mix_audio(scene: dict, tmp_dir: Path, index: int, music_gain: float, duration: float) -> Path:
    voice = scene.get("voicePath")
    voice_path = Path(voice) if voice and Path(voice).exists() else None
    sfx_path = ensure_sfx(scene, tmp_dir, index)
    music_path = ensure_music(scene, tmp_dir, index)

    inputs: list[str] = []
    filters: list[str] = []
    labels: list[str] = []
    cursor = 0  # índice del próximo input de FFmpeg

    def add_input(path_like: Path) -> None:
        nonlocal cursor
        inputs.extend(["-i", str(path_like)])
        cursor += 1

    if voice_path:
        idx = cursor
        add_input(voice_path)
        filters.append(f"[{idx}:a]volume={VOICE_GAIN},aresample=44100[voice]")
        labels.append("[voice]")
    if sfx_path:
        idx = cursor
        add_input(sfx_path)
        filters.append(f"[{idx}:a]volume={SFX_GAIN},aresample=44100[sfx]")
        labels.append("[sfx]")
    if music_path:
        idx = cursor
        add_input(music_path)
        filters.append(f"[{idx}:a]volume={music_gain},aresample=44100[music]")
        labels.append("[music]")

    if not labels:
        inputs.extend(["-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100"])
        cursor += 1
        filters.append("[0:a]anull[silence]")
        labels = ["[silence]"]

    if len(labels) == 1:
        filters.append(f"{labels[0]}atrim=0:{duration:.3f},asetpts=N/SR/TB[aout]")
    else:
        filters.append(
            f"{''.join(labels)}amix=inputs={len(labels)}:duration=longest:normalize=0,atrim=0:{duration:.3f}[aout]"
        )

    out = tmp_dir / f"scene{index}_mix.wav"
    cmd = [FFMPEG_EXE, "-y", *inputs, "-filter_complex", ";".join(filters), "-map", "[aout]", "-ac", "2", "-ar", "44100", str(out)]
    run(cmd, f"mezcla de audio escena {index}")
    return out


def compose_scene(
    scene: dict,
    index: int,
    stats: list[dict],
    choices: list[dict],
    tmp_dir: Path,
    w: int,
    h: int,
    fps: int,
    episode_title: str,
    is_climax: bool,
) -> Path:
    duration = float(scene.get("durationSec") or 12.0)
    src = Path(scene["videoPath"]) if scene.get("videoPath") else None
    if not src or not src.exists():
        raise FileNotFoundError(f"Escena {index}: falta videoPath válido ({scene.get('videoPath')}).")

    clip = normalize_clip(src, tmp_dir / f"scene{index}_norm.mp4", w, h, duration, fps, last_frame_only=is_climax)

    hud_after = apply_hud_notification(stats, scene.get("hudNotification"))
    hud_png = render_hud(hud_after, tmp_dir / f"scene{index}_hud.png", w, h, scene.get("hudNotification"))
    subtitle_png = render_subtitle(scene.get("spokenText") or "", tmp_dir / f"scene{index}_sub.png", w, h)

    has_voice = bool(scene.get("voicePath") and Path(scene["voicePath"]).exists())

    # Ducking: la música baja al 18% cuando hay voz y sube al 60% en acción.
    act = scene.get("act")
    music_gain = MUSIC_ACTION if (act in ("confrontation", "decision_climax") and not has_voice) else (
        MUSIC_DUCKED if has_voice else MUSIC_ACTION * 0.8
    )
    audio_mix = mix_audio(scene, tmp_dir, index, music_gain, duration)

    inputs = ["-i", str(clip), "-i", str(hud_png), "-i", str(subtitle_png), "-i", str(audio_mix)]
    filters = ["[0:v][1:v]overlay=0:0[v1]", "[v1][2:v]overlay=0:0[v2]"]
    map_video = "[v2]"

    if is_climax:
        cards_png = render_climax_overlay(
            choices, hud_after, tmp_dir / f"scene{index}_cards.png", w, h,
            episode_title=episode_title, countdown_seconds=duration,
        )
        inputs += ["-i", str(cards_png)]
        filters.append("[v2][4:v]overlay=0:0[vc]")
        bar_x = int(w * 0.05)
        bar_w = int(w * 0.9)
        bar_y = int(h * 0.935)
        bar_h = max(4, int(h * 0.008))
        filters.append(
            f"[vc]drawbox=x={bar_x}:y={bar_y}:w='{bar_w}*max(0,min(1,t/{max(duration, 0.1):.3f}))':h={bar_h}:color=0xC8FA5A@0.95:t=fill[vfinal]"
        )
        map_video = "[vfinal]"

    out = tmp_dir / f"scene{index}_final.mp4"
    cmd = [
        FFMPEG_EXE, "-y", *inputs,
        "-filter_complex", ";".join(filters),
        "-map", map_video, "-map", "3:a",
        "-t", f"{duration:.3f}",
        "-c:v", "libx264", "-crf", "20", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-r", str(fps),
        "-c:a", "aac", "-b:a", "192k", "-ar", "44100", "-ac", "2",
        str(out),
    ]
    run(cmd, f"composición escena {index}")
    return out


def concatenate(segments: list[Path], output: Path) -> Path:
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8") as fh:
        for seg in segments:
            fh.write(f"file '{seg.resolve().as_posix()}'\n")
        list_path = fh.name
    try:
        run(
            [
                FFMPEG_EXE, "-y", "-f", "concat", "-safe", "0", "-i", list_path,
                "-c:v", "libx264", "-crf", "20", "-preset", "veryfast", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "192k", str(output),
            ],
            "concatenación maestra",
        )
    finally:
        if os.path.exists(list_path):
            os.remove(list_path)
    return output


# --------------------------------------------------------------------------
# Entrada principal
# --------------------------------------------------------------------------


def build_episode(manifest: dict, output: Path) -> Path:
    ratio = str(manifest.get("aspectRatio") or "9:16")
    if ratio not in ("9:16", "16:9", "1:1"):
        ratio = "9:16"
    w, h = dims_for_ratio(ratio)
    fps = int(manifest.get("fps") or 30)

    campaign = manifest.get("campaignState") or {}
    stats = manifest.get("hudStats") or campaign.get("hudStats") or []
    choices = manifest.get("choices") or []
    episode_title = manifest.get("episodeTitle") or ""

    scenes = sorted(manifest.get("scenes") or [], key=lambda s: int(s.get("sceneNum") or 0))
    if not scenes:
        raise ValueError("El manifiesto no tiene escenas.")

    climax_index = next(
        (i for i, s in enumerate(scenes) if s.get("act") == "decision_climax"),
        len(scenes) - 1,
    )

    segments: list[Path] = []
    with tempfile.TemporaryDirectory(prefix="rpg-compose-") as tmp:
        tmp_dir = Path(tmp)
        for index, scene in enumerate(scenes):
            segments.append(
                compose_scene(
                    scene, index, stats, choices, tmp_dir, w, h, fps, episode_title,
                    is_climax=index == climax_index,
                )
            )
        concatenate(segments, output)

    print(f"[compositor] Episodio ensamblado: {output}")
    return output


def dry_run(scratch: Path) -> int:
    """Genera HUD, tarjetas A/B/C y un mini episodio sintético de prueba."""
    scratch.mkdir(parents=True, exist_ok=True)
    w, h = dims_for_ratio("9:16")

    stats = [
        {"key": "acero", "label": "Acero", "icon": "A", "value": 5, "maxValue": 10},
        {"key": "astucia", "label": "Astucia", "icon": "S", "value": 4, "maxValue": 10},
        {"key": "salud", "label": "Salud", "icon": "V", "value": 85, "maxValue": 100},
        {"key": "oro", "label": "Oro", "icon": "G", "value": 12, "maxValue": 999},
    ]
    choices = [
        {"letter": "A", "title": "Guardar el sello", "shortDescription": "Te quedas con el secreto.", "requirement": {"minValue": 0, "unlocked": True}},
        {"letter": "B", "title": "Devolver el sello", "shortDescription": "Compras tiempo, no confianza.", "requirement": {"statKey": "astucia", "minValue": 3, "unlocked": True}},
        {"letter": "C", "title": "Usar el sello ahora", "shortDescription": "Rompes la alianza.", "requirement": {"statKey": "oro", "minValue": 20, "unlocked": False}},
    ]

    hud_png = render_hud(stats, scratch / "hud_scene1.png", w, h, {"statKey": "astucia", "delta": 1, "label": "Astucia +1"})
    cards_png = render_climax_overlay(choices, stats, scratch / "choices_cards.png", w, h, "Episodio 1: El sello negro")
    sub_png = render_subtitle("— Elige bien, Kael. — La puerta que abres hoy la cruzas toda la temporada.", scratch / "subtitle_scene.png", w, h)

    # Clips sintéticos: color + tono, uno por acto.
    scene_specs = [
        (1, "hook", "0x1b2430", 3.0),
        (2, "confrontation", "0x2a1f24", 3.0),
        (3, "decision_climax", "0x101418", 4.0),
    ]
    scenes = []
    for num, act, color, dur in scene_specs:
        clip = scratch / f"demo_scene{num}.mp4"
        run(
            [
                FFMPEG_EXE, "-y", "-f", "lavfi", "-i", f"color=c={color}:s=540x960:d={dur}:r=30",
                "-f", "lavfi", "-i", f"sine=frequency={180 + num * 40}:duration={dur}",
                "-vf", "noise=alls=12:allf=t", "-c:v", "libx264", "-crf", "23", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-shortest", str(clip),
            ],
            f"clip sintético {num}",
        )
        scenes.append(
            {
                "sceneNum": num,
                "act": act,
                "durationSec": dur,
                "videoPath": str(clip),
                "spokenText": "El sello ya estaba roto antes de que él lo tocara." if num == 1 else "",
                "audio": {
                    "musicMood": "climax_decision" if act == "decision_climax" else "misterio_taberna",
                    "aiMusicPrompt": "Original dark fantasy score, low cello drone, sparse harp, no vocals.",
                    "sfxTags": ["madera", "latido"] if num == 1 else ["espada"],
                },
                "hudNotification": {"statKey": "astucia", "delta": 1, "label": "Astucia +1"} if num == 2 else None,
            }
        )

    manifest = {
        "aspectRatio": "9:16",
        "fps": 30,
        "episodeTitle": "Episodio 1: El sello negro",
        "campaignState": {"hudStats": stats},
        "choices": choices,
        "scenes": scenes,
    }
    manifest_path = scratch / "rpg_manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), "utf-8")

    output = scratch / "rpg_dryrun.mp4"
    build_episode(manifest, output)

    size_mb = output.stat().st_size / (1024 * 1024)
    print("")
    print("[dry-run] OK")
    print(f"  HUD ......: {hud_png}")
    print(f"  Tarjetas .: {cards_png}")
    print(f"  Subtítulo : {sub_png}")
    print(f"  Manifiesto: {manifest_path}")
    print(f"  Video ....: {output} ({size_mb:.2f} MB)")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Compositor FFmpeg del modo RPG.")
    parser.add_argument("--manifest")
    parser.add_argument("--output")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--scratch", default="scratch")
    args = parser.parse_args(argv)

    if args.dry_run:
        return dry_run(Path(args.scratch))

    if not args.manifest or not args.output:
        parser.error("Se requieren --manifest y --output (o --dry-run).")

    manifest_path = Path(args.manifest)
    manifest = json.loads(manifest_path.read_text("utf-8"))

    # Las rutas relativas del manifiesto se resuelven contra su propio directorio.
    base = manifest_path.resolve().parent
    for scene in manifest.get("scenes") or []:
        for key in ("videoPath", "voicePath", "musicPath", "sfxPath"):
            value = scene.get(key)
            if value and not Path(value).is_absolute():
                scene[key] = str((base / value).resolve())

    build_episode(manifest, Path(args.output))
    return 0


if __name__ == "__main__":
    sys.exit(main())
