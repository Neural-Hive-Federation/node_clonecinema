import { Router } from "express";
import type { Project } from "../../../src/types.js";
import type {
  RpgCampaignState,
  RpgChoiceLetter,
  RpgChoiceOption,
  RpgEpisodePlan,
  RpgGameState,
} from "../../../src/modes/rpg/types.js";
import { generateWithFallback, getGenAI, parseJson } from "../../lib/gemini.js";
import { detectPlatform } from "../../lib/linkMeta.js";
import { resolveUser } from "../../lib/supabase.js";
import type { ModeHandlers, ModeModule } from "../types.js";
// Render y nodo se cargan con `import()` dentro de sus handlers: `executor`
// arrastra `fs`, `child_process` y `sharp`, y en Vercel ese peso al inicializar
// la función provoca `FUNCTION_INVOCATION_FAILED`. /chat debe quedar ligero.
import {
  RPG_ACT_BEATS,
  RPG_DEFAULTS,
  RPG_GENRE_DEFAULT,
  applyChoiceToCampaign,
  buildLocalEpisode,
  createCampaignState,
  normalizeEpisodePlan,
  rpgAnalyzePrompt,
  rpgDirectorPrompt,
  rpgLocalChatReply,
} from "./prompt.js";
import { rpgChatSchema, rpgEpisodePlanSchema } from "./schema.js";

/* ------------------------------------------------------------------ *
 * Módulo del modo (contrato común de server/modes)
 * ------------------------------------------------------------------ */

export const rpgModule: ModeModule = {
  id: "rpg",
  label: "RPG Interactivo",
  hint: "Aventuras por episodios con decisiones A/B/C y HUD",
  beats: RPG_ACT_BEATS,
  defaults: RPG_DEFAULTS,
  planSchema: rpgEpisodePlanSchema,
  chatSchema: rpgChatSchema,
  // El plan local del RPG es un episodio completo, no un storyboard de `Shot`.
  buildLocalPlan: (input) =>
    buildLocalEpisode({
      brief: input.brief,
      format: input.format,
      episodeNumber: 1,
    }),
  systemPrompt: ({ project }) => rpgDirectorPrompt({ project }),
  analyzePrompt: (ctx) => rpgAnalyzePrompt(ctx),
  localChatReply: (message) => rpgLocalChatReply(message),
};

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

const LETTERS: RpgChoiceLetter[] = ["A", "B", "C"];

function isLetter(value: unknown): value is RpgChoiceLetter {
  return typeof value === "string" && LETTERS.includes(value as RpgChoiceLetter);
}

function asGameState(value: any): RpgGameState | null {
  if (!value || typeof value !== "object") return null;
  if (!Array.isArray(value.hudStats) || !Array.isArray(value.flags)) return null;
  return value as RpgGameState;
}

