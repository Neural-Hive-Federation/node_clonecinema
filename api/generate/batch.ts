import { randomUUID } from "crypto";
import { createClient } from "@supabase/supabase-js";
import fs from "fs";
import path from "path";
import sharp from "sharp";
import { uploadBufferToR2 } from "../_r2.js";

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
  const parsedVersion = Number(data?.versionNumber);
  if (data?.error || !Number.isInteger(parsedVersion) || parsedVersion <= 0) {
    const detail = data?.error || "versionNumber ausente";
    throw new Error(
      `Kaggle no aceptó el lote de video (${detail}). Verifica si hay otra sesión congelada en Kaggle Active Events.`
    );
  }
  return {
    ref: data.ref || params.slug,
    versionNumber: parsedVersion,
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

async function uploadBase64ToStorage(supabase: any, base64Str: string, shotId: string): Promise<string> {
  if (!base64Str || typeof base64Str !== "string" || !base64Str.startsWith("data:image/")) {
    return base64Str || "";
  }
  try {
    const commaIdx = base64Str.indexOf(",");
    const rawData = commaIdx >= 0 ? base64Str.slice(commaIdx + 1) : base64Str;
    const inputBuf = Buffer.from(rawData, "base64");

    const compressedBuf = await sharp(inputBuf)
      .resize(1024, 1024, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();

    const fileName = `shot_${shotId}_${Date.now()}.jpg`;
    const r2Url = await uploadBufferToR2({
      key: `keyframes/${fileName}`,
      body: compressedBuf,
      contentType: "image/jpeg",
    });
    if (r2Url) return r2Url;

    const { error: upErr } = await supabase.storage.from("keyframes").upload(fileName, compressedBuf, {
      contentType: "image/jpeg",
      upsert: true,
    });

    if (!upErr) {
      const { data } = supabase.storage.from("keyframes").getPublicUrl(fileName);
      if (data?.publicUrl) return data.publicUrl;
    } else {
      const { error: err2 } = await supabase.storage.from("wan_inputs").upload(fileName, compressedBuf, {
        contentType: "image/jpeg",
        upsert: true,
      });
      if (!err2) {
        const { data } = supabase.storage.from("wan_inputs").getPublicUrl(fileName);
        if (data?.publicUrl) return data.publicUrl;
      }
    }
  } catch (err: any) {
    console.warn(`[uploadBase64ToStorage shot ${shotId}]:`, err?.message);
  }
  return base64Str;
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

    // 2. Procesar imágenes: subir Base64 a Supabase Storage para evitar exceder el límite de 1MB de Kaggle
    let projectShotsModified = false;
    const batchShots = await Promise.all(
      selectedShots.map(async (s: any) => {
        let finalImageUrl = (s.imageUrl || "").trim();
        if (finalImageUrl.startsWith("data:image/")) {
          const publicUrl = await uploadBase64ToStorage(supabase, finalImageUrl, s.id);
          if (publicUrl && publicUrl.startsWith("http")) {
            finalImageUrl = publicUrl;
            s.imageUrl = publicUrl;
            projectShotsModified = true;
          }
        }

        const basePrompt = (s.videoPrompt || s.action || s.imagePrompt || "").trim() || "Smooth cinematic motion";
        const dur = Number(s.seconds || s.duration) || 4;
        // Fórmula inequívoca Wan: cada clip aporta ~2.1s (33 frames a 16fps)
        // 8s -> 4 clips, 10s -> 5 clips, 6s -> 3 clips, 4s -> 2 clips, 2s -> 1 clip
        const totalClips = Math.max(1, Math.min(8, Math.ceil((dur - 0.2) / 2.1)));

        const isExplicitRunway =
          /\b(pasarela|runway|catwalk|desfile|model walking|modelo de pasarela|fashion show)\b/i.test(
            `${pData.title || ""} ${pData.brief || ""} ${s.title || ""} ${basePrompt}`
          );

        const chainPrompts: string[] = [];
        for (let i = 0; i < totalClips; i++) {
          const phase = i + 1;
          let mod = "";
          if (isExplicitRunway) {
            if (totalClips === 1) {
              mod = "smooth backward tracking camera, gentle forward catwalk stride, poised calm posture, natural fabric movement, steady eye-level shot";
            } else if (i === 0) {
              mod = "smooth backward tracking camera, model walking forward with graceful steady steps, calm elegant posture, soft natural fabric motion";
            } else if (i === totalClips - 1) {
              mod = `continuous graceful forward stride, smooth deceleration into poised elegant pause, steady eye-level camera, phase ${phase}`;
            } else if (phase === Math.ceil(totalClips / 2)) {
              mod = `steady elegant catwalk locomotion, calm confident runway gaze, fabric flowing with gentle natural physics, phase ${phase}`;
            } else {
              mod = `continuous seamless catwalk walk forward, steady rhythmic footsteps, soft natural clothing physics, fluid body motion, phase ${phase}`;
            }
          } else {
            // Flujo general cinematográfico (comerciales, SaaS, talleres, macros, caricaturas, storytelling)
            if (totalClips === 1) {
              mod = "smooth cinematic camera motion, natural realistic movement matching the exact scene, crisp focus, high visual continuity";
            } else if (i === 0) {
              mod = "smooth subtle cinematic camera push, natural realistic motion faithful to the scene, steady framing, crisp detail";
            } else if (i === totalClips - 1) {
              mod = `continuous fluid motion settling smoothly into a crisp hero frame, consistent lighting and physics, phase ${phase}`;
            } else {
              mod = `continuous seamless cinematic progression, subtle natural movement faithful to the scene, steady lighting and high detail, phase ${phase}`;
            }
          }
          chainPrompts.push(`${basePrompt}, ${mod}`);
        }

        const targetDuration = Number((1 / 16 + (totalClips * 32) / 16).toFixed(2));

        return {
          shot_id: s.id,
          shot_number: s.number,
          title: s.title || `Plano ${s.number}`,
          image_url: finalImageUrl,
          chain_prompts: chainPrompts,
          steps: Number(steps) || 20,
          fps: Number(fps) || 16,
          target_duration_sec: targetDuration,
        };
      })
    );

    // Si reemplazamos Base64 por URLs ligeras de Supabase, persistir en la base de datos
    if (projectShotsModified) {
      await supabase
        .from("projects")
        .update({ shots: allShots, updated_at: new Date().toISOString() })
        .eq("id", projectId);
    }

    const batchId = `wan_batch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const dynamicPayload = {
      batch_id: batchId,
      project_id: projectId,
      supabase_url: process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "",
      supabase_key: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || "",
      r2_gateway_url: process.env.R2_GATEWAY_URL || "",
      r2_upload_secret: process.env.R2_UPLOAD_SECRET || "",
      r2_bucket_name: process.env.R2_BUCKET_NAME || "clonecinema-media",
      mode: "batch_shots",
      aspect_ratio: aspectRatio,
      fps: Number(fps) || 16,
      negative_prompt:
        "dancing, fighting, martial arts, erratic motion, rapid jerky movements, violent gestures, flailing arms, jumping, exaggerated swinging, deformed limbs, floating clothes, sudden pose changes, twitching, unnatural morphing, chaotic motion, club dancing, kung fu, boxing, combat, overexposed, static, blurred details, watermark, worst quality, low quality, deformed body, disfigured face, extra limbs, fused fingers",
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

    console.log(`[Batch Video Dispatch] Despachando lote ${batchId} (${batchShots.length} planos) a ${slug}. Tamaño script: ${(scriptContent.length / 1024).toFixed(1)} KB...`);
    if (scriptContent.length > 950000) {
      throw new Error(`El tamaño del script (${(scriptContent.length / 1024 / 1024).toFixed(2)} MB) excede el límite de 1MB de Kaggle. Asegúrate de que las imágenes se hayan subido a Supabase.`);
    }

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
      shots: updatedShots,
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
