import type { Express, NextFunction, Request, Response, Router } from "express";
import { adHandlers, adRouter } from "./ad/router.js";
import { cloneHandlers, cloneRouter } from "./clone/router.js";
import { rpgHandlers, rpgRouter } from "./rpg/router.js";
import { sagaHandlers, sagaRouter } from "./saga/router.js";
import { MODE_IDS, type Mode, type ModeHandlers } from "./types.js";

/** Registro backend de modos: el único lugar que conoce los tres. */
export const MODE_ROUTERS: Record<Mode, Router> = {
  clone: cloneRouter,
  ad: adRouter,
  saga: sagaRouter,
  rpg: rpgRouter,
};

export const MODE_HANDLERS: Record<Mode, ModeHandlers> = {
  clone: cloneHandlers,
  ad: adHandlers,
  saga: sagaHandlers,
  rpg: rpgHandlers,
};

export function isMode(value: unknown): value is Mode {
  return typeof value === "string" && (MODE_IDS as readonly string[]).includes(value);
}

/** Modo pedido por el cliente. Desconocido o ausente = clon viral. */
export function modeFromRequest(req: Request): Mode {
  const body: any = req.body || {};
  const raw = body.mode ?? req.query?.mode ?? body?.project?.mode;
  return isMode(raw) ? raw : "clone";
}

/** Monta un router aislado por modo en /api/modes/<modo>. */
export function mountModeRouters(app: Express): void {
  for (const id of MODE_IDS) {
    app.use(`/api/modes/${id}`, MODE_ROUTERS[id]);
  }
}

/**
 * Compatibilidad: /api/ai/chat y /api/viral/analyze delegan en el handler
 * aislado del modo pedido. Sin condicionales de modo aquí.
 */
export function modeDelegate(kind: keyof ModeHandlers) {
  return (req: Request, res: Response, next: NextFunction) => {
    const handler = MODE_HANDLERS[modeFromRequest(req)][kind];
    Promise.resolve(handler(req, res)).catch(next);
  };
}
