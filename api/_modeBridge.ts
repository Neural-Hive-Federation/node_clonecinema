/**
 * Puente serverless para los modos aislados.
 *
 * Vercel no ejecuta `server.ts`: monta una función por archivo de `api/`.
 * Este módulo construye (una sola vez por instancia) el mismo Express que usa
 * el servidor local, para que `/api/modes/<modo>/*` responda idéntico.
 */
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { modeDelegate, mountModeRouters } from "../server/modes/registry";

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
  // reescribe a `/api/modes/chat` y se atiende desde este mismo catch-all.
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

export default function modeBridge(req: any, res: any) {
  try {
    const url = String(req.url || "/");
    const pathParam = req.query?.path;
    const joined = Array.isArray(pathParam) ? pathParam.join("/") : String(pathParam || "");

    // Si el runtime ya quitó el prefijo, se reconstruye la URL original.
    if (joined && !url.startsWith("/api/modes")) {
      const queryIndex = url.indexOf("?");
      const search = queryIndex >= 0 ? url.slice(queryIndex) : "";
      req.url = `/api/modes/${joined}${search}`;
    } else if (!url.startsWith("/")) {
      req.url = `/${url}`;
    }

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
