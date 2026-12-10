"""
CloneCinema — RPG AI Audio Engine (100% original, sin copyright).

Genera música ambiental y efectos de sonido por síntesis procedural con NumPy.
No descarga ni reutiliza pistas comerciales: cada muestra se calcula desde cero.

Regla de Oro: cualquier descripción que llegue por `--prompt` o `--tags` se usa
solo como parámetros de síntesis (instrumentos, tempo, textura, ambiente).

Uso:
  python tools/rpg_ai_audio.py --mode music --mood climax_decision \
      --prompt "low cello drone, soft reversed swell" --duration 12 \
      --output scratch/scene4_music.wav

  python tools/rpg_ai_audio.py --mode sfx --tags '["lluvia","espada"]' \
      --duration 4 --output scratch/sfx.wav
"""

from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys
import wave
from pathlib import Path

import numpy as np

SR = 44100

try:  # FFmpeg viene con imageio-ffmpeg; si no existe, se usa el del sistema.
    import imageio_ffmpeg

    FFMPEG_EXE = imageio_ffmpeg.get_ffmpeg_exe()
except Exception:  # pragma: no cover
    FFMPEG_EXE = "ffmpeg"


# --------------------------------------------------------------------------
# Utilidades de señal
# --------------------------------------------------------------------------


def t_axis(duration: float, sr: int = SR) -> np.ndarray:
    return np.arange(int(duration * sr), dtype=np.float64) / sr


def fade(signal: np.ndarray, ms_in: float = 30.0, ms_out: float = 300.0, sr: int = SR) -> np.ndarray:
    n_in = min(len(signal), max(1, int(sr * ms_in / 1000)))
    n_out = min(len(signal), max(1, int(sr * ms_out / 1000)))
    out = signal.copy()
    out[:n_in] *= np.linspace(0.0, 1.0, n_in)
    out[-n_out:] *= np.linspace(1.0, 0.0, n_out)
    return out


def lowpass(x: np.ndarray, cutoff_hz: float, sr: int = SR, order: int = 2) -> np.ndarray:
    """Filtro IIR de un polo repetido. Sin SciPy: solo NumPy."""
    alpha = 1.0 - math.exp(-2.0 * math.pi * cutoff_hz / sr)
    y = x
    for _ in range(max(1, order)):
        out = np.empty_like(y)
        acc = 0.0
        # Filtro de primer orden aplicado por bloques vectorizados.
        for i in range(len(y)):
            acc += alpha * (y[i] - acc)
            out[i] = acc
        y = out
    return y


def highpass(x: np.ndarray, cutoff_hz: float, sr: int = SR) -> np.ndarray:
    return x - lowpass(x, cutoff_hz, sr, 1)


def fast_lowpass(x: np.ndarray, cutoff_hz: float, sr: int = SR) -> np.ndarray:
    """Filtro rápido por convolución FFT (ideal, sin fase). Solo NumPy."""
    n = len(x)
    if n == 0:
        return x
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    spectrum = np.fft.rfft(x)
    roll = np.clip(1.0 - freqs / max(cutoff_hz, 1.0), 0.0, 1.0)
    return np.fft.irfft(spectrum * roll, n=n)


def soft_clip(x: np.ndarray, drive: float = 1.2) -> np.ndarray:
    peak = float(np.max(np.abs(x))) or 1.0
    return np.tanh((x / peak) * drive) / math.tanh(drive)


def reverb(x: np.ndarray, decay: float = 0.35, wet: float = 0.25, sr: int = SR) -> np.ndarray:
    """Reverb de convolución con una cola de ruido decreciente (IR sintética)."""
    ir_len = max(1, int(sr * decay))
    rng = np.random.default_rng(7)
    ir = rng.standard_normal(ir_len) * np.exp(-np.linspace(0, 6, ir_len))
    ir[: int(sr * 0.01)] *= np.linspace(0, 1, int(sr * 0.01))
    ir /= np.max(np.abs(ir)) or 1.0

    n = len(x) + ir_len - 1
    size = 1 << (n - 1).bit_length()
    wet_signal = np.fft.irfft(np.fft.rfft(x, size) * np.fft.rfft(ir, size), size)[: len(x)]
    wet_signal /= np.max(np.abs(wet_signal)) or 1.0
    return (1.0 - wet) * x + wet * wet_signal


