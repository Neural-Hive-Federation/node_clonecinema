/**
 * Auditor de Coherencia del modo RPG.
 *
 * Sigue el mismo patrón que `src/lib/continuityAudit.ts`: reglas locales,
 * sin llamadas a IA y sin costo. Compara el texto de las escenas y las
 * decisiones contra `assetsManifest` y `hudStats` para encontrar elementos
 * nuevos no registrados o incoherencias de continuidad.
 */

import type {
  RpgAssetKind,
  RpgEpisodePlan,
  RpgGameState,
} from "./types";

export type { RpgAssetKind };

export interface RpgAssetSuggestion {
  kind: RpgAssetKind;
  id: string;
  name: string;
  description: string;
  imagePrompt: string;
}

export interface RpgAuditIssue {
  id: string;
  severity: "error" | "warning";
  title: string;
  detail: string;
  sceneNum?: number;
  /** Activo listo para "Implementar en Biblia Visual". */
  suggestion?: RpgAssetSuggestion;
}

/** Prompt de imagen por tipo de activo. Coincide con el ejecutor. */
export function rpgAssetPrompt(
  kind: RpgAssetKind,
  asset: { name: string; description?: string; wardrobe?: string; imagePrompt?: string },
  style = ""
): string {
  if (asset.imagePrompt) return asset.imagePrompt;
  const base = style ? `${style} ` : "";
  if (kind === "characters") {
    return `${base}Cinematic character portrait of ${asset.name}, ${asset.description || ""}${
      asset.wardrobe ? `, ${asset.wardrobe}` : ""
    }, original character design, rim light, ultra detailed, 8k.`.trim();
  }
  if (kind === "sets") {
    return `${base}Empty ${asset.name}: ${asset.description || ""}, no people, establishing shot, ultra detailed, 8k.`.trim();
  }
  return `${base}Cinematic hero prop shot of ${asset.name}: ${asset.description || ""}, macro, dramatic rim light, 8k.`.trim();
}

export function rpgAssetId(kind: RpgAssetKind, name: string): string {
  const prefix = kind === "characters" ? "chr" : kind === "sets" ? "set" : "prop";
  const slug = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `${prefix}-${slug || Date.now().toString(36)}`;
}

/** Añade (o reemplaza por id) un activo en el manifiesto del episodio. */
export function addAssetToManifest(
  plan: RpgEpisodePlan,
  suggestion: RpgAssetSuggestion
): RpgEpisodePlan {
  const list = plan.assetsManifest[suggestion.kind] as any[];
  const exists = list.some((item) => item.id === suggestion.id);
  const entry: any = {
    id: suggestion.id,
    name: suggestion.name,
    description: suggestion.description,
    imagePrompt: suggestion.imagePrompt,
  };
  if (suggestion.kind === "characters") {
    entry.role = "Secundario";
    entry.voiceId = "Puck";
    entry.voiceTone = "Natural, cercano.";
    entry.requiresLipSync = false;
  }
  const next = exists ? list.map((item) => (item.id === suggestion.id ? { ...item, ...entry } : item)) : [...list, entry];
  return {
    ...plan,
    assetsManifest: { ...plan.assetsManifest, [suggestion.kind]: next },
  };
}

/** Palabras que empiezan frase y no son nombres propios. */
const STOPWORDS = new Set(
  (
    "el la los las un una unos unas pero cuando entonces porque aunque mientras si no ya " +
    "ella el él ellos ellas nosotros usted ustedes tu tú yo mi me te se le les lo su sus del al " +
    "acto escena episodio capítulo capitulo campaña campaña nuevo nueva luego después despues antes " +
    "aqui aquí allí alli ahora solo sólo todo toda todos todas nada algo algo alguien nadie"
  ).split(/\s+/)
);

/**
 * Nombres propios dentro de una frase (palabra con mayúscula precedida por
 * minúscula o coma). Evita falsos positivos al inicio de la oración.
 */
