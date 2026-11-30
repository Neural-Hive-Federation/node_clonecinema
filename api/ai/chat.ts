import { GoogleGenAI } from "@google/genai";
import type { PlanPayload } from "../../src/types";

function getGeminiClient(): GoogleGenAI | null {
  const apiKey =
    process.env.GEMINI_API_KEY ||
    process.env.VITE_GEMINI_API_KEY ||
    "";
  if (!apiKey) return null;
  return new GoogleGenAI({ apiKey });
}

export default async function handler(req: any, res: any) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const { messages = [], project, mode = "ad", attachments = [] } = req.body || {};

    const lastUserMessage = [...messages].reverse().find((m: any) => m.role === "user")?.content || "";
    const isScoutSearch = /(busca|buscar|búscame|encuentra|rastrea|quiero que me busques|video viral|tendencias)/i.test(lastUserMessage);

    const ai = getGeminiClient();
    if (!ai) {
      // Fallback local amigable si falta API Key
      return res.status(200).json({
        reply: "¡Hola! Soy tu Director de CloneCinema. Estoy listo para ayudarte a crear el anuncio perfecto para tu negocio o producto. Cuéntame: ¿De qué trata tu producto, cuál es tu cliente ideal y qué te gustaría destacar de él? (También puedes subir fotos de tu producto con el botón de imagen abajo).",
        mode: "local",
      });
    }

    // Determinar si el usuario pide generar el plan o sólo está dialogando/consultando
    const isPlanRequest = /(crea|crear|genera|generar|haz|armar|monta|diseña|guion|plan|anuncio|spot|promocionar|listo|empecemos)/i.test(lastUserMessage) &&
      lastUserMessage.length > 25 &&
      !lastUserMessage.startsWith("¿Hola");

    const systemPrompt = `Eres el DIRECTOR EJECUTIVO DE CLONECINEMA (Serie X Elite), la IA de dirección cinematográfica y estrategia publicitaria más avanzada del mundo.
Tu misión en MODO "${mode.toUpperCase()}" es ayudar al usuario a concebir, estructurar y dirigir ANUNCIOS EN VIDEO VIRALES Y DE ALTO IMPACTO (o adaptaciones cinematográficas) para promocionar su negocio, producto o servicio.

TU METODOLOGÍA COMO DIRECTOR DE ANUNCIOS:
1. DIÁLOGO Y EXPLORACIÓN INTELIGENTE:
   - Identifica el producto/servicio, su propuesta de valor única, su público objetivo y el dolor o deseo que resuelve.
   - Si el usuario te saluda o describe vagamente su idea, sé empático, persuasivo y hazle 2 o 3 preguntas quirúrgicas para definir el gancho, el nicho y el estilo (ej: Demostración visual, Problema-Solución, Antes y Después, o Storytelling emocional).
   - Si el usuario subió imágenes del producto, analízalas y haz referencia directa a sus características visuales (diseño, colores, empaque).

2. GENERACIÓN DE PLAN CINEMATOGRÁFICO (PlanPayload):
   - Si el usuario te da suficiente información sobre su producto o pide explícitamente armar el anuncio/guion, genera una respuesta cálida y analítica Y ADEMÁS un objeto JSON "plan" completo.
   - El anuncio debe dividirse en 3 a 5 planos cinematográficos (cada plano de 3 a 4 segundos, duración total 15-20s para formato vertical 9:16).
   - Cada plano debe tener:
     * camera: movimiento de cámara cinematográfico (ej: "Dolly in lento hacia el producto con iluminación lateral").
     * action: descripción visual clara.
     * voiceover: locución persuasiva en español, corta y contundente que quepa en los segundos del plano.
     * imagePrompt y videoPrompt: prompts ultra-detallados en inglés para Wan 2.1 I2V y Flux con calidad hiperrealista 8K.
     * characterId, locationId, propId vinculados.

ESTRUCTURA DE RESPUESTA REQUERIDA (JSON):
Responde ÚNICAMENTE con un JSON válido con este esquema:
{
  "reply": "Tu mensaje conversacional como Director al usuario en Markdown, explicando la visión creativa, los ganchos seleccionados y los siguientes pasos.",
  "action": "${isScoutSearch ? "scout_search" : "none"}",
  "plan": null // Opcional: si ya se definió el anuncio, incluye aquí el objeto PlanPayload completo. Si es solo diálogo previo, déjalo en null.
}

Si decides generar el "plan", debe seguir esta estructura exacta:
{
  "title": "string",
  "logline": "string",
  "mode": "${mode}",
  "format": "${project?.format || "9:16"}",
  "duration": 15,
  "style": "Cinematográfico Hiperrealista 8K, iluminación volumétrica de estudio publicitario",
  "viralDNA": {
    "hook": "string (Gancho visual y verbal de los primeros 2 segundos)",
    "pattern": "Problema -> Demostración Héroe -> Transformación -> CTA",
    "retentionTricks": ["Corte dinámico a los 2s", "Texto en pantalla de alto contraste", "SFX de impacto sonoro"],
    "cta": "Llamado a la acción final directo",
    "retentionScore": 96
  },
  "characters": [
    { "id": "char-hero", "name": "Cliente Ideal / Presentador", "role": "Protagonista", "description": "Descripción física y vestuario", "color": "#c8fa5a" }
  ],
  "locations": [
    { "id": "loc-main", "name": "Set del Producto", "description": "Escenario elegante de alta gama con iluminación publicitaria", "timeOfDay": "Día", "color": "#06b6d4" }
  ],
  "props": [
    { "id": "prop-product", "name": "Producto Héroe", "description": "El producto del usuario en primer plano", "category": "Elemento Héroe", "color": "#eab308" }
  ],
  "shots": [
    {
      "number": 1,
      "title": "Gancho de Alto Impacto",
      "seconds": 4,
      "camera": "Close-up con iluminación dramática",
      "action": "Presentación impactante del problema o del producto",
      "voiceover": "Locución directa que atrapa la atención en 3 segundos.",
      "imagePrompt": "Detailed commercial product photography, 8k, cinematic lighting, vertical 9:16",
      "videoPrompt": "Dynamic camera push towards product with soft smoke and studio lighting",
      "characterId": "char-hero",
      "locationId": "loc-main",
      "propId": "prop-product",
      "sfx": "Sub-bass impact hook",
      "music": "Beat moderno comercial"
    }
  ],
  "audio": {
    "narration": "Texto unificado de la voz en off",
    "voice": "Fenrir",
    "music": "Upbeat Commercial Drive",
    "bpm": "124"
  },
  "publish": {
    "caption": "Copy persuasivo para redes",
    "hashtags": ["#Negocio", "#ViralAd", "#Emprendimiento", "#Reels", "#TikTokAds"],
    "platforms": [
      { "platform": "TikTok", "copy": "Copy para TikTok", "hook": "Gancho 2s" },
      { "platform": "Instagram Reels", "copy": "Copy para Instagram", "hook": "Gancho 2s" }
    ]
  }
}`;

    // Construir partes multimodales para Gemini
    const contents: any[] = [];
    
    // Historial previo
    const recentMessages = (messages || []).slice(-6);
    let convoContext = "";
    for (const m of recentMessages) {
      convoContext += `${m.role === "user" ? "USUARIO" : "DIRECTOR"}: ${m.content}\n\n`;
    }

    const promptText = `${systemPrompt}\n\n--- CONVERSACIÓN ACTUAL ---\n${convoContext}\nUSUARIO: ${lastUserMessage}\n\nDIRECTOR:`;

    const parts: any[] = [{ text: promptText }];

    // Añadir adjuntos de imágenes si el usuario subió fotos del producto
    if (Array.isArray(attachments)) {
      for (const att of attachments) {
        if (typeof att === "string" && att.startsWith("data:image/")) {
          const match = att.match(/^data:(image\/[a-zA-Z]+);base64,(.+)$/);
          if (match) {
            parts.push({
              inlineData: {
                mimeType: match[1],
                data: match[2],
              },
            });
          }
        }
      }
    }

    const resAi = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [{ role: "user", parts }],
      config: {
        responseMimeType: "application/json",
        temperature: 0.7,
      },
    });

    const outputText = resAi.text || "";
    try {
      const parsed = JSON.parse(outputText);
      return res.status(200).json({
        reply: parsed.reply || outputText,
        plan: parsed.plan || undefined,
        action: parsed.action || (isScoutSearch ? "scout_search" : undefined),
        mode: "gemini",
      });
    } catch {
      return res.status(200).json({
        reply: outputText,
        mode: "gemini",
      });
    }
  } catch (err: any) {
    console.error("Error en /api/ai/chat:", err);
    return res.status(200).json({
      reply: "Hubo un pequeño contratiempo al procesar tu solicitud con el Director. Cuéntame directamente: ¿Cuál es el nombre de tu producto y a qué público quieres dirigir el anuncio?",
      mode: "local",
      warning: err?.message || String(err),
    });
  }
}