const JSON_REPLY_RE = /^\s*[[{]/;

/**
 * Express 4 no atrapa el rechazo de un handler `async`: la promesa queda
 * suelta y Vercel mata la invocación (`FUNCTION_INVOCATION_FAILED`). Este
 * envoltorio convierte cualquier error en JSON 500.
 */
function safe<Req = any, Res = any>(handler: (req: Req, res: Res) => Promise<void> | void) {
  return async (req: Req, res: any) => {
    try {
      await handler(req, res);
    } catch (err: any) {
      console.error("[rpg] handler error:", err?.stack || err?.message || err);
      if (!res.headersSent) {
        res.status(500).json({
          success: false,
          modeId: "rpg",
          error: err?.message || "Error en el modo RPG.",
        });
      }
    }
  };
}

/**
 * El chat del RPG nunca debe mostrar JSON crudo en la burbuja.
 * Si el modelo devolvió el objeto serializado, se resume el episodio en texto.
 */
function cleanReply(reply: unknown, plan: RpgEpisodePlan): string {
  const text = typeof reply === "string" ? reply.trim() : "";
  if (text && !JSON_REPLY_RE.test(text) && !text.includes('"episodePlan"')) return text;
  return `Episodio ${plan.campaignState.episodeNumber} listo: ${plan.scenes.length} escenas, ${plan.choices.length} decisiones y HUD de ${plan.campaignState.hudStats.length} estadísticas.`;
}

/** El cliente puede mandar `messages`, `history` o solo `message`. */
function bodyMessages(body: any): any[] {
  if (Array.isArray(body?.messages)) return body.messages;
  if (Array.isArray(body?.history)) return body.history;
  if (typeof body?.message === "string" && body.message.trim()) {
    return [{ role: "user", content: body.message }];
  }
  return [];
}

type RpgReplyAction = "chat" | "episode";

/** El cliente puede forzar el tipo de respuesta; sin él decide el Director. */
function forcedAction(body: any): RpgReplyAction | null {
  if (body?.action === "chat") return "chat";
  if (body?.action === "episode" || body?.action === "generate_episode") return "episode";
  return null;
}

/**
 * Construye la respuesta del Director. Usa Gemini si hay clave; si no, el
 * motor local.
 *
 * `action: "chat"` devuelve solo texto: no toca `lastEpisode` ni `gameState`.
 * `action: "episode"` devuelve el episodio completo.
 * Nunca devuelve `plan`: ese campo dispararía applyPlan() en el cliente y
 * tocaría `projects.shots`, que este modo no usa.
 */
async function buildEpisode(body: any): Promise<{
  source: "gemini" | "local";
  action: RpgReplyAction;
  reply: string;
  episodePlan?: RpgEpisodePlan;
  warning?: string;
}> {
  const forced = forcedAction(body);
  const project: Project | null = body?.project || null;
  const previousCampaignState: RpgCampaignState | null =
    asGameState(body?.previousCampaignState) ||
    asGameState(body?.gameState) ||
    asGameState(project?.gameState);
  const selectedChoice: RpgChoiceOption | null = body?.selectedChoice || null;
  const episodeSeed: string | undefined = body?.episodeSeed || undefined;
  const brief: string = body?.brief || project?.brief || "";

  const localFallback = buildLocalEpisode({
    brief: brief || episodeSeed,
    universeGenre: body?.universeGenre || previousCampaignState?.universeGenre,
    globalVisualStyle: body?.globalVisualStyle || previousCampaignState?.globalVisualStyle,
    episodeNumber: previousCampaignState?.episodeNumber || 1,
    previousCampaignState,
    episodeSeed,
    format: body?.format || project?.format,
  });

  const ai = getGenAI();
  if (!ai) {
    if (forced === "chat") {
      const lastUser = [...bodyMessages(body)].reverse().find((m) => m.role === "user");
      return {
        source: "local",
        action: "chat",
        reply: `${rpgLocalChatReply(
          String(lastUser?.content || brief || "")
        )} ¿Aplico estos cambios y lo mando al Estudio, o seguimos afinando?`.trim(),
        warning:
          "Modo local activo: no hay GEMINI_API_KEY configurada. Conversación con el motor de plantillas.",
      };
    }
    return {
      source: "local",
      action: "episode",
      reply: cleanReply(
        `Episodio ${localFallback.campaignState.episodeNumber} generado con el motor local: ${localFallback.scenes.length} escenas, ${localFallback.choices.length} decisiones y HUD de ${localFallback.campaignState.hudStats.length} estadísticas. Configura GEMINI_API_KEY para que el Director escriba a medida.`,
        localFallback
      ),
      episodePlan: localFallback,
      warning:
        "Modo local activo: no hay GEMINI_API_KEY configurada. El episodio usa el motor Kitsune-RPG de plantillas.",
    };
  }

  try {
    const messages: any[] = bodyMessages(body);
    const history = messages.map((m: any) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.content || "") }],
    }));

    const parts: any[] = [];
    const attachments: string[] = Array.isArray(body?.attachments) ? body.attachments : [];
    for (const file of attachments.slice(0, 3)) {
      if (typeof file === "string" && file.startsWith("data:")) {
        const [meta, data] = file.split(",");
        const mimeType = meta.replace("data:", "").replace(";base64", "") || "image/jpeg";
        parts.push({ inlineData: { mimeType, data } });
      }
    }

    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const requestText =
      brief ||
      lastUser?.content ||
      `Genera el episodio ${localFallback.campaignState.episodeNumber} de la campaña RPG.`;

    const contents: any[] = history.length ? history : [{ role: "user", parts: [{ text: requestText }] }];
    if (parts.length) contents.push({ role: "user", parts });

    const response = await generateWithFallback(ai, {
      contents,
      config: {
        systemInstruction: rpgDirectorPrompt({
          project,
          previousCampaignState,
          selectedChoice,
          episodeSeed,
        }),
        responseMimeType: "application/json",
        responseSchema: rpgChatSchema,
      },
    });

    const parsed = parseJson<{ reply: string; action: string; episodePlan?: any }>(response.text, {
      reply: "No pude estructurar el episodio. ¿Reformulas la petición?",
      action: "chat",
    });

    // Solo el texto, sin episodio: el Estudio conserva el episodio actual.
    const wantsEpisode =
      forced === "episode" ||
      (forced !== "chat" &&
        (parsed.action === "episode" || parsed.action === "generate_episode"));

    if (!wantsEpisode) {
      const chatText =
        typeof parsed.reply === "string" && parsed.reply.trim() && !JSON_REPLY_RE.test(parsed.reply)
          ? parsed.reply.trim()
          : "¿Seguimos afinando el episodio o lo aplico tal como está y lo mando al Estudio?";
      return { source: "gemini", action: "chat", reply: chatText };
    }

    const episodePlan = normalizeEpisodePlan(parsed.episodePlan, localFallback);

    return {
      source: "gemini",
      action: "episode",
      reply: cleanReply(parsed.reply, episodePlan),
      episodePlan,
    };
  } catch (err: any) {
    console.error("rpg episode error:", err?.message);
    if (forced === "chat") {
      return {
        source: "local",
        action: "chat",
        reply: rpgLocalChatReply(brief || ""),
        warning: "El Director con IA falló. Respuesta del motor local.",
      };
    }
    return {
      source: "local",
      action: "episode",
      reply: cleanReply(
        `La IA no respondió (${err?.message || "error desconocido"}). Episodio generado con el motor local.`,
        localFallback
      ),
      episodePlan: localFallback,
      warning: "El Director RPG con IA falló. Se usó el motor Kitsune-RPG de plantillas.",
    };
  }
}

