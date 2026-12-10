import type { ModeModule } from "../types";
import { getAdStage1Status } from "./stage1";

/**
 * Modo anuncio: spot de producto con acabado fotográfico.
 * Dominio: producto, marca, oferta y prueba sensorial.
 * Nada de clones de clips ajenos ni capítulos de saga.
 */

const RUNWAY_CUES = /pasarela|runway|catwalk|desfile/i;

export const adMode: ModeModule = {
  id: "ad",
  label: "Anuncio",
  hint: "Video publicitario desde una idea o un producto",
  accentColor: "#f472b6",
  suggestions: [
    "Anuncio de 20s para mi café de especialidad",
    "Convierte la foto de mi producto en un spot",
    "Necesito un antes/después que no parezca publicidad",
  ],
  headline: "Cuéntame el producto. Yo dirijo el anuncio.",
  blurb:
    "De la idea al plan completo: gancho, storyboard, reparto, narración, música y kit de publicación.",
  placeholder: "Describe el producto, la marca o la oferta…",
  layout: { showRadar: false, wide: false },
  capabilities: { stage1Gate: true },
  defaults: { duration: 30 },
  coherence: {
    defaultCharacterStyle:
      "Photorealistic commercial cinema casting portrait, natural skin texture, high-end campaign lighting.",
    propStyle: "Cinematic product commercial photography.",
    extraMacroCues:
      "pattern pieces|cotton seam|exploded garment|textile pattern|uniones y m[áa]quinas|secuencia paso a paso",
    locationDetails: (loc) =>
      RUNWAY_CUES.test(`${loc.name} ${loc.description}`)
        ? "Real authentic high fashion runway stage (Paris Fashion Week Grand Palais style), dark matte wooden catwalk, soft warm ceiling spot lighting, elegant blurred audience in distance, luxurious real event venue architecture, realistic textures, zero sci-fi, zero neon, zero glowing lights."
        : "",
    shotStyle: ({ char, isNonHuman }) =>
      !char || !isNonHuman
        ? "Photorealistic commercial cinema photography, sharp focus, authentic lighting, 8k uhd."
        : null,
    stage1: getAdStage1Status,
  },
};
