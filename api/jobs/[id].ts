import { createClient } from "@supabase/supabase-js";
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

async function getKaggleKernelStatus(params: {
  userName: string;
  kernelSlug: string;
  versionNumber?: number;
}): Promise<{ status: string; failureMessage?: string }> {
  const headers = getKaggleAuthHeaders();

  const body: any = {
    userName: params.userName,
    kernelSlug: params.kernelSlug,
  };
  if (params.versionNumber) {
    body.versionNumber = params.versionNumber;
  }

  const res = await fetch(`${KAGGLE_API_BASE}/kernels.KernelsApiService/GetKernelSessionStatus`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Kaggle GetStatus error (${res.status}): ${errorText.slice(0, 300)}`);
  }

  const data = (await res.json()) as any;
  return {
    status: String(data.status || "QUEUED").toUpperCase(),
    failureMessage: typeof data.failureMessage === "string" && data.failureMessage.trim() ? data.failureMessage.trim() : undefined,
  };
}

/** Kaggle ya no puede cambiar este estado: sesión cancelada, con error o fallida. */
function isTerminalKaggleStatus(status: string): boolean {
  const value = String(status || "").toUpperCase();
  return value.includes("CANCEL") || value.includes("ERROR") || value.includes("FAILED");
}

/** La sesión de Kaggle se detuvo (Stop Session o cancelación pedida desde aquí). */
function isCancelKaggleStatus(status: string): boolean {
  return String(status || "").toUpperCase().includes("CANCEL");
}

/**
 * Detiene la sesión real de Kaggle. El endpoint acepta el `versionNumber`
 * del kernel como `kernel_session_id`, así que `ref@12` -> sesión 12.
 */
async function cancelKaggleSession(
  kernelRef: string
): Promise<{ ok: boolean; detail: string }> {
  const [refPart, verPart] = String(kernelRef || "").split("@");
  const sessionId = Number.parseInt(verPart || "", 10);
  if (!refPart || !Number.isInteger(sessionId) || sessionId <= 0) {
    return { ok: false, detail: "El job no tiene versión de sesión de Kaggle." };
  }

  let headers: HeadersInit;
  try {
    headers = getKaggleAuthHeaders();
  } catch (authErr: any) {
    return { ok: false, detail: authErr?.message || "Sin token de Kaggle." };
  }

  const attempts: { url: string; body?: string }[] = [
    {
      url: `${KAGGLE_API_BASE}/kernels.KernelsApiService/CancelKernelSession`,
      body: JSON.stringify({ kernelSessionId: sessionId }),
    },
    { url: `https://www.kaggle.com/api/v1/kernels/cancel-session/${sessionId}` },
  ];

  let detail = "Kaggle no respondió.";
  for (const attempt of attempts) {
    try {
      const res = await fetch(attempt.url, {
        method: "POST",
        headers,
        body: attempt.body,
      });
      if (res.ok) {
        return { ok: true, detail: `Sesión ${sessionId} cancelada en Kaggle.` };
      }
      const text = await res.text().catch(() => "");
      detail = `Kaggle ${res.status}: ${text.slice(0, 160)}`;
    } catch (cancelErr: any) {
      detail = cancelErr?.message || "Error de red al cancelar en Kaggle.";
    }
  }
  return { ok: false, detail };
}

