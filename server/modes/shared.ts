import { Type } from "@google/genai";
import type { Beat, LocalPlanInput, Mode } from "./types.js";

/* ------------------------------------------------------------------ *
 * Brief: quita la orden y deja el sujeto
 * ------------------------------------------------------------------ */

/**
 * Quita la orden y deja el sujeto: «genera un plan para mi botella» -> «mi botella».
 * Así el brief no contamina guion, voz en off ni prompts.
 */
export function normalizeBrief(brief: string): string {
  return brief
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\b(por favor|hola|buenas)\b/gi, " ")
    .replace(
      /^(genera|generar|crea|crear|haz|hacer|arma|armar|escribe|escribir|monta|quiero|necesito|dame)\s+(me\s+)?/i,
      ""
    )
    .replace(
      /^(un|una|el|la|mi|mis|los|las)?\s*(anuncio|v[ií]deo|video|spot|comercial|plan|cap[ií]tulo|saga|historia|reel|short|clip|clon)\s*(para|de|sobre|con|del|de la)?\s*/i,
      ""
    )
    .replace(/^(un|una|el|la|mi|mis)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function titleFromBrief(brief: string, fallback: string): string {
  const clean = normalizeBrief(brief);
  if (!clean) return fallback;
  const words = clean.split(" ").slice(0, 6).join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Detecta si el mensaje pide un plan completo o solo conversación.
 * Es lógica de intención, no de dominio: sirve igual en los tres modos.
 */
export function wantsPlan(message: string): boolean {
  const m = message.toLowerCase();
  const verb = /(genera|generar|crea|crear|haz|hacer|arma|armar|reescribe|rehaz|escribe|monta|nuevo|nueva)/.test(m);
  const object =
    /(plan|video|vídeo|anuncio|spot|comercial|cap[ií]tulo|saga|historia|guion|guión|storyboard|story|reel|short|clip|clon)/.test(
      m
    );
  return verb && object;
}

/**
 * Respuestas conversacionales que no dependen del dominio del modo.
 * Devuelve `null` cuando el tema sí es específico y el modo debe responder.
 */
export function genericChatReply(message: string): string | null {
  const m = message.toLowerCase();
  if (/gancho|hook|primeros|inicio/.test(m)) {
    return "El gancho se decide en 24 frames. Empieza por el resultado, no por el contexto: muestra el objeto ya transformado y recién después explica cómo. Si en el segundo 2 el espectador ya sabe todo, lo perdió.";
  }
  if (/musica|música|audio|sonido|ritmo/.test(m)) {
    return "Regla práctica: el sonido entra un frame antes del corte para que el ojo no note la costura. En los primeros 5 s usa percusión seca sin melodía; la melodía aparece recién cuando el beneficio ya está en cuadro.";
  }
  if (/personaje|actor|rostro|protagonista/.test(m)) {
    return "Para que un personaje se sostenga entre tomas necesitas tres vistas coherentes: frontal neutra, tres cuartos y perfil, con la misma ropa y la misma luz. Eso es lo que evita que la IA invente una cara nueva en cada plano.";
  }
  if (/precio|cu[aá]nto cuesta|suscrip|pago|tarifa|membres|plan de pago|planes de pago/.test(m)) {
    return "El plan gratuito sirve para probar el flujo completo: un video de 15 s con storyboard y prompts. Los planes pagos desbloquean renders largos y marcas de agua fuera. Puedo dejarte el kit de publicación listo mientras decides.";
  }
  if (/hola|buenas|qué tal|qué puedes|ayuda/.test(m)) {
    return "Puedo clonar la estructura de un video viral y cambiar lo que tú elijas, construir un anuncio desde una idea o un producto, o escribir una saga por capítulos con storyboard. Dime el objetivo y armo el plan completo.";
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Esquema Gemini del plan
 * ------------------------------------------------------------------ */

export const PLAN_REQUIRED = [
  "title",
  "logline",
  "mode",
  "format",
  "duration",
  "style",
  "references",
  "shots",
  "characters",
  "locations",
  "props",
  "audio",
];

/**
 * Propiedades del plan. El enum de `mode` se fija al modo dueño del esquema:
 * un plan de un modo nunca puede declarar otro modo.
 */
export function planProperties(mode: Mode) {
  return {
    title: { type: Type.STRING },
    logline: { type: Type.STRING },
    mode: { type: Type.STRING, enum: [mode] },
    format: { type: Type.STRING, enum: ["9:16", "16:9", "1:1"] },
    duration: { type: Type.NUMBER, description: "Duración total en segundos" },
    style: { type: Type.STRING, description: "Estilo visual en español" },
    viralDNA: {
      type: Type.OBJECT,
      properties: {
        hook: { type: Type.STRING, description: "Los primeros 2 segundos, literal" },
        pattern: { type: Type.STRING, description: "El patrón que se replica" },
        beats: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              at: { type: Type.STRING, description: "Marca de tiempo, ej. 0-2s" },
              label: { type: Type.STRING },
              why: { type: Type.STRING, description: "Por qué retiene al espectador" },
            },
            required: ["at", "label", "why"],
          },
        },
        retentionTricks: { type: Type.ARRAY, items: { type: Type.STRING } },
        cta: { type: Type.STRING },
      },
      required: ["hook", "pattern", "beats", "retentionTricks", "cta"],
    },
    references: {
      type: Type.ARRAY,
      description: "Elementos del material fuente que se conservan o se reemplazan",
      items: {
        type: Type.OBJECT,
        properties: {
          kind: {
            type: Type.STRING,
            enum: ["character", "product", "location", "prop", "logo", "text"],
          },
          name: { type: Type.STRING },
          description: { type: Type.STRING },
          keep: { type: Type.BOOLEAN, description: "true = se conserva, false = se reemplaza" },
          replaceWith: { type: Type.STRING, description: "Qué lo reemplaza, si aplica" },
        },
        required: ["kind", "name", "description", "keep"],
      },
    },
    shots: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          number: { type: Type.INTEGER },
          title: { type: Type.STRING },
          seconds: { type: Type.NUMBER },
          camera: { type: Type.STRING, description: "Plano y movimiento de cámara" },
          action: { type: Type.STRING },
          dialogue: { type: Type.STRING },
          voiceover: { type: Type.STRING },
          sfx: { type: Type.STRING },
          music: { type: Type.STRING },
          onScreenText: { type: Type.STRING },
          imagePrompt: {
            type: Type.STRING,
            description: "Prompt EN INGLÉS para generar el keyframe",
          },
          videoPrompt: {
            type: Type.STRING,
            description: "Prompt EN INGLÉS de movimiento para el modelo de video",
          },
        },
        required: [
          "number",
          "title",
          "seconds",
          "camera",
          "action",
          "imagePrompt",
          "videoPrompt",
        ],
      },
    },
    characters: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING },
          role: { type: Type.STRING },
          description: { type: Type.STRING },
          wardrobe: { type: Type.STRING },
          color: { type: Type.STRING, description: "Hex, ej. #8b5cf6" },
        },
        required: ["name", "role", "description", "color"],
      },
    },
    locations: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING },
          description: { type: Type.STRING },
          timeOfDay: { type: Type.STRING },
          color: { type: Type.STRING },
        },
        required: ["name", "description", "timeOfDay", "color"],
      },
    },
    props: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING },
          description: { type: Type.STRING },
          category: { type: Type.STRING },
          color: { type: Type.STRING },
        },
        required: ["name", "description", "category"],
      },
    },
    audio: {
      type: Type.OBJECT,
      properties: {
        narration: { type: Type.STRING, description: "Guion de narración o VO completo" },
        voice: { type: Type.STRING, enum: ["Zephyr", "Kore", "Puck", "Charon", "Fenrir"] },
        music: { type: Type.STRING, description: "Descripción del track y referencias" },
        bpm: { type: Type.STRING },
        sfxPalette: { type: Type.ARRAY, items: { type: Type.STRING } },
      },
      required: ["narration", "voice", "music", "bpm", "sfxPalette"],
    },
    publish: {
      type: Type.OBJECT,
      properties: {
        caption: { type: Type.STRING },
        hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
        platforms: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              platform: { type: Type.STRING },
              copy: { type: Type.STRING },
              hook: { type: Type.STRING },
            },
            required: ["platform", "copy", "hook"],
          },
        },
        coverPrompt: { type: Type.STRING },
      },
      required: ["caption", "hashtags", "platforms", "coverPrompt"],
    },
  };
}