def drone(freq: float, duration: float, gain: float = 0.5, detune: float = 0.6, sr: int = SR) -> np.ndarray:
    t = t_axis(duration, sr)
    sig = np.zeros_like(t)
    for harmonic, weight in ((1, 1.0), (2, 0.42), (3, 0.18), (5, 0.08)):
        sig += weight * np.sin(2 * math.pi * freq * harmonic * t)
        sig += weight * 0.5 * np.sin(2 * math.pi * (freq * harmonic + detune) * t)
    swell = 0.55 + 0.45 * np.sin(2 * math.pi * 0.06 * t - math.pi / 2)
    return sig * swell * gain / 2.2


def pad_chord(freqs: list[float], duration: float, gain: float = 0.35, sr: int = SR) -> np.ndarray:
    t = t_axis(duration, sr)
    sig = np.zeros_like(t)
    for f in freqs:
        for det in (-0.7, 0.0, 0.7):
            sig += np.sin(2 * math.pi * (f + det) * t) * (1.0 + 0.25 * np.sin(2 * math.pi * 0.13 * t))
    envelope = np.exp(-2.4 * t / max(duration, 0.01)) * (1.0 - np.exp(-6.0 * t))
    return sig * envelope * gain / max(len(freqs) * 3, 1)


def kick(duration: float = 0.35, gain: float = 0.9, sr: int = SR) -> np.ndarray:
    t = t_axis(duration, sr)
    freq = 130.0 * np.exp(-18.0 * t) + 42.0
    body = np.sin(2 * math.pi * np.cumsum(freq) / sr)
    return body * np.exp(-9.0 * t) * gain


def metallic_hit(duration: float = 0.9, gain: float = 0.8, sr: int = SR, seed: int = 3) -> np.ndarray:
    t = t_axis(duration, sr)
    rng = np.random.default_rng(seed)
    partials = [520, 810, 1240, 1770, 2530, 3340]
    sig = np.zeros_like(t)
    for i, p in enumerate(partials):
        sig += (1.0 / (i + 1)) * np.sin(2 * math.pi * (p + rng.uniform(-30, 30)) * t) * np.exp(-(6.0 + i * 2.4) * t)
    transient = rng.standard_normal(len(t)) * np.exp(-70.0 * t)
    return (sig * 0.7 + transient * 0.5) * gain


def wood_creak(duration: float = 1.6, gain: float = 0.6, sr: int = SR, seed: int = 11) -> np.ndarray:
    t = t_axis(duration, sr)
    rng = np.random.default_rng(seed)
    rate = 34.0 + 16.0 * np.sin(2 * math.pi * 0.8 * t)
    saw = 2.0 * ((np.cumsum(rate) / sr) % 1.0) - 1.0
    grit = fast_lowpass(rng.standard_normal(len(t)), 1800.0, sr) * 0.4
    return (saw * 0.55 + grit) * np.exp(-1.1 * t) * gain


def rain_texture(duration: float, gain: float = 0.55, sr: int = SR, seed: int = 21) -> np.ndarray:
    rng = np.random.default_rng(seed)
    noise = rng.standard_normal(int(duration * sr))
    body = fast_lowpass(noise, 5200.0, sr) - fast_lowpass(noise, 900.0, sr)
    drops = np.zeros_like(body)
    step = int(sr * 0.09)
    for start in range(0, len(body) - step, step):
        drops[start : start + int(sr * 0.02)] += rng.uniform(-0.25, 0.25)
    return (body * 0.6 + drops) * gain


