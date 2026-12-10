import modeBridge from "../_modeBridge";

/**
 * Catch-all de Vercel para `/api/modes/<modo>/*`.
 * Cubre chat, resolve-choice, analyze, render-episode, status/:jobId,
 * node/status y node/shutdown de los cuatro modos.
 */
export default modeBridge;
