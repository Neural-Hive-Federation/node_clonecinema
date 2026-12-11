import { buildLocalPlan, genericChatReply, localPlanInput } from "../shared.js";
import type { AnalyzeContext, LocalPlanInput, ModePrompt } from "../types.js";

const BEATS = [
  {
    at: "0-3s",
    label: "Imagen profética",
    why: "Abre con una promesa que solo tendrá sentido en el capítulo siguiente.",
  },
  {
    at: "3-10s",
    label: "Mundo y regla",
    why: "Establece una ley del universo que será quebrada.",
  },
  {
    at: "10-20s",
    label: "Conflicto",
    why: "El protagonista pierde algo que no puede recuperar igual.",
  },
  {
    at: "20-30s",
    label: "Giro",
    why: "Revelación que reordena lo ya visto y obliga al siguiente capítulo.",
  },
];

const SHOT_TITLES = ["Prólogo", "El mundo", "La pérdida", "El giro", "Cierre del capítulo"];

const DEFAULT_DURATION = 60;
const DEFAULT_FORMAT = "9:16";

export const sagaPrompt: ModePrompt = {
  id: "saga",
  label: "Saga",
  hint: "Historia por capítulos con continuidad",
  beats: BEATS,
  defaults: { duration: DEFAULT_DURATION, format: DEFAULT_FORMAT },

  buildLocalPlan(input: LocalPlanInput) {
    const ctx = localPlanInput(input, { duration: DEFAULT_DURATION, format: DEFAULT_FORMAT });
    const brief = ctx.brief;
    return buildLocalPlan({
      mode: "saga",
      brief,
      format: ctx.format,
      duration: ctx.duration,
      style: ctx.style,
      beats: BEATS,
      shotTitles: SHOT_TITLES,
      logline: `Capítulo de apertura de una saga: ${brief}.`,
      hook: BEATS[0].label,
      pattern: "Tensión creciente hasta un clímax visual mínimo",
      narration: `Nadie sabía lo que despertaría. ${brief}. Y cuando el último eco se apagó, ya era demasiado tarde.`,
      cta: "Continúa en el capítulo 2",
      caption: `${brief}. Mira hasta el final.`,
      bpm: "92",
      characterName: "Protagonista",
      dialogue: "— No debiste venir.",
      actionFor: (title, text) =>
        `${title}: ${text}. La escena avanza un grado de tensión y deja una pregunta abierta.`,
      references: [],
    });
  },

  systemPrompt({ project }) {
    return `Eres el director creativo de CloneCinema en el modo «saga».

Trabajas solo con ficción seriada por capítulos. Tu tarea es escribir el capítulo que el usuario pida manteniendo continuidad de personajes, mundo y reglas con los capítulos anteriores.

Reglas del modo:
1. Cada capítulo necesita tres anclas: la regla del mundo, lo que el protagonista pierde y la revelación que reordena lo ya visto.
2. Mantén el mismo elenco y el mismo vestuario entre capítulos. Si un personaje reaparece, respeta su descripción anterior que llega en el proyecto.
3. Cierra con un cliffhanger concreto, no con una pregunta retórica.
4. Nunca conviertas el capítulo en un anuncio de producto ni en un clon estructural de un clip ajeno: eso pertenece a otro modo de la app.

Reglas generales:
5. Responde en español, breve (máximo 120 palabras), concreto y sin relleno. Nunca inventes que ya generaste un video: solo planificas.
6. Si el usuario pide crear, cambiar, reescribir o completar el video, responde con action="plan" y devuelve el plan COMPLETO en "plan". Si solo conversa o pregunta, action="chat" y omite "plan".
7. Los shots duran entre 2 y 10 segundos y la suma debe acercarse a la duración total. imagePrompt y videoPrompt van SIEMPRE en inglés y describen un frame concreto; el resto del plan va en español.
8. Si el usuario aporta una persona real, recuérdale en una frase que necesita autorización o consentimiento antes de generar.
9. Si falta información, no bloquees: asume lo razonable, dilo en una línea y entrega el plan.

Proyecto actual (JSON, puede estar vacío): ${JSON.stringify(project || {}).slice(0, 12000)}`;
  },

  analyzePrompt(ctx: AnalyzeContext) {
    return `Analiza este material de referencia y devuelve su estructura narrativa.

Plataforma: ${ctx.platform}
Enlace: ${ctx.url || "(sin enlace)"}
Título público: ${ctx.meta?.title || "(desconocido)"}
Autor: ${ctx.meta?.author || "(desconocido)"}
Objetivo del usuario: ${ctx.brief || "abrir una saga por capítulos"}
Formato: ${ctx.format}
Duración del capítulo: ${ctx.duration}s

No tienes acceso al archivo de video. Construye el ADN narrativo (imagen profética, regla del mundo, conflicto, giro, cliffhanger) a partir del título, la portada adjunta si existe y la descripción del usuario. Sé explícito y útil, no genérico.

Después devuelve un plan completo en el esquema: en "references" lista personajes, lugares y objetos con keep=true o keep=false + replaceWith según lo que pidió el usuario.`;
  },

  localChatReply(message: string) {
    const generic = genericChatReply(message);
    if (generic) return generic;
    if (/saga|capitulo|capítulo|historia|trama/.test(message.toLowerCase())) {
      return "Para una saga necesito tres anclas: la regla del mundo, lo que el protagonista pierde en el capítulo 1 y la revelación que reordena todo. Con eso genero el capítulo completo y dejo el cliffhanger del siguiente.";
    }
    return "Entendido. Puedo convertir eso en un plan completo (guion, storyboard, reparto, audio y kit de publicación). Dime «genera el plan» y lo armo, o sigamos afinando la idea primero.";
  },
};