async function getKaggleKernelOutput(params: {
  userName: string;
  kernelSlug: string;
  versionNumber?: number;
}): Promise<{ files?: { fileName: string; url: string }[]; log?: string }> {
  const headers = getKaggleAuthHeaders();

  const body: any = {
    userName: params.userName,
    kernelSlug: params.kernelSlug,
  };
  if (params.versionNumber) {
    body.versionNumber = params.versionNumber;
  }

  const res = await fetch(`${KAGGLE_API_BASE}/kernels.KernelsApiService/ListKernelSessionOutput`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Kaggle ListOutput error (${res.status}): ${errorText.slice(0, 300)}`);
  }

  return (await res.json()) as any;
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
    throw new Error("Supabase credentials no configuradas en el entorno.");
  }

  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export default async function handler(req: any, res: any) {
  try {
    const { id } = req.query;
    if (!id || typeof id !== "string") {
      return res.status(400).json({ error: "Falta el id del trabajo." });
    }

    const supabase = getSupabaseAdmin();
    const cleanId = id.trim();
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanId);

    let job: any = null;
    if (isUuid) {
      const { data, error: jobErr } = await supabase
        .from("ai_jobs")
        .select("*")
        .eq("id", cleanId)
        .maybeSingle();

      if (jobErr) {
        console.warn("[jobs/[id] UUID Query Warning]:", jobErr.message);
      } else {
        job = data;
      }
    } else {
      // Búsqueda alternativa por kernel_ref para IDs no-UUID (ej: batch_id)
      const { data } = await supabase
        .from("ai_jobs")
        .select("*")
        .eq("kernel_ref", cleanId)
        .maybeSingle();

      if (data) {
        job = data;
      }
    }

    // Soporte para cancelación explícita por parte del usuario desde el frontend
    if (req.method === "DELETE" || (req.method === "POST" && req.body?.action === "cancel")) {
      let kaggleDetail = "Sin sesión de Kaggle que detener.";

      if (job) {
        const provider = String(job.provider || "");
        const usesKaggle =
          provider === "kaggle" || provider === "rpg_kaggle" || provider === "rpg";

        if (usesKaggle && job.kernel_ref) {
          const kaggle = await cancelKaggleSession(String(job.kernel_ref)).catch(() => null);
          if (kaggle) kaggleDetail = kaggle.detail;
          console.log(`[jobs/[id]] Cancelación ${job.id}: ${kaggleDetail}`);
        }

        await supabase
          .from("ai_jobs")
          .update({
            status: "cancelled",
            error: "Cancelado por el usuario.",
            updated_at: new Date().toISOString(),
          })
          .eq("id", job.id);
      }

      return res.status(200).json({
        success: true,
        cancelled: true,
        kaggle: kaggleDetail,
        message: "Trabajo cancelado por el usuario.",
      });
    }

    if (!job) {
      // Si la tarea aún no se sincroniza o es muy reciente, responder en cola para no romper el sondeo del frontend
      return res.status(200).json({
        success: true,
        jobId: id,
        status: "queued",
        isQueued: true,
        done: false,
        message: "Nuestros servidores actualmente están ocupados. Puedes esperar o cancelar el proceso para intentarlo más tarde.",
      });
    }

    // 1. Si ya está completado
    if (job.status === "done") {
      let allUrls: string[] = [];
      if (job.output_url) {
        if (job.output_url.startsWith("[")) {
          try {
            allUrls = JSON.parse(job.output_url);
          } catch {
            allUrls = [job.output_url];
          }
        } else {
          allUrls = [job.output_url];
        }
      }

      const primaryUrl = allUrls[0] || job.output_url;

      return res.status(200).json({
        success: true,
        jobId: job.id,
        status: "done",
        done: true,
        imageUrl: job.kind === "image" ? primaryUrl : undefined,
        imageUrls: job.kind === "image" && allUrls.length > 0 ? allUrls : undefined,
        videoUrl: job.kind === "video" ? job.output_url : undefined,
      });
    }

    // 2.1. Si el usuario lo canceló
    if (job.status === "cancelled") {
      return res.status(200).json({
        success: false,
        jobId: job.id,
        status: "cancelled",
        done: true,
        error: job.error || "Cancelado por el usuario.",
      });
    }

    // 2. Si ya falló
    if (job.status === "error") {
      return res.status(200).json({
        success: false,
        jobId: job.id,
        status: "error",
        done: true,
        error: job.error || "La generación falló.",
      });
    }

    // 2.5. Si es un trabajo del Servidor Caliente Wan 2.1 ComfyUI
    if (job.provider === "wan22_tunnel") {
      const jobAgeMs = Date.now() - new Date(job.created_at || Date.now()).getTime();

      const { data: gw } = await supabase
        .from("ai_jobs")
        .select("input_url, status")
        .eq("id", "a0000000-0000-0000-0000-000000000001")
        .maybeSingle();

      const tunnelUrl = gw?.input_url?.trim().replace(/\/+$/, "");

      // Si pasaron más de 30 minutos o el túnel está offline por más de 4 minutos, auto-fallar el zombie
      if (!tunnelUrl || gw?.status === "offline") {
        if (jobAgeMs > 4 * 60 * 1000) {
          const timeoutMsg = "Kaggle Watchdog: El servidor GPU Wan 2.2 se desconectó antes de completar la tarea.";
          await supabase
            .from("ai_jobs")
            .update({ status: "error", error: timeoutMsg, updated_at: new Date().toISOString() })
            .eq("id", job.id);

          return res.status(200).json({
            success: false,
            jobId: job.id,
            status: "error",
            done: true,
            error: timeoutMsg,
          });
        }
      }

      if (jobAgeMs > 30 * 60 * 1000) {
        const timeoutMsg = "Kaggle Watchdog: La tarea de video se excedió del tiempo límite en GPU (30 min).";
        await supabase
          .from("ai_jobs")
          .update({ status: "error", error: timeoutMsg, updated_at: new Date().toISOString() })
          .eq("id", job.id);

        return res.status(200).json({
          success: false,
          jobId: job.id,
          status: "error",
          done: true,
          error: timeoutMsg,
        });
      }

      if (!tunnelUrl || !job.kernel_ref) {
        return res.status(200).json({
          success: true,
          jobId: job.id,
          status: "running",
          done: false,
        });
      }

      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 4000);
        const histRes = await fetch(`${tunnelUrl}/history/${encodeURIComponent(job.kernel_ref)}`, {
          signal: controller.signal,
        });
        clearTimeout(timeout);

        if (histRes.ok) {
          const histData = (await histRes.json()) as any;
          const promptHist = histData[job.kernel_ref];
          if (promptHist && promptHist.outputs) {
            let foundMedia: { filename: string; subfolder?: string; type?: string } | null = null;
            for (const nodeId of Object.keys(promptHist.outputs)) {
              const nodeOut = promptHist.outputs[nodeId];
              const files = nodeOut.gifs || nodeOut.videos || nodeOut.images;
              if (Array.isArray(files) && files.length > 0) {
                foundMedia = files[0];
                break;
              }
            }

            if (foundMedia && foundMedia.filename) {
              const downloadUrl = `${tunnelUrl}/view?filename=${encodeURIComponent(foundMedia.filename)}&subfolder=${encodeURIComponent(foundMedia.subfolder || "")}&type=${encodeURIComponent(foundMedia.type || "output")}`;
              const fileRes = await fetch(downloadUrl);
              if (fileRes.ok) {
                const buf = Buffer.from(await fileRes.arrayBuffer());
                const ext = foundMedia.filename.split(".").pop() || "webp";
                const isWebp = ext.toLowerCase() === "webp";
                const isMp4 = ext.toLowerCase() === "mp4";
                const contentType = isWebp ? "image/webp" : isMp4 ? "video/mp4" : "video/webm";
                const filename = `comfy_video_${job.id}_${Date.now()}.${ext}`;
                const r2Url = await uploadBufferToR2({
                  key: `videos/${filename}`,
                  body: buf,
                  contentType,
                });

                let finalUrl = r2Url || "";
                if (!finalUrl) {
                  await supabase.storage.from("videos").upload(filename, buf, {
                    contentType,
                    upsert: true,
                  });
                  const { data: pubData } = supabase.storage.from("videos").getPublicUrl(filename);
                  finalUrl = pubData?.publicUrl || downloadUrl;
                }

                await supabase
                  .from("ai_jobs")
                  .update({
                    status: "done",
                    output_url: finalUrl,
                    updated_at: new Date().toISOString(),
                  })
                  .eq("id", job.id);

                return res.status(200).json({
                  success: true,
                  jobId: job.id,
                  status: "done",
                  done: true,
                  videoUrl: finalUrl,
                });
              }
            }
          }
        }
      } catch (comfyPollErr: any) {
        console.warn("[ComfyUI Poll Warning]:", comfyPollErr?.message || comfyPollErr);
      }

      return res.status(200).json({
        success: true,
        jobId: job.id,
        status: "running",
        done: false,
      });
    }

    // 3. Si es un trabajo de Kaggle, consultamos el estado real del cuaderno
    if (job.provider === "kaggle") {
      const userName = process.env.KAGGLE_USERNAME || "wilycol";
      const [refPart, verPart] = (job.kernel_ref || "").split("@");
      const kernelSlug = refPart ? refPart.split("/").pop()! : "clonecinema-flux-image";
      const versionNumber = verPart ? parseInt(verPart, 10) : undefined;
      const isVideo = job.kind === "video";
      const jobAgeMs = Date.now() - new Date(job.created_at).getTime();

      // Constantes del Watchdog Universal para cualquier cuaderno de Kaggle
      const QUEUE_LIMIT_MS = isVideo ? 12 * 60 * 1000 : 6 * 60 * 1000;  // 12 min video, 6 min imagen/lote
      const RUN_LIMIT_MS = isVideo ? 30 * 60 * 1000 : 10 * 60 * 1000;   // 30 min video, 10 min lote de imágenes

      try {
        const { status: kStatus, failureMessage: kFailureMessage } = await getKaggleKernelStatus({
          userName,
          kernelSlug,
          versionNumber,
        });

        if (kStatus === "COMPLETE") {
          const output = await getKaggleKernelOutput({ userName, kernelSlug, versionNumber });

          // Si versionNumber está fijado, el resultado pertenece a esta sesión exacta.
          // Si no está fijado (jobs legacy), validamos con result.json
          const resultFile = output.files?.find((f) => f.fileName === "result.json");

          if (!versionNumber && resultFile && resultFile.url) {
            try {
              const rjRes = await fetch(resultFile.url);
              if (rjRes.ok) {
                const rjData = (await rjRes.json()) as any;
                if (rjData.job_id && rjData.job_id !== job.id) {
                  if (jobAgeMs < 12 * 60 * 1000) {
                    return res.status(200).json({
                      success: true,
                      jobId: job.id,
                      status: "queued",
                      done: false,
                    });
                  } else {
                    const staleMsg = "La sesión en Kaggle no inició la nueva tarea o la cola fue rechazada.";
                    await supabase
                      .from("ai_jobs")
                      .update({
                        status: "error",
                        error: staleMsg,
                        updated_at: new Date().toISOString(),
                      })
                      .eq("id", job.id);

                    return res.status(200).json({
                      success: false,
                      jobId: job.id,
                      status: "error",
                      done: true,
                      error: staleMsg,
                    });
                  }
                }
              }
            } catch (rjErr) {
              console.warn("[jobs/[id]] Error verificando result.json:", rjErr);
            }
          }

          const isVideo = job.kind === "video";

          // Para imágenes con múltiples variaciones (e.g. casting de 4 opciones)
          if (!isVideo) {
            const varFiles = (output.files || [])
              .filter((f) => /^output_image_\d+\.png$/.test(f.fileName))
              .sort((a, b) => {
                const numA = parseInt(a.fileName.match(/\d+/)![0], 10);
                const numB = parseInt(b.fileName.match(/\d+/)![0], 10);
                return numA - numB;
              });

            if (varFiles.length > 0) {
              const nowStamp = Date.now();
              const uploadedResults = await Promise.all(
                varFiles.map(async (vf, i) => {
                  try {
                    const vRes = await fetch(vf.url);
                    if (vRes.ok) {
                      const vBuf = Buffer.from(await vRes.arrayBuffer());
                      const vName = `kaggle_${job.id}_var_${i}_${nowStamp}.png`;
                      const r2VarUrl = await uploadBufferToR2({
                        key: `keyframes/${vName}`,
                        body: vBuf,
                        contentType: "image/png",
                      });
                      if (r2VarUrl) return r2VarUrl;
                      const { error: vUpErr } = await supabase.storage
                        .from("keyframes")
                        .upload(vName, vBuf, { contentType: "image/png", upsert: true });
                      if (!vUpErr) {
                        const { data: vPub } = supabase.storage.from("keyframes").getPublicUrl(vName);
                        if (vPub?.publicUrl) return vPub.publicUrl;
                      }
                    }
                  } catch (e) {
                    console.warn(`[jobs/[id]] Error subiendo imagen #${i}:`, e);
                  }
                  return vf.url;
                })
              );

              const finalUrls = uploadedResults.filter(Boolean);
              await supabase
                .from("ai_jobs")
                .update({
                  status: "done",
                  output_url: JSON.stringify(finalUrls),
                  updated_at: new Date().toISOString(),
                })
                .eq("id", job.id);

              return res.status(200).json({
                success: true,
                jobId: job.id,
                status: "done",
                done: true,
                imageUrl: finalUrls[0],
                imageUrls: finalUrls,
              });
            }
          }

          const mediaFile = isVideo
            ? output.files?.find((f) => f.fileName === "output_video.mp4") ||
              output.files?.find((f) => f.fileName.endsWith(".mp4") || f.fileName.endsWith(".webm"))
            : output.files?.find((f) => f.fileName === "output_image.png") ||
              output.files?.find((f) => f.fileName.endsWith(".png") || f.fileName.endsWith(".jpg") || f.fileName.endsWith(".jpeg"));

          if (mediaFile && mediaFile.url) {
            // Descargar de Kaggle y subir permanentemente a Supabase Storage
            const mediaRes = await fetch(mediaFile.url);
            if (!mediaRes.ok) {
              throw new Error(`Error descargando resultado de Kaggle: ${mediaRes.status}`);
            }

            const buf = Buffer.from(await mediaRes.arrayBuffer());
            const bucketName = isVideo ? "videos" : "keyframes";
            const ext = isVideo ? "mp4" : "png";
            const contentType = isVideo ? "video/mp4" : "image/png";
            const filename = `kaggle_${isVideo ? "video_" : ""}${job.id}_${Date.now()}.${ext}`;

            const r2MediaUrl = await uploadBufferToR2({
              key: `${bucketName}/${filename}`,
              body: buf,
              contentType,
            });

            let finalUrl = r2MediaUrl || "";
            if (!finalUrl) {
              const { error: upErr } = await supabase.storage
                .from(bucketName)
                .upload(filename, buf, {
                  contentType,
                  upsert: true,
                });

              if (upErr) {
                console.error("[Storage Upload Error]:", upErr);
              }

              const { data: pubData } = supabase.storage
                .from(bucketName)
                .getPublicUrl(filename);

              finalUrl = pubData?.publicUrl || mediaFile.url;
            }

            // Actualizar estado del job en base de datos
            await supabase
              .from("ai_jobs")
              .update({
                status: "done",
                output_url: finalUrl,
                updated_at: new Date().toISOString(),
              })
              .eq("id", job.id);

            return res.status(200).json({
              success: true,
              jobId: job.id,
              status: "done",
              done: true,
              imageUrl: !isVideo ? finalUrl : undefined,
              videoUrl: isVideo ? finalUrl : undefined,
            });
          }

          // Si kStatus es COMPLETE pero no se encontró ningún archivo multimedia de salida:
          const failMsg = output.log
            ? `Kaggle terminó sin generar archivo multimedia: ${output.log.slice(-250).replace(/\n/g, " ")}`
            : "Kaggle completó la sesión pero no se generó el archivo de imagen de salida.";
          await supabase
            .from("ai_jobs")
            .update({
              status: "error",
              error: failMsg,
              updated_at: new Date().toISOString(),
            })
            .eq("id", job.id);

          return res.status(200).json({
            success: false,
            jobId: job.id,
            status: "error",
            done: true,
            error: failMsg,
          });
        }

        // Cancelación instantánea: CANCEL_REQUESTED, CANCELLED, CANCELLING,
        // ERROR o FAILED son terminales. No esperamos al watchdog de 10 min.
        if (isTerminalKaggleStatus(kStatus)) {
          const cancelled = isCancelKaggleStatus(kStatus);
          const baseMessage = cancelled
            ? "Sesión cancelada en Kaggle."
            : `El cuaderno de Kaggle finalizó con estado: ${kStatus}`;
          const errDetail = kFailureMessage
            ? `${baseMessage} (${kFailureMessage.slice(0, 220)})`
            : baseMessage;
          await supabase
            .from("ai_jobs")
            .update({
              status: "error",
              error: errDetail,
              updated_at: new Date().toISOString(),
            })
            .eq("id", job.id);

          return res.status(200).json({
            success: false,
            jobId: job.id,
            status: "error",
            done: true,
            error: errDetail,
          });
        }

        if (kStatus === "QUEUED") {
          if (jobAgeMs > QUEUE_LIMIT_MS) {
            const queueTimeoutMsg = isVideo
              ? `Kaggle Watchdog: Tiempo máximo de cola excedido (${Math.round(QUEUE_LIMIT_MS / 60000)} min sin GPU). Kaggle olvidó o congeló la sesión de video.`
              : `Kaggle Watchdog: Tiempo máximo de cola excedido (${Math.round(QUEUE_LIMIT_MS / 60000)} min sin GPU). Kaggle congeló la sesión de imagen.`;

            await supabase
              .from("ai_jobs")
              .update({
                status: "error",
                error: queueTimeoutMsg,
                updated_at: new Date().toISOString(),
              })
              .eq("id", job.id);

            return res.status(200).json({
              success: false,
              jobId: job.id,
              status: "error",
              done: true,
              error: queueTimeoutMsg,
            });
          }

          return res.status(200).json({
            success: true,
            jobId: job.id,
            status: "queued",
            isQueued: true,
            done: false,
            message: `En cola de espera en Kaggle (${Math.round(jobAgeMs / 1000)}s transcurridos). El Watchdog supervisa la GPU.`,
          });
        }

        // Watchdog en ejecución para cualquier cuaderno:
        if (jobAgeMs > RUN_LIMIT_MS) {
          const runTimeoutMsg = isVideo
            ? `Kaggle Watchdog: Tiempo de GPU excedido (${Math.round(RUN_LIMIT_MS / 60000)} min). La sesión de renderizado se congeló en Kaggle.`
            : `Kaggle Watchdog: Tiempo de GPU excedido (${Math.round(RUN_LIMIT_MS / 60000)} min). La generación de imagen se congeló.`;

          await supabase
            .from("ai_jobs")
            .update({
              status: "error",
              error: runTimeoutMsg,
              updated_at: new Date().toISOString(),
            })
            .eq("id", job.id);

          return res.status(200).json({
            success: false,
            jobId: job.id,
            status: "error",
            done: true,
            error: runTimeoutMsg,
          });
        }

        return res.status(200).json({
          success: true,
          jobId: job.id,
          status: "running",
          isQueued: false,
          done: false,
        });
      } catch (kErr: any) {
        console.warn("[Kaggle check error]:", kErr?.message || kErr);

        if (jobAgeMs > QUEUE_LIMIT_MS) {
          const unreachableMsg = `Kaggle Watchdog: Sesión inalcanzable tras ${Math.round(jobAgeMs / 60000)} min en Kaggle (${kErr?.message || "Sin respuesta"}).`;
          await supabase
            .from("ai_jobs")
            .update({
              status: "error",
              error: unreachableMsg,
              updated_at: new Date().toISOString(),
            })
            .eq("id", job.id);

          return res.status(200).json({
            success: false,
            jobId: job.id,
            status: "error",
            done: true,
            error: unreachableMsg,
          });
        }

        return res.status(200).json({
          success: true,
          jobId: job.id,
          status: "running",
          isQueued: false,
          done: false,
        });
      }
    }

    return res.status(200).json({
      success: true,
      jobId: job.id,
      status: job.status || "running",
      done: false,
    });
  } catch (globalErr: any) {
    console.error("[jobs/[id] Fatal Handler Error]:", globalErr);
    return res.status(500).json({
      success: false,
      error: globalErr?.message || "Error consultando el estado del trabajo.",
      details: String(globalErr),
    });
  }
}
