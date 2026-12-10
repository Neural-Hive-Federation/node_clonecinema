import express, { Request, Response } from "express";
import fs from "fs";
import path from "path";
import { exec } from "child_process";
import { createServer as createViteServer } from "vite";
import projectsSyncHandler from "./api/projects/sync";
import { config, publicConfig } from "./server/lib/config";
import {
  generateGeminiImage,
  generateGeminiSpeech,
  getGenAI,
} from "./server/lib/gemini";
import { runScoutSearch } from "./server/lib/scout";
import { modeDelegate, mountModeRouters } from "./server/modes/registry";
import { startVeo, streamVeo, veoStatus } from "./server/lib/veo";
import { accountRouter } from "./server/routes/account";
import { billingRouter, wompiWebhook } from "./server/routes/billing";
import { generateRouter } from "./server/routes/generate";

const app = express();
const PORT = config.port;

app.use(express.json({ limit: "50mb" }));

// Logging detallado para depuración en vivo
app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    if (req.path.startsWith("/api")) {
      console.log(`[API ${req.method}] ${req.path} -> ${res.statusCode} (${Date.now() - start}ms)`);
    }
  });
  next();
});

/* ------------------------------------------------------------------ *
 * SaaS: cuentas, créditos, generación con Kaggle y pagos
 * ------------------------------------------------------------------ */

app.use("/api", accountRouter);
app.use("/api", generateRouter);
app.use("/api/wompi", billingRouter);
app.post("/api/v1/webhooks/wompi", wompiWebhook);

/* ------------------------------------------------------------------ *
 * Modos de producción aislados: /api/modes/<modo>/*
 * Cada modo trae su propio prompt, esquema y router.
 * ------------------------------------------------------------------ */

mountModeRouters(app);

// Compatibilidad: las rutas históricas delegan de inmediato en el modo pedido.
app.post("/api/ai/chat", modeDelegate("chat"));
app.post("/api/viral/analyze", modeDelegate("analyze"));

// Medios generados en local (cuando no hay Supabase Storage).
app.use("/media", express.static(config.mediaDir, { fallthrough: true, maxAge: "1h" }));

// Sincronización de proyectos: la misma función que usa Vercel en api/projects/sync.ts.
app.all("/api/projects/sync", (req: Request, res: Response) => projectsSyncHandler(req, res));

/* ------------------------------------------------------------------ *
 * Scout: misión local de Fénix (infraestructura compartida)
 * ------------------------------------------------------------------ */

function runFenixScout(platform: "tiktok" | "instagram" | "both" = "both", query?: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const scriptPath = "C:\\Users\\Usuario\\Documents\\trae_projects\\Beatriz Publisher\\SAI_Agent\\tools\\fenix_social_scout.py";
    const qArg = query ? ` --query "${query.replace(/"/g, "")}"` : "";
    const cmd = `python "${scriptPath}" --platform ${platform}${qArg}`;
    exec(cmd, { timeout: 120000, encoding: "utf-8" }, (err) => {
      if (err) return reject(err);
      const dataFile = path.resolve(process.cwd(), "server/data/scout_winners.json");
      if (fs.existsSync(dataFile)) {
        try {
          return resolve(JSON.parse(fs.readFileSync(dataFile, "utf-8")));
        } catch (e) {
          return reject(e);
        }
      }
      return resolve(null);
    });
  });
}

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */

app.get("/api/health", (_req: Request, res: Response) => {
  res.json({
    status: "ok",
    hasApiKey: Boolean(config.gemini.apiKey),
    supabase: config.supabase.enabled,
    kaggle: config.kaggle.enabled,
    wompi: config.wompi.enabled,
    config: publicConfig(),
  });
});

// Endpoint directo para búsqueda bajo demanda del Scout
app.post("/api/viral/scout/search", async (req: Request, res: Response) => {
  const { query } = req.body || {};
  if (!query) {
    return res.status(400).json({ error: "Falta el parámetro 'query'" });
  }
  try {
    const result = await runScoutSearch(String(query));
    if (result) {
      return res.json(result);
    }
    return res.status(500).json({ error: "No se pudieron obtener resultados para esta búsqueda." });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Error ejecutando búsqueda del Scout" });
  }
});

