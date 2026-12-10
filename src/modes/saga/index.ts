import type { ModeModule } from "../types";

/**
 * Modo saga: ficción seriada por capítulos con continuidad.
 * Dominio: mundo, regla, conflicto, giro y cliffhanger.
 * Nada de clones de clips ni spots de producto.
 */

export const sagaMode: ModeModule = {
  id: "saga",
  label: "Saga",
  hint: "Historia por capítulos con continuidad",
  accentColor: "#38bdf8",
  suggestions: [
    "Escribe el capítulo 14 de mi saga",
    "Necesito un cliffhanger que obligue a ver el siguiente",
    "Define la regla del mundo antes del giro",
  ],
  headline: "Empecemos la saga por el capítulo que quieras.",
  blurb:
    "Mantengo continuidad de personajes, mundo y reglas entre capítulos, con storyboard y cliffhanger.",
  placeholder: "Describe la historia, el capítulo o el giro…",
  layout: { showRadar: false, wide: false },
  capabilities: { stage1Gate: false },
  defaults: { duration: 60 },
  coherence: {
    defaultCharacterStyle:
      "Cinematic narrative film still, epic production design, dramatic natural light.",
    propStyle: "Cinematic narrative prop photography.",
  },
};
