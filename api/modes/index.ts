import modeBridge from "../_modeBridge";

/**
 * Handler único de `/api/modes/*`.
 *
 * Vercel no resuelve bien los corchetes de un catch-all `[...path].ts` en un
 * proyecto Vite, así que `vercel.json` reescribe `/api/modes/(.*)` a
 * `/api/modes?path=$1` y este archivo reconstruye la URL original
 * (ver `api/_modeBridge.ts`).
 *
 * Cubre chat, resolve-choice, analyze, render-episode, status/:jobId,
 * node/status y node/shutdown de los cuatro modos.
 */
export default modeBridge;
