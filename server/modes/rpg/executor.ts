/**
 * Ejecutor del modo RPG: convierte un episodio planificado en un MP4 maestro.
 *
 * Fases:
 *   1. assets   — retratos, sets y props con el worker de imagen.
 *   2. audio    — voz por escena + música/SFX 100% originales (tools/rpg_ai_audio.py).
 *   3. video    — keyframe por escena y clips Wan encadenados o retrato hablado.
 *   4. assembly — tools/rpg_compositor.py ensambla HUD, subtítulos y clímax A/B/C.
 *
 * Usa la infraestructura compartida (créditos, jobs, Kaggle, storage). Nunca
 * toca `projects.shots`: todo el estado vive en `projects.game_state`.
 */

import { spawn, spawnSync } from "child_process";
import { randomUUID } from "crypto";
import fs from "fs/promises";
import os from "os";
import path from "path";
import type {
  RpgAssetManifest,
  RpgEpisodePlan,
  RpgGameState,
  RpgSceneNode,
} from "../../../src/modes/rpg/types.js";
import { config } from "../../lib/config.js";
import { debitCredits, refundCredits } from "../../lib/credits.js";
import { generateGeminiImage, generateGeminiSpeech } from "../../lib/gemini.js";
import { createJob, completeJob, failJob, getJob, saveJob, type Job } from "../../lib/jobs.js";
import { downloadKernelOutput, kernelStatus, submitKernelJob } from "../../lib/kaggle.js";
import { generateWanVideo, getWanGateway } from "../../lib/comfyWan.js";
import { storeAsset } from "../../lib/storage.js";
import { supabaseAdmin } from "../../lib/supabase.js";
import { dispatchEpisodeKernel } from "./cloudRender.js";
import { animateTalkingPortrait } from "./sadtalkerClient.js";

/* ------------------------------------------------------------------ *
 * Tipos del job
 * ------------------------------------------------------------------ */

export type RpgRenderStatus = "queued" | "running" | "completed" | "failed";
export type RpgRenderPhase = "queued" | "assets" | "audio" | "video" | "assembly" | "completed" | "failed";

export interface RpgRenderJob {
  jobId: string;
  projectId: string;
  userId: string | null;
  status: RpgRenderStatus;
  phase: RpgRenderPhase;
  /** 0-100, estimado por fase. */
  progress: number;
  message: string;
  creditsCharged: number;
  /** `rpg_kaggle` compila el episodio en la nube; `local` usa este proceso. */
  provider: "local" | "rpg_kaggle";
  kernelRef: string | null;
  masterVideoUrl?: string;
  error?: string;
  phaseLog: string[];
  createdAt: string;
  updatedAt: string;
}

const jobs = new Map<string, RpgRenderJob>();
const MAX_JOBS = 40;

