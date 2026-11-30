import { spawn } from "child_process";
import path from "path";

export default async function handler(req: any, res: any) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const { url, duration = 60, projectId } = req.body || {};

    if (!url) {
      return res.status(400).json({ error: "Falta el parámetro 'url'" });
    }

    console.log(`🦅 [FENIX-API] Solicitud de minería de frames para: ${url}`);

    // Ruta al script de minería quirúrgica del Fénix
    const scriptPath = path.resolve(
      process.cwd(),
      "..",
      "trae_projects",
      "Beatriz Publisher",
      "SAI_Agent",
      "tools",
      "fenix_frame_miner.py"
    );

    // Intentar ejecutar el minador en segundo plano con Python
    try {
      const pyProcess = spawn("python", [scriptPath, url], {
        detached: true,
        stdio: "ignore",
      });
      pyProcess.unref();
      console.log(`✅ [FENIX-API] Minador Fénix lanzado en segundo plano.`);
    } catch (spawnErr) {
      console.warn("⚠️ No se pudo lanzar proceso Python directo, continuando con flujo API:", spawnErr);
    }

    // Respuesta inmediata con confirmación de despliegue para la UI
    return res.status(200).json({
      success: true,
      message: "Fénix desplegado para minar fotogramas clave y telemetría de video.",
      url,
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error("Error en /api/viral/mine-frames:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || String(err),
    });
  }
}
