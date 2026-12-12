import type { AnalyzeResponse, ChatResponse, CreditPackage, PlanPayload, TrendingResponse, TrendingWinner } from "../types";
import { getAccessToken } from "./supabase";

export class ApiError extends Error {
  status: number;
  code?: string;
  balance?: number;
  required?: number;

  constructor(message: string, status: number, data: any = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = data?.code;
    this.balance = typeof data?.balance === "number" ? data.balance : undefined;
    this.required = typeof data?.required === "number" ? data.required : undefined;
  }
}

export class PaymentRequiredError extends ApiError {
  constructor(message: string, data: any) {
    super(message, 402, data);
    this.name = "PaymentRequiredError";
  }
}

export class AuthRequiredError extends ApiError {
  constructor(message: string, data: any) {
    super(message, 401, data);
    this.name = "AuthRequiredError";
  }
}

export function isPaymentRequired(err: unknown): err is PaymentRequiredError {
  return err instanceof PaymentRequiredError || (err as any)?.status === 402;
}

async function authHeaders(): Promise<Record<string, string>> {
  const token = await getAccessToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    ...(init.body ? { "Content-Type": "application/json" } : {}),
    ...(await authHeaders()),
    ...((init.headers as Record<string, string>) || {}),
  };

  const res = await fetch(url, { ...init, headers });
  const data: any = await res.json().catch(() => ({}));

  if (!res.ok) {
    const message = data?.error || `Error ${res.status}`;
    if (res.status === 402) throw new PaymentRequiredError(message, data);
    if (res.status === 401) throw new AuthRequiredError(message, data);
    throw new ApiError(message, res.status, data);
  }

  return data as T;
}

function post<T>(url: string, body?: unknown): Promise<T> {
  return request<T>(url, body === undefined ? { method: "POST" } : { method: "POST", body: JSON.stringify(body) });
}

/* ------------------------------------------------------------------ *
 * Director / análisis
 * ------------------------------------------------------------------ */

export interface ChatTurn {
  role: string;
  content: string;
}

/**
 * Chat del modo RPG. Va directo a la ruta aislada del modo y devuelve
 * `{ reply, episodePlan, gameState }`; nunca un `plan` de planos.
 */
export function rpgChat(
  message: string,
  history: ChatTurn[],
  project: unknown,
  gameState?: unknown
): Promise<ChatResponse> {
  return post<ChatResponse>("/api/modes/rpg/chat", {
    mode: "rpg",
    action: "chat",
    message,
    history,
    project,
    gameState,
    previousCampaignState: gameState,
  });
}

export async function chat(
  messages: ChatTurn[],
  project: unknown,
  mode: string,
  attachments: string[],
  gameState?: unknown
): Promise<ChatResponse> {
  // El modo RPG tiene su propia ruta: así no pasa por el prompt lineal de clon/anuncio.
  if (mode === "rpg") {
    const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content || "";
    return post<ChatResponse>("/api/modes/rpg/chat", {
      mode: "rpg",
      action: "chat",
      message: lastUser,
      history: messages,
      project,
      gameState,
      previousCampaignState: gameState,
      attachments,
    });
  }

  try {
    return await post<ChatResponse>("/api/ai/chat", { messages, project, mode, attachments, action: "chat" });
  } catch {
    return await post<ChatResponse>("/api/viral/analyze?action=chat", { messages, project, mode, attachments, action: "chat" });
  }
}

export function analyzeLink(input: {
  url: string;
  brief: string;
  mode: string;
  format: string;
  duration: number;
  referenceImage?: string;
}): Promise<AnalyzeResponse> {
  return post<AnalyzeResponse>("/api/viral/analyze", input);
}

export function getTrendingWinners(): Promise<TrendingResponse> {
  return request<TrendingResponse>("/api/viral/trending");
}

export function updateTrendingStatus(
  id: string,
  status: "available" | "cloned" | "published"
): Promise<{ success: boolean }> {
  return post<{ success: boolean }>("/api/viral/trending/status", { id, status });
}

