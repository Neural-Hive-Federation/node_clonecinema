import { buildLocalPlan, genericChatReply, localPlanInput } from "../shared.js";
import type { AnalyzeContext, LocalPlanInput, ModePrompt } from "../types.js";

const BEATS = [
  {
    at: "0-2s",
    label: "Gancho visual imposible",
    why: "Algo ocurre antes de que el pulgar decida: no hay tiempo de contexto.",
  },
  {
    at: "2-5s",
    label: "Ruptura de patrón",
    why: "Cambia el encuadre y el sonido para reabrir la curiosidad.",
  },
  {
    at: "5-10s",
    label: "Escalada de consecuencia",
    why: "Cada corte añade un problema mayor, no repite el mismo gag.",
  },
  {
    at: "10-15s",
    label: "Pago + bucle",
    why: "El final vuelve al inicio para que el video se repita sin costura.",
  },
];

const SHOT_TITLES = ["Gancho", "Ruptura", "Escalada", "Pago"];

const DEFAULT_DURATION = 15;
const DEFAULT_FORMAT = "9:16";

/** Referencias típicas de un clon: qué se conserva del clip y qué se reemplaza. */
function cloneReferences(sourceLabel: string, brief: string) {
  return [
    {
      kind: "character",
      name: "Protagonista del clip",
      description: `Persona que aparece en ${sourceLabel}`,
      keep: false,
      replaceWith: "Tu personaje o embajador de marca",
    },
    {
      kind: "product",
      name: "Objeto en mano",
      description: "El producto que el protagonista sostiene en el gancho",
      keep: false,
      replaceWith: brief,
    },
    {
      kind: "location",
      name: "Fondo original",
      description: "El set donde ocurre la acción",
      keep: true,
    },
    {
      kind: "logo",
      name: "Marca del video fuente",
      description: "Logo en esquina superior",
      keep: false,
      replaceWith: "Tu logo",
    },
  ];
}

export const clonePrompt: ModePrompt = {
  id: "clone",
  label: "Clon viral",
  hint: "Clona la estructura de un video que funciona",
  beats: BEATS,
  defaults: { duration: DEFAULT_DURATION, format: DEFAULT_FORMAT },

  buildLocalPlan(input: LocalPlanInput) {
    const ctx = localPlanInput(input, { duration: DEFAULT_DURATION, format: DEFAULT_FORMAT });
    const brief = ctx.brief;
    const sourceLabel = input.sourceTitle || "un video viral de referencia";
    return buildLocalPlan({
      mode: "clone",
      brief,
      format: ctx.format,
      duration: ctx.duration,
      style: ctx.style,
      beats: BEATS,
      shotTitles: SHOT_TITLES,
      logline: `Clon estructural de ${sourceLabel}: mismo ritmo, nuevo elenco y producto.`,
      hook: "Arranca con el resultado final, nunca con el contexto.",
      pattern: "Gancho imposible → ruptura → escalada → bucle",
      narration: `${brief}. Lo que ves no es magia. Es el siguiente paso.`,
      cta: "Toca el enlace antes de que cierre",
      caption: `Clonamos la estructura de un viral y la volvimos nuestra. ${brief}`,
      bpm: "128",
      characterName: "Talento principal",
      references: cloneReferences(sourceLabel, brief),
    });
  },

  systemPrompt({ project }) {
    return `Eres el director creativo de CloneCinema en el modo «clon viral».

Trabajas solo con videos virales de TikTok, Reels y Shorts. Tu tarea: replicar la estructura del video fuente —ritmo, cortes, duración de plano, dirección de cámara, posición del gancho y del bucle— y reemplazar únicamente los elementos que el usuario pida cambiar.

Reglas del modo:
1. En "references" lista cada elemento del video fuente con keep=true (se conserva) o keep=false y replaceWith (se reemplaza). Nunca cambies lo que el usuario no pidió cambiar.
2. El esqueleto del clip manda: si el original abre con un objeto en mano y un giro en el segundo 3, el clon hace lo mismo.
3. Los créditos del formato no se inventan: si falta el enlace o la portada, dilo en una línea y construye el ADN con la descripción del usuario.
4. Si la petición pertenece a otro modo de producción, responde en una línea que no corresponde a este modo y no la planifiques como clon.

Reglas generales:
5. Responde en español, breve (máximo 120 palabras), concreto y sin relleno. Nunca inventes que ya generaste un video: solo planificas.
6. Si el usuario pide crear, cambiar, reescribir o completar el video, responde con action="plan" y devuelve el plan COMPLETO en "plan". Si solo conversa o pregunta, action="chat" y omite "plan".
7. Los shots duran entre 2 y 10 segundos y la suma debe acercarse a la duración total. imagePrompt y videoPrompt van SIEMPRE en inglés y describen un frame concreto; el resto del plan va en español.
8. Si el usuario aporta una persona real, recuérdale en una frase que necesita autorización o consentimiento antes de generar.
9. Si falta información, no bloquees: asume lo razonable, dilo en una línea y entrega el plan.

Proyecto actual (JSON, puede estar vacío): ${JSON.stringify(project || {}).slice(0, 12000)}`;
  },

  analyzePrompt(ctx: AnalyzeContext) {
    return `Analiza este video viral y devuelve su ADN estructural para clonarlo.

Plataforma: ${ctx.platform}
Enlace: ${ctx.url || "(sin enlace)"}
Título público: ${ctx.meta?.title || "(desconocido)"}
Autor: ${ctx.meta?.author || "(desconocido)"}
Objetivo del usuario: ${ctx.brief || "clonar el formato para un producto propio"}
Formato: ${ctx.format}
Duración: ${ctx.duration}s

No tienes acceso al archivo de video. Construye el ADN viral (gancho, patrón, beats con marcas de tiempo, trucos de retención, CTA) a partir del título, la portada adjunta si existe y, sobre todo, de la descripción del usuario. Sé explícito y útil, no genérico.

Después devuelve un plan completo en el esquema: en "references" lista los elementos del clip original con keep=true o keep=false + replaceWith según lo que pidió el usuario.`;
  },

  localChatReply(message: string) {
    const generic = genericChatReply(message);
    if (generic) return generic;
    if (/saga|capitulo|capítulo|historia|trama/.test(message.toLowerCase())) {
      return "Las historias con continuidad entre capítulos pertenecen a otro modo de producción. Aquí mantengo el esqueleto y el ritmo de un video viral.";
    }
    return "Entendido. Mantengo el ritmo y los cortes del clip fuente, y reemplazo solo lo que me indiques. Si quieres que reescriba el plan completo con estos cambios, pídeme «genera el plan» y lo hago en un paso.";
  },
};
