/**
 * Conector del nodo SadTalker (Kaggle T4) para el modo RPG.
 *
 * Sigue el mismo patrón que el gateway Wan 2.2:
 *  - Descubre el nodo en `system_nodes` (`node_type = 'sadtalker'`, `online`).
 *  - Healthcheck antes de usarlo y corazón en `ai_jobs` (fila reservada) para
 *    que el watchdog del frontend vea actividad.
 *  - Envía el trabajo, sondea el estado y descarga el MP4 animado.
 */

import { config } from "../../lib/config.js";
import { storeAsset } from "../../lib/storage.js";
import { supabaseAdmin } from "../../lib/supabase.js";

/** Fila reservada en `ai_jobs` que representa el nodo SadTalker (igual patrón que Wan). */
export const SADTALKER_RESERVED_ID = "a0000000-0000-0000-0000-000000000003";

export interface SadtalkerNode {
  nodeId: string;
  nodeType: string;
  url: string;
  status: string;
  lastHeartbeat: string | null;
}

export interface TalkingPortraitInput {
  userId: string | null;
  jobId: string;
  /** frame0 ya compuesto (data URL, /media/... o http). */
  imageUrl: string;
  /** Voz TTS de la escena en WAV. */
  audioPath: string;
  /** Tiempo máximo de espera del trabajo. */
  timeoutMs?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function readBase64(url: string): Promise<string> {
  if (url.startsWith("data:")) return url.split(",")[1] || "";
  if (url.startsWith("/media/")) {
    const fs = await import("fs/promises");
    const path = await import("path");
    const buffer = await fs.readFile(path.join(config.mediaDir, url.replace("/media/", "")));
    return buffer.toString("base64");
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`No se pudo leer la imagen del nodo (${res.status}).`);
  return Buffer.from(await res.arrayBuffer()).toString("base64");
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, ms = 6000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Corazón en `system_nodes` y en `ai_jobs`: el watchdog ve el nodo activo. */
export async function touchSadtalkerNode(node?: SadtalkerNode | null): Promise<void> {
  const now = new Date().toISOString();
  const db = supabaseAdmin();
  if (db) {
    if (node?.nodeId) {
      await db
        .from("system_nodes")
        .update({ status: "online", last_heartbeat: now })
        .eq("node_id", node.nodeId);
    }
    await db.from("ai_jobs").upsert(
      {
        id: SADTALKER_RESERVED_ID,
        kind: "video",
        provider: "sadtalker_node",
        status: "running",
        input_url: node?.url || "",
        prompt: "Kaggle SadTalker Node - KEEPALIVE_CONFIRMED",
        updated_at: now,
      },
      { onConflict: "id" }
    );
  }
  if (node?.url) {
    await fetchWithTimeout(`${node.url}/ping`, { method: "POST" }, 5000).catch(() => null);
  }
}

async function markNodeOffline(nodeId: string): Promise<void> {
  const db = supabaseAdmin();
  if (!db) return;
  await db
    .from("system_nodes")
    .update({ status: "offline", last_heartbeat: new Date().toISOString() })
    .eq("node_id", nodeId);
}

/** Nodo SadTalker disponible y vivo, o `null`. */
export async function getSadtalkerNode(): Promise<SadtalkerNode | null> {
  const db = supabaseAdmin();
  if (!db) return null;

  const { data, error } = await db
    .from("system_nodes")
    .select("node_id, node_type, url, status, last_heartbeat")
    .eq("node_type", "sadtalker")
    .eq("status", "online")
    .order("last_heartbeat", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error || !data?.url) return null;

  const node: SadtalkerNode = {
    nodeId: String(data.node_id),
    nodeType: String(data.node_type),
    url: String(data.url).replace(/\/+$/, ""),
    status: String(data.status),
    lastHeartbeat: data.last_heartbeat ?? null,
  };

  try {
    const res = await fetchWithTimeout(`${node.url}/`, {}, 5000);
    if (!res.ok) throw new Error(`healthcheck ${res.status}`);
    return node;
  } catch {
    await markNodeOffline(node.nodeId);
    return null;
  }
}

/** Estado del nodo para el frontend y el watchdog. */
export async function sadtalkerStatus(): Promise<{
  online: boolean;
  nodeId: string | null;
  url: string | null;
  lastHeartbeat: string | null;
}> {
  const node = await getSadtalkerNode();
  return {
    online: Boolean(node),
    nodeId: node?.nodeId ?? null,
    url: node?.url ?? null,
    lastHeartbeat: node?.lastHeartbeat ?? null,
  };
}

/**
 * Anima el retrato con SadTalker y devuelve la URL del MP4 en el storage.
 * Lanza error si el nodo no está disponible o el trabajo falla: el ejecutor
 * cae al respaldo suave con Wan I2V.
 */
export async function animateTalkingPortrait(
  input: TalkingPortraitInput
): Promise<{ videoUrl: string; nodeUrl: string; jobId: string }> {
  const node = await getSadtalkerNode();
  if (!node) throw new Error("No hay nodo SadTalker online en system_nodes.");

  const fs = await import("fs/promises");
  const [image_b64, audioBuffer] = await Promise.all([readBase64(input.imageUrl), fs.readFile(input.audioPath)]);
  if (!image_b64) throw new Error("frame0 vacío: no se puede animar el retrato.");

  const submit = await fetchWithTimeout(
    `${node.url}/jobs/submit`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        image_b64,
        audio_b64: audioBuffer.toString("base64"),
        meta: { jobId: input.jobId },
      }),
    },
    30_000
  );
  if (!submit.ok) {
    const detail = await submit.text().catch(() => "");
    throw new Error(`SadTalker rechazó el trabajo (${submit.status}): ${detail.slice(0, 200)}`);
  }

  const submitted = (await submit.json()) as { job_id?: string };
  const remoteJobId = submitted.job_id;
  if (!remoteJobId) throw new Error("SadTalker no devolvió job_id.");

  await touchSadtalkerNode(node);

  const deadline = Date.now() + (input.timeoutMs ?? 20 * 60 * 1000);
  let lastStatus = "queued";
  while (Date.now() < deadline) {
    await sleep(5000);
    const res = await fetchWithTimeout(`${node.url}/jobs/${remoteJobId}/status`, {}, 10_000).catch(() => null);
    if (!res || !res.ok) {
      await sleep(5000);
      continue;
    }
    const data = (await res.json()) as { status?: string; error?: string };
    lastStatus = data.status || lastStatus;
    if (lastStatus === "completed") break;
    if (lastStatus === "failed") {
      throw new Error(`SadTalker falló: ${data.error || "sin detalle"}`);
    }
    // Cada sondeo cuenta como actividad: el watchdog no apaga el nodo en mitad del trabajo.
    if (Date.now() % 60_000 < 6000) await touchSadtalkerNode(node);
  }

  if (lastStatus !== "completed") {
    throw new Error(`SadTalker no terminó a tiempo (último estado: ${lastStatus}).`);
  }

  const download = await fetchWithTimeout(`${node.url}/jobs/${remoteJobId}/download`, {}, 180_000);
  if (!download.ok) throw new Error(`No se pudo descargar el video animado (${download.status}).`);

  const data = Buffer.from(await download.arrayBuffer());
  const videoUrl = await storeAsset({
    userId: input.userId,
    jobId: `${input.jobId}-sadtalker`,
    kind: "video",
    data,
    contentType: "video/mp4",
  });

  await touchSadtalkerNode(node);
  return { videoUrl, nodeUrl: node.url, jobId: remoteJobId };
}

/**
 * Apagado del nodo. Además de `/shutdown`, marca `offline` en `system_nodes`
 * para que ninguna otra petición lo use.
 */
export async function shutdownSadtalkerNode(reason = "FRONTEND_SHUTDOWN"): Promise<{
  success: boolean;
  message: string;
}> {
  const node = await getSadtalkerNode();
  const db = supabaseAdmin();
  const now = new Date().toISOString();

  if (node) {
    await fetchWithTimeout(
      `${node.url}/shutdown`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason }),
      },
      8000
    ).catch(() => null);
    await markNodeOffline(node.nodeId);
  }

  if (db) {
    await db.from("ai_jobs").upsert(
      {
        id: SADTALKER_RESERVED_ID,
        kind: "video",
        provider: "sadtalker_node",
        status: "done",
        input_url: node?.url || "",
        prompt: "Kaggle SadTalker Node - MANUAL_SHUTDOWN",
        updated_at: now,
      },
      { onConflict: "id" }
    );
  }

  return {
    success: true,
    message: node
      ? "Nodo SadTalker marcado offline y apagándose."
      : "No había nodo SadTalker online; estado marcado como offline.",
  };
}
