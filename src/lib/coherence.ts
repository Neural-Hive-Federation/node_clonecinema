import type { Character, LocationRef, Project, PropItem, Shot } from "../types";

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

/**
 * Limpia adjetivos que puedan inducir a Playground v2.5 / Flux a pintar personas 100% humanas o adornos florales.
 */
function sanitizeNonHumanText(text: string): string {
  return text
    .replace(/\b(rostro humano|piel humana|humana 100%|humano 100%|portrait|humana|humano|mujer|señora|chica|floral|flores)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Generador maestro de Prompts (Positivo y Negativo) optimizado para Playground v2.5 / SDXL / Gemini.
 * Diseñado específicamente para que los personajes humanoides vegetales (como Mamá Cebolla)
 * mantengan su cabeza literal de cebolla 3D sin cabello ni rostros humanos.
 */
export function getCharacterPrompts(char: Character, globalStyle?: string): { prompt: string; negativePrompt: string } {
  const combinedDesc = `${char.name} ${char.description} ${char.wardrobe || ""}`.toLowerCase();
  const isNonHuman = isNonHumanCharacter(combinedDesc);
  const loraTrigger = char.loraConfig?.triggerWord ? `, ${char.loraConfig.triggerWord}` : "";
  const styleAnchor = globalStyle ? `Art Style: ${globalStyle}.` : "Style: 3D animated CGI feature film character (Pixar and DreamWorks animation aesthetic).";

  if (isNonHuman) {
    let specificAnatomy = "Anthropomorphic stylized 3D CGI character design. A living creature with stylized proportions, where the head is an organic cartoon vegetable.";

    if (combinedDesc.includes("cebolla") || combinedDesc.includes("onion")) {
      specificAnatomy = "A 3D character model of an anthropomorphic living vegetable, cute yellow onion bulb person, 3D Pixar animation style. The head is literally a large round yellow onion vegetable bulb with crisp golden-yellow papery dry onion skin, fine peel ridges, and a twisted pointed onion sprout shoot on top. Bald onion peel, absolutely zero hair, no hair bun, no flowers. Large expressive cartoon animated eyes with cute pupils and a small sweet cartoon mouth rendered directly onto the front surface of the onion skin, soft rosy cheeks. Small stout body wearing a purple collared shirt and a simple kitchen apron. Adorable living onion creature.";
    } else if (combinedDesc.includes("patata") || combinedDesc.includes("papa") || combinedDesc.includes("potato")) {
      specificAnatomy = "A 3D character model of an anthropomorphic living vegetable, cute brown potato tuber person, 3D Pixar animation style. The head is an organic brown russet potato with starchy dimpled peel texture. Bald potato skin, absolutely zero hair. Friendly cartoon eyes and smiling mouth rendered directly onto the front surface of the potato. Stout body wearing a flannel shirt. Adorable living potato creature.";
    }

    const cleanDesc = sanitizeNonHumanText(char.description);
    const cleanWardrobe = char.wardrobe ? sanitizeNonHumanText(char.wardrobe) : "";

    const prompt = `${styleAnchor} Full body 3D CGI character model sheet render. ${specificAnatomy} Character Context: ${cleanDesc}. ${cleanWardrobe ? `Outfit: ${cleanWardrobe}.` : ""}${loraTrigger} High-end 3D digital sculpture, cartoon shaders, soft subsurface scattering, cinematic studio rim lighting, clean render, 8k resolution, masterpiece.`;

    // Negative prompt que elimina activamente rostros humanos, mujeres, cabello, peinados y flores en la cabeza
    const negativePrompt = "human, woman, girl, female person, human head, human face, human skin, human hair, hair, hairstyle, curls, hair bun, flowers on head, photorealistic human, realistic person, deformed, ugly, blurry, low quality, bad hands, extra limbs, dark, disfigured, text, watermark";

    return { prompt, negativePrompt };
  }

  const prompt = `Cinematic character portrait photo of ${char.name}: ${char.description}. ${char.wardrobe ? `Wardrobe: ${char.wardrobe}.` : ""}${loraTrigger} ${styleAnchor} Consistent facial anatomy, authentic costume details, sharp eyes, 8k resolution, cinematic studio lighting, dramatic rim light, shallow depth of field, high detail.`;
  const negativePrompt = "ugly, deformed, noisy, blurry, distorted, low quality, bad anatomy, bad hands, lowres, collage, split screen";

  return { prompt, negativePrompt };
}

/**
 * Sintetizador de Casting para Personajes (compatibilidad hacia atrás).
 */
export function synthesizeCharacterPrompt(char: Character, globalStyle?: string): string {
  return getCharacterPrompts(char, globalStyle).prompt;
}

/**
 * Sintetizador de Sets / Localizaciones:
 * Enfatiza la atmósfera, paleta de colores y arquitectura para mantener la coherencia espacial.
 */
export function synthesizeLocationPrompt(loc: LocationRef, globalStyle?: string): string {
  const isRunway = /pasarela|runway|catwalk|desfile/i.test(`${loc.name} ${loc.description}`);
  const runwayDetails = isRunway
    ? "Real authentic high fashion runway stage (Paris Fashion Week Grand Palais style), dark matte wooden catwalk, soft warm ceiling spot lighting, elegant blurred audience in distance, luxurious real event venue architecture, realistic textures, zero sci-fi, zero neon, zero glowing lights."
    : "";
  const styleAnchor = globalStyle ? `Art Style: ${globalStyle}.` : "Style: High-end architectural photography.";
  return `${styleAnchor} Cinematic empty environment establishing shot of ${loc.name}. Atmosphere: ${loc.timeOfDay} lighting. Description: ${loc.description}. ${runwayDetails} Pristine empty stage ready for show, absolutely no people, no humans, no models, architectural interior photography, spatial depth, 8k masterpiece.`;
}

/**
 * Sintetizador de Props / Objetos Heroicos:
 * Destaca materiales, escala e interacción física.
 */
export function synthesizePropPrompt(prop: PropItem, globalStyle?: string): string {
  const styleAnchor = globalStyle ? `Art Style: ${globalStyle}.` : "Style: Cinematic prop studio photography.";
  return `${styleAnchor} Cinematic hero prop studio shot of ${prop.name}. Category: ${prop.category}. Description: ${prop.description}. High material fidelity, dramatic rim lighting, product commercial photography, isolated macro focus, 8k resolution.`;
}

/**
 * Detecta si un plano es puramente macro / producto / interfaz / piezas / escenario sin personas.
 * Evita inyectar un retrato humano a la fuerza en planos de producto o diagramas 2D.
 */
export function isNonPersonMacroShot(text: string): boolean {
  const t = text.toLowerCase();
  const hasMacroOrObjectCue =
    /\b(macro|floating 2d|pattern pieces|cotton seam|hud callout|blueprint|exploded garment|product shot|flatlay|textile pattern|uniones y m[áa]quinas|secuencia paso a paso|interfaz|pantalla sola|objeto solo)\b/i.test(
      t
    );
  const explicitlyMentionsPerson =
    /\b(woman|man|designer|operator|supervisor|person|people|girl|boy|model|actor|protagonist|diseñador|operari|modelo|persona|protagonista|smiling to camera|over-the-shoulder|holding|looking puzzled)\b/i.test(
      t
    );
  return hasMacroOrObjectCue && !explicitlyMentionsPerson;
}

/**
 * SINTETIZADOR MAESTRO DE PLANO (SHOT COHERENCE SYNTHESIZER):
 * Orden SCENE-FIRST optimizado para la ventana primaria de 77 tokens de CLIP (Playground v2.5 / SDXL):
 * Primero la acción y encuadre real del plano (`imagePrompt`), luego anclas concisas de actor/prop/set.
 */
export function synthesizeShotPrompt(
  shot: Shot,
  project: Project,
  refsData?: {
    char?: Character;
    loc?: LocationRef;
    prop?: PropItem;
  }
): string {
  const shotRawText = `${shot.title || ""} ${shot.camera || ""} ${shot.action || ""} ${shot.imagePrompt || ""}`;
  const isMacroNoPerson = isNonPersonMacroShot(shotRawText);

  const rawChar = refsData?.char || (shot.characterId ? project.characters.find((c) => c.id === shot.characterId) : undefined);
  const char = isMacroNoPerson ? undefined : rawChar;
  const loc = refsData?.loc || (shot.locationId ? project.locations.find((l) => l.id === shot.locationId) : undefined);
  const prop = refsData?.prop || (shot.propId ? project.props.find((p) => p.id === shot.propId) : undefined);

  const parts: string[] = [];

  // 1. PRIORIDAD ABSOLUTA (Tokens 1-45 de CLIP): La escena visual real del plano
  if (shot.imagePrompt && shot.imagePrompt.trim().length > 10) {
    parts.push(`${shot.imagePrompt.trim()}.`);
  } else {
    const cameraAngle = shot.camera || "Cinematic eye-level shot";
    const actionBeat = shot.action || shot.title || "Subject in dynamic scene";
    parts.push(`${cameraAngle}. ${actionBeat}.`);
  }

  // 2. Ancla concisa del personaje (solo si el plano realmente lleva personaje)
  if (char) {
    const isNonHuman = isNonHumanCharacter(`${char.name} ${char.description}`);
    const loraTrigger = char.loraConfig?.triggerWord ? `, ${char.loraConfig.triggerWord}` : "";
    if (isNonHuman) {
      const cleanDesc = sanitizeNonHumanText(char.description);
      let characterAnatomy = `Character: ${char.name} (${cleanDesc}), wearing ${char.wardrobe || "signature attire"}${loraTrigger}. Stylized 3D animated humanoid creature.`;

      const charLower = `${char.name} ${char.description}`.toLowerCase();
      if (charLower.includes("cebolla") || charLower.includes("onion")) {
        characterAnatomy = `Character: Mamá Cebolla, anthropomorphic living yellow onion bulb character with golden peel, sprout tip, zero hair, cartoon eyes and mouth on onion skin, purple blouse and apron.`;
      } else if (charLower.includes("patata") || charLower.includes("papa") || charLower.includes("potato")) {
        characterAnatomy = `Character: Papá Patata, anthropomorphic living brown russet potato character, zero hair, cartoon eyes and mouth on potato skin, flannel shirt.`;
      }
      parts.push(characterAnatomy);
    } else {
      const wardrobeBit = char.wardrobe ? `, wearing ${char.wardrobe}` : "";
      parts.push(`Subject: ${char.name}${wardrobeBit}${loraTrigger}.`);
    }
  }

  // 3. Prop heroico (conciso para no saturar CLIP)
  if (prop) {
    parts.push(`Featured object: ${prop.name}.`);
  }

  // 4. Entorno (conciso)
  if (loc && !isMacroNoPerson) {
    parts.push(`Setting: ${loc.name}, ${loc.timeOfDay || "natural cinematic"} lighting.`);
  }

  // 5. Estilo y calidad final
  const isPhotorealAd = project.mode === "ad" && (!char || !isNonHumanCharacter(`${char.name} ${char.description}`));
  if (isPhotorealAd) {
    parts.push("Photorealistic commercial cinema photography, sharp focus, authentic lighting, 8k uhd.");
  } else if (project.style) {
    parts.push(`Style: ${project.style}. Cinematic film still, sharp detail, 8k.`);
  } else {
    parts.push("Cinematic film still, high narrative continuity, volumetric lighting, 8k masterpiece.");
  }

  return parts.join(" ");
}

/**
 * REGLA DE ORO (ETAPA 1 — MODO ANUNCIO):
 * Ninguna imagen cruda sube a WAN 2.1 en un Anuncio sin pasar primero por el
 * Compositor Real de Escena (Etapa 1) en Storyboard o ser subida manualmente como
 * imagen personalizada del plano.
 */
export function getAdStage1Status(
  shot: Shot,
  project: Project
): {
  readyForWan: boolean;
  reason?: string;
  badge: "ai_composed" | "user_custom" | "needs_stage1" | "standard";
} {
  if (project.mode !== "ad") {
    return { readyForWan: true, badge: "standard" };
  }

  if (!shot.imageUrl) {
    return {
      readyForWan: false,
      badge: "needs_stage1",
      reason: `Plano ${shot.number} aún no tiene imagen generada.`,
    };
  }

  if (shot.imageSource === "ai_composed") {
    return { readyForWan: true, badge: "ai_composed" };
  }

  if (shot.imageSource === "user_custom") {
    return { readyForWan: true, badge: "user_custom" };
  }

  const loc =
    (shot.locationId ? project.locations.find((l) => l.id === shot.locationId) : undefined) ||
    project.locations[0];
  const hasSetImage = Boolean(loc?.imageUrl);

  const img = shot.imageUrl.trim();
  const isRawActorOrProp =
    shot.imageSource === "raw_actor" ||
    (project.characters || []).some((c) => c.avatarUrl && c.avatarUrl.trim() === img) ||
    (project.props || []).some((p) => p.imageUrl && p.imageUrl.trim() === img);

  if (hasSetImage && isRawActorOrProp) {
    return {
      readyForWan: false,
      badge: "needs_stage1",
      reason: `Plano ${shot.number} aún tiene la foto cruda sin componer en el Set "${loc?.name || "Set"}".`,
    };
  }

  return { readyForWan: true, badge: "user_custom" };
}