// Endpoint para activar Fénix Social Scout en primera persona (TikTok / Instagram)
app.post("/api/viral/scout/fenix", async (req: Request, res: Response) => {
  const { platform = "both", query } = req.body || {};
  try {
    const result = await runFenixScout(platform, query);
    if (result) {
      return res.json(result);
    }
    return res.status(500).json({ error: "Fénix finalizó la misión sin nuevos ganadores." });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Error en misión de Fénix Social Scout" });
  }
});

// Estado en memoria del Radar Scout de Videos Ganadores con Trazabilidad
const trendingWinnersStore = [
  {
    id: "win-1",
    title: "La Criatura Frutal y el Secreto de la Naturaleza",
    author: "@nature_illusions",
    platform: "tiktok",
    url: "https://www.tiktok.com/@nature_illusions/video/7291048291038",
    niche: "Misterio & Disrupción Surrealista",
    views: "5.8M",
    likes: "640K",
    duration: 15,
    hookType: "Disrupción visual surrealista",
    hookDescription: "Ser orgánico emerge en un cultivo y sostiene una fruta brillante que rompe la física.",
    thumbnail: "/thumbnails/winner_1.png",
    recommendedConcept: "Clonar estructura con avatar místico o personaje Saiyan en entorno orgánico.",
    status: "published",
    clonedAt: "15 Nov 2026 · 19:30",
    publishedMetrics: {
      ourViews: "385K",
      ourLikes: "42.5K",
      retention: "86%",
      hitScore: 9.4,
      verdict: "viral_hit",
    },
  },
  {
    id: "win-2",
    title: "El Despertar del Guerrero Definitivo",
    author: "@saiyan_mindset",
    platform: "reels",
    url: "https://www.instagram.com/reels/C7kL90pA_12/",
    niche: "Motivación & Transformación Épica",
    views: "4.2M",
    likes: "510K",
    duration: 15,
    hookType: "Pregunta confrontativa + Zoom ki",
    hookDescription: "Mirada fija con aura destellante y pregunta que interpela la disciplina del espectador.",
    thumbnail: "/thumbnails/winner_2.png",
    recommendedConcept: "Adaptar a video de superación con Son Goku y locución enérgica.",
    status: "cloned",
    clonedAt: "16 Nov 2026 · 10:15",
  },
  {
    id: "win-3",
    title: "La Ley del Más Fuerte: Disciplina Brutal",
    author: "@elite_warrior_code",
    platform: "shorts",
    url: "https://www.youtube.com/shorts/v_VegetaPower77",
    niche: "Orgullo & Liderazgo Implacable",
    views: "3.7M",
    likes: "430K",
    duration: 15,
    hookType: "Contraste de escala + Iluminación dramática",
    hookDescription: "Primer plano imponente con rayos eléctricos azules y silueta en pose de poder.",
    thumbnail: "/thumbnails/winner_3.png",
    recommendedConcept: "Clonar estructura de confrontación con Vegeta o líder implacable.",
    status: "available",
  },
  {
    id: "win-4",
    title: "El Ciclo de la Semilla Prohibida",
    author: "@seed_magic_macro",
    platform: "tiktok",
    url: "https://www.tiktok.com/@seed_magic_macro/video/73029182019",
    niche: "Bucle Infinito & Naturaleza Viva",
    views: "3.1M",
    likes: "380K",
    duration: 12,
    hookType: "Bucle infinito (Seamless Loop)",
    hookDescription: "Cámara macro que desciende y conecta el final con el inicio de forma imperceptible.",
    thumbnail: "/thumbnails/winner_4.jpg",
    recommendedConcept: "Video hipnótico de bucle para máxima retención de algoritmo (>120%).",
    status: "available",
  },
  {
    id: "win-5",
    title: "Qué Ocurre Realmente en el Fondo del Huerto",
    author: "@micro_universe",
    platform: "reels",
    url: "https://www.instagram.com/reels/C8mK11sB_34/",
    niche: "Curiosidad Científica & Revelación",
    views: "2.9M",
    likes: "295K",
    duration: 15,
    hookType: "Curiosity Gap (Brecha de intriga)",
    hookDescription: "Revelación progresiva en 3 tomas encadenadas con aumento de tensión.",
    thumbnail: "/thumbnails/winner_5.jpg",
    recommendedConcept: "Narrativa documental con voz neuronal estilo narrador de misterio.",
    status: "available",
  },
  {
    id: "win-6",
    title: "El Toque Dorado de la Primavera",
    author: "@cinematic_essence",
    platform: "shorts",
    url: "https://www.youtube.com/shorts/s_GoldenBloom88",
    niche: "Estética Cinematográfica & Lujo",
    views: "2.4M",
    likes: "260K",
    duration: 12,
    hookType: "Dopamina visual hiper-detallada",
    hookDescription: "Colores saturados, partículas en suspensión y movimiento de cámara fluido.",
    thumbnail: "/thumbnails/winner_6.png",
    recommendedConcept: "Video estético de alta gama para productos de lujo o intros de saga.",
    status: "available",
  },
];

