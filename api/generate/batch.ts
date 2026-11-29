import { randomUUID } from "crypto";
import { createClient } from "@supabase/supabase-js";
import fs from "fs";
import path from "path";

export const config = {
  maxDuration: 60,
};

const KAGGLE_API_BASE = "https://api.kaggle.com/v1";

function getKaggleAuthHeaders(): HeadersInit {
  const token =
    process.env.KAGGLE_KEY ||
    process.env.KAGGLE_API_TOKEN ||
    "";

  if (!token) {
    throw new Error(
      "Kaggle API token no configurado. Define KAGGLE_KEY en las variables de entorno."
    );
  }

  return {
    Authorization: `Bearer ${token.trim()}`,
    "Content-Type": "application/json",
  };
}

async function pushKaggleScript(params: {
  slug: string;
  title: string;
  text: string;
  enableGpu?: boolean;
}): Promise<{ ref: string; versionNumber: number }> {
  const headers = getKaggleAuthHeaders();

  const body = {
    slug: params.slug,
    newTitle: params.title,
    text: params.text,
    language: "python",
    kernelType: "script",
    isPrivate: true,
    enableGpu: params.enableGpu !== false,
    enableInternet: true,
  };

  const res = await fetch(`${KAGGLE_API_BASE}/kernels.KernelsApiService/SaveKernel`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Kaggle SaveKernel error (${res.status}): ${errorText.slice(0, 300)}`);
  }

  const data = (await res.json()) as any;
  return {
    ref: data.ref || params.slug,
    versionNumber: data.versionNumber,
  };
}

function getSupabaseAdmin() {
  if (typeof (globalThis as any).WebSocket === "undefined") {
    (globalThis as any).WebSocket = class {};
  }
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "";
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    "";

  if (!url || !key) {
    throw new Error("Supabase credentials no configuradas.");
  }

  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export default async function handler(req: any, res: any) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const { projectId, shotIds, steps = 20, fps = 16, aspectRatio = "safe_9:16" } = req.body || {};

    if (!projectId || !Array.isArray(shotIds) || shotIds.length === 0) {
      return res.status(400).json({
        error: "Falta projectId o la lista de shotIds está vacía.",
      });
    }

    const supabase = getSupabaseAdmin();

    // 1. Obtener los datos reales del proyecto desde Supabase
    const { data: pData, error: pErr } = await supabase
      .from("projects")
      .select("*")
      .eq("id", projectId)
      .maybeSingle();

    if (pErr || !pData) {
      return res.status(404).json({
        error: `Proyecto no encontrado: ${pErr?.message || projectId}`,
      });
    }

    const allShots = pData.shots || [];
    // Mantener exactamente la selección y el orden elegido por el usuario
    const selectedShots = shotIds
      .map((id: string) => allShots.find((s: any) => s.id === id))
      .filter(Boolean);

    if (selectedShots.length === 0) {
      return res.status(400).json({
        error: "Ninguno de los shotIds seleccionados coincide con planos del proyecto.",
      });
    }

    // 2. Construir el Payload Dinámico de Frame Chaining (Micro-Storyboards)
    const batchId = `wan_batch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const batchShots = selectedShots.map((s: any) => {
      const basePrompt = (s.videoPrompt || "").trim() || "Cinematic motion";
      const p1 = `${basePrompt}, opening dynamic movement, cinematic camera push, natural momentum, high temporal coherence`;
      const p2 = `${basePrompt}, resolving motion into steady composition, smooth deceleration, cinematic finish, phase 2`;

      return {
        shot_id: s.id,
        shot_number: s.number,
        title: s.title || `Plano ${s.number}`,
        image_url: s.imageUrl || "",
        chain_prompts: [p1, p2],
        steps: Number(steps) || 20,
        fps: Number(fps) || 16,
        target_duration_sec: 4.06,
      };
    });

    const dynamicPayload = {
      batch_id: batchId,
      project_id: projectId,
      mode: "batch_shots",
      aspect_ratio: aspectRatio,
      fps: Number(fps) || 16,
      total_shots: batchShots.length,
      shots: batchShots,
    };

    // 3. Preparar el código del kernel inyectando el Payload Dinámico
    const mainPyPath = path.join(process.cwd(), "kaggle", "wan_i2v", "main.py");
    let scriptContent = "";
    if (fs.existsSync(mainPyPath)) {
      scriptContent = fs.readFileSync(mainPyPath, "utf-8");
      // Reemplazar la asignación de INJECTED_PAYLOAD o PAYLOAD
      const payloadRegex = /INJECTED_PAYLOAD\s*=\s*\{[\s\S]*?\n\}/;
      const fallbackRegex = /PAYLOAD\s*=\s*\{[\s\S]*?\n\}/;
      
      const newPayloadCode = `INJECTED_PAYLOAD = ${JSON.stringify(dynamicPayload, null, 4)}`;
      if (payloadRegex.test(scriptContent)) {
        scriptContent = scriptContent.replace(payloadRegex, newPayloadCode);
      } else if (fallbackRegex.test(scriptContent)) {
        scriptContent = scriptContent.replace(fallbackRegex, newPayloadCode);
      }
    } else {
      return res.status(500).json({ error: "Plantilla kaggle/wan_i2v/main.py no encontrada en el servidor." });
    }

    // 4. Despachar a Kaggle GPU mediante SaveKernel
    const username = process.env.KAGGLE_USERNAME || "wilycol";
    const slug = `${username}/clonecinema-wan-i2v`;

    console.log(`[Batch Video Dispatch] Despachando lote ${batchId} (${batchShots.length} planos) a ${slug}...`);
    const { versionNumber } = await pushKaggleScript({
      slug,
      title: "CloneCinema Wan I2V",
      text: scriptContent,
      enableGpu: true,
    });

    // 5. Registrar el Job en ai_jobs
    const jobId = randomUUID();
    await supabase.from("ai_jobs").insert({
      id: jobId,
      kind: "video",
      status: "queued",
      provider: "kaggle",
      kernel_ref: `${slug}@${versionNumber}`,
      prompt: `Lote de ${batchShots.length} planos: ${batchShots.map((b: any) => `P${b.shot_number}`).join(", ")}`,
      created_at: new Date().toISOString(),
    });

    // 6. Actualizar el estado de los planos seleccionados en Supabase
    const updatedShots = allShots.map((s: any) => {
      if (shotIds.includes(s.id)) {
        return {
          ...s,
          status: "rendering",
          operationName: jobId,
          isQueued: true,
          error: null,
        };
      }
      return s;
    });

    await supabase
      .from("projects")
      .update({ shots: updatedShots, updated_at: new Date().toISOString() })
      .eq("id", projectId);

    return res.status(200).json({
      success: true,
      jobId,
      batchId,
      totalShots: batchShots.length,
      kernelVersion: versionNumber,
      payload: dynamicPayload,
    });
  } catch (err: any) {
    console.error("[generate/batch Fatal Error]:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Error al generar y despachar el lote de video.",
      details: String(err),
    });
  }
}
