/**
 * Render RPG en la nube: despacho por REST a un kernel único de Kaggle y
 * sondeo del estado desde funciones serverless.
 *
 * No usa la CLI `kaggle` ni Python: Vercel solo publica la versión del kernel,
 * guarda el job y consulta. Igual patrón que `api/generate/batch.ts`.
 */

import fs from "fs/promises";
import path from "path";
import type { RpgEpisodePlan, RpgGameState } from "../../../src/modes/rpg/types.js";
import { config } from "../../lib/config.js";
import { refundCredits } from "../../lib/credits.js";
import {
  getKernelSessionStatus,
  hasKaggleCredentials,
  listKernelSessionOutput,
  parseKernelRef,
  pushKernelViaRest,
} from "../../lib/kaggleRest.js";
import { supabaseAdmin } from "../../lib/supabase.js";

/** Slug del kernel (sin el usuario). */
export const RPG_REMOTE_SLUG = "clonecinema-rpg-episode";
export const RPG_REMOTE_TITLE = "CloneCinema RPG Episode";
/** Un episodio completo (4 fases) no debe pasar de 30 min en GPU. */
export const RPG_CLOUD_WATCHDOG_MS = 30 * 60 * 1000;
const MAX_SCRIPT_BYTES = 980 * 1024;

export function rpgKernelSlug(): string {
  const user = (config.kaggle.username || process.env.KAGGLE_USERNAME || "").trim();
  if (!user) throw new Error("Falta KAGGLE_USERNAME para despachar el episodio.");
  return `${user}/${RPG_REMOTE_SLUG}`;
}

async function readTemplate(): Promise<string> {
  const file = path.join(process.cwd(), "kaggle", "rpg_episode", "main.py");
  return fs.readFile(file, "utf8");
}

async function readTools(): Promise<{ audio: string; compositor: string }> {
  const dir = path.join(process.cwd(), "tools");
  const [audio, compositor] = await Promise.all([
    fs.readFile(path.join(dir, "rpg_ai_audio.py"), "utf8"),
    fs.readFile(path.join(dir, "rpg_compositor.py"), "utf8"),
  ]);
  return { audio, compositor };
}

export interface EpisodePayloadInput {
  jobId: string;
  projectId: string;
  userId: string | null;
  plan: RpgEpisodePlan;
  gameState: RpgGameState;
  creditsCharged: number;
}

/**
 * Construye el script final con el payload embebido. Se exporta para poder
 * validarlo en el simulador serverless sin gastar una sesión de GPU.
 */
export async function buildEpisodeKernelScript(input: EpisodePayloadInput): Promise<string> {
  const [template, tools] = await Promise.all([readTemplate(), readTools()]);
  const marker = "INJECTED_PAYLOAD = {}";
  if (!template.includes(marker)) {
    throw new Error("La plantilla del kernel RPG perdió el marcador INJECTED_PAYLOAD.");
  }

  const payload = {
    job_id: input.jobId,
    project_id: input.projectId,
    user_id: input.userId,
    credits_charged: input.creditsCharged,
    episode_plan: input.plan,
    game_state: input.gameState,
    aspect_ratio: input.plan.seoSocial?.aspectRatio || "9:16",
    fps: 16,
    wan_num_frames: Number(process.env.WAN_NUM_FRAMES) || 33,
    wan_steps: Number(process.env.WAN_STEPS) || 18,
    max_total_clips: Number(process.env.RPG_MAX_CLIPS) || 10,
    render_deadline_sec: Number(process.env.RPG_RENDER_DEADLINE_SEC) || 1500,
    model_id: config.kaggle.wanModelId,
    image_model_id: process.env.RPG_IMAGE_MODEL || undefined,
    gemini_api_key: config.gemini.apiKey || "",
    gemini_tts_model: process.env.GEMINI_TTS_MODEL || "gemini-2.5-flash-preview-tts",
    supabase_url: config.supabase.url || "",
    supabase_key: config.supabase.serviceRoleKey || "",
    r2_gateway_url: process.env.R2_GATEWAY_URL || "",
    r2_upload_key: process.env.R2_UPLOAD_SECRET || "",
    r2_bucket_name: process.env.R2_BUCKET_NAME || "clonecinema-media",
    rpg_ai_audio_b64: Buffer.from(tools.audio, "utf8").toString("base64"),
    rpg_compositor_b64: Buffer.from(tools.compositor, "utf8").toString("base64"),
  };

  // Base64 de JSON: evita booleanos/null de JSON que Python no puede leer.
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const code = template.replace(
    marker,
    `INJECTED_PAYLOAD = json.loads(base64.b64decode(${JSON.stringify(encoded)}).decode("utf-8"))`
  );
  const bytes = Buffer.byteLength(code, "utf8");
  if (bytes > MAX_SCRIPT_BYTES) {
    throw new Error(
      `El script del episodio ocupa ${(bytes / 1024).toFixed(0)} KB y supera el límite de 1 MB de Kaggle.`
    );
  }
  return code;
}

