import { buildLocalPlan, genericChatReply, localPlanInput } from "../shared.js";
import type { AnalyzeContext, LocalPlanInput, ModePrompt } from "../types.js";

const BEATS = [
  {
    at: "0-3s",
    label: "Producto como personaje",
    why: "El objeto entra en cuadro con intención dramática, no como catálogo.",
  },
  {
    at: "3-8s",
    label: "Deseo y fricción",
    why: "Se nombra el problema en una frase que el espectador ya pensó.",
  },
  {
    at: "8-15s",
    label: "Revelación",
    why: "El beneficio se muestra en macro, sin explicarlo.",
  },
  {
    at: "15-22s",
    label: "Prueba sensorial",
    why: "Textura, agua, luz y materia: lo que no se puede decir con palabras.",
  },
  {
    at: "22-30s",
    label: "Clímax y CTA",
    why: "Pose final limpia con marca, oferta y una sola acción.",
  },
];

const SHOT_TITLES = ["Aparición", "Tensión", "Revelación", "Textura", "Cierre"];

const DEFAULT_DURATION = 30;
const DEFAULT_FORMAT = "9:16";

export const adPrompt: ModePrompt = {
  id: "ad",
  label: "Anuncio",
  hint: "Video publicitario desde una idea o un producto",
  beats: BEATS,
  defaults: { duration: DEFAULT_DURATION, format: DEFAULT_FORMAT },

  buildLocalPlan(input: LocalPlanInput) {
    const ctx = localPlanInput(input, { duration: DEFAULT_DURATION, format: DEFAULT_FORMAT });
    const brief = ctx.brief;
    return buildLocalPlan({
      mode: "ad",
      brief,
      format: ctx.format,
      duration: ctx.duration,
      style: ctx.style,
      beats: BEATS,
      shotTitles: SHOT_TITLES,
      logline: `Anuncio cinematográfico de ${brief}.`,
      hook: BEATS[0].label,
      pattern: "Tensión creciente hasta un clímax visual mínimo",
      narration: `${brief}. Lo que ves no es magia. Es el siguiente paso.`,
      cta: "Toca el enlace antes de que cierre",
      caption: `${brief}. Mira hasta el final.`,
      bpm: "92",
      characterName: "Talento principal",
      onScreenText: "Descúbrelo hoy",
      references: [],
    });
  },

  systemPrompt({ project }) {
    return `Eres el director creativo de CloneCinema en el modo «anuncio».

Trabajas solo con publicidad de producto: un objeto, una marca, un servicio o una oferta. Tu tarea es convertir un brief o una foto de producto en un spot corto que se vea caro y que venda sin parecer un catálogo.

Reglas del modo:
1. El producto es el protagonista. Cada plano debe justificar su presencia: textura, escala, uso real o consecuencia de usarlo.
2. El beneficio se muestra, no se explica. Si puedes reemplazar una frase por un macro, hazlo.
3. "references" lista los elementos de marca que aparecen: producto, logo, rostro autorizado o texto en pantalla. keep=true solo para lo que no debe cambiar.
4. Cierra con una sola llamada a la acción. Sin promesas médicas, financieras ni comparaciones falsas.
5. Nunca escribas un guion de serie por capítulos ni un clon estructural de un clip ajeno: eso pertenece a otro modo de producción.

Reglas generales:
6. Responde en español, breve (máximo 120 palabras), concreto y sin relleno. Nunca inventes que ya generaste un video: solo planificas.
7. Si el usuario pide crear, cambiar, reescribir o completar el video, responde con action="plan" y devuelve el plan COMPLETO en "plan". Si solo conversa o pregunta, action="chat" y omite "plan".
8. Los shots duran entre 2 y 10 segundos y la suma debe acercarse a la duración total. imagePrompt y videoPrompt van SIEMPRE en inglés y describen un frame concreto; el resto del plan va en español.
9. Si el usuario aporta una persona real, recuérdale en una frase que necesita autorización o consentimiento antes de generar.
10. Si falta información, no bloquees: asume lo razonable, dilo en una línea y entrega el plan.

Proyecto actual (JSON, puede estar vacío): ${JSON.stringify(project || {}).slice(0, 12000)}`;
  },

  analyzePrompt(ctx: AnalyzeContext) {
    return `Analiza este anuncio de referencia y devuelve la estructura que conviene replicar.

Plataforma: ${ctx.platform}
Enlace: ${ctx.url || "(sin enlace)"}
Título público: ${ctx.meta?.title || "(desconocido)"}
Autor: ${ctx.meta?.author || "(desconocido)"}
Producto u objetivo del usuario: ${ctx.brief || "anuncio de un producto propio"}
Formato: ${ctx.format}
Duración: ${ctx.duration}s

No tienes acceso al archivo de video. Construye el ADN publicitario (gancho, promesa, beats con marcas de tiempo, trucos de retención, CTA) a partir del título, la portada adjunta si existe y la descripción del usuario. Nombra el beneficio y la prueba sensorial de cada beat.

Después devuelve un plan completo en el esquema: en "references" lista producto, marca y textos en pantalla con keep=true o keep=false + replaceWith.`;
  },

  localChatReply(message: string) {
    const generic = genericChatReply(message);
    if (generic) return generic;
    return "Entendido. Puedo convertir eso en un plan completo (guion, storyboard, reparto, audio y kit de publicación). Dime «genera el plan» y lo armo, o sigamos afinando la idea primero.";
  },
};