function properNouns(text: string): string[] {
  const out: string[] = [];
  const re = /(?:[a-záéíóúñ,;:]|\bde|\bcon)\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,})/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const word = match[1];
    if (!STOPWORDS.has(word.toLowerCase())) out.push(word);
  }
  return out;
}

/**
 * Revisa el episodio completo. `gameState` se usa para validar topes del HUD.
 */
export function auditRpgEpisode(
  plan: RpgEpisodePlan,
  gameState?: RpgGameState | null
): RpgAuditIssue[] {
  const issues: RpgAuditIssue[] = [];
  const manifest = plan.assetsManifest;
  const charIds = new Set(manifest.characters.map((c) => c.id));
  const setIds = new Set(manifest.sets.map((s) => s.id));
  const propIds = new Set(manifest.props.map((p) => p.id));
  const charNames = new Set(manifest.characters.map((c) => c.name.toLowerCase()));
  const setNames = new Set(manifest.sets.map((s) => s.name.toLowerCase()));
  const propNames = new Set(manifest.props.map((p) => p.name.toLowerCase()));
  const statKeys = new Set((gameState?.hudStats || plan.campaignState.hudStats).map((s) => s.key));
  const style = plan.campaignState.globalVisualStyle;

  const push = (issue: RpgAuditIssue) => {
    if (!issues.some((i) => i.id === issue.id)) issues.push(issue);
  };

  /* ------------------- Estructura y datos obligatorios ------------------- */

  if (!plan.scenes.length) {
    push({
      id: "structure-empty",
      severity: "error",
      title: "El episodio no tiene escenas",
      detail: "Añade al menos un gancho, una confrontación y un clímax de decisión.",
    });
  }
  if (!plan.scenes.some((s) => s.act === "hook")) {
    push({
      id: "structure-hook",
      severity: "warning",
      title: "Falta el Acto 1 · Gancho",
      detail: "El episodio necesita una escena de gancho con una imagen imposible.",
    });
  }
  if (!plan.scenes.some((s) => s.act === "decision_climax")) {
    push({
      id: "structure-climax",
      severity: "warning",
      title: "Falta el Acto 3 · Clímax de decisión",
      detail: "Sin clímax no hay opciones A/B/C para el espectador.",
    });
  }
  if (plan.choices.length !== 3) {
    push({
      id: "structure-choices",
      severity: "warning",
      title: `Hay ${plan.choices.length} decisiones en vez de 3`,
      detail: "El modo RPG necesita exactamente A, B y C.",
    });
  }

  const seen = new Set<number>();
  for (const scene of plan.scenes) {
    if (seen.has(scene.sceneNum)) {
      push({
        id: `dup-${scene.sceneNum}`,
        severity: "warning",
        title: `Número de escena repetido: ${scene.sceneNum}`,
        detail: "Cada escena necesita un sceneNum único para el montaje.",
        sceneNum: scene.sceneNum,
      });
    }
    seen.add(scene.sceneNum);

    if (!scene.initialImagePrompt?.trim()) {
      push({
        id: `prompt-${scene.sceneNum}`,
        severity: "warning",
        title: `Escena ${scene.sceneNum} sin prompt visual`,
        detail: "Escribe el prompt del primer keyframe en inglés.",
        sceneNum: scene.sceneNum,
      });
    }
    if (!scene.chainMotionPrompts?.length) {
      push({
        id: `motion-${scene.sceneNum}`,
        severity: "warning",
        title: `Escena ${scene.sceneNum} sin prompts de movimiento`,
        detail: "Wan I2V necesita un prompt por clip encadenado.",
        sceneNum: scene.sceneNum,
      });
    }
    if (scene.renderMode === "talking_portrait" && scene.audio.voiceType !== "silence" && !scene.speakingCharacterId) {
      push({
        id: `lipsync-${scene.sceneNum}`,
        severity: "warning",
        title: `Escena ${scene.sceneNum} sin personaje que habla`,
        detail: "El retrato hablado necesita speakingCharacterId para el lip-sync.",
        sceneNum: scene.sceneNum,
      });
    }
  }

  /* ------------------- Referencias a la Biblia Visual ------------------- */

  for (const scene of plan.scenes) {
    if (scene.setId && !setIds.has(scene.setId)) {
      push({
        id: `set-ref-${scene.sceneNum}-${scene.setId}`,
        severity: "error",
        title: `Set desconocido en la escena ${scene.sceneNum}: ${scene.setId}`,
        detail: "El id no existe en la Biblia Visual del episodio.",
        sceneNum: scene.sceneNum,
      });
    }
    for (const id of scene.characterIds) {
      if (!charIds.has(id)) {
        push({
          id: `char-ref-${scene.sceneNum}-${id}`,
          severity: "error",
          title: `Personaje desconocido en la escena ${scene.sceneNum}: ${id}`,
          detail: "El id no existe en la Biblia Visual del episodio.",
          sceneNum: scene.sceneNum,
        });
      }
    }
    for (const id of scene.propIds) {
      if (!propIds.has(id)) {
        push({
          id: `prop-ref-${scene.sceneNum}-${id}`,
          severity: "error",
          title: `Prop desconocido en la escena ${scene.sceneNum}: ${id}`,
          detail: "El id no existe en la Biblia Visual del episodio.",
          sceneNum: scene.sceneNum,
        });
      }
    }
  }

  /* ------------------- Nombres nuevos en el texto ------------------- */

  for (const scene of plan.scenes) {
    const text = `${scene.audio.spokenText || ""} ${scene.cameraMotion || ""}`;
    for (const name of properNouns(text)) {
      const key = name.toLowerCase();
      if (charNames.has(key) || setNames.has(key) || propNames.has(key)) continue;
      const id = rpgAssetId("characters", name);
      if (!charIds.has(id)) {
        push({
          id: `named-${id}`,
          severity: "warning",
          title: `"${name}" aparece en la escena ${scene.sceneNum} y no está en la Biblia Visual`,
          detail: "El personaje se menciona en el diálogo pero no tiene retrato ni voz asignada.",
          sceneNum: scene.sceneNum,
          suggestion: {
            kind: "characters",
            id,
            name,
            description: `Personaje secundario mencionado en la escena ${scene.sceneNum}.`,
            imagePrompt: rpgAssetPrompt("characters", { name, description: "secondary character" }, style),
          },
        });
      }
    }
  }

  /* ------------------- HUD y continuidad ------------------- */

  for (const scene of plan.scenes) {
    const note = scene.hudNotification;
    if (note?.statKey && !statKeys.has(note.statKey)) {
      push({
        id: `hud-${note.statKey}`,
        severity: "warning",
        title: `El HUD no tiene la estadística "${note.statKey}"`,
        detail: `La escena ${scene.sceneNum} avisa un cambio de una estadística que no existe.`,
        sceneNum: scene.sceneNum,
      });
    }
  }

  for (const choice of plan.choices) {
    const statKey = choice.requirement.statKey;
    if (statKey && !statKeys.has(statKey)) {
      push({
        id: `choice-req-${choice.letter}`,
        severity: "warning",
        title: `La decisión ${choice.letter} exige una estadística inexistente: ${statKey}`,
        detail: "La opción nunca se desbloqueará.",
      });
    }
    for (const key of Object.keys(choice.consequences.statDeltas)) {
      if (!statKeys.has(key)) {
        push({
          id: `choice-delta-${choice.letter}-${key}`,
          severity: "warning",
          title: `La decisión ${choice.letter} cambia "${key}", que no está en el HUD`,
          detail: "El delta no se verá en pantalla.",
        });
      }
    }
    if (choice.consequences.affinityDelta) {
      const id = choice.consequences.affinityDelta.characterId;
      if (id && !charIds.has(id)) {
        push({
          id: `choice-aff-${choice.letter}`,
          severity: "warning",
          title: `La decisión ${choice.letter} cambia la afinidad de un personaje desconocido`,
          detail: id,
        });
      }
    }
  }

  return issues;
}
