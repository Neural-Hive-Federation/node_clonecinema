import type { Character, LocationRef, Project, PropItem, Shot } from "../types";
import type { ModeCoherenceRules } from "../modes/types";

/**
 * Generador de prompts genérico (Playground v2.5 / SDXL / Gemini).
 * No conoce ningún modo: recibe las reglas del modo por parámetro.
 */

const MACRO_CUES =
  "macro|floating 2d|blueprint|product shot|flatlay|interfaz|pantalla sola|objeto solo|hud callout";

const PERSON_CUES =
  "woman|man|designer|operator|supervisor|person|people|girl|boy|model|actor|protagonist|diseñador|operari|modelo|persona|protagonista|smiling to camera|over-the-shoulder|holding|looking puzzled";

const GENERIC_NON_HUMAN_ANATOMY =
  "Anthropomorphic stylized 3D CGI character design. A living creature with stylized proportions, where the head is an organic cartoon vegetable.";

/**
 * Detecta si una descripción o nombre corresponde a un personaje no humano / antropomórfico
 * (ej: vegetales, alimentos, animales, objetos, criaturas, robots).
 */
export function isNonHumanCharacter(text: string): boolean {
  const normalized = text.toLowerCase();
  const nonHumanKeywords = [
    "cebolla", "onion", "patata", "papa", "potato", "vegetal", "fruta", "comida", "alimento",
    "antropomórfic", "antropomorf", "anthropomorphic", "objeto", "robot", "criatura", "monstruo",
    "animal", "perro", "gato", "ratón", "oso", "conejo", "zorro", "lobo",
    "cartoon", "animad", "minion", "peluche", "juguete", "alien", "extraterrestre",
    "árbol", "planta", "flor", "hongo", "seta", "ajo", "tomate", "zanahoria",
    "hamburguesa", "pizza", "botella", "vaso", "taza", "lámpara", "reloj"
  ];
  return nonHumanKeywords.some((kw) => normalized.includes(kw));
}