function remember(job: RpgRenderJob) {
  jobs.set(job.jobId, job);
  if (jobs.size > MAX_JOBS) {
    const oldest = [...jobs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (oldest) jobs.delete(oldest.jobId);
  }
}

function touch(job: RpgRenderJob) {
  job.updatedAt = new Date().toISOString();
  remember(job);
}

function setPhase(job: RpgRenderJob, phase: RpgRenderPhase, progress: number, message: string) {
  job.phase = phase;
  job.progress = Math.max(job.progress, Math.min(100, Math.round(progress)));
  job.message = message;
  job.phaseLog.push(`${new Date().toISOString()} · ${phase} · ${message}`);
  touch(job);
  console.log(`[rpg-executor ${job.jobId}] ${phase} (${job.progress}%) — ${message}`);
  // Persistencia: si el servidor se reinicia, /status sigue respondiendo.
  void persistRenderState(job);
}

/* ------------------------------------------------------------------ *
 * Persistencia del progreso en `ai_jobs`
 * ------------------------------------------------------------------ */

interface RenderRow {
  status?: string;
  phase?: string | null;
  progress?: number | null;
  output_url?: string | null;
  error?: string | null;
  prompt?: string | null;
  provider?: string | null;
  kernel_ref?: string | null;
  user_id?: string | null;
  credits_charged?: number | null;
  metadata?: any;
  updated_at?: string | null;
}

/** Contexto inmutable del job: sobrevive a reinicios y cold starts. */
function parseRenderContext(prompt: string | null | undefined): {
  projectId?: string;
  userId?: string | null;
  creditsCharged?: number;
} {
  if (!prompt || !prompt.startsWith("RPG_RENDER:")) return {};
  try {
    const parsed = JSON.parse(prompt.slice("RPG_RENDER:".length));
    return {
      projectId: typeof parsed.projectId === "string" ? parsed.projectId : undefined,
      userId: typeof parsed.userId === "string" ? parsed.userId : null,
      creditsCharged: Number(parsed.creditsCharged || 0),
    };
  } catch {
    return {};
  }
}

/**
 * Guarda fase y progreso en `ai_jobs`. Si las columnas `phase`/`progress`
 * todavía no existen (migración 0006 sin aplicar), cae a `prompt` con un
 * prefijo legible, sin romper el render.
 */
async function persistRenderState(job: RpgRenderJob): Promise<void> {
  const db = supabaseAdmin();
  if (!db) return;

  const base = {
    id: job.jobId,
    updated_at: new Date().toISOString(),
    phase: job.phase,
    progress: job.progress,
    output_url: job.masterVideoUrl ?? null,
    error: job.error ?? null,
    status:
      job.status === "completed" ? "done" : job.status === "failed" ? "error" : "running",
  };

  const { error } = await db.from("ai_jobs").update(base).eq("id", job.jobId);
  if (!error) return;

  const legacy = {
    id: job.jobId,
    updated_at: base.updated_at,
    status: base.status,
    output_url: base.output_url,
    error: base.error,
    prompt: `RPG_PROGRESS:${JSON.stringify({ phase: job.phase, progress: job.progress, message: job.message })}`.slice(0, 4000),
  };
  const retry = await db.from("ai_jobs").update(legacy).eq("id", job.jobId);
  if (retry.error) console.error(`[rpg-executor] no se pudo persistir el job: ${retry.error.message}`);
}

function parseLegacyProgress(prompt: string | null | undefined): { phase?: string; progress?: number; message?: string } {
  if (!prompt || !prompt.startsWith("RPG_PROGRESS:")) return {};
  try {
    const parsed = JSON.parse(prompt.slice("RPG_PROGRESS:".length));
    return {
      phase: typeof parsed.phase === "string" ? parsed.phase : undefined,
      progress: typeof parsed.progress === "number" ? parsed.progress : undefined,
      message: typeof parsed.message === "string" ? parsed.message : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Lee el estado real desde `ai_jobs` cuando la caché en memoria ya no lo tiene
 * (reinicio del servidor local). Devuelve `null` si el job no existe.
 */
export async function loadPersistedRender(jobId: string): Promise<RpgRenderJob | null> {
  const db = supabaseAdmin();
  if (!db) return null;

  const { data, error } = await db.from("ai_jobs").select("*").eq("id", jobId).maybeSingle();
  if (error || !data) return null;

  const row = data as RenderRow;
  const legacy = parseLegacyProgress(row.prompt);
  const context = parseRenderContext(row.prompt);
  const metadata = (row.metadata || {}) as Record<string, any>;
  const status: RpgRenderStatus =
    row.status === "done" ? "completed" : row.status === "error" ? "failed" : row.status === "queued" ? "queued" : "running";
  const phase = (row.phase as RpgRenderPhase | null) || (legacy.phase as RpgRenderPhase | undefined) || (status === "completed" ? "completed" : status === "failed" ? "failed" : "queued");

  return {
    jobId,
    projectId: String(metadata.projectId || context.projectId || ""),
    userId: row.user_id || context.userId || null,
    status,
    phase,
    progress: typeof row.progress === "number" ? row.progress : legacy.progress ?? (status === "completed" ? 100 : 0),
    message: legacy.message || (status === "completed" ? "Episodio maestro listo." : "Estado leído desde ai_jobs."),
    creditsCharged: Number(row.credits_charged || context.creditsCharged || 0),
    provider: row.provider === "rpg_kaggle" ? "rpg_kaggle" : "local",
    kernelRef: row.kernel_ref || null,
    masterVideoUrl: row.output_url || undefined,
    error: row.error || undefined,
    phaseLog: [],
    createdAt: row.updated_at || new Date().toISOString(),
    updatedAt: row.updated_at || new Date().toISOString(),
  };
}

export function getEpisodeJob(jobId: string): RpgRenderJob | null {
  return jobs.get(jobId) || null;
}

/* ------------------------------------------------------------------ *
 * Utilidades
 * ------------------------------------------------------------------ */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function pythonExe(): string {
  return process.env.PYTHON_BIN || (process.platform === "win32" ? "python" : "python3");
}

function toolsDir(): string {
  return path.join(process.cwd(), "tools");
}

async function fetchBuffer(url: string): Promise<Buffer> {
  if (url.startsWith("data:")) {
    return Buffer.from(url.split(",")[1] || "", "base64");
  }
  if (url.startsWith("/media/")) {
    return fs.readFile(path.join(config.mediaDir, url.replace("/media/", "")));
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`No se pudo descargar ${url} (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

/** Ejecuta una herramienta Python del proyecto y devuelve su salida. */
function runPython(args: string[], timeoutMs = 15 * 60 * 1000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonExe(), args, { cwd: process.cwd() });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`La herramienta Python excedió ${Math.round(timeoutMs / 60000)} min.`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`No se pudo ejecutar Python (${err.message}).`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(stdout.trim());
      reject(new Error(`Python terminó con código ${code}: ${(stderr || stdout).slice(-600)}`));
    });
  });
}

/* ------------------------------------------------------------------ *
 * Entorno de ensamblaje (Python + FFmpeg)
 * ------------------------------------------------------------------ */

export const ASSEMBLY_REQUIRED_MESSAGE =
  "El episodio necesita un motor de ensamblaje: Kaggle (KAGGLE_USERNAME/KAGGLE_KEY) o Python/FFmpeg local.";

export interface RenderEnvironment {
  ok: boolean;
  /** `kaggle` compila en la nube; `local` ejecuta este proceso. */
  mode: "kaggle" | "local";
  python: string;
  /** Piezas que faltan: "python", "numpy", "ffmpeg". */
  missing: string[];
  message?: string;
}

let cachedEnvironment: RenderEnvironment | null = null;

function probe(command: string, args: string[], timeoutMs = 20000): boolean {
  try {
    const result = spawnSync(command, args, { stdio: "ignore", timeout: timeoutMs, windowsHide: true });
    return result.status === 0;
  } catch {
    return false;
  }
}

/**
 * Elige el motor del episodio: Kaggle en la nube si hay credenciales, o
 * Python/FFmpeg de esta máquina. `RPG_RENDER_LOCAL=1` fuerza el modo local.
 */
export function checkRenderEnvironment(): RenderEnvironment {
  if (cachedEnvironment) return cachedEnvironment;

  const python = pythonExe();
  const forcedLocal = process.env.RPG_RENDER_LOCAL === "1";
  const cloudReady = !forcedLocal && Boolean(config.kaggle.username && config.kaggle.key);

  if (cloudReady) {
    cachedEnvironment = { ok: true, mode: "kaggle", python, missing: [] };
    return cachedEnvironment;
  }

  const missing: string[] = [];

  if (!probe(python, ["--version"])) {
    missing.push("python");
  } else {
    if (!probe(python, ["-c", "import numpy"])) missing.push("numpy");
    if (!probe(python, ["-c", "import imageio_ffmpeg; imageio_ffmpeg.get_ffmpeg_exe()"])) missing.push("ffmpeg");
  }

  cachedEnvironment = missing.length
    ? {
        ok: false,
        mode: "local",
        python,
        missing,
        message: `${ASSEMBLY_REQUIRED_MESSAGE} Falta: ${missing.join(", ")}.`,
      }
    : { ok: true, mode: "local", python, missing: [] };

  return cachedEnvironment;
}

async function waitForKernel(kernelRef: string, timeoutMs = 30 * 60 * 1000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const status = await kernelStatus(kernelRef);
    if (status === "done") return;
    if (status === "error") throw new Error(`El kernel ${kernelRef} terminó con error.`);
    await sleep(config.kaggle.pollIntervalMs);
  }
  throw new Error(`El kernel ${kernelRef} superó el tiempo máximo de espera.`);
}

function aspectRatioFor(plan: RpgEpisodePlan): "9:16" | "16:9" | "1:1" {
  return plan.seoSocial?.aspectRatio || "9:16";
}

/* ------------------------------------------------------------------ *
 * Fase 1: activos visuales
 * ------------------------------------------------------------------ */

/** Genera una imagen con el worker de Kaggle o, si no hay, con Gemini. */
async function renderImage(input: {
  prompt: string;
  aspectRatio: string;
  userId: string | null;
  kind: "image" | "flux_redux";
  references?: { character?: string; location?: string; prop?: string };
}): Promise<string> {
  const prompt = input.prompt?.trim();
  if (!prompt) throw new Error("Prompt de imagen vacío.");

  if (config.kaggle.enabled) {
    const jobId = randomUUID();
    const payload: Record<string, unknown> = {
      job_id: jobId,
      prompt,
      negative_prompt:
        "ugly, deformed, noisy, blurry, distorted, low quality, bad hands, lowres, collage, split screen, text, watermark",
      aspect_ratio: input.aspectRatio,
      character_image_b64: null,
      location_image_b64: null,
      prop_image_b64: null,
      strength: input.kind === "flux_redux" ? 0.55 : 0.65,
    };
    if (input.kind === "flux_redux") {
      payload.model_variant = "schnell";
      payload.hf_token = config.kaggle.hfToken;
    }
    const { kernelRef } = await submitKernelJob(input.kind, payload);
    await waitForKernel(kernelRef);
    const data = await downloadKernelOutput(input.kind, kernelRef, jobId);
    return storeAsset({
      userId: input.userId,
      jobId,
      kind: "image",
      data,
      contentType: "image/png",
    });
  }

  if (config.gemini.apiKey) {
    return generateGeminiImage(prompt, input.aspectRatio);
  }

  throw new Error("Sin motor de imágenes: configura Kaggle o GEMINI_API_KEY.");
}

async function generateAssets(
  job: RpgRenderJob,
  plan: RpgEpisodePlan,
  existing?: RpgGameState["assetUrls"]
): Promise<{ manifest: RpgAssetManifest; urls: NonNullable<RpgGameState["assetUrls"]> }> {
  const manifest: RpgAssetManifest = JSON.parse(JSON.stringify(plan.assetsManifest));
  // Reutiliza lo que el usuario ya generó o subió desde el Estudio: solo
  // se genera lo que falta en la Biblia Visual.
  const urls: NonNullable<RpgGameState["assetUrls"]> = {
    characters: { ...(existing?.characters || {}) },
    sets: { ...(existing?.sets || {}) },
    props: { ...(existing?.props || {}) },
  };
  const aspect = aspectRatioFor(plan);
  const style = plan.campaignState.globalVisualStyle;

  const total = manifest.characters.length + manifest.sets.length + manifest.props.length;
  let done = 0;
  const step = () => {
    done += 1;
    setPhase(job, "assets", 5 + (done / Math.max(total, 1)) * 20, `Activo ${done}/${total} listo.`);
  };

  for (const character of manifest.characters) {
    if (urls.characters[character.id]) {
      step();
      continue;
    }
    const prompt = character.imagePrompt || `${style} Cinematic portrait of ${character.name}, ${character.description}, ${character.wardrobe ? character.wardrobe + "," : ""} original character design, ultra detailed.`;
    urls.characters[character.id] = await renderImage({
      prompt,
      aspectRatio: aspect === "16:9" ? "16:9" : "9:16",
      userId: job.userId,
      kind: "image",
    });
    step();
  }

  for (const set of manifest.sets) {
    if (urls.sets[set.id]) {
      step();
      continue;
    }
    urls.sets[set.id] = await renderImage({
      prompt: set.imagePrompt || `${style} Empty ${set.name}: ${set.description}, no people, establishing shot, ultra detailed.`,
      aspectRatio: aspect,
      userId: job.userId,
      kind: "image",
    });
    step();
  }

  for (const prop of manifest.props) {
    if (urls.props[prop.id]) {
      step();
      continue;
    }
    urls.props[prop.id] = await renderImage({
      prompt: prop.imagePrompt || `${style} Cinematic hero prop shot of ${prop.name}: ${prop.description}, macro, dramatic rim light.`,
      aspectRatio: "1:1",
      userId: job.userId,
      kind: "image",
    });
    step();
  }

  return { manifest, urls };
}

/* ------------------------------------------------------------------ *
 * Fase 2: audio por escena
 * ------------------------------------------------------------------ */

const NARRATOR_VOICE = "Charon";

async function synthesizeSceneAudio(
  scene: RpgSceneNode,
  manifest: RpgAssetManifest,
  tmpDir: string
): Promise<{ voicePath?: string; voiceDuration: number; musicPath?: string; sfxPath?: string }> {
  const index = scene.sceneNum;
  const audio = scene.audio;
  let voicePath: string | undefined;
  let voiceDuration = 0;

  if (audio.voiceType !== "silence" && audio.spokenText?.trim()) {
    const speaker =
      audio.voiceType === "character"
        ? manifest.characters.find((c) => c.id === scene.speakingCharacterId)
        : undefined;
    const voiceId = speaker?.voiceId || NARRATOR_VOICE;
    const tone = audio.voiceEmotion || speaker?.voiceTone || "cinematic and intimate";
    const speech = await generateGeminiSpeech({ text: audio.spokenText.trim(), voice: voiceId, tone });
    const buffer = Buffer.from(speech.audioBase64, "base64");
    voicePath = path.join(tmpDir, `scene${index}_voice.wav`);
    await fs.writeFile(voicePath, buffer);
    // WAV PCM 16 bits mono a 24 kHz: 48000 bytes por segundo.
    voiceDuration = Math.max(0.8, (buffer.length - 44) / 48000);
  }

  const musicPath = path.join(tmpDir, `scene${index}_music.wav`);
  await runPython([
    path.join(toolsDir(), "rpg_ai_audio.py"),
    "--mode",
    "music",
    "--mood",
    audio.musicMood || "neutro",
    "--prompt",
    audio.aiMusicPrompt || "original atmospheric score",
    "--duration",
    String(Math.max(scene.durationSec, voiceDuration + 0.5)),
    "--output",
    musicPath,
    "--seed",
    String(index),
  ]);

  let sfxPath: string | undefined;
  if (audio.sfxTags?.length) {
    sfxPath = path.join(tmpDir, `scene${index}_sfx.wav`);
    await runPython([
      path.join(toolsDir(), "rpg_ai_audio.py"),
      "--mode",
      "sfx",
      "--tags",
      JSON.stringify(audio.sfxTags),
      "--duration",
      String(Math.min(8, Math.max(2, scene.durationSec / 2))),
      "--output",
      sfxPath,
      "--seed",
      String(index + 5),
    ]);
  }

  return { voicePath, voiceDuration, musicPath, sfxPath };
}

/* ------------------------------------------------------------------ *
 * Fase 3: video por escena
 * ------------------------------------------------------------------ */

async function generateClip(
  job: RpgRenderJob,
  plan: RpgEpisodePlan,
  frameUrl: string,
  motionPrompt: string
): Promise<string> {
  const wan = await getWanGateway().catch(() => ({ online: false } as any));

  if (wan.online && wan.tunnelUrl) {
    const result = await generateWanVideo({
      prompt: motionPrompt,
      imageUrl: frameUrl,
      numFrames: Number(process.env.WAN_NUM_FRAMES) || 49,
      fps: Number(process.env.WAN_FPS) || 16,
      userId: job.userId,
      jobId: `${job.jobId}-${randomUUID().slice(0, 8)}`,
    });
    if (result.success && result.videoUrl) return result.videoUrl;
    throw new Error(result.error || "Wan 2.2 no devolvió video.");
  }

  if (!config.kaggle.enabled) {
    throw new Error("Sin motor de video: el túnel Wan 2.2 y Kaggle no están disponibles.");
  }

  const clipJobId = randomUUID();
  const image = await fetchBuffer(frameUrl);
  const { kernelRef } = await submitKernelJob("video", {
    job_id: clipJobId,
    prompt: motionPrompt,
    aspect_ratio: aspectRatioFor(plan),
    image_b64: image.toString("base64"),
    image_mime: "image/png",
    num_frames: Number(process.env.WAN_NUM_FRAMES) || 49,
    fps: Number(process.env.WAN_FPS) || 16,
    model_id: config.kaggle.wanModelId,
  });
  await waitForKernel(kernelRef);
  const data = await downloadKernelOutput("video", kernelRef, clipJobId);
  return storeAsset({
    userId: job.userId,
    jobId: clipJobId,
    kind: "video",
    data,
    contentType: "video/mp4",
  });
}

async function renderScene(
  job: RpgRenderJob,
  plan: RpgEpisodePlan,
  scene: RpgSceneNode,
  manifest: RpgAssetManifest,
  urls: NonNullable<RpgGameState["assetUrls"]>,
  tmpDir: string,
  voicePath?: string,
  sceneFrames?: Record<string, string>
): Promise<string> {
  const setUrl = urls.sets[scene.setId];
  const characterUrl = scene.speakingCharacterId
    ? urls.characters[scene.speakingCharacterId]
    : urls.characters[scene.characterIds[0] || ""];

  const framePrompt =
    scene.renderMode === "talking_portrait" && characterUrl
      ? `${scene.initialImagePrompt}. Keep the character identity and wardrobe from the reference.`
      : scene.initialImagePrompt;

  // Frame ya generado o subido desde el Estudio: no se vuelve a generar.
  const presetFrame = sceneFrames?.[String(scene.sceneNum)];
  const frameUrl =
    presetFrame ||
    (await renderImage({
      prompt: framePrompt,
      aspectRatio: aspectRatioFor(plan),
      userId: job.userId,
      kind: "flux_redux",
      references: { character: characterUrl, location: setUrl, prop: urls.props[scene.propIds[0]] },
    }));

  // Retrato hablado: SadTalker si hay nodo online; si no, Wan I2V suave (1 clip).
  if (scene.renderMode === "talking_portrait" && voicePath) {
    try {
      setPhase(job, "video", job.progress, `Animando rostro con SadTalker (escena ${scene.sceneNum}).`);
      const animated = await animateTalkingPortrait({
        userId: job.userId,
        jobId: `${job.jobId}-s${scene.sceneNum}`,
        imageUrl: frameUrl,
        audioPath: voicePath,
      });
      const local = path.join(tmpDir, `scene${scene.sceneNum}_sadtalker.mp4`);
      await fs.writeFile(local, await fetchBuffer(animated.videoUrl));
      job.phaseLog.push(`${new Date().toISOString()} · sadtalker · ${animated.nodeUrl}`);
      return local;
    } catch (err: any) {
      console.warn(
        `[rpg-executor] SadTalker no disponible (${err?.message || "sin nodo"}). Respaldo suave con Wan I2V.`
      );
    }
  }

  const motions = scene.chainMotionPrompts?.length
    ? scene.chainMotionPrompts
    : [scene.cameraMotion || "slow cinematic camera push-in"];
  const clips =
    scene.renderMode === "talking_portrait"
      ? 1
      : Math.max(1, Math.min(scene.wanClipsCount || 1, 6));

  const clipPaths: string[] = [];
  let lastFrame = frameUrl;
  for (let i = 0; i < clips; i += 1) {
    const motion = motions[i % motions.length];
    const clipUrl = await generateClip(job, plan, lastFrame, motion);
    const local = path.join(tmpDir, `scene${scene.sceneNum}_clip${i}.mp4`);
    await fs.writeFile(local, await fetchBuffer(clipUrl));
    clipPaths.push(local);

    if (config.kaggle.enabled || config.gemini.apiKey) {
      // Encadenado: el último fotograma del clip alimenta el siguiente.
      const nextFrame = local.replace(/\.mp4$/, "_frame.png");
      try {
        await runPython([
          "-c",
          [
            "import sys, subprocess, imageio_ffmpeg",
            "ff=imageio_ffmpeg.get_ffmpeg_exe()",
            "subprocess.run([ff,'-y','-sseof','-0.2','-i',sys.argv[1],'-frames:v','1',sys.argv[2]],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)",
          ].join(";"),
          local,
          nextFrame,
        ]);
        const buffer = await fs.readFile(nextFrame);
        lastFrame = await storeAsset({
          userId: job.userId,
          jobId: `${job.jobId}-f${scene.sceneNum}${i}`,
          kind: "image",
          data: buffer,
          contentType: "image/png",
        });
      } catch {
        // Si no se puede extraer el fotograma, el clip siguiente reusa el keyframe.
        lastFrame = frameUrl;
      }
    }

    if (scene.renderMode === "talking_portrait") {
      // Respaldo: un solo clip Wan es suficiente para no romper el episodio.
      break;
    }
  }

  if (clipPaths.length === 1) return clipPaths[0];

  const listPath = path.join(tmpDir, `scene${scene.sceneNum}_concat.txt`);
  await fs.writeFile(listPath, clipPaths.map((p) => `file '${p.replace(/\\/g, "/")}'`).join("\n"), "utf8");
  const merged = path.join(tmpDir, `scene${scene.sceneNum}_merged.mp4`);
  await runPython([
    "-c",
    [
      "import sys, subprocess, imageio_ffmpeg",
      "ff=imageio_ffmpeg.get_ffmpeg_exe()",
      "subprocess.run([ff,'-y','-f','concat','-safe','0','-i',sys.argv[1],'-c','copy',sys.argv[2]],check=True)",
    ].join(";"),
    listPath,
    merged,
  ]);
  return merged;
}

/* ------------------------------------------------------------------ *
 * Persistencia del estado del proyecto
 * ------------------------------------------------------------------ */

async function loadProjectGameState(projectId: string): Promise<RpgGameState | null> {
  const db = supabaseAdmin();
  if (!db) return null;
  const { data, error } = await db.from("projects").select("game_state").eq("id", projectId).maybeSingle();
  if (error) throw new Error(`No se pudo leer el proyecto: ${error.message}`);
  return (data?.game_state as RpgGameState) || null;
}

async function saveProjectGameState(projectId: string, gameState: RpgGameState): Promise<void> {
  const db = supabaseAdmin();
  if (!db) throw new Error("Supabase no está configurado: no se puede guardar el episodio.");
  const { error } = await db
    .from("projects")
    .update({ game_state: gameState, updated_at: new Date().toISOString() })
    .eq("id", projectId);
  if (error) throw new Error(`No se pudo guardar game_state: ${error.message}`);
}

/* ------------------------------------------------------------------ *
 * Ejecución completa
 * ------------------------------------------------------------------ */

interface ExecuteInput {
  job: RpgRenderJob;
  plan: RpgEpisodePlan;
  gameState: RpgGameState;
}

async function executeEpisode({ job, plan, gameState }: ExecuteInput): Promise<void> {
  const dbJob: Job | null = await getJob(job.jobId);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "rpg-episode-"));

  try {
    if (dbJob) {
      dbJob.status = "running";
      await saveJob(dbJob);
    }

    // El pipeline local exige Python/FFmpeg: si no están, falla claro y con reembolso.
    const environment = checkRenderEnvironment();
    if (environment.mode !== "local" || !environment.ok) {
      throw new Error("El pipeline local no está activo en este entorno; usa el despacho a Kaggle.");
    }

    setPhase(job, "assets", 5, "Generando retratos, escenarios y props.");
    const { manifest, urls } = await generateAssets(job, plan, gameState.assetUrls);
    gameState.assetUrls = urls;
    await saveProjectGameState(job.projectId, gameState);

    setPhase(job, "audio", 26, "Sintetizando voz, música y SFX 100% originales.");
    const sceneInputs = [];
    for (const scene of plan.scenes) {
      const audio = await synthesizeSceneAudio(scene, manifest, tmpDir);
      sceneInputs.push({
        ...scene,
        durationSec: Math.max(scene.durationSec, audio.voiceDuration + 1.2),
        ...audio,
      });
    }

    setPhase(job, "video", 45, "Renderizando clips de cada escena.");
    const sceneVideos: string[] = [];
    for (let i = 0; i < plan.scenes.length; i += 1) {
      const scene = plan.scenes[i];
      const clip = await renderScene(
        job,
        plan,
        scene,
        manifest,
        urls,
        tmpDir,
        sceneInputs[i].voicePath,
        gameState.sceneFrames
      );
      sceneVideos.push(clip);
      setPhase(job, "video", 45 + ((i + 1) / plan.scenes.length) * 35, `Escena ${i + 1}/${plan.scenes.length} lista.`);
    }

    setPhase(job, "assembly", 82, "Ensamblando HUD, subtítulos y clímax A/B/C.");
    const manifestPath = path.join(tmpDir, "rpg_manifest.json");
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        {
          aspectRatio: aspectRatioFor(plan),
          fps: 30,
          episodeTitle: plan.episodeTitle,
          campaignState: { hudStats: plan.campaignState.hudStats },
          choices: plan.choices,
          scenes: sceneInputs.map((scene, index) => ({
            sceneNum: scene.sceneNum,
            act: scene.act,
            renderMode: scene.renderMode,
            durationSec: scene.durationSec,
            videoPath: sceneVideos[index],
            voicePath: scene.voicePath,
            musicPath: scene.musicPath,
            sfxPath: scene.sfxPath,
            spokenText: scene.audio?.spokenText,
            hudNotification: scene.hudNotification,
            audio: scene.audio,
          })),
        },
        null,
        2
      ),
      "utf8"
    );

    const outputVideo = path.join(tmpDir, "episode_master.mp4");
    await runPython([
      path.join(toolsDir(), "rpg_compositor.py"),
      "--manifest",
      manifestPath,
      "--output",
      outputVideo,
    ]);

    setPhase(job, "assembly", 95, "Subiendo el MP4 maestro.");
    const data = await fs.readFile(outputVideo);
    const masterVideoUrl = await storeAsset({
      userId: job.userId,
      jobId: job.jobId,
      kind: "video",
      data,
      contentType: "video/mp4",
    });

    gameState.masterVideoUrl = masterVideoUrl;
    gameState.renderJobId = job.jobId;
    await saveProjectGameState(job.projectId, gameState);

    job.masterVideoUrl = masterVideoUrl;
    job.status = "completed";
    setPhase(job, "completed", 100, "Episodio maestro listo.");

    if (dbJob) await completeJob(dbJob, masterVideoUrl);
  } catch (err: any) {
    const message = err?.message || "Error desconocido en el episodio.";
    job.status = "failed";
    job.error = message;
    setPhase(job, "failed", job.progress, `Error: ${message}`);
    if (dbJob) await failJob(dbJob, message);
    // `failJob` devuelve los créditos; solo se reembolsa lo cobrado por este ejecutor.
    if (!dbJob && job.userId && job.creditsCharged > 0) {
      await refundCredits(job.userId, job.creditsCharged).catch(() => null);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/* ------------------------------------------------------------------ *
 * API pública del ejecutor
 * ------------------------------------------------------------------ */

export async function startEpisodeRender(input: {
  projectId: string;
  userId: string | null;
  episodePlan?: RpgEpisodePlan;
}): Promise<{ jobId: string; creditsCharged: number; balance: number | null; mode: "kaggle" | "local" }> {
  const projectId = String(input.projectId || "").trim();
  if (!projectId) throw new Error("Falta projectId.");

  // Se rechaza antes de cobrar: sin motor de ensamblaje no hay episodio.
  const environment = checkRenderEnvironment();
  if (!environment.ok) {
    throw Object.assign(new Error(environment.message || ASSEMBLY_REQUIRED_MESSAGE), {
      status: 503,
      environment: environment.missing,
    });
  }

  const gameState = await loadProjectGameState(projectId);
  const plan = input.episodePlan || gameState?.lastEpisode;
  if (!plan || !Array.isArray(plan.scenes) || plan.scenes.length === 0) {
    throw new Error("El proyecto no tiene un episodio planificado. Genera el episodio en el chat del modo RPG primero.");
  }

  const base: RpgGameState =
    gameState || ({ ...plan.campaignState, lastChoice: undefined } as RpgGameState);
  base.lastEpisode = plan;

  const cost = Math.max(1, plan.scenes.length) * config.credits.video;
  let charged = 0;
  let balance: number | null = null;

  if (input.userId && cost > 0) {
    const debit = await debitCredits(input.userId, cost);
    if (!debit.ok) {
      throw Object.assign(
        new Error(
          `Créditos insuficientes: necesitas ${cost} y tienes ${debit.balance ?? 0}.`
        ),
        { status: 402, balance: debit.balance, required: cost }
      );
    }
    charged = cost;
    balance = debit.balance;
  }

  const now = new Date().toISOString();
  // Contexto inmutable: `loadPersistedRender` lo recupera tras un cold start.
  const context = {
    modeId: "rpg",
    projectId,
    userId: input.userId,
    creditsCharged: charged,
    episodeTitle: plan.episodeTitle,
    scenes: plan.scenes.length,
    renderMode: environment.mode,
  };

  const dbJob = await createJob({
    userId: input.userId,
    kind: "video",
    provider: environment.mode === "kaggle" ? "rpg_kaggle" : "kaggle",
    prompt: `RPG_RENDER:${JSON.stringify(context)}`,
    creditsCharged: charged,
  });

  const job: RpgRenderJob = {
    jobId: dbJob.id,
    projectId,
    userId: input.userId,
    status: "running",
    phase: "queued",
    progress: 0,
    message: environment.mode === "kaggle" ? "Despachando el episodio a Kaggle." : "En cola local.",
    creditsCharged: charged,
    provider: environment.mode === "kaggle" ? "rpg_kaggle" : "local",
    kernelRef: null,
    phaseLog: [`${now} · queued · Episodio aceptado (${environment.mode}).`],
    createdAt: now,
    updatedAt: now,
  };

  if (environment.mode === "kaggle") {
    try {
      const { kernelRef } = await dispatchEpisodeKernel({
        jobId: job.jobId,
        projectId,
        userId: input.userId,
        plan,
        gameState: base,
        creditsCharged: charged,
      });
      job.kernelRef = kernelRef;
      job.message = "Episodio despachado a la GPU de Kaggle.";
      job.phaseLog.push(`${new Date().toISOString()} · queued · kernel ${kernelRef}`);
      dbJob.kernelRef = kernelRef;
      dbJob.status = "running";
      await saveJob(dbJob);
      remember(job);
      return { jobId: job.jobId, creditsCharged: charged, balance, mode: environment.mode };
    } catch (err: any) {
      const message = err?.message || "No se pudo despachar el episodio a Kaggle.";
      job.status = "failed";
      job.error = message;
      remember(job);
      // `failJob` devuelve los créditos cobrados en este despacho.
      await failJob(dbJob, message).catch(() => null);
      throw Object.assign(new Error(message), { status: 502 });
    }
  }

  remember(job);
  // Se ejecuta fuera del ciclo de la petición: el cliente consulta /status.
  void executeEpisode({ job, plan, gameState: base });

  return { jobId: job.jobId, creditsCharged: charged, balance, mode: environment.mode };
}