def heartbeat(duration: float, gain: float = 0.8, bpm: float = 74.0, sr: int = SR) -> np.ndarray:
    out = np.zeros(int(duration * sr))
    beat = 60.0 / bpm
    t = 0.0
    while t < duration - 0.4:
        for offset, amp in ((0.0, 1.0), (0.22, 0.62)):
            thump = t_axis(0.3, sr)
            freq = 62.0 * np.exp(-14.0 * thump) + 34.0
            sample = np.sin(2 * math.pi * np.cumsum(freq) / sr) * np.exp(-11.0 * thump) * amp
            start = int((t + offset) * sr)
            end = min(len(out), start + len(sample))
            if start < len(out):
                out[start:end] += sample[: end - start]
        t += beat
    return out * gain


# --------------------------------------------------------------------------
# Música procedural por ambiente
# --------------------------------------------------------------------------


MOODS: dict[str, dict] = {
    "misterio_taberna": {"root": 55.0, "chord": [1.0, 1.19, 1.5], "bpm": 62, "texture": 0.35, "kick": False},
    "tension_combate": {"root": 45.0, "chord": [1.0, 1.122, 1.335, 1.498], "bpm": 104, "texture": 0.22, "kick": True},
    "seduccion_nocturna": {"root": 49.0, "chord": [1.0, 1.189, 1.498], "bpm": 68, "texture": 0.18, "kick": False},
    "climax_decision": {"root": 41.0, "chord": [1.0, 1.2, 1.335], "bpm": 58, "texture": 0.12, "kick": False},
    "tension": {"root": 48.0, "chord": [1.0, 1.122, 1.414], "bpm": 88, "texture": 0.25, "kick": True},
    "accion": {"root": 43.0, "chord": [1.0, 1.189, 1.335], "bpm": 112, "texture": 0.2, "kick": True},
    "romance": {"root": 52.0, "chord": [1.0, 1.26, 1.498], "bpm": 64, "texture": 0.15, "kick": False},
    "misterio": {"root": 55.0, "chord": [1.0, 1.19, 1.587], "bpm": 60, "texture": 0.3, "kick": False},
    "neutro": {"root": 50.0, "chord": [1.0, 1.189, 1.498], "bpm": 72, "texture": 0.2, "kick": False},
}

MOOD_KEYWORDS = [
    ("combate", "tension_combate"),
    ("batalla", "tension_combate"),
    ("accion", "accion"),
    ("seduccion", "seduccion_nocturna"),
    ("romance", "romance"),
    ("intim", "seduccion_nocturna"),
    ("climax", "climax_decision"),
    ("decision", "climax_decision"),
    ("taberna", "misterio_taberna"),
    ("misterio", "misterio"),
    ("tension", "tension"),
]


def resolve_mood(mood: str, prompt: str) -> tuple[str, dict]:
    key = (mood or "").strip().lower().replace(" ", "_").replace("-", "_")
    if key in MOODS:
        return key, MOODS[key]
    haystack = f"{key} {prompt}".lower()
    for needle, target in MOOD_KEYWORDS:
        if needle in haystack:
            return target, MOODS[target]
    return "neutro", MOODS["neutro"]


