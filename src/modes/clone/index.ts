import type { ModeModule } from "../types";

/**
 * Modo clon viral: replicar el esqueleto de un video que ya funciona.
 * Dominio: videos virales de TikTok, Reels y Shorts con personajes,
 * objetos o criaturas, incluidos los antropomórficos.
 * Nada de anuncios de catálogo ni capítulos de saga.
 */

/** Anatomía literal para personajes vegetales del dominio clon. */
function cloneAnatomy({ char, text }: { char: { name: string; description: string }; text: string }): string | null {
  if (text.includes("cebolla") || text.includes("onion")) {
    return "A 3D character model of an anthropomorphic living vegetable, cute yellow onion bulb person, 3D Pixar animation style. The head is literally a large round yellow onion vegetable bulb with crisp golden-yellow papery dry onion skin, fine peel ridges, and a twisted pointed onion sprout shoot on top. Bald onion peel, absolutely zero hair, no hair bun, no flowers. Large expressive cartoon animated eyes with cute pupils and a small sweet cartoon mouth rendered directly onto the front surface of the onion skin, soft rosy cheeks. Small stout body wearing a purple collared shirt and a simple kitchen apron. Adorable living onion creature.";
  }
  if (text.includes("patata") || text.includes("papa") || text.includes("potato")) {
    return "A 3D character model of an anthropomorphic living vegetable, cute brown potato tuber person, 3D Pixar animation style. The head is an organic brown russet potato with starchy dimpled peel texture. Bald potato skin, absolutely zero hair. Friendly cartoon eyes and smiling mouth rendered directly onto the front surface of the potato. Stout body wearing a flannel shirt. Adorable living potato creature.";
  }
  if (char.name) {
    return `Anthropomorphic stylized 3D CGI character design. A living creature with stylized proportions, cartoon eyes and mouth, zero human anatomy.`;
  }
  return null;
}

export const cloneMode: ModeModule = {
  id: "clone",
  label: "Clon viral",
  hint: "Clona la estructura de un video que funciona",
  accentColor: "#a3e635",
  suggestions: [
    "Quiero que me busques un video viral generado por IA",
    "Búscame videos virales sobre coches de lujo",
    "Clona este viral para mi producto",
    "Cambia solo el personaje y deja el resto igual",
    "Dame 3 ganchos para los primeros 2 segundos",
  ],
  headline: "Clona lo que funciona. Cambia lo que quieras.",
  blurb:
    "Mantengo el ritmo, los cortes y la cámara del clip fuente, y reemplazo solo lo que me pidas cambiar.",
  placeholder: "Pega un enlace de TikTok, Reels o Shorts, o describe el video…",
  layout: { showRadar: true, wide: true },
  capabilities: { stage1Gate: false },
  defaults: { duration: 15 },
  coherence: {
    defaultCharacterStyle:
      "3D animated CGI feature film character (Pixar and DreamWorks animation aesthetic).",
    characterAnatomy: ({ char, text }) =>
      cloneAnatomy({ char: { name: char.name, description: char.description }, text }),
    propStyle: "Cinematic prop studio photography.",
    extraMacroCues: "secuencia paso a paso|uniones y m[áa]quinas",
  },
};