export async function generateSpeech(
  text: string,
  voice: string,
  options?: { pitch?: number; rate?: number; role?: string; characterName?: string }
): Promise<string> {
  const data = await post<{ success: boolean; audioUrl?: string | null; audioBase64?: string; mimeType?: string; error?: string }>(
    "/api/ai/speech",
    {
      text,
      voice,
      pitch: options?.pitch ?? 0,
      rate: options?.rate ?? 1.0,
      role: options?.role,
      characterName: options?.characterName,
      tone: "cinematic, intimate and confident"
    }
  );
  if (data.audioUrl) {
    return data.audioUrl;
  }
  if (!data.audioBase64) throw new Error(data.error || "Sin audio");
  return `data:${data.mimeType || "audio/wav"};base64,${data.audioBase64}`;
}

/* ------------------------------------------------------------------ *
 * Generación con créditos (Kaggle / Gemini)
 * ------------------------------------------------------------------ */

interface JobStatus {
  success: boolean;
  status?: string;
  done: boolean;
  imageUrl?: string;
  imageUrls?: string[];
  videoUrl?: string;
  error?: string;
}

const POLL_MS = 3000;
const MAX_QUEUE_IMAGE_MS = 6.5 * 60 * 1000; // Watchdog: 6.5 min de cola máxima (alineado con servidor 6 min)
const MAX_QUEUE_VIDEO_MS = 12 * 60 * 1000;  // Watchdog: 12 min de cola máxima para vídeo en Kaggle
const MAX_RUNNING_IMAGE_MS = 10.5 * 60 * 1000; // Watchdog: 10.5 min de ejecución máxima (cubre lotes 1-GPU de hasta 12 planos)
const MAX_RUNNING_VIDEO_MS = 30 * 60 * 1000; // Watchdog: 30 min de ejecución máxima para vídeo Wan 2.2