/** Limpia adjetivos que induzcan a pintar personas humanas o adornos florales. */
export function sanitizeNonHumanText(text: string): string {
  return text
    .replace(/\b(rostro humano|piel humana|humana 100%|humano 100%|portrait|humana|humano|mujer|señora|chica|floral|flores)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Detecta si un plano es puramente macro / producto / interfaz / piezas sin personas.
 * Evita inyectar un retrato humano a la fuerza en planos de producto o diagramas 2D.
 */
export function isNonPersonMacroShot(text: string, rules: ModeCoherenceRules): boolean {
  const cues = rules.extraMacroCues ? `(${MACRO_CUES}|${rules.extraMacroCues})` : `(${MACRO_CUES})`;
  return new RegExp(`\\b${cues}\\b`, "i").test(text.toLowerCase())
    ? !new RegExp(`\\b(${PERSON_CUES})\\b`, "i").test(text.toLowerCase())
    : false;
}

/**
 * Generador maestro de Prompts (Positivo y Negativo) de personaje.
 */
export function getCharacterPrompts(
  char: Character,
  globalStyle: string | undefined,
  rules: ModeCoherenceRules
): { prompt: string; negativePrompt: string } {
  const combinedDesc = `${char.name} ${char.description} ${char.wardrobe || ""}`.toLowerCase();
  const isNonHuman = isNonHumanCharacter(combinedDesc);
  const loraTrigger = char.loraConfig?.triggerWord ? `, ${char.loraConfig.triggerWord}` : "";
  const styleAnchor = globalStyle ? `Art Style: ${globalStyle}.` : `Style: ${rules.defaultCharacterStyle}`;

  if (isNonHuman) {
    const specificAnatomy =
      rules.characterAnatomy?.({ char, text: combinedDesc }) || GENERIC_NON_HUMAN_ANATOMY;

    const cleanDesc = sanitizeNonHumanText(char.description);
    const cleanWardrobe = char.wardrobe ? sanitizeNonHumanText(char.wardrobe) : "";

    const prompt = `${styleAnchor} Full body 3D CGI character model sheet render. ${specificAnatomy} Character Context: ${cleanDesc}. ${cleanWardrobe ? `Outfit: ${cleanWardrobe}.` : ""}${loraTrigger} High-end 3D digital sculpture, cartoon shaders, soft subsurface scattering, cinematic studio rim lighting, clean render, 8k resolution, masterpiece.`;

    const negativePrompt =
      "human, woman, girl, female person, human head, human face, human skin, human hair, hair, hairstyle, curls, hair bun, flowers on head, photorealistic human, realistic person, deformed, ugly, blurry, low quality, bad hands, extra limbs, dark, disfigured, text, watermark";

    return { prompt, negativePrompt };
  }

  const prompt = `Cinematic character portrait photo of ${char.name}: ${char.description}. ${char.wardrobe ? `Wardrobe: ${char.wardrobe}.` : ""}${loraTrigger} ${styleAnchor} Consistent facial anatomy, authentic costume details, sharp eyes, 8k resolution, cinematic studio lighting, dramatic rim light, shallow depth of field, high detail.`;
  const negativePrompt =
    "ugly, deformed, noisy, blurry, distorted, low quality, bad anatomy, bad hands, lowres, collage, split screen";

  return { prompt, negativePrompt };
}

export function synthesizeLocationPrompt(
  loc: LocationRef,
  globalStyle: string | undefined,
  rules: ModeCoherenceRules
): string {
  const details = rules.locationDetails?.(loc) || "";
  const styleAnchor = globalStyle ? `Art Style: ${globalStyle}.` : "Style: High-end architectural photography.";
  return `${styleAnchor} Cinematic empty environment establishing shot of ${loc.name}. Atmosphere: ${loc.timeOfDay} lighting. Description: ${loc.description}. ${details} Pristine empty stage ready for show, absolutely no people, no humans, no models, architectural interior photography, spatial depth, 8k masterpiece.`;
}

export function synthesizePropPrompt(
  prop: PropItem,
  globalStyle: string | undefined,
  rules: ModeCoherenceRules
): string {
  const styleAnchor = globalStyle ? `Art Style: ${globalStyle}.` : `Style: ${rules.propStyle}`;
  return `${styleAnchor} Cinematic hero prop studio shot of ${prop.name}. Category: ${prop.category}. Description: ${prop.description}. High material fidelity, dramatic rim lighting, product commercial photography, isolated macro focus, 8k resolution.`;
}

/**
 * SINTETIZADOR MAESTRO DE PLANO:
 * Orden SCENE-FIRST optimizado para la ventana primaria de 77 tokens de CLIP.
 */
export function synthesizeShotPrompt(
  shot: Shot,
  project: Project,
  rules: ModeCoherenceRules,
  refsData?: {
    char?: Character;
    loc?: LocationRef;
    prop?: PropItem;
  }
): string {
  const shotRawText = `${shot.title || ""} ${shot.camera || ""} ${shot.action || ""} ${shot.imagePrompt || ""}`;
  const isMacroNoPerson = isNonPersonMacroShot(shotRawText, rules);

  const rawChar =
    refsData?.char || (shot.characterId ? project.characters.find((c) => c.id === shot.characterId) : undefined);
  const char = isMacroNoPerson ? undefined : rawChar;
  const loc =
    refsData?.loc || (shot.locationId ? project.locations.find((l) => l.id === shot.locationId) : undefined);
  const prop = refsData?.prop || (shot.propId ? project.props.find((p) => p.id === shot.propId) : undefined);

  const parts: string[] = [];

  // 1. La escena visual real del plano
  if (shot.imagePrompt && shot.imagePrompt.trim().length > 10) {
    parts.push(`${shot.imagePrompt.trim()}.`);
  } else {
    const cameraAngle = shot.camera || "Cinematic eye-level shot";
    const actionBeat = shot.action || shot.title || "Subject in dynamic scene";
    parts.push(`${cameraAngle}. ${actionBeat}.`);
  }

  // 2. Ancla del personaje (solo si el plano lleva personaje)
  let isNonHuman = false;
  if (char) {
    isNonHuman = isNonHumanCharacter(`${char.name} ${char.description}`);
    const loraTrigger = char.loraConfig?.triggerWord ? `, ${char.loraConfig.triggerWord}` : "";
    if (isNonHuman) {
      const cleanDesc = sanitizeNonHumanText(char.description);
      const anatomy =
        rules.characterAnatomy?.({ char, text: `${char.name} ${char.description}`.toLowerCase() }) ||
        `Stylized 3D animated humanoid creature.`;
      parts.push(
        `Character: ${char.name} (${cleanDesc}), wearing ${char.wardrobe || "signature attire"}${loraTrigger}. ${anatomy}`
      );
    } else {
      const wardrobeBit = char.wardrobe ? `, wearing ${char.wardrobe}` : "";
      parts.push(`Subject: ${char.name}${wardrobeBit}${loraTrigger}.`);
    }
  }

  // 3. Prop heroico
  if (prop) {
    parts.push(`Featured object: ${prop.name}.`);
  }

  // 4. Entorno
  if (loc && !isMacroNoPerson) {
    parts.push(`Setting: ${loc.name}, ${loc.timeOfDay || "natural cinematic"} lighting.`);
  }

  // 5. Estilo y calidad final (el modo puede imponer su acabado)
  const modeStyle = rules.shotStyle?.({ project, char, isNonHuman }) || null;
  if (modeStyle) {
    parts.push(modeStyle);
  } else if (project.style) {
    parts.push(`Style: ${project.style}. Cinematic film still, sharp detail, 8k.`);
  } else {
    parts.push("Cinematic film still, high narrative continuity, volumetric lighting, 8k masterpiece.");
  }

  return parts.join(" ");
}