// Top 6 videos ganadores detectados por el radar Scout diario + Telemetría Cerebral
app.get("/api/viral/trending", (_req: Request, res: Response) => {
  const dataFile = path.resolve(process.cwd(), "server/data/scout_winners.json");
  if (fs.existsSync(dataFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(dataFile, "utf-8"));
      if (Array.isArray(parsed.winners) && parsed.winners.length > 0) {
        return res.json(parsed);
      }
    } catch (e) {
      console.error("[scout] Error leyendo scout_winners.json:", e);
    }
  }

  const telemetry = {
    totalTracked: trendingWinnersStore.length,
    totalCloned: trendingWinnersStore.filter((w) => w.status !== "available").length,
    totalPublished: trendingWinnersStore.filter((w) => w.status === "published").length,
    globalHitRate: "88%",
    topHookType: "Disrupción visual surrealista",
    topNiche: "Misterio & Disrupción Surrealista",
    scoutConfidence: "94.6% Precisión Algorítmica",
  };
  return res.json({ winners: trendingWinnersStore, telemetry });
});

// Actualizar estado de trazabilidad de un video ganador
app.post("/api/viral/trending/status", (req: Request, res: Response) => {
  const { id, status } = req.body || {};
  const dataFile = path.resolve(process.cwd(), "server/data/scout_winners.json");
  
  if (fs.existsSync(dataFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(dataFile, "utf-8"));
      const found = parsed.winners.find((w: any) => w.id === id);
      if (found && status) {
        found.status = status;
        if (status === "cloned") {
          found.clonedAt = new Date().toLocaleDateString("es-ES", {
            day: "2-digit",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          });
        }
        fs.writeFileSync(dataFile, JSON.stringify(parsed, null, 2), "utf-8");
        return res.json({ success: true, winner: found });
      }
    } catch {}
  }

  const found = trendingWinnersStore.find((w) => w.id === id);
  if (found && status) {
    found.status = status;
    if (status === "cloned") {
      found.clonedAt = new Date().toLocaleDateString("es-ES", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    }
    return res.json({ success: true, winner: found });
  }
  return res.status(404).json({ error: "Video no encontrado o estado inválido." });
});

