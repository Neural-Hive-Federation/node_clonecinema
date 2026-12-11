/**
 * Puente serverless para los modos aislados.
 *
 * Vercel no ejecuta `server.ts`: monta una función por archivo de `api/`.
 * Este módulo construye (una sola vez por instancia) el mismo Express que usa
 * el servidor local, para que `/api/modes/<modo>/*` responda idéntico.
 */
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { modeDelegate, mountModeRouters } from "../server/modes/registry.js";

let cachedApp: Express | null = null;

/**
 * Vercel ya leyó el cuerpo de la petición; el stream no se puede volver a leer.
 * `express.json()` colgaría la función, así que solo se normaliza `req.body`.
 */
function normalizeBody(req: Request) {
  const raw: any = (req as any).body;
  if (typeof raw === "string") {
    try {
      (req as any).body = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      (req as any).body = {};
    }
    return;
  }
  if (raw == null) (req as any).body = {};
}

function buildApp(): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true);

  app.use((req: Request, _res: Response, next: NextFunction) => {
    normalizeBody(req);
    next();
  });

  // Un router aislado por modo: /api/modes/<modo>/*
  mountModeRouters(app);

  // Compatibilidad: las rutas históricas delegan en el modo pedido.
  app.post("/api/ai/chat", modeDelegate("chat"));
  // Vercel tiene un tope de 12 funciones en el plan Hobby: `/api/ai/chat` se
  // reescribe a `/api/modes?path=chat` y se atiende desde este mismo handler.
  app.post("/api/modes/chat", modeDelegate("chat"));
  app.post("/api/viral/analyze", modeDelegate("analyze"));

  app.use((req: Request, res: Response) => {
    res.status(404).json({
      success: false,
      error: `Ruta no encontrada en el puente de modos: ${req.method} ${req.originalUrl || req.url}`,
    });
  });

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    console.error("[mode-bridge]", err?.message || err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: err?.message || "Error en el modo." });
    }
  });

  return app;
}

function app(): Express {
  if (!cachedApp) cachedApp = buildApp();
  return cachedApp;
}

/**
 * Reconstruye la ruta real del modo.
 *
 * Vercel entrega la función como `/api/modes` y deja el resto de la ruta en
 * `?path=rpg/chat` (rewrite de `vercel.json`). En local, el runtime ya entrega
 * `/api/modes/rpg/chat`. Aquí se cubren los dos casos.
 */
function resolveUrl(req: any): string {
  const raw = String(req.url || "/");
  const queryIndex = raw.indexOf("?");
  const pathPart = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw;
  const queryPart = queryIndex >= 0 ? raw.slice(queryIndex + 1) : "";

  const param = req.query?.path ?? req.query?.modePath;
  const joined = (Array.isArray(param) ? param.join("/") : String(param || ""))
    .trim()
    .replace(/^\/+/, "");

  if (!joined) return pathPart.startsWith("/") ? raw : `/${raw}`;

  // Se descarta `path` de la query para que los routers no la vean.
  const cleanQuery = queryPart
    .split("&")
    .filter((pair) => pair && !/^(path|modePath)=/.test(pair))
    .join("&");

  const full = joined.startsWith("api/modes/") || joined === "api/modes"
    ? `/${joined}`
    : `/api/modes/${joined}`;

  return cleanQuery ? `${full}?${cleanQuery}` : full;
}

export default function modeBridge(req: any, res: any) {
  try {
    req.url = resolveUrl(req);
    app()(req, res);
  } catch (err: any) {
    console.error("[mode-bridge] fallo al despachar:", err?.message || err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ success: false, error: err?.message || "Error en el puente de modos." }));
    }
  }
}
