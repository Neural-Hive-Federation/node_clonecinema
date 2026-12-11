import type { Request, Response } from "express";
import type { Mode } from "../types.js";

/** Modos de producción que conoce el backend. */
export type { Mode };

export const MODE_IDS: readonly Mode[] = ["clone", "ad", "saga", "rpg"];

export interface Beat {
  at: string;
  label: string;
  why: string;
}

export interface LocalPlanInput {
  brief: string;
  format?: string;
  duration?: number;
  style?: string;
  sourceUrl?: string;
  sourceTitle?: string;
  sourceAuthor?: string;
}

export interface SourceMeta {
  url: string;
  platform: string;
  title?: string;
  author?: string;
  thumbnail?: string;
  note: string;
}

export interface AnalyzeContext {
  url: string;
  brief: string;
  platform: string;
  meta: { title?: string; author?: string; thumbnail?: string } | null;
  format: string;
  duration: number;
}

/**
 * Todo lo que un modo aporta al backend. No hay ningún condicional de modo
 * fuera de esta estructura: si un módulo no lo declara, no existe para él.
 */
export interface ModePrompt {
  id: Mode;
  label: string;
  hint: string;
  beats: Beat[];
  defaults: { duration: number; format: string };
  buildLocalPlan(input: LocalPlanInput): any;
  systemPrompt(ctx: { project: any }): string;
  analyzePrompt(ctx: AnalyzeContext): string;
  localChatReply(message: string): string;
}

export interface ModeModule extends ModePrompt {
  /** Esquema de respuesta Gemini para el plan completo del modo. */
  planSchema: any;
  /** Esquema de respuesta Gemini para el chat del modo. */
  chatSchema: any;
}

export type ModeRequestHandler = (req: Request, res: Response) => Promise<void> | void;

export interface ModeHandlers {
  chat: ModeRequestHandler;
  analyze: ModeRequestHandler;
}
