import type { Request, Response } from "express";
import { generateWithFallback, getGenAI, parseJson } from "../lib/gemini.js";
import { detectPlatform, fetchOEmbed } from "../lib/linkMeta.js";
import { detectScoutSearch, runScoutSearch } from "../lib/scout.js";
import { wantsPlan } from "./shared.js";
import type { ModeModule, SourceMeta } from "./types.js";

/**
 * Motor HTTP genérico de un modo. No conoce condiciones de modo: todo lo que
 * cambia entre modos entra por `mode` (prompt, beats, esquema, motor local).
 */
export function createModeHandler(mode: ModeModule, kind: "chat" | "analyze") {
  return kind === "chat" ? chatHandler(mode) : analyzeHandler(mode);
}

function chatHandler(mode: ModeModule) {
  return async (req: Request, res: Response) => {
    const { messages = [], project = null, attachments = [] } = req.body || {};
    const lastUser = [...messages].reverse().find((m: any) => m.role === "user");
    const userText: string = lastUser?.content || "";

    // Búsqueda personalizada del Scout (infraestructura compartida, no prompt de modo).
    const scoutQuery = detectScoutSearch(userText);
    if (scoutQuery) {
      try {
        console.log(`[director:${mode.id}] Intención de búsqueda de Scout detectada para: "${scoutQuery}"`);
        const result = await runScoutSearch(scoutQuery);
        if (result && result.winners && result.winners.length > 0) {
          const winnersList = result.winners
            .slice(0, 3)
            .map(
              (w: any, idx: number) =>
                `**${idx + 1}. ${w.title}** (${w.author}) · ${w.views} vistas · ${w.likes} likes`
            )
            .join("\n");

          const reply = `🎯 ¡Entendido Wily! Puse a trabajar al **Scout Brain** para rastrear las tendencias más calientes de los últimos 7 días sobre: **«${scoutQuery}»**.\n\nEncontré ${result.winners.length} videos ganadores en plena explosión algorítmica:\n${winnersList}\n\n⚡ **Actualicé la parrilla de tu radar arriba**. Puedes abrir las curvas predictivas o tocar **«Clonar este ganador»** para empezar a construir la versión generada por IA.`;

          res.json({
            mode: "scout",
            action: "scout_search",
            modeId: mode.id,
            query: scoutQuery,
            reply,
            winners: result.winners,
            telemetry: result.telemetry,
          });
          return;
        }
      } catch (err: any) {
        console.error(`[director:${mode.id}] Error en búsqueda personalizada de Scout:`, err?.message);
      }
    }

    const ai = getGenAI();

    if (!ai) {
      // Sin clave seguimos siendo útiles: el motor local del modo arma el plan completo.
      if (wantsPlan(userText)) {
        const brief =
          userText.trim().length > 25 ? userText : project?.brief || project?.logline || userText;
        const plan = mode.buildLocalPlan({ brief });
        res.json({
          mode: "local",
          action: "plan",
          modeId: mode.id,
          reply: `Plan generado con el motor local: ${plan.shots.length} planos, ${plan.duration}s en formato ${plan.format}. Ya está en el estudio; configuremos GEMINI_API_KEY cuando quieras que el director escriba a medida.`,
          plan,
          warning:
            "Modo local activo: no hay GEMINI_API_KEY configurada. El plan usa el motor de plantillas de CloneCinema.",
        });
        return;
      }
      res.json({
        mode: "local",
        action: "chat",
        modeId: mode.id,
        reply: mode.localChatReply(userText),
        warning:
          "Modo local activo: no hay GEMINI_API_KEY configurada. La conversación es guiada, no generativa.",
      });
      return;
    }

    try {
      const history = (messages || []).map((m: any) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: String(m.content || "") }],
      }));

      const parts: any[] = [];
      for (const file of attachments.slice(0, 3)) {
        if (typeof file === "string" && file.startsWith("data:")) {
          const [meta, data] = file.split(",");
          const mimeType = meta.replace("data:", "").replace(";base64", "") || "image/jpeg";
          parts.push({ inlineData: { mimeType, data } });
        }
      }

      const contents: any[] = history.length
        ? history
        : [{ role: "user", parts: [{ text: userText || "Hola" }] }];
      if (parts.length) {
        contents.push({ role: "user", parts });
      }

      const response = await generateWithFallback(ai, {
        contents,
        config: {
          systemInstruction: mode.systemPrompt({ project }),
          responseMimeType: "application/json",
          responseSchema: mode.chatSchema,
        },
      });

      const parsed = parseJson<{ reply: string; action: string; plan?: any }>(response.text, {
        reply: "No pude estructurar la respuesta. ¿Reformulas la petición?",
        action: "chat",
      });

      res.json({
        mode: "gemini",
        modeId: mode.id,
        reply: parsed.reply,
        action: parsed.action === "plan" && parsed.plan ? "plan" : "chat",
        plan: parsed.action === "plan" ? parsed.plan : undefined,
      });
    } catch (err: any) {
      console.error(`chat error [${mode.id}]:`, err?.message);
      res.json({
        mode: "local",
        action: "chat",
        modeId: mode.id,
        reply: mode.localChatReply(userText),
        warning: `La IA no respondió (${err?.message || "error desconocido"}). Respuesta del motor local.`,
      });
    }
  };
}