def synth_music(duration: float, mood: str, prompt: str, seed: int = 0) -> np.ndarray:
    name, spec = resolve_mood(mood, prompt)
    rng = np.random.default_rng(seed or 13)
    n = int(duration * SR)
    mix = np.zeros(n)

    root = float(spec["root"]) * (2 ** (rng.integers(-1, 2) / 12))
    freqs = [root * ratio for ratio in spec["chord"]]

    # Capa 1: drone grave continuo (siempre presente).
    mix += drone(root / 2, duration, gain=0.5, detune=0.9)[:n]

    # Capa 2: acordes atmosféricos que respiran cada 4 compases.
    chord_len = min(duration, 60.0 / spec["bpm"] * 4)
    pos = 0.0
    while pos < duration:
        seg = pad_chord([f * 2 for f in freqs], min(chord_len, duration - pos), gain=0.3)
        start = int(pos * SR)
        end = min(n, start + len(seg))
        mix[start:end] += seg[: end - start]
        pos += chord_len * 0.85

    # Capa 3: textura de aire filtrada.
    air = rng.standard_normal(n)
    air = fast_lowpass(air, 2200.0, SR) - fast_lowpass(air, 400.0, SR)
    air /= np.max(np.abs(air)) or 1.0
    mix += air * spec["texture"] * 0.5

    # Capa 4: pulso rítmico (solo en ambientes de acción/combate).
    if spec["kick"]:
        beat = 60.0 / spec["bpm"]
        pos = 0.0
        while pos < duration - 0.2:
            hit = kick(0.32, 0.55)
            start = int(pos * SR)
            end = min(n, start + len(hit))
            mix[start:end] += hit[: end - start]
            pos += beat

    mix = reverb(mix, decay=0.9, wet=0.32)
    mix = fade(soft_clip(mix, 1.1), 120.0, 600.0)
    return mix * 0.9


# --------------------------------------------------------------------------
# Efectos de sonido (etiquetas en español o inglés)
# --------------------------------------------------------------------------


SFX_RECIPES = [
    (("lluvia", "rain", "tormenta", "storm"), "rain"),
    (("espada", "metal", "acero", "impacto", "blade", "sword", "clang"), "metal"),
    (("latido", "heart", "tension", "pulso"), "heart"),
    (("madera", "crujido", "puerta", "wood", "creak", "door", "paso", "step"), "wood"),
    (("viento", "wind", "ambiente", "aire", "night"), "wind"),
    (("lacre", "sello", "wax", "seal", "cristal", "glass"), "glass"),
]


def synth_sfx(tags: list[str], duration: float, seed: int = 0) -> np.ndarray:
    n = int(duration * SR)
    mix = np.zeros(n)
    tags_text = " ".join(tags).lower()
    recipes = [kind for needles, kind in SFX_RECIPES if any(x in tags_text for x in needles)]
    if not recipes:
        recipes = ["wind", "wood"]

    for idx, kind in enumerate(dict.fromkeys(recipes)):
        if kind == "rain":
            layer = rain_texture(duration, 0.6, seed=seed + idx)
        elif kind == "metal":
            layer = np.zeros(n)
            hits = 1 if duration < 2.5 else max(2, int(duration / 1.6))
            for h in range(hits):
                hit = metallic_hit(0.9, 0.75, seed=seed + idx + h)
                start = int((h * duration / hits + 0.1) * SR)
                end = min(n, start + len(hit))
                if start < n:
                    layer[start:end] += hit[: end - start]
        elif kind == "heart":
            layer = heartbeat(duration, 0.75, bpm=72 + (seed % 9), sr=SR)
        elif kind == "wood":
            layer = np.zeros(n)
            creak = wood_creak(min(1.6, duration), 0.6, seed=seed + idx)
            layer[: len(creak)] += creak[:n]
            if duration > 2.4:
                start = int(duration * 0.55 * SR)
                end = min(n, start + len(creak))
                layer[start:end] += creak[: end - start] * 0.7
        elif kind == "glass":
            layer = metallic_hit(min(duration, 1.2), 0.5, seed=seed + idx + 5)
            layer = np.pad(layer, (0, max(0, n - len(layer))))[:n]
        else:  # wind
            rng = np.random.default_rng(seed + idx + 99)
            noise = rng.standard_normal(n)
            base = fast_lowpass(noise, 900.0, SR)
            lfo = 0.55 + 0.45 * np.sin(2 * math.pi * 0.09 * t_axis(duration, SR))
            layer = base * lfo
            layer = layer / (np.max(np.abs(layer)) or 1.0)

        layer = np.pad(layer, (0, max(0, n - len(layer))))[:n]
        mix += layer / len(recipes)

    mix = reverb(mix, decay=0.5, wet=0.2)
    mix = fade(soft_clip(mix, 1.0), 10.0, 180.0)
    return mix * 0.85