/* ------------------------------------------------------------------ *
 * Handlers
 * ------------------------------------------------------------------ */

const rpgChatHandler = async (req: any, res: any) => {
  const body = req.body || {};
  const result = await buildEpisode(body);

  // Conversación: sin episodio y sin gameState, para no pisar `lastEpisode`.
  if (result.action === "chat" || !result.episodePlan) {
    return res.json({
      mode: result.source,
      modeId: "rpg",
      action: "chat",
      reply: result.reply,
      warning: result.warning,
    });
  }

  res.json({
    mode: result.source,
    modeId: "rpg",
    action: "episode",
    reply: result.reply,
    episodePlan: result.episodePlan,
    gameState: { ...result.episodePlan.campaignState },
    warning: result.warning,
  });
};

/** Compat: /api/viral/analyze con mode="rpg" entrega el mismo episodio. */
const rpgAnalyzeHandler = async (req: any, res: any) => {
  const body = req.body || {};
  const result = await buildEpisode({
    ...body,
    action: "generate_episode",
    brief: body.brief || body.url || "",
  });
  if (!result.episodePlan) {
    return res.status(422).json({
      success: false,
      modeId: "rpg",
      error: result.reply || "El Director no devolvió un episodio.",
    });
  }
  res.json({
    mode: result.source,
    modeId: "rpg",
    action: "episode",
    platform: detectPlatform(String(body.url || "")),
    reply: result.reply,
    episodePlan: result.episodePlan,
    gameState: { ...result.episodePlan.campaignState },
    warning: result.warning,
  });
};

/** Aplica la decisión: deltas de HUD, afinidad, banderas y episodio N+1. */
const resolveChoiceHandler = async (req: any, res: any) => {
  const body = req.body || {};
  const gameState = asGameState(body.gameState);
  if (!gameState) {
    return res.status(400).json({ success: false, error: "Falta gameState válido (con hudStats)." });
  }
  if (!isLetter(body.letter)) {
    return res.status(400).json({ success: false, error: "letter debe ser \"A\", \"B\" o \"C\"." });
  }

  const choice: RpgChoiceOption | null = body.choice || null;
  if (choice && choice.letter !== body.letter) {
    return res.status(400).json({ success: false, error: "La opción enviada no coincide con la letra." });
  }

  const { gameState: nextState, applied, nextEpisodeSeed } = applyChoiceToCampaign(
    gameState,
    choice,
    body.letter
  );

  res.json({
    success: true,
    modeId: "rpg",
    gameState: nextState,
    applied,
    nextEpisodeSeed,
  });
};

/**
 * Lanza el render completo del episodio en segundo plano.
 * Responde de inmediato con el jobId: el cliente consulta /status/:jobId.
 */
const renderEpisodeHandler = async (req: any, res: any) => {
  const body = req.body || {};
  const projectId = String(body.projectId || "").trim();
  if (!projectId) {
    return res.status(400).json({ success: false, error: "Falta projectId." });
  }

  try {
    const { startEpisodeRender } = await import("./executor.js");
    const user = await resolveUser(req);
    const episodePlan: RpgEpisodePlan | undefined = body.episodePlan || undefined;
    const result = await startEpisodeRender({
      projectId,
      userId: user?.id ?? null,
      episodePlan,
    });
    return res.status(202).json({
      success: true,
      modeId: "rpg",
      jobId: result.jobId,
      renderMode: result.mode,
      creditsCharged: result.creditsCharged,
      balance: result.balance,
      routes: { status: `/api/modes/rpg/status/${result.jobId}` },
    });
  } catch (err: any) {
    const status =
      err?.status === 402 ? 402 : err?.status === 503 ? 503 : err?.status === 502 ? 502 : 400;
    return res.status(status).json({
      success: false,
      error: err?.message || "No se pudo iniciar el episodio.",
      balance: err?.balance,
      required: err?.required,
      // 503: el entorno no puede ensamblar (Vercel sin Python/FFmpeg).
      assemblyRequired: err?.status === 503,
      missing: err?.environment,
    });
  }
};

