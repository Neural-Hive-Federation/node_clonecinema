# Nodo SadTalker en Kaggle GPU T4 — despliegue

Este cuaderno anima un retrato (`frame0`) con el audio TTS de cada escena del
modo RPG. Se autorregistra en `system_nodes` y se apaga solo a los 15 minutos
sin uso, para no gastar las 30 horas semanales de GPU.

## 1. Requisitos en Kaggle

- Cuenta de Kaggle con teléfono verificado (GPU e Internet).
- Nuevo Notebook → **Settings**:
  - **Accelerator**: `GPU T4 x2` o `GPU T4`.
  - **Internet**: `ON`.
- En **Add-ons → Secrets**, crea estos secretos (los dos son obligatorios):

| Secreto | Valor |
| --- | --- |
| `SUPABASE_URL` | `https://<tu-proyecto>.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | la `service_role` key del proyecto CloneCinema |

El script solo lee secretos con `kaggle_secrets.UserSecretsClient`. No hay
llaves escritas en el código.

## 1.1 Publicar el kernel con la CLI

`kaggle/sadtalker_node/kernel-metadata.json` ya apunta al script, con GPU e
Internet activos y el kernel privado:

```bash
kaggle kernels push -p kaggle/sadtalker_node
kaggle kernels status <usuario>/clonecinema-sadtalker-node
```

La CLI toma las llaves de `.env` (`KAGGLE_USERNAME` y `KAGGLE_KEY`). Al ejecutarse
sin argumentos, el kernel hace `setup` y luego `serve`.

Los secretos de Supabase también aceptan el formato nuevo `sb_secret_...`
(`SUPABASE_SECRET_KEY`). Con esa llave, el nodo manda solo el header `apikey` y no
`Authorization: Bearer`.

## 2. Celdas

**Celda 1 — copiar el archivo del nodo**

```python
# Sube kaggle/sadtalker_node/sadtalker_kaggle_server.py como dataset privado
# (o pégalo con %%writefile) y déjalo en /kaggle/working/.
!ls -la /kaggle/working/sadtalker_kaggle_server.py
```

**Celda 2 — instalación (una vez, ~8-12 min)**

```python
!python /kaggle/working/sadtalker_kaggle_server.py --setup
```

Instala dependencias, clona SadTalker, descarga pesos (`checkpoints/` y
`gfpgan/weights/`), baja `cloudflared` a `/tmp/cloudflared` y aplica los parches
de compatibilidad (`face_enhancer`, `croper` con fallback sin rostro,
`preprocess` reshape y `numpy.float`).

**Python 3.13:** `basicsr` y `gfpgan` no se instalan desde PyPI (fallan al compilar
el wheel: *Failed to build 'basicsr'*). No son necesarios porque `face_enhancer.py`
queda con un passthrough limpio. Se instalan solo las dependencias compatibles:
`numpy<2.0.0`, `kornia`, `imageio-ffmpeg`, `yacs`, `librosa`, `resampy`, `pydub`,
`scipy`, `scikit-image`, `tqdm`, `safetensors`, `einops`, `fastapi`, `uvicorn`,
`python-multipart`, `requests` y `facexlib` con `--no-deps`.

**Celda 3 — arrancar el nodo**

```python
!python /kaggle/working/sadtalker_kaggle_server.py --serve
```

Salida esperada:

```
Túnel listo: https://xxxx-xx-xx.trycloudflare.com
system_nodes -> online (ok)
Watchdog de inactividad activo (15 min).
```

Deja la celda en ejecución. CloneCinema detecta el nodo por `system_nodes`
(`node_type = 'sadtalker'`, `status = 'online'`).

## 3. Endpoints

| Método | Ruta | Uso |
| --- | --- | --- |
| `GET` | `/` | healthcheck + última actividad |
| `POST` | `/ping` | mantener la sesión viva desde CloneCinema |
| `POST` | `/jobs/submit` | `{image_b64, audio_b64, job_id?}` → `job_id` |
| `GET` | `/jobs/{id}/status` | `queued` / `running` / `completed` / `failed` |
| `GET` | `/jobs/{id}/download` | MP4 animado |
| `POST` | `/shutdown` | marca `offline` en `system_nodes` y cierra el túnel |

## 4. Comprobación rápida

```bash
curl https://<tu-tunel>.trycloudflare.com/
curl -X POST https://<tu-tunel>.trycloudflare.com/ping
```

En CloneCinema:

```bash
curl http://127.0.0.1:3000/api/modes/rpg/node/status
```

## 5. Apagado

- Automático: 15 minutos sin `/jobs/submit` ni `/ping` → `status = 'offline'`.
- Manual: el botón de apagado del watchdog del frontend, o
  `POST /api/modes/rpg/node/shutdown`.
- Si el túnel muere, el nodo queda como `offline` la próxima vez que CloneCinema
  lo consulte.

## Notas

- SadTalker necesita un rostro detectable. Si el `croper` no encuentra cara,
  el parche usa el fotograma completo en vez de fallar.
- El primer trabajo tarda más (carga de modelos en VRAM). Los siguientes
  corren en menos de un minuto por 5-10 s de audio.