export function chatSchemaFor(planSchema: any) {
  return {
    type: Type.OBJECT,
    properties: {
      reply: { type: Type.STRING, description: "Respuesta conversacional, breve y concreta" },
      action: { type: Type.STRING, enum: ["chat", "plan"] },
      plan: planSchema,
    },
    required: ["reply", "action"],
  };
}

/* ------------------------------------------------------------------ *
 * Motor local (sin GEMINI_API_KEY): plan completo desde plantillas
 * ------------------------------------------------------------------ */

const CAMERAS = [
  "Macro extremo, push-in lento, 100mm",
  "Plano medio, dolly lateral, 50mm",
  "Contrapicado, grúa ascendente, 35mm",
  "Primer plano, cámara en mano, 85mm",
  "Plano general, órbita continua, 24mm",
  "Detalle, whip pan, 135mm",
];

export interface LocalPlanScaffold {
  mode: Mode;
  brief: string;
  format: string;
  duration: number;
  style?: string;
  beats: Beat[];
  shotTitles: string[];
  logline: string;
  hook: string;
  pattern: string;
  narration: string;
  cta: string;
  caption: string;
  bpm?: string;
  references?: any[];
  characterName?: string;
  characterDescription?: string;
  propName?: string;
  sfxPalette?: string[];
  music?: string;
  actionFor?: (title: string, brief: string) => string;
  dialogue?: string;
  onScreenText?: string;
}

