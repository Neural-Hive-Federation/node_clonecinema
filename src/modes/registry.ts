import type { Mode } from "../types";
import { adMode } from "./ad";
import { cloneMode } from "./clone";
import { rpgMode } from "./rpg";
import { sagaMode } from "./saga";
import type { ModeCoherenceRules, ModeModule } from "./types";

/** Registro central del cliente: la única lista de modos de la interfaz. */
export const MODES: ModeModule[] = [cloneMode, adMode, sagaMode, rpgMode];

export const MODE_IDS: Mode[] = MODES.map((m) => m.id);

export function isMode(value: unknown): value is Mode {
  return typeof value === "string" && MODES.some((m) => m.id === value);
}

/** Devuelve el módulo del modo pedido. Desconocido = clon viral. */
export function getMode(id?: Mode | string | null): ModeModule {
  return MODES.find((m) => m.id === id) || cloneMode;
}

export function getModeRules(id?: Mode | string | null): ModeCoherenceRules {
  return getMode(id).coherence;
}

export const MODE_LABEL = MODES.reduce<Record<string, string>>((acc, m) => {
  acc[m.id] = m.label;
  return acc;
}, {});
