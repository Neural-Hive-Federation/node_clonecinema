import type { ChatMessage, PlanPayload, Project } from "../types";
import { MODE_LABEL as MODE_LABELS, getMode } from "../modes/registry";

export const uid = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 9)}`;

/**
 * Bienvenida limpia del Director RPG. No llama a la API ni simula mensajes del usuario.
 * El seed de «Clon viral» (Radar Social) nunca se usa en este modo.
 */
export const RPG_WELCOME_TEXT =
  "Soy el Director de tu campaña RPG. Cuéntame el género, el mundo y tu personaje. Abriré el episodio 1 con HUD, tres escenas y tres decisiones reales.";

export function rpgWelcomeMessage(): ChatMessage {
  return {
    id: uid("msg"),
    role: "assistant",
    content: RPG_WELCOME_TEXT,
    timestamp: "Ahora",
  };
}

export function totalDuration(project: Project): number {
  return (project.shots || []).reduce((sum, s) => sum + (Number(s.seconds) || 0), 0);
}

export function createEmptyProject(mode: Project["mode"] = "clone"): Project {
  const now = new Date().toISOString();
  return {
    id: uid("prj"),
    name: "Proyecto sin título",
    mode,
    format: "9:16",
    duration: getMode(mode).defaults.duration,
    style: "Cinematográfico, contraste alto, grano fino",
    language: "es",
    title: "",
    logline: "",
    brief: "",
    sourceUrl: "",
    sourceMeta: {
      url: "",
      platform: "",
      title: "",
      author: "",
      note: "",
    },
    references: [],
    shots: [],
    characters: [],
    locations: [],
    props: [],
    audio: {
      narration: "",
      voice: "Zephyr",
      music: "",
      bpm: "",
      sfxPalette: [],
    },
    chat: mode === "rpg" ? [rpgWelcomeMessage()] : [],
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Applies an AI plan onto a project. Media that already existed (images, videos,
 * renders) survives when the shot keeps the same number, unless resetMedia is true.
 */
export function applyPlan(
  base: Project,
  plan: PlanPayload,
  options?: { resetMedia?: boolean }
): Project {
  const previousShots = options?.resetMedia
    ? new Map()
    : new Map((base.shots || []).map((s) => [s.number, s]));

  const shots = (plan.shots || []).map((shot, index) => {
    const number = Number(shot.number) || index + 1;
    const previous = previousShots.get(number);
    return {
      ...shot,
      number,
      id: previous?.id || uid("shot"),
      imageUrl: previous?.imageUrl,
      videoUrl: previous?.videoUrl,
      operationName: previous?.operationName,
      status: previous?.status || "idle",
    };
  });

  // Preservar props de productos/referencias subidas por el usuario
  const existingUserProps = (base.props || []).filter(
    (p) => p.name?.startsWith("Producto Foto") || p.referenceImage
  );
  const planProps = (plan.props || []).map((p) => ({ ...p, id: uid("prp") }));

  return {
    ...base,
    title: plan.title || base.title,
    name: plan.title || base.name,
    logline: plan.logline || base.logline,
    mode: plan.mode || base.mode,
    format: plan.format || base.format,
    duration: plan.duration || base.duration,
    style: plan.style || base.style,
    viralDNA: plan.viralDNA || base.viralDNA,
    references: (plan.references || []).map((r) => ({ ...r, id: uid("ref") })),
    shots,
    characters: (plan.characters || []).map((c) => ({ ...c, id: uid("chr") })),
    locations: (plan.locations || []).map((l) => ({ ...l, id: uid("loc") })),
    props: [...existingUserProps, ...planProps],
    audio: { ...base.audio, ...(plan.audio || {}) },
    publish: plan.publish || base.publish,
    updatedAt: new Date().toISOString(),
  };
}

export function formatTime(seconds: number): string {
  const s = Math.round(seconds);
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

export const MODE_LABEL = MODE_LABELS as Record<Project["mode"], string>;

export const VOICES = ["Zephyr", "Kore", "Puck", "Charon", "Fenrir"] as const;