export async function waitForJobFull(
  jobId: string,
  kind: "image" | "video",
  signal?: AbortSignal,
  onStatusUpdate?: (status: string) => void
): Promise<JobStatus> {
  const started = Date.now();
  let runningStarted: number | null = null;
  let lastStatus = "";
  const maxQueueLimit = kind === "video" ? MAX_QUEUE_VIDEO_MS : MAX_QUEUE_IMAGE_MS;
  const maxRunningLimit = kind === "video" ? MAX_RUNNING_VIDEO_MS : MAX_RUNNING_IMAGE_MS;

  while (true) {
    if (signal?.aborted) {
      throw new Error("Generación cancelada por el usuario.");
    }
    const status = await request<JobStatus>(`/api/jobs/${encodeURIComponent(jobId)}`);

    if (status.error) throw new Error(status.error);
    if (status.done) {
      return status;
    }
    lastStatus = (status.status || "queued").toLowerCase();
    if (onStatusUpdate) {
      onStatusUpdate(lastStatus);
    }

    if (lastStatus === "running" && !runningStarted) {
      runningStarted = Date.now();
    }

    if (runningStarted) {
      if (Date.now() - runningStarted > maxRunningLimit) {
        throw new Error(`La tarea se excedió del tiempo límite en GPU (${Math.round(maxRunningLimit / 60000)} min).`);
      }
    } else {
      if (Date.now() - started > maxQueueLimit) {
        throw new Error(`La tarea superó el tiempo máximo de cola (${Math.round(maxQueueLimit / 60000)} min). Kaggle está saturado.`);
      }
    }

    if (signal?.aborted) {
      throw new Error("Generación cancelada por el usuario.");
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** Sondea un job hasta que termina. Devuelve la URL del artefacto. */
async function waitForJob(
  jobId: string,
  kind: "image" | "video",
  signal?: AbortSignal,
  onStatusUpdate?: (status: string) => void
): Promise<string> {
  const status = await waitForJobFull(jobId, kind, signal, onStatusUpdate);
  const url = kind === "image" ? status.imageUrl : status.videoUrl;
  if (url) return url;
  throw new Error("La tarea terminó sin entregar el archivo.");
}

export async function generateImage(
  prompt: string,
  aspectRatio: string,
  references?: { character?: string; location?: string; prop?: string },
  strength?: number,
  signal?: AbortSignal,
  onStatusUpdate?: (status: string) => void,
  negativePrompt?: string,
  autoRetry: boolean = false,
  mode?: string,
  engineMode?: "auto" | "creative_general" | "studio_exact" | "multiref_creative",
  onJobId?: (jobId: string) => void
): Promise<string> {
  if (signal?.aborted) throw new Error("Generación cancelada por el usuario.");
  const data = await post<{
    success: boolean;
    imageUrl?: string;
    jobId?: string;
    error?: string;
  }>("/api/generate/image", { prompt, aspectRatio, references, strength, negativePrompt, mode, engineMode });

  if (data.jobId && onJobId) onJobId(data.jobId);

  if (data.imageUrl) return data.imageUrl;
  if (data.jobId) {
    try {
      return await waitForJob(data.jobId, "image", signal, onStatusUpdate);
    } catch (err: any) {
      const isQueueTimeout =
        /tiempo m[áa]ximo de cola|cola estancada|cola congelada|kaggle est[áa] saturado|watchdog/i.test(
          err?.message || ""
        );
      if (autoRetry && isQueueTimeout && !signal?.aborted) {
        if (onStatusUpdate) {
          onStatusUpdate("Cola congelada detectada por Watchdog. Relanzando automáticamente sesión limpia...");
        }
        console.warn("[Watchdog Imagen] Relanzando tarea tras timeout de cola en Kaggle...");
        try {
          await cancelVideoJob(data.jobId);
        } catch {}
        return generateImage(
          prompt,
          aspectRatio,
          references,
          strength,
          signal,
          onStatusUpdate,
          negativePrompt,
          false,
          mode,
          engineMode,
          onJobId
        );
      }
      throw err;
    }
  }
  throw new Error(data.error || "Sin imagen");
}

export interface BatchImageRequestItem {
  shotId?: string;
  prompt: string;
  negativePrompt?: string;
  references?: { character?: string; location?: string; prop?: string };
  strength?: number;
}

/** Genera múltiples planos en UNA sola sesión GPU de Kaggle (1 cola + 1 carga de modelo). */
export async function generateImageBatch(
  batchItems: BatchImageRequestItem[],
  aspectRatio: string,
  signal?: AbortSignal,
  onStatusUpdate?: (status: string) => void,
  mode?: string,
  engineMode?: "auto" | "creative_general" | "studio_exact" | "multiref_creative",
  onJobId?: (jobId: string) => void
): Promise<string[]> {
  if (signal?.aborted) throw new Error("Generación cancelada por el usuario.");
  if (!batchItems.length) return [];

  const data = await post<{
    success: boolean;
    jobId?: string;
    imageUrls?: string[];
    imageUrl?: string;
    error?: string;
  }>("/api/generate/image", {
    batchItems,
    aspectRatio,
    mode,
    engineMode,
  });

  if (data.jobId && onJobId) onJobId(data.jobId);
  if (Array.isArray(data.imageUrls) && data.imageUrls.length > 0) {
    return data.imageUrls;
  }
  if (data.jobId) {
    const status = await waitForJobFull(data.jobId, "image", signal, onStatusUpdate);
    if (Array.isArray(status.imageUrls) && status.imageUrls.length > 0) {
      return status.imageUrls;
    }
    if (status.imageUrl) {
      return [status.imageUrl];
    }
  }
  throw new Error(data.error || "El lote en GPU terminó sin entregar imágenes.");
}

export async function generateImageVariations(
  prompt: string,
  aspectRatio: string = "1:1",
  count: number = 4,
  negativePrompt?: string,
  signal?: AbortSignal,
  onStatusUpdate?: (status: string) => void,
  autoRetry: boolean = false
): Promise<string[]> {
  const data = await post<{
    success: boolean;
    jobId?: string;
    imageUrl?: string;
    imageUrls?: string[];
    error?: string;
  }>("/api/generate/image", { prompt, aspectRatio, count, negativePrompt });

  if (Array.isArray(data.imageUrls) && data.imageUrls.length > 0) {
    return data.imageUrls;
  }
  if (data.imageUrl && count <= 1) return [data.imageUrl];
  if (data.jobId) {
    try {
      const status = await waitForJobFull(data.jobId, "image", signal, onStatusUpdate);
      if (Array.isArray(status.imageUrls) && status.imageUrls.length > 0) {
        return status.imageUrls;
      }
      if (status.imageUrl) return [status.imageUrl];
    } catch (err: any) {
      const isQueueTimeout =
        /tiempo m[áa]ximo de cola|cola estancada|cola congelada|kaggle est[áa] saturado|watchdog/i.test(
          err?.message || ""
        );
      if (autoRetry && isQueueTimeout && !signal?.aborted) {
        if (onStatusUpdate) {
          onStatusUpdate("Cola congelada detectada por Watchdog. Relanzando casting...");
        }
        console.warn("[Watchdog Imagen] Relanzando variaciones tras timeout de cola en Kaggle...");
        try {
          await cancelVideoJob(data.jobId);
        } catch {}
        return generateImageVariations(prompt, aspectRatio, count, negativePrompt, signal, onStatusUpdate, false);
      }
      throw err;
    }
  }
  throw new Error(data.error || "Sin imágenes generadas");
}

export function startVideo(
  prompt: string,
  aspectRatio: string,
  imageUrl?: string,
  durationSeconds?: number
): Promise<{ success?: boolean; jobId?: string; operationName?: string; error?: string }> {
  return post("/api/generate/video", { prompt, aspectRatio, imageUrl, durationSeconds });
}

/** Acepta tanto jobs de Kaggle como operaciones de Veo. */
export function videoStatus(id: string) {
  return request<{
    success: boolean;
    done: boolean;
    status?: string;
    isQueued?: boolean;
    message?: string;
    videoUrl?: string;
    error?: string;
  }>(`/api/jobs/${encodeURIComponent(id)}`);
}

/** Cancela un trabajo de renderizado en curso */
export function cancelVideoJob(id: string) {
  return post<{ success: boolean; cancelled: boolean; message?: string }>(
    `/api/jobs/${encodeURIComponent(id)}`,
    { action: "cancel" }
  );
}

/* ------------------------------------------------------------------ *
 * Cuenta, créditos y pagos
 * ------------------------------------------------------------------ */

export interface MeResponse {
  authenticated: boolean;
  user?: {
    id: string;
    email: string | null;
    fullName: string | null;
    avatarUrl: string | null;
    plan: string;
  };
  credits: number | null;
  billingEnabled: boolean;
  accountsEnabled: boolean;
  anonymousGeneration: boolean;
  costs: { image: number; video: number };
}

export function getMe(): Promise<MeResponse> {
  return request<MeResponse>("/api/account/me");
}

export function getPackages(): Promise<{
  packages: CreditPackage[];
  currency: string;
  billingEnabled: boolean;
}> {
  return request("/api/wompi/packages");
}

export function createCheckout(packageId: string): Promise<{
  success: boolean;
  checkoutUrl: string;
  reference: string;
  package: CreditPackage;
}> {
  return post("/api/wompi/checkout", { packageId });
}

export function checkPayment(reference: string): Promise<{
  status: string;
  credited?: number;
  balance?: number;
  package?: CreditPackage;
}> {
  return request(`/api/wompi/status?reference=${encodeURIComponent(reference)}`);
}

export function isPlan(value: unknown): value is PlanPayload {
  return !!value && typeof value === "object" && Array.isArray((value as any).shots);
}