# --------------------------------------------------------------------------
# E/S y API externa opcional
# --------------------------------------------------------------------------


def write_wav(path: Path, signal: np.ndarray) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    stereo = np.stack([signal, signal * 0.98], axis=1)
    pcm = np.clip(stereo, -1.0, 1.0)
    pcm = (pcm * 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as fh:
        fh.setnchannels(2)
        fh.setsampwidth(2)
        fh.setframerate(SR)
        fh.writeframes(pcm.tobytes())
    return path


def to_mp3(wav_path: Path, mp3_path: Path) -> Path:
    subprocess.run(
        [FFMPEG_EXE, "-y", "-i", str(wav_path), "-b:a", "192k", str(mp3_path)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=True,
    )
    return mp3_path


def try_remote_ai(url: str, payload: dict) -> Path | None:
    """Si AI_MUSIC_API_URL está definida, se intenta primero (música 100% IA)."""
    import urllib.request

    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as res:
            raw = res.read()
            ctype = res.headers.get("content-type", "")
        out = Path(payload["output"])
        out.parent.mkdir(parents=True, exist_ok=True)
        if "json" in ctype:
            data = json.loads(raw.decode("utf-8"))
            import base64
            import urllib.request as u2

            if data.get("audioUrl"):
                with u2.urlopen(data["audioUrl"], timeout=120) as remote:
                    out.write_bytes(remote.read())
            elif data.get("audioBase64"):
                out.write_bytes(base64.b64decode(data["audioBase64"]))
            else:
                return None
        else:
            out.write_bytes(raw)
        return out
    except Exception as exc:  # el fallback procedural es la garantía
        print(f"[rpg_ai_audio] API externa no disponible ({exc}). Se usa síntesis local.")
        return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Música y SFX 100% originales para el modo RPG.")
    parser.add_argument("--mode", choices=["music", "sfx"], default="music")
    parser.add_argument("--mood", default="neutro")
    parser.add_argument("--prompt", default="")
    parser.add_argument("--tags", default="[]", help="JSON con las etiquetas de SFX")
    parser.add_argument("--duration", type=float, default=8.0)
    parser.add_argument("--output", required=True)
    parser.add_argument("--seed", type=int, default=0)
    args = parser.parse_args(argv)

    try:
        tags = json.loads(args.tags) if args.tags.strip().startswith("[") else [args.tags]
    except json.JSONDecodeError:
        tags = [t.strip() for t in args.tags.split(",") if t.strip()]

    out = Path(args.output)
    music_api = os.environ.get("AI_MUSIC_API_URL", "").strip()
    if music_api:
        remote = try_remote_ai(
            music_api,
            {
                "mode": args.mode,
                "mood": args.mood,
                "prompt": args.prompt,
                "tags": tags,
                "duration": args.duration,
                "output": str(out.with_suffix(".wav")),
            },
        )
        if remote:
            print(f"[rpg_ai_audio] Generado por IA externa: {remote}")
            if out.suffix.lower() == ".mp3":
                to_mp3(remote, out)
            return 0

    if args.mode == "music":
        signal = synth_music(max(1.0, args.duration), args.mood, args.prompt, seed=args.seed)
        label = f"music:{resolve_mood(args.mood, args.prompt)[0]}"
    else:
        signal = synth_sfx(tags, max(0.5, args.duration), seed=args.seed)
        label = f"sfx:{','.join(tags) or 'ambiente'}"

    wav_path = out if out.suffix.lower() == ".wav" else out.with_suffix(".wav")
    write_wav(wav_path, signal)
    final_path = wav_path
    if out.suffix.lower() == ".mp3":
        final_path = to_mp3(wav_path, out)

    print(f"[rpg_ai_audio] OK {label} -> {final_path} ({args.duration:.1f}s)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
