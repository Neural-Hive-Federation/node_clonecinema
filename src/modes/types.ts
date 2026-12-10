import type { Character, LocationRef, Mode, Project, Shot } from "../types";

export interface Stage1Status {
  readyForWan: boolean;
  reason?: string;
  badge: "ai_composed" | "user_custom" | "needs_stage1" | "standard";
}

/**
 * Reglas visuales propias de un modo. El generador de prompts es genérico:
 * solo el modo aporta anatomía, ambiente, estilo de plano y su regla de Etapa 1.
 */
export interface ModeCoherenceRules {
  /** Ancla de estilo cuando el proyecto no define uno. */
  defaultCharacterStyle: string;
  /** Anatomía especializada para personajes no humanos del dominio del modo. */
  characterAnatomy?: (ctx: { char: Character; text: string }) => string | null;
  /** Detalle extra del set (arquitectura, evento, materiales). */
  locationDetails?: (loc: LocationRef) => string;
  /** Ancla de estilo de props cuando el proyecto no define uno. */
  propStyle: string;
  /** Señales de plano macro / objeto que este modo reconoce. */
  extraMacroCues?: string;
  /** Sufijo de estilo del plano. `null` = usar el estilo del proyecto. */
  shotStyle?: (ctx: { project: Project; char?: Character; isNonHuman: boolean }) => string | null;
  /** Regla de Etapa 1 propia del modo (opcional). */
  stage1?: (shot: Shot, project: Project) => Stage1Status;
}

export interface ModeModule {
  id: Mode;
  label: string;
  hint: string;
  accentColor: string;
  /** Frases de arranque del chat, propias del modo. */
  suggestions: string[];
  /** Cabecera de proyecto vacío. */
  headline: string;
  blurb: string;
  /** Texto del campo de mensaje. */
  placeholder: string;
  layout: { showRadar: boolean; wide: boolean };
  /** Reglas de producción que solo este modo exige. */
  capabilities: { stage1Gate: boolean };
  defaults: { duration: number };
  coherence: ModeCoherenceRules;
}
