/**
 * Handler único de `/api/modes/*`.
 *
 * Vercel no resuelve bien los corchetes de un catch-all `[...path].ts` en un
 * proyecto Vite, así que `vercel.json` reescribe `/api/modes/(.*)` a
 * `/api/modes?path=$1` y este archivo reconstruye la URL original
 * (ver `api/_modeBridge.ts`).
 *
 * El puente se carga con `import()` diferido: si un módulo falla al inicializar
 * (por ejemplo una dependencia nativa de render), la función responde JSON con
 * el error en vez de morir con `FUNCTION_INVOCATION_FAILED`.
 *
 * Cubre chat, resolve-choice, analyze, render-episode, status/:jobId,
 * node/status y node/shutdown de los cuatro modos.
 */

type Bridge = (req: any, res: any) => void | Promise<void>;

let bridgePromise: Promise<Bridge> | null = null;

function loadBridge(): Promise<Bridge> {
  if (!bridgePromise) {
    bridgePromise = import("../_modeBridge").then((mod) => mod.default as Bridge);
    // Un fallo de carga no debe quedar cacheado para siempre.
    bridgePromise.catch(() => {
      bridgePromise = null;
    });
  }
  return bridgePromise;
}

export default async function handler(req: any, res: any) {
  try {
    const bridge = await loadBridge();
    return await bridge(req, res);
  } catch (err: any) {
    console.error("[api/modes] fallo al cargar el puente:", err?.stack || err?.message || err);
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