const renderStatusHandler = async (req: any, res: any) => {
  const jobId = String(req.params?.jobId || "");
  // Los módulos de render se cargan solo aquí, no en /chat.
  const { getEpisodeJob, loadPersistedRender } = await import("./executor.js");
  // La base es la fuente de verdad; la caché en memoria cubre el local sin DB.
  const persisted = await loadPersistedRender(jobId);
  const local = getEpisodeJob(jobId);

  if (!persisted && !local) {
    return res.status(404).json({ success: false, error: "Job no encontrado o expirado." });
  }

  // Episodios compilados en Kaggle: el kernel escribe fase/progreso en `ai_jobs`.
  if (persisted?.provider === "rpg_kaggle" && persisted.kernelRef) {
    const { pollCloudRender } = await import("./cloudRender.js");
    const state = await pollCloudRender(jobId, persisted.kernelRef);
    return res.json({
      success: state.status !== "failed",
      modeId: "rpg",
      jobId,
      projectId: persisted.projectId,
      source: "kaggle",
      renderMode: "kaggle",
      status: state.status,
      phase: state.phase,
      progress: state.progress,
      message: state.message,
      masterVideoUrl: state.masterVideoUrl,
      error: state.error,
      phaseLog: [],
      createdAt: persisted.createdAt,
      updatedAt: new Date().toISOString(),
    });
  }

  // En modo local la memoria manda; la fila solo cubre reinicios.
  const job = local || persisted!;
  return res.json({
    success: job.status !== "failed",
    modeId: "rpg",
    jobId: job.jobId,
    projectId: job.projectId,
    source: local ? "memory" : "ai_jobs",
    renderMode: "local",
    status: job.status,
    phase: job.phase,
    progress: job.progress,
    message: job.message,
    masterVideoUrl: job.masterVideoUrl || null,
    error: job.error || null,
    phaseLog: job.phaseLog,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  });
};

export const rpgHandlers: ModeHandlers = {
  chat: safe(rpgChatHandler),
  analyze: safe(rpgAnalyzeHandler),
};

/* ------------------------------------------------------------------ *
 * Router aislado: /api/modes/rpg/*
 * ------------------------------------------------------------------ */

export const rpgRouter = Router();

rpgRouter.get("/", (_req, res) => {
  res.json({
    id: rpgModule.id,
    label: rpgModule.label,
    hint: rpgModule.hint,
    beats: rpgModule.beats,
    defaults: rpgModule.defaults,
    defaultGenre: RPG_GENRE_DEFAULT.universeGenre,
    initialCampaign: createCampaignState(),
    routes: [
      "POST /chat",
      "POST /resolve-choice",
      "POST /analyze",
      "POST /render-episode",
      "GET /status/:jobId",
      "GET /node/status",
      "POST /node/shutdown",
    ],
  });
});

rpgRouter.post("/chat", safe(rpgChatHandler));
rpgRouter.post("/resolve-choice", safe(resolveChoiceHandler));
rpgRouter.post("/analyze", safe(rpgAnalyzeHandler));
rpgRouter.post("/render-episode", safe(renderEpisodeHandler));
rpgRouter.get("/status/:jobId", safe(renderStatusHandler));

/** Estado del nodo SadTalker: lo usa el watchdog del frontend. */
rpgRouter.get("/node/status", async (_req, res) => {
  try {
    const { sadtalkerStatus } = await import("./sadtalkerClient.js");
    const status = await sadtalkerStatus();
    res.json({ ...status, success: true, modeId: "rpg", service: "sadtalker" });
  } catch (err: any) {
    res.json({ success: false, online: false, error: err?.message || "No se pudo consultar el nodo." });
  }
});

/** Apagado desde el watchdog cuando el usuario no responde la cuenta regresiva. */
rpgRouter.post("/node/shutdown", async (req, res) => {
  const reason = String(req.body?.reason || "FRONTEND_SHUTDOWN");
  try {
    const { shutdownSadtalkerNode } = await import("./sadtalkerClient.js");
    const result = await shutdownSadtalkerNode(reason);
    res.json({ ...result, success: true, modeId: "rpg", service: "sadtalker" });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || "No se pudo apagar el nodo." });
  }
});
