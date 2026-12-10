import type { Character, LocationRef, Mode, Project, PropItem, Shot } from "../types";
import { getModeRules } from "../modes/registry";
import {
  getCharacterPrompts as coreCharacterPrompts,
  isNonHumanCharacter,
  isNonPersonMacroShot as coreMacroShot,
  sanitizeNonHumanText,
  synthesizeLocationPrompt as coreLocationPrompt,
  synthesizePropPrompt as corePropPrompt,
  synthesizeShotPrompt as coreShotPrompt,
} from "./coherenceCore";

/**
 * Fachada de coherencia visual. Es agnóstica: resuelve las reglas del modo
 * desde `src/modes/registry.ts` y delega en el generador genérico.
 */

export { isNonHumanCharacter, sanitizeNonHumanText };

export function getCharacterPrompts(
  char: Character,
  globalStyle?: string,
  mode: Mode = "clone"
): { prompt: string; negativePrompt: string } {
  return coreCharacterPrompts(char, globalStyle, getModeRules(mode));
}

/** Sintetizador de Casting para Personajes (compatibilidad hacia atrás). */
export function synthesizeCharacterPrompt(char: Character, globalStyle?: string, mode: Mode = "clone"): string {
  return getCharacterPrompts(char, globalStyle, mode).prompt;
}

/** Sintetizador de Sets / Localizaciones. */
export function synthesizeLocationPrompt(
  loc: LocationRef,
  globalStyle?: string,
  mode: Mode = "clone"
): string {
  return coreLocationPrompt(loc, globalStyle, getModeRules(mode));
}

/** Sintetizador de Props / Objetos Heroicos. */
export function synthesizePropPrompt(
  prop: PropItem,
  globalStyle?: string,
  mode: Mode = "clone"
): string {
  return corePropPrompt(prop, globalStyle, getModeRules(mode));
}

/** Detecta planos macro / producto / interfaz sin personas, con las señales del modo. */
export function isNonPersonMacroShot(text: string, mode: Mode = "clone"): boolean {
  return coreMacroShot(text, getModeRules(mode));
}

/** Sintetizador maestro de plano: usa las reglas del modo del proyecto. */
export function synthesizeShotPrompt(
  shot: Shot,
  project: Project,
  refsData?: {
    char?: Character;
    loc?: LocationRef;
    prop?: PropItem;
  }
): string {
  return coreShotPrompt(shot, project, getModeRules(project.mode), refsData);
}
