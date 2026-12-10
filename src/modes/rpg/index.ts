import type { ModeModule } from "../types";
import type { RpgGenrePreset } from "./types";

/**
 * Modo RPG Interactivo: aventura por episodios con HUD y decisiones A/B/C.
 * No usa `Shot` ni `applyPlan`: su estado vive en `project.gameState`.
 */

export const RPG_GENRE_PRESETS: RpgGenrePreset[] = [
  {
    id: "dark-fantasy",
    label: "Fantasía Oscura",
    universeGenre: "Fantasía oscura con picardía, espionaje cortesano y romance elegante",
    globalVisualStyle:
      "Dark fantasy cinematic realism, candlelit stone halls, velvet and worn leather, mist, warm amber against cold blue shadows, filmic grain, 35mm anamorphic look.",
    hudStats: [
      { key: "acero", label: "Acero", icon: "⚔️", maxValue: 10 },
      { key: "astucia", label: "Astucia", icon: "🦊", maxValue: 10 },
      { key: "salud", label: "Salud", icon: "❤️", maxValue: 100 },
      { key: "oro", label: "Oro", icon: "🪙", maxValue: 999 },
      { key: "deseo", label: "Deseo", icon: "🌹", maxValue: 10 },
    ],
  },
  {
    id: "mythology",
    label: "Mitología",
    universeGenre: "Mitología antigua con dioses caprichosos, oráculos y juicios imposibles",
    globalVisualStyle:
      "Mythic cinematic realism, sun-baked limestone, gold leaf, painted hieroglyphs, dust in hard light, wide monumental scale, filmic grain.",
    hudStats: [
      { key: "favor", label: "Favor divino", icon: "☀️", maxValue: 10 },
      { key: "sabiduria", label: "Sabiduría", icon: "📜", maxValue: 10 },
      { key: "salud", label: "Vitalidad", icon: "🫀", maxValue: 100 },
      { key: "ofrendas", label: "Ofrendas", icon: "🏺", maxValue: 999 },
      { key: "destino", label: "Destino", icon: "🧿", maxValue: 10 },
    ],
  },
  {
    id: "cyberpunk",
    label: "Cyberpunk",
    universeGenre: "Cyberpunk de barrio bajo: corporaciones, implantes y lealtades alquiladas",
    globalVisualStyle:
      "Neo-noir cyberpunk realism, rain-slick streets, neon reflections on chrome, sodium haze, volumetric fog, anamorphic flares, filmic grain.",
    hudStats: [
      { key: "implantes", label: "Implantes", icon: "🔧", maxValue: 10 },
      { key: "astucia", label: "Astucia", icon: "🕶️", maxValue: 10 },
      { key: "salud", label: "Integridad", icon: "🫀", maxValue: 100 },
      { key: "creditos", label: "Créditos", icon: "💳", maxValue: 9999 },
      { key: "reputacion", label: "Reputación", icon: "📡", maxValue: 10 },
    ],
  },
  {
    id: "vampires",
    label: "Vampiros",
    universeGenre: "Vampiros de corte antigua: pactos de sangre, salones privados y hambre elegante",
    globalVisualStyle:
      "Gothic cinematic realism, dark wood, deep red velvet, candlelit salons, silver mirrors, cold moonlight through tall windows, filmic grain.",
    hudStats: [
      { key: "sangre", label: "Sangre", icon: "🩸", maxValue: 10 },
      { key: "seduccion", label: "Seducción", icon: "🌹", maxValue: 10 },
      { key: "salud", label: "Vitalidad", icon: "🫀", maxValue: 100 },
      { key: "influencia", label: "Influencia", icon: "🏛️", maxValue: 999 },
      { key: "secreto", label: "Secreto", icon: "🗝️", maxValue: 10 },
    ],
  },
];

export const rpgMode: ModeModule = {
  id: "rpg",
  label: "RPG Interactivo",
  hint: "Aventuras por episodios con decisiones A/B/C y HUD",
  accentColor: "#c084fc",
  suggestions: [
    "Abre una campaña de fantasía oscura con espionaje y romance",
    "Quiero un episodio cyberpunk con tres decisiones reales",
    "Continúa mi saga de vampiros desde la última elección",
    "Dame un episodio de mitología con HUD y cliffhanger",
  ],
  headline: "Dirige tu propia aventura: cada episodio termina en una decisión.",
  blurb:
    "Tres actos, HUD de estadísticas y opciones A/B/C. Tu elección cambia el siguiente capítulo.",
  placeholder: "Describe el género, el mundo o la decisión anterior…",
  layout: { showRadar: false, wide: false },
  capabilities: { stage1Gate: false },
  defaults: { duration: 105 },
  coherence: {
    defaultCharacterStyle:
      "Cinematic fantasy character portrait, candlelit rim light, detailed wardrobe, production design consistent across episodes.",
    propStyle: "Cinematic hero prop photography, material detail, dramatic rim light.",
    locationDetails: () => "Empty stage ready for an interactive episode, cinematic production design.",
  },
};