/** Publica la versión del kernel con el episodio y devuelve su referencia. */
export async function dispatchEpisodeKernel(input: EpisodePayloadInput): Promise<{ kernelRef: string }> {
  if (!hasKaggleCredentials()) {
    throw new Error("Sin credenciales de Kaggle: no se puede compilar el episodio en la nube.");
  }

  const script = await buildEpisodeKernelScript(input);
  const { ref, versionNumber } = await pushKernelViaRest({
    slug: rpgKernelSlug(),
    title: RPG_REMOTE_TITLE,
    text: script,
    enableGpu: true,
  });

  const kernelRef = `${ref}@${versionNumber}`;
  const db = supabaseAdmin();
  if (db) {
    await db
      .from("ai_jobs")
      .update({
        provider: "rpg_kaggle",
        kernel_ref: kernelRef,
        phase: "queued",
        progress: 0,
        status: "running",
        metadata: {
          modeId: "rpg",
          projectId: input.projectId,
          userId: input.userId,
          creditsCharged: input.creditsCharged,
          kernelRef,
        },
        updated_at: new Date().toISOString(),
      })
      .eq("id", input.jobId);
  }

  return { kernelRef };
}

interface PersistedRow {
  id: string;
  status?: string | null;
  phase?: string | null;
  progress?: number | null;
  output_url?: string | null;
  error?: string | null;
  kernel_ref?: string | null;
  provider?: string | null;
  user_id?: string | null;
  credits_charged?: number | null;
  created_at?: string | null;
  metadata?: any;
}

export interface CloudRenderState {
  status: "queued" | "running" | "completed" | "failed";
  phase: string;
  progress: number;
  message: string;
  masterVideoUrl: string | null;
  error: string | null;
}

async function readPersistedRow(jobId: string): Promise<PersistedRow | null> {
  const db = supabaseAdmin();
  if (!db) return null;
  const { data } = await db.from("ai_jobs").select("*").eq("id", jobId).maybeSingle();
  return (data as PersistedRow) || null;
}

/** Limpia `renderJobId` solo si el episodio fallido sigue siendo el último. */
async function clearRenderJobId(projectId: string | undefined, jobId: string): Promise<void> {
  const db = supabaseAdmin();
  if (!db || !projectId) return;
  const { data } = await db.from("projects").select("game_state").eq("id", projectId).maybeSingle();
  const state = (data?.game_state || null) as RpgGameState | null;
  if (!state || state.renderJobId !== jobId) return;
  const next = { ...state };
  delete next.renderJobId;
  await db
    .from("projects")
    .update({ game_state: next, updated_at: new Date().toISOString() })
    .eq("id", projectId);
}

/** Marca el render como fallido, devuelve créditos y limpia el estado. */
export async function failCloudRender(jobId: string, message: string): Promise<CloudRenderState> {
  const db = supabaseAdmin();
  const row = await readPersistedRow(jobId);
  const metadata = (row?.metadata || {}) as any;
  const clean = message.slice(0, 800);

  if (db) {
    await db
      .from("ai_jobs")
      .update({
        status: "error",
        phase: "failed",
        error: clean,
        credits_charged: 0,
        updated_at: new Date().toISOString(),
      })
      .eq("id", jobId);
  }

  const charged = Number(row?.credits_charged || 0);
  const userId = row?.user_id || metadata.userId || null;
  if (charged > 0 && userId) {
    await refundCredits(String(userId), charged).catch(() => null);
  }
  await clearRenderJobId(metadata.projectId, jobId);

  return {
    status: "failed",
    phase: "failed",
    progress: Number(row?.progress || 0),
    message: clean,
    masterVideoUrl: null,
    error: clean,
  };
}

const lastKernelCheck = new Map<string, { at: number; result: CloudRenderState }>();
const KERNEL_CHECK_MS = 8000;

/**
 * Consulta Kaggle con caché corta (el cliente sondea cada 3,5 s) y devuelve el
 * estado definitivo. El progreso fino lo escribe el propio kernel en `ai_jobs`.
 */
