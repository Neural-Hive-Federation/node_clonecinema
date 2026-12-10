"""
CloneCinema — Nodo SadTalker para Kaggle GPU T4.

Servidor FastAPI + túnel Cloudflare que anima un retrato (`frame0`) con un audio
TTS y devuelve un MP4 con la cara sincronizada. Se autorregistra en
`system_nodes` de CloneCinema y se apaga solo tras 15 minutos sin uso, para no
gastar las 30 horas semanales de GPU.

Reglas de seguridad:
  - Las credenciales se leen SOLO desde Kaggle Secrets (`UserSecretsClient`).
  - No hay llaves en texto plano en este archivo.
  - Internet debe estar en ON y el acelerador en GPU T4.

Endpoints:
  GET  /                      healthcheck + última actividad
  POST /jobs/submit           {image_b64, audio_b64, ...} -> job_id
  GET  /jobs/{job_id}/status  estado del trabajo
  GET  /jobs/{job_id}/download MP4 animado
  POST /ping                  keep-alive desde CloneCinema (watchdog)
  POST /shutdown              marca offline y cierra el túnel

Uso en Kaggle (dos celdas):
  !python /kaggle/working/sadtalker_kaggle_server.py --setup
  !python /kaggle/working/sadtalker_kaggle_server.py --serve
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
import zipfile
from pathlib import Path
from typing import Any

WORK = Path("/kaggle/working")
SADTALKER_DIR = WORK / "SadTalker"
JOBS_DIR = WORK / "sadtalker_jobs"
CLOUDFLARED = Path("/tmp/cloudflared")
LOG_PATH = WORK / "sadtalker_node.log"

NODE_ID = "kaggle_sadtalker_primary"
NODE_TYPE = "sadtalker"
PORT = int(os.environ.get("SADTALKER_PORT", "8000"))
IDLE_TIMEOUT_MINUTES = int(os.environ.get("SADTALKER_IDLE_MINUTES", "15"))

REPO_URL = "https://github.com/OpenTalker/SadTalker.git"
WEIGHTS_URL = "https://github.com/OpenTalker/SadTalker/releases/download/v0.0.2-rc/SadTalker_V0.0.2_256.safetensors"
GFPGAN_URL = "https://github.com/TencentARC/GFPGAN/releases/download/v1.3.4/GFPGANv1.4.pth"
CLOUDFLARED_URL = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64"

_state: dict[str, Any] = {
    "started_at": time.time(),
    "last_activity": time.time(),
    "public_url": None,
    "running": True,
    "last_error": None,
}
_state_lock = threading.Lock()
jobs: dict[str, dict[str, Any]] = {}
jobs_lock = threading.Lock()
job_queue: "list[str]" = []
queue_lock = threading.Lock()


# --------------------------------------------------------------------------
# Utilidades
# --------------------------------------------------------------------------


def log(message: str) -> None:
    stamp = time.strftime("%H:%M:%S")
    line = f"[{stamp}] {message}"
    print(line, flush=True)
    try:
        with LOG_PATH.open("a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except Exception:
        pass


def run(cmd: list[str], cwd: Path | None = None, check: bool = True) -> subprocess.CompletedProcess:
    log("$ " + " ".join(str(c) for c in cmd[:6]) + (" ..." if len(cmd) > 6 else ""))
    result = subprocess.run(cmd, cwd=str(cwd) if cwd else None)
    if check and result.returncode != 0:
        raise RuntimeError(f"Falló: {' '.join(str(c) for c in cmd[:4])} (código {result.returncode})")
    return result


def touch_activity() -> None:
    with _state_lock:
        _state["last_activity"] = time.time()


def idle_seconds() -> float:
    with _state_lock:
        return time.time() - float(_state["last_activity"])


def read_secret(name: str) -> str | None:
    """Lee un secreto de Kaggle. Nunca se hardcodean credenciales."""
    try:
        from kaggle_secrets import UserSecretsClient  # type: ignore

        value = UserSecretsClient().get_secret(name)
        return (value or "").strip() or None
    except Exception as exc:
        log(f"No se pudo leer el secreto {name}: {exc}")
        return None


def supabase_credentials() -> tuple[str, str] | None:
    url = read_secret("SUPABASE_URL")
    # Nombre antiguo y nombre nuevo de la llave de servicio.
    key = read_secret("SUPABASE_SERVICE_ROLE_KEY") or read_secret("SUPABASE_SECRET_KEY")
    if not url or not key:
        log("Faltan SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY (o SUPABASE_SECRET_KEY) en Kaggle Secrets.")
        return None
    return url.rstrip("/"), key


def supabase_headers(key: str) -> dict[str, str]:
    """JWT antiguos usan Bearer; las llaves `sb_secret_...` solo usan apikey."""
    headers = {
        "apikey": key,
        "Content-Type": "application/json",
        "Prefer": "resolution=merge-duplicates,return=minimal",
    }
    if key.startswith("eyJ"):
        headers["Authorization"] = f"Bearer {key}"
    return headers


def supabase_rest(table: str, method: str, payload: Any, query: str = "") -> bool:
    creds = supabase_credentials()
    if not creds:
        return False
    url, key = creds
    endpoint = f"{url}/rest/v1/{table}{query}"
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        endpoint,
        data=body if method != "GET" else None,
        method=method,
        # Las llaves nuevas `sb_secret_...` no son JWT: van solo en `apikey`.
        headers=supabase_headers(key),
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            return 200 <= res.status < 300
    except urllib.error.HTTPError as exc:
        log(f"Supabase {method} {table} falló: {exc.code} {exc.read()[:200]!r}")
        return False
    except Exception as exc:
        log(f"Supabase {method} {table} error: {exc}")
        return False


def register_node(status: str, public_url: str | None = None) -> None:
    """UPSERT en system_nodes. Es la única fuente de verdad del nodo."""
    if public_url:
        _state["public_url"] = public_url
    url = public_url or _state.get("public_url")
    if not url and status == "online":
        log("Sin URL pública: no se registra el nodo como online.")
        return

    payload = {
        "node_id": NODE_ID,
        "node_type": NODE_TYPE,
        "url": url or "",
        "status": status,
        "last_heartbeat": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "metadata": {
            "provider": "kaggle",
            "gpu": "T4",
            "idle_timeout_minutes": IDLE_TIMEOUT_MINUTES,
            "port": PORT,
            "jobs_total": len(jobs),
        },
    }
    ok = supabase_rest("system_nodes", "POST", payload, "?on_conflict=node_id")
    log(f"system_nodes -> {status} ({'ok' if ok else 'sin confirmar'})")


# --------------------------------------------------------------------------
# Instalación y parches de compatibilidad
# --------------------------------------------------------------------------


def install_dependencies() -> None:
    log("Instalando dependencias del sistema y de Python...")
    run(["apt-get", "-y", "-qq", "install", "ffmpeg", "libgl1", "libglib2.0-0"], check=False)

    # basicsr y gfpgan no se instalan desde PyPI: en Python 3.13 fallan al
    # compilar el wheel ("Failed to build 'basicsr'"). El parche de
    # face_enhancer.py usa un passthrough limpio, así que no hacen falta.
    run(
        [
            sys.executable,
            "-m",
            "pip",
            "install",
            "-q",
            "--no-input",
            "numpy<2.0.0",
            "kornia",
            "imageio-ffmpeg",
            "yacs",
            "librosa",
            "resampy",
            "pydub",
            "scipy",
            "scikit-image",
            "tqdm",
            "safetensors",
            "einops",
            "fastapi",
            "uvicorn",
            "python-multipart",
            "requests",
        ],
    )

    # facexlib sin dependencias: usa numpy y torch, que la imagen ya trae.
    run(
        [
            sys.executable,
            "-m",
            "pip",
            "install",
            "-q",
            "--no-input",
            "--no-deps",
            "facexlib",
        ],
    )
    log("Dependencias instaladas (sin basicsr ni gfpgan).")


def fetch_repo() -> None:
    if SADTALKER_DIR.exists():
        log("SadTalker ya está clonado.")
        return
    log("Clonando SadTalker...")
    run(["git", "clone", "--depth", "1", REPO_URL, str(SADTALKER_DIR)])


def download_file(url: str, destination: Path) -> None:
    if destination.exists() and destination.stat().st_size > 1024:
        log(f"Ya existe {destination.name}.")
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    log(f"Descargando {destination.name}...")
    urllib.request.urlretrieve(url, destination)


def fetch_weights() -> None:
    ckpt = SADTALKER_DIR / "checkpoints"
    download_file(WEIGHTS_URL, ckpt / "SadTalker_V0.0.2_256.safetensors")

    # Los checkpoints base viven en un paquete de Hugging Face.
    if not (ckpt / "mapping_00109-model.pth.tar").exists():
        try:
            from huggingface_hub import snapshot_download  # type: ignore

            snapshot_download(
                repo_id="vinthony/SadTalker",
                local_dir=str(ckpt),
                allow_patterns=["*.pth", "*.pth.tar", "*.yaml", "*.txt"],
            )
        except Exception as exc:
            log(f"Descarga base incompleta: {exc}")

    gfpgan = SADTALKER_DIR / "gfpgan" / "weights"
    download_file(GFPGAN_URL, gfpgan / "GFPGANv1.4.pth")


def fetch_cloudflared() -> Path:
    if not CLOUDFLARED.exists():
        log("Descargando cloudflared...")
        urllib.request.urlretrieve(CLOUDFLARED_URL, CLOUDFLARED)
        CLOUDFLARED.chmod(0o755)
    return CLOUDFLARED


def _patch_file(path: Path, replacements: list[tuple[str, str]]) -> None:
    """Parche de texto idempotente: si el patrón no está, no falla."""
    if not path.exists():
        log(f"Parche omitido (no existe): {path}")
        return
    text = path.read_text(encoding="utf-8", errors="ignore")
    original = text
    for old, new in replacements:
        if new in text:
            continue
        if old in text:
            text = text.replace(old, new, 1)
    if text != original:
        path.write_text(text, encoding="utf-8")
        log(f"Parche aplicado: {path.name}")
    else:
        log(f"Parche sin cambios: {path.name}")


def apply_patches() -> None:
    """Compatibilidad con Python 3.12 y con fotogramas sin rostro detectable."""
    log("Aplicando parches de compatibilidad...")

    _patch_file(
        SADTALKER_DIR / "src" / "facerender" / "face_enhancer.py",
        [
            (
                "img = self.face_enhancer.enhance(img, has_aligned=False, only_center_face=False, paste_back=True)",
                "if self.face_enhancer is None:\n            return img\n        try:\n            img = self.face_enhancer.enhance(img, has_aligned=False, only_center_face=False, paste_back=True)\n        except Exception:\n            return img",
            )
        ],
    )

    _patch_file(
        SADTALKER_DIR / "src" / "utils" / "preprocess.py",
        [
            (
                "return np.reshape(np.array(img), [1, 1, 3])",
                "arr = np.array(img)\n    if arr.ndim == 2:\n        arr = np.stack([arr] * 3, axis=-1)\n    if arr.shape[-1] == 4:\n        arr = arr[:, :, :3]\n    return np.reshape(arr, [1, 1, 3])",
            )
        ],
    )

    _patch_file(
        SADTALKER_DIR / "inference.py",
        [
            (
                "import torch",
                "import numpy as np\nnp.float = float  # numpy 1.24+ eliminó el alias\nnp.int = int\nimport torch",
            )
        ],
    )

    # Wrapper de respaldo: se ejecuta siempre antes de inference.py.
    wrapper = WORK / "run_inference_compat.py"
    wrapper.write_text(
        "\n".join(
            [
                "import numpy as np",
                "np.float = float",
                "np.int = int",
                "np.complex = complex",
                "np.bool = bool",
                "import runpy, sys",
                "",
                "def _install_crop_fallback():",
                "    try:",
                "        from src.utils import croper",
                "    except Exception:",
                "        return",
                "    original = croper.Crop.crop",
                "    def crop(self):",
                "        try:",
                "            result = original(self)",
                "            if result is None:",
                "                raise ValueError('sin rostro')",
                "            return result",
                "        except Exception:",
                "            full = getattr(self, 'full_img', None)",
                "            if full is None:",
                "                raise",
                "            return np.asarray(full)",
                "    croper.Crop.crop = crop",
                "",
                "_install_crop_fallback()",
                "runpy.run_path('inference.py', run_name='__main__')",
            ]
        ),
        encoding="utf-8",
    )


def setup() -> int:
    install_dependencies()
    fetch_repo()
    fetch_weights()
    fetch_cloudflared()
    apply_patches()
    log("Setup completo. Ejecuta ahora: python sadtalker_kaggle_server.py --serve")
    return 0


# --------------------------------------------------------------------------
# Inferencia
# --------------------------------------------------------------------------


def run_inference(image_path: Path, audio_path: Path, output_dir: Path) -> Path:
    """Corre inference.py con --preprocess full --still y devuelve el MP4."""
    output_dir.mkdir(parents=True, exist_ok=True)
    cmd = [
        sys.executable,
        str(WORK / "run_inference_compat.py"),
        "--driven_audio",
        str(audio_path),
        "--source_image",
        str(image_path),
        "--result_dir",
        str(output_dir),
        "--checkpoint_dir",
        str(SADTALKER_DIR / "checkpoints"),
        "--preprocess",
        "full",
        "--still",
        "--size",
        "256",
    ]
    env = dict(os.environ, PYTHONPATH=str(SADTALKER_DIR))
    log("Iniciando SadTalker inference...")
    result = subprocess.run(cmd, cwd=str(SADTALKER_DIR), env=env)
    if result.returncode != 0:
        raise RuntimeError(f"inference.py falló con código {result.returncode}")

    mp4s = sorted(output_dir.rglob("*.mp4"), key=lambda p: p.stat().st_mtime, reverse=True)
    if not mp4s:
        raise RuntimeError("SadTalker terminó sin generar MP4.")
    return mp4s[0]


def worker_loop() -> None:
    while _state["running"]:
        job_id = None
        with queue_lock:
            if job_queue:
                job_id = job_queue.pop(0)
        if not job_id:
            time.sleep(1.0)
            continue

        with jobs_lock:
            job = jobs.get(job_id)
        if not job:
            continue

        try:
            job["status"] = "running"
            job["progress"] = 20
            output_dir = JOBS_DIR / job_id
            touch_activity()
            video = run_inference(Path(job["image_path"]), Path(job["audio_path"]), output_dir)
            final = JOBS_DIR / f"{job_id}.mp4"
            shutil.copyfile(video, final)
            with jobs_lock:
                job["status"] = "completed"
                job["progress"] = 100
                job["output_path"] = str(final)
            touch_activity()
            log(f"Job {job_id} completado: {final}")
        except Exception as exc:  # noqa: BLE001
            with jobs_lock:
                job["status"] = "failed"
                job["progress"] = 100
                job["error"] = str(exc)[:600]
            _state["last_error"] = str(exc)[:300]
            log(f"Job {job_id} falló: {exc}")


# --------------------------------------------------------------------------
# Túnel y watchdog
# --------------------------------------------------------------------------


def start_tunnel() -> str | None:
    binary = fetch_cloudflared()
    log("Abriendo túnel Cloudflare...")
    process = subprocess.Popen(
        [str(binary), "tunnel", "--url", f"http://127.0.0.1:{PORT}", "--no-autoupdate"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    public_url = None
    deadline = time.time() + 90
    while time.time() < deadline:
        line = process.stdout.readline() if process.stdout else ""
        if not line:
            if process.poll() is not None:
                break
            continue
        if "trycloudflare.com" in line:
            for token in line.split():
                if token.startswith("https://") and "trycloudflare.com" in token:
                    public_url = token.strip().strip("|").strip()
                    break
            if public_url:
                break
    if public_url:
        log(f"Túnel listo: {public_url}")
    else:
        log("No se pudo detectar la URL del túnel.")
    return public_url


def idle_watchdog() -> None:
    """Auto-apagado: 15 min sin /jobs/submit ni /ping -> offline."""
    log(f"Watchdog de inactividad activo ({IDLE_TIMEOUT_MINUTES} min).")
    while _state["running"]:
        time.sleep(30)
        idle = idle_seconds()
        if idle > IDLE_TIMEOUT_MINUTES * 60:
            log(f"Sin actividad durante {idle / 60:.1f} min: apagando el nodo.")
            register_node("offline")
            shutdown("IDLE_TIMEOUT")
            return


def shutdown(reason: str) -> None:
    if not _state["running"]:
        return
    _state["running"] = False
    log(f"Apagado solicitado: {reason}")
    register_node("offline")
    try:
        server = app_ref.get("server")
        if server is not None:
            server.should_exit = True
    except Exception:
        pass
    subprocess.run(["pkill", "-f", "cloudflared"], check=False)


# --------------------------------------------------------------------------
# API
# --------------------------------------------------------------------------


def build_app():
    from fastapi import FastAPI, HTTPException
    from fastapi.responses import FileResponse

    app = FastAPI(title="CloneCinema SadTalker Node")

    @app.get("/")
    def health() -> dict[str, Any]:
        # El healthcheck de CloneCinema renueva el reloj del watchdog.
        touch_activity()
        with _state_lock:
            return {
                "status": "ok" if _state["running"] else "shutting_down",
                "node_id": NODE_ID,
                "node_type": NODE_TYPE,
                "public_url": _state["public_url"],
                "last_activity": _state["last_activity"],
                "idle_seconds": round(idle_seconds(), 1),
                "jobs": len(jobs),
                "queue": len(job_queue),
                "uptime_seconds": round(time.time() - _state["started_at"], 1),
            }

    @app.post("/ping")
    def ping() -> dict[str, Any]:
        touch_activity()
        return {"success": True, "last_activity": _state["last_activity"]}

    @app.post("/jobs/submit")
    def submit_job(payload: dict[str, Any]) -> dict[str, Any]:
        touch_activity()
        image_b64 = payload.get("image_b64") or payload.get("image")
        audio_b64 = payload.get("audio_b64") or payload.get("audio")
        if not image_b64 or not audio_b64:
            raise HTTPException(status_code=400, detail="Faltan image_b64 o audio_b64.")

        job_id = str(payload.get("job_id") or uuid.uuid4())
        job_dir = JOBS_DIR / job_id
        job_dir.mkdir(parents=True, exist_ok=True)

        image_path = job_dir / "source.png"
        audio_path = job_dir / "driven.wav"
        try:
            image_path.write_bytes(base64.b64decode(image_b64))
            audio_path.write_bytes(base64.b64decode(audio_b64))
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=400, detail=f"Base64 inválido: {exc}") from exc

        with jobs_lock:
            jobs[job_id] = {
                "job_id": job_id,
                "status": "queued",
                "progress": 0,
                "error": None,
                "created_at": time.time(),
                "image_path": str(image_path),
                "audio_path": str(audio_path),
                "output_path": None,
                "meta": payload.get("meta") or {},
            }
        with queue_lock:
            job_queue.append(job_id)

        log(f"Job {job_id} en cola (cola: {len(job_queue)}).")
        return {"success": True, "job_id": job_id, "status": "queued", "queue": len(job_queue)}

    @app.get("/jobs/{job_id}/status")
    def job_status(job_id: str) -> dict[str, Any]:
        with jobs_lock:
            job = jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Job no encontrado.")
        return {
            "job_id": job_id,
            "status": job["status"],
            "progress": job["progress"],
            "error": job["error"],
        }

    @app.get("/jobs/{job_id}/download")
    def job_download(job_id: str):
        with jobs_lock:
            job = jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Job no encontrado.")
        if job["status"] != "completed" or not job["output_path"]:
            raise HTTPException(status_code=409, detail=f"El job está en estado {job['status']}.")
        return FileResponse(job["output_path"], media_type="video/mp4", filename=f"{job_id}.mp4")

    @app.post("/shutdown")
    def shutdown_endpoint(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        reason = (payload or {}).get("reason", "FRONTEND_SHUTDOWN")
        threading.Thread(target=shutdown, args=(reason,), daemon=True).start()
        return {"success": True, "message": "Nodo marcado offline y apagándose."}

    return app


app_ref: dict[str, Any] = {}
app = None


def serve() -> int:
    import uvicorn

    global app
    JOBS_DIR.mkdir(parents=True, exist_ok=True)
    app = build_app()

    threading.Thread(target=worker_loop, daemon=True).start()

    config = uvicorn.Config(app, host="0.0.0.0", port=PORT, log_level="info")
    server = uvicorn.Server(config)
    app_ref["server"] = server
    threading.Thread(target=server.run, daemon=True).start()

    # Esperar a que Uvicorn levante antes de abrir el túnel.
    time.sleep(6)
    public_url = start_tunnel()
    if public_url:
        register_node("online", public_url)
    else:
        register_node("error")

    threading.Thread(target=idle_watchdog, daemon=True).start()

    log("Nodo SadTalker escuchando. Deja esta celda en ejecución.")
    while _state["running"]:
        time.sleep(2)
    log("Servidor detenido.")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Nodo SadTalker para Kaggle T4.")
    parser.add_argument("--setup", action="store_true", help="Instala SadTalker, pesos y parches.")
    parser.add_argument("--serve", action="store_true", help="Levanta FastAPI + túnel + watchdog.")
    parser.add_argument("--register-only", action="store_true", help="Solo prueba el autorregistro.")
    args = parser.parse_args(argv)

    if args.register_only:
        ok = supabase_rest(
            "system_nodes",
            "POST",
            {"node_id": NODE_ID, "node_type": NODE_TYPE, "url": "", "status": "offline"},
            "?on_conflict=node_id",
        )
        log("Autorregistro de prueba: " + ("ok" if ok else "falló"))
        return 0 if ok else 1
    if args.setup:
        return setup()
    if args.serve:
        return serve()

    # Sin argumentos (ejecución del kernel en Kaggle): instala y levanta el nodo.
    log("Sin argumentos: ejecutando setup + serve.")
    code = setup()
    if code != 0:
        return code
    return serve()


if __name__ == "__main__":
    sys.exit(main())