// Despacho de minería de frames quirúrgica al Nodo Fénix
app.post("/api/viral/mine-frames", async (req: Request, res: Response) => {
  const { url, projectId, duration } = req.body || {};
  if (!url) return res.status(400).json({ error: "Falta la URL del video fuente" });

  const supabaseUrl = process.env.SUPABASE_URL || "https://micjwzatshemmovaneix.supabase.co";
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_ANON_KEY || "";
  if (!supabaseUrl || !supabaseKey) return res.status(500).json({ error: "Supabase no disponible" });

  try {
    const { createClient } = await import("@supabase/supabase-js");
    const supabase = createClient(supabaseUrl, supabaseKey);
    const { data, error } = await supabase.from("messages").insert({
      sender_id: "CLONECINEMA_AUTOPILOT",
      type: "fenix_frame_mining",
      content: `Misión de minería de frames para video: ${url}`,
      metadata: { url, projectId: projectId || "prj-autopilot", duration: duration || 15, timestamp: Date.now() },
    }).select();

    if (error) return res.status(500).json({ success: false, error: error.message });
    return res.json({ success: true, message: "Misión enviada al Nodo Fénix con éxito.", missionId: data?.[0]?.id });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

// Keyframe image (ruta directa sin cobro; la vía SaaS es /api/generate/image)
app.post("/api/ai/image", async (req: Request, res: Response) => {
  const { prompt = "", aspectRatio = "9:16" } = req.body || {};
  if (!getGenAI()) {
    return res.status(503).json({
      success: false,
      error: "Falta GEMINI_API_KEY para generar imágenes.",
    });
  }
  try {
    const imageUrl = await generateGeminiImage(prompt, aspectRatio);
    res.json({ success: true, imageUrl });
  } catch (err: any) {
    console.error("image error:", err?.message);
    res.status(500).json({ success: false, error: err?.message || "Error generando imagen" });
  }
});

// Narration (Gemini TTS -> WAV)
app.post("/api/ai/speech", async (req: Request, res: Response) => {
  const { text = "", voice = "Zephyr", tone = "cinematic and confident" } = req.body || {};
  if (!getGenAI()) {
    return res.status(503).json({ success: false, error: "Falta GEMINI_API_KEY para la narración." });
  }
  try {
    const audio = await generateGeminiSpeech({ text, voice, tone });
    res.json({ success: true, audioBase64: audio.audioBase64, mimeType: audio.mimeType });
  } catch (err: any) {
    console.error("speech error:", err?.message);
    res.status(500).json({ success: false, error: err?.message || "Error generando narración" });
  }
});

// Video render (Veo) — start, poll, stream
app.post("/api/ai/video", async (req: Request, res: Response) => {
  const { prompt = "", aspectRatio = "9:16" } = req.body || {};
  if (!getGenAI()) {
    return res.status(503).json({ success: false, error: "Falta GEMINI_API_KEY para renderizar video." });
  }
  try {
    const operationName = await startVeo(prompt, aspectRatio);
    res.json({ success: true, operationName });
  } catch (err: any) {
    console.error("video start error:", err?.message);
    res.status(500).json({ success: false, error: err?.message || "Error iniciando el render" });
  }
});

app.post("/api/ai/video-status", async (req: Request, res: Response) => {
  const { operationName } = req.body || {};
  if (!getGenAI()) return res.status(503).json({ success: false, error: "Falta GEMINI_API_KEY." });
  if (!operationName) return res.status(400).json({ success: false, error: "operationName requerido" });
  try {
    res.json({ success: true, ...(await veoStatus(String(operationName))) });
  } catch (err: any) {
    console.error("video status error:", err?.message);
    res.status(500).json({ success: false, error: err?.message || "Error consultando el render" });
  }
});

app.get("/api/ai/video-file", async (req: Request, res: Response) => {
  const operationName = String(req.query.op || "");
  if (!operationName) return res.status(400).json({ error: "Render no disponible" });
  try {
    await streamVeo(operationName, res);
  } catch (err: any) {
    console.error("video stream error:", err?.message);
    if (!res.headersSent) res.status(500).json({ error: err?.message });
    else res.end();
  }
});

/* ------------------------------------------------------------------ *
 * Static / Vite
 * ------------------------------------------------------------------ */

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    const flags = [
      `Gemini: ${config.gemini.apiKey ? "on" : "off"}`,
      `Supabase: ${config.supabase.enabled ? "on" : "off"}`,
      `Kaggle: ${config.kaggle.enabled ? "on" : "off"}`,
      `Wompi: ${config.wompi.enabled ? "on" : "off"}`,
    ];
    console.log(`[CloneCinema] http://0.0.0.0:${PORT} — ${flags.join(" · ")}`);
  });
}

startServer();