export async function pollCloudRender(jobId: string, kernelRef: string): Promise<CloudRenderState> {
  const row = await readPersistedRow(jobId);
  // El usuario puede cancelar desde la UI: la fila manda antes de mirar Kaggle.
  const rowCancelled = row?.status === "cancelled";
  const base: CloudRenderState = {
    status:
      row?.status === "done"
        ? "completed"
        : row?.status === "error" || rowCancelled
        ? "failed"
        : row?.status === "queued"
        ? "queued"
        : "running",
    phase: String(
      row?.phase || (row?.status === "done" ? "completed" : rowCancelled ? "failed" : "queued")
    ),
    progress: Number(row?.progress ?? (row?.status === "done" ? 100 : 0)),
    message:
      row?.status === "done"
        ? "Episodio maestro listo."
        : rowCancelled
        ? "Cancelado por el usuario."
        : row?.status === "error"
        ? row?.error || "El render falló."
        : "Renderizando en Kaggle.",
    masterVideoUrl: row?.output_url || null,
    error: rowCancelled ? "Cancelado por el usuario." : row?.error || null,
  };

  if (base.status === "completed" || base.status === "failed") return base;

  const age = Date.now() - Date.parse(row?.created_at || new Date().toISOString());
  if (age > RPG_CLOUD_WATCHDOG_MS) {
    return failCloudRender(
      jobId,
      `Kaggle Watchdog: el episodio superó ${Math.round(
        RPG_CLOUD_WATCHDOG_MS / 60000
      )} min en GPU. Créditos devueltos.`
    );
  }

  const cached = lastKernelCheck.get(jobId);
  if (cached && Date.now() - cached.at < KERNEL_CHECK_MS) return cached.result;

  const kernel = parseKernelRef(kernelRef);
  if (!kernel.userName || !kernel.kernelSlug) {
    return failCloudRender(jobId, "Referencia de kernel inválida: no se puede consultar Kaggle.");
  }

  try {
    const { status, failureMessage } = await getKernelSessionStatus(kernel);

    const normalized = String(status || "").toUpperCase();
    // CANCEL_REQUESTED / CANCELLED / CANCELLING / ERROR / FAILED son terminales:
    // no esperamos al watchdog cuando el usuario pulsa Stop Session en Kaggle.
    if (normalized.includes("CANCEL") || normalized.includes("ERROR") || normalized.includes("FAILED")) {
      const detail = failureMessage ? ` (${failureMessage.slice(0, 200)})` : "";
      const reason = normalized.includes("CANCEL")
        ? `Sesión cancelada en Kaggle${detail}. Créditos devueltos.`
        : `Kaggle terminó el episodio con estado ${normalized}${detail}. Créditos devueltos.`;
      const state = await failCloudRender(jobId, reason);
      lastKernelCheck.set(jobId, { at: Date.now(), result: state });
      return state;
    }

    if (normalized === "COMPLETE") {
      let masterUrl = row?.output_url || null;
      if (!masterUrl) {
        const output = await listKernelSessionOutput(kernel).catch(() => null);
        const resultFile = output?.files?.find((f) => f.fileName === "result.json");
        if (resultFile?.url) {
          const res = await fetch(resultFile.url).catch(() => null);
          if (res?.ok) {
            const data: any = await res.json().catch(() => null);
            if (data?.master_video_url) masterUrl = String(data.master_video_url);
          }
        }
      }

      if (!masterUrl) {
        const state = await failCloudRender(
          jobId,
          "Kaggle completó la sesión pero no publicó el MP4 maestro. Créditos devueltos."
        );
        lastKernelCheck.set(jobId, { at: Date.now(), result: state });
        return state;
      }

      const db = supabaseAdmin();
      if (db) {
        await db
          .from("ai_jobs")
          .update({
            status: "done",
            phase: "completed",
            progress: 100,
            output_url: masterUrl,
            error: null,
            updated_at: new Date().toISOString(),
          })
          .eq("id", jobId);
      }

      const state: CloudRenderState = {
        status: "completed",
        phase: "completed",
        progress: 100,
        message: "Episodio maestro listo.",
        masterVideoUrl: masterUrl,
        error: null,
      };
      lastKernelCheck.set(jobId, { at: Date.now(), result: state });
      return state;
    }

    const state: CloudRenderState = {
      ...base,
      status: status === "QUEUED" ? "queued" : "running",
      message:
        status === "QUEUED"
          ? "En cola de GPU en Kaggle (el Watchdog vigila la sesión)."
          : base.message,
    };
    lastKernelCheck.set(jobId, { at: Date.now(), result: state });
    return state;
  } catch (err: any) {
    // Un fallo de red no quema créditos: se reintenta en el siguiente sondeo.
    console.warn("[rpg-cloud] Kaggle check warning:", err?.message || err);
    return { ...base, message: "Sin respuesta de Kaggle; se reintenta en el próximo sondeo." };
  }
}