function analyzeHandler(mode: ModeModule) {
  return async (req: Request, res: Response) => {
    const {
      url = "",
      brief = "",
      format = "9:16",
      duration = mode.defaults.duration,
      referenceImage,
    } = req.body || {};

    const platform = detectPlatform(String(url));
    const meta = url ? await fetchOEmbed(String(url), platform) : null;
    const sourceMeta: SourceMeta = {
      url: String(url || ""),
      platform,
      title: meta?.title,
      author: meta?.author,
      thumbnail: meta?.thumbnail,
      note: meta
        ? "Metadatos públicos del video. El ritmo se reconstruye a partir de tu descripción y la referencia visual."
        : url
        ? `No se pudieron leer metadatos públicos de ${platform}. El análisis se apoya en tu descripción y en la imagen de referencia.`
        : "Análisis sin enlace: se trabaja solo con tu descripción y la referencia visual.",
    };

    const localInput = {
      brief: brief || `Material de referencia para el modo ${mode.label}`,
      format,
      duration: Number(duration) || mode.defaults.duration,
      sourceUrl: url,
      sourceTitle: meta?.title,
    };

    const ai = getGenAI();
    if (!ai) {
      const plan = mode.buildLocalPlan(localInput);
      res.json({
        mode: "local",
        modeId: mode.id,
        sourceMeta,
        viralDNA: plan.viralDNA,
        plan,
        warning:
          "Modo local: estructura generada con el motor de plantillas de CloneCinema. Configura GEMINI_API_KEY para analizar la portada y escribir un plan a medida.",
      });
      return;
    }

    try {
      const contents: any = [
        {
          role: "user",
          parts: [
            {
              text: mode.analyzePrompt({
                url: String(url || ""),
                brief,
                platform,
                meta,
                format,
                duration: Number(duration) || mode.defaults.duration,
              }),
            },
          ],
        },
      ];

      if (typeof referenceImage === "string" && referenceImage.startsWith("data:")) {
        const [metaPart, data] = referenceImage.split(",");
        const mimeType = metaPart.replace("data:", "").replace(";base64", "") || "image/jpeg";
        contents[0].parts.push({ inlineData: { mimeType, data } });
      }

      const response = await generateWithFallback(ai, {
        contents,
        config: {
          systemInstruction:
            "Eres analista de contenido viral y director de video. Describes estructura, no contenido ilegal. Nunca afirmas haber visto el video completo.",
          responseMimeType: "application/json",
          responseSchema: mode.planSchema,
        },
      });

      const plan: any = parseJson(response.text, null);
      if (!plan) throw new Error("Respuesta sin plan válido");

      res.json({
        mode: "gemini",
        modeId: mode.id,
        sourceMeta,
        viralDNA: plan.viralDNA,
        plan,
      });
    } catch (err: any) {
      console.error(`analyze error [${mode.id}]:`, err?.message);
      const plan = mode.buildLocalPlan(localInput);
      res.json({
        mode: "local",
        modeId: mode.id,
        sourceMeta,
        viralDNA: plan.viralDNA,
        plan,
        warning: `El análisis con IA falló (${err?.message || "error"}). Se usó el motor local.`,
      });
    }
  };
}
