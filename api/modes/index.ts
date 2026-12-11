/**
 * Handler único de `/api/modes/*`.
 *
 * Vercel no resuelve bien los corchetes de un catch-all `[...path].ts` en un
 * proyecto Vite, así que `vercel.json` reescribe `/api/modes/(.*)` a
 * `/api/modes?path=$1` y este archivo reconstruye la URL original
 * (ver `api/_modeBridge.ts`).
 *
 * El puente se importa de forma estática y con extensión `.js`: así Vercel
 * empaqueta el archivo junto a la función. Un `import()` dinámico sin extensión
 * dejaba el módulo fuera del despliegue y la función fallaba con
 * `Cannot find module '/var/task/api/_modeBridge'`.
 *
 * Los módulos pesados de render (`executor`, `cloudRender`, `sadtalkerClient`)
 * se cargan dentro de los handlers con `await import()`, así que no entran al
 * iniciar la función.
 *
 * Cubre chat, resolve-choice, analyze, render-episode, status/:jobId,
 * node/status y node/shutdown de los cuatro modos.
 */

import modeBridge from "../_modeBridge.js";

type Bridge = (req: any, res: any) => void | Promise<void>;

export default async function handler(req: any, res: any) {
  try {
    return await (modeBridge as Bridge)(req, res);
  } catch (err: any) {
    console.error("[api/modes] fallo al despachar:", err?.stack || err?.message || err);
    if (res.headersSent) return;
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        success: false,
        error: `No se pudo iniciar el modo: ${err?.message || String(err)}`,
      })
    );
  }
}