export function buildLocalPlan(s: LocalPlanScaffold): any {
  const duration = s.duration;
  const brief = normalizeBrief(s.brief || "") || "un producto que aparece en el momento exacto";
  const per = Math.max(2, Math.round(duration / Math.max(1, s.beats.length)));
  const titles = s.shotTitles;

  const shots = titles.map((t, i) => ({
    number: i + 1,
    title: t,
    seconds: i === titles.length - 1 ? Math.max(1, duration - per * (titles.length - 1)) : per,
    camera: CAMERAS[i % CAMERAS.length],
    action: s.actionFor
      ? s.actionFor(t, brief)
      : `${t}: ${brief}. El espectador entiende la situación sin una sola línea de explicación.`,
    dialogue: s.dialogue,
    voiceover: i === 0 ? brief : undefined,
    sfx: i === 0 ? "Impacto seco + silencio de 200 ms" : "Whoosh, textura de materia",
    music: i === 0 ? "Entrada rítmica sincronizada al primer corte" : "Pulso sostenido sin melodía principal",
    onScreenText: s.onScreenText && i === titles.length - 1 ? s.onScreenText : undefined,
    imagePrompt: `Cinematic ${s.format === "9:16" ? "vertical" : "widescreen"} frame, ${t.toLowerCase()} beat, ${brief}, dramatic volumetric lighting, shallow depth of field, filmic color grade, ultra detailed, photorealistic`,
    videoPrompt: `Slow cinematic camera move, ${t.toLowerCase()}, ${brief}, motion blur, 24fps filmic look, dramatic lighting, vertical format`,
  }));

  return {
    title: titleFromBrief(brief, s.mode === "saga" ? "Capítulo 1" : "Nuevo video"),
    logline: s.logline,
    mode: s.mode,
    format: s.format,
    duration,
    style: s.style || "Cinematográfico, contraste alto, grano fino, luz volumétrica",
    viralDNA: {
      hook: s.hook,
      pattern: s.pattern,
      beats: s.beats,
      retentionTricks: [
        "Corte cada 1.2-2 s en los primeros 5 s",
        "Sonido que entra 1 frame antes del corte",
        "Texto en pantalla solo cuando el audio baja",
        "El último frame coincide con el primero",
      ],
      cta: s.cta,
    },
    references: s.references || [],
    shots,
    characters: [
      {
        name: s.characterName || "Talento principal",
        role: "Protagonista",
        description: s.characterDescription || `${brief}. Presencia magnética, mirada directa a cámara en el gancho.`,
        wardrobe: "Vestuario neutro de alto contraste, texturas mate",
        color: "#a3e635",
      },
    ],
    locations: [
      {
        name: "Set principal",
        description: "Espacio con profundidad real, luz práctica en el fondo y niebla fina",
        timeOfDay: "Noche",
        color: "#38bdf8",
      },
    ],
    props: [
      {
        name: (s.propName || brief).slice(0, 40),
        description: "Objeto héroe, limpio, con reflejos controlados",
        category: "Producto",
        color: "#f472b6",
      },
    ],
    audio: {
      narration: s.narration,
      voice: "Zephyr",
      music: s.music || "Híbrido orgánico-electrónico, percusión seca, silencio antes del clímax",
      bpm: s.bpm || "92",
      sfxPalette: s.sfxPalette || ["Impacto seco", "Whoosh invertido", "Textura de materia", "Silencio de tensión"],
    },
    publish: {
      caption: s.caption,
      hashtags: ["#CloneCinema", "#ViralClone", "#IA", "#VideoMarketing", "#Shorts"],
      platforms: [
        { platform: "TikTok", copy: "Hook visual en 0.5 s, CTA en el segundo 12.", hook: "No deberías ver esto dos veces." },
        { platform: "Instagram Reels", copy: "Corte más lento, texto mínimo, audio original.", hook: "Esto cambió el guion." },
        { platform: "YouTube Shorts", copy: "Título con curiosidad negativa y bucle final.", hook: "El error que todos cometen." },
      ],
      coverPrompt: `Bold cinematic cover frame, ${brief}, high contrast, negative space for title text`,
    },
  };
}

/** Defaults comunes del motor local: duración y formato del modo. */
export function localPlanInput(input: LocalPlanInput, defaults: { duration: number; format: string }) {
  return {
    brief: input.brief,
    format: input.format || defaults.format,
    duration: input.duration || defaults.duration,
    style: input.style,
  };
}
