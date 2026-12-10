import React, { useEffect, useState, useRef } from "react";
import { CircleAlert, Clapperboard, Download, Play, RotateCw, Sparkles, ListFilter, Check, X, ChevronDown, StopCircle, Wand2, Clock, Copy } from "lucide-react";
import type { Project, ProjectUpdater, Shot } from "../../types";
import { isPaymentRequired, startVideo, videoStatus, waitForJobFull, cancelVideoJob } from "../../lib/api";
import { extractLastFrameFromVideo } from "../../lib/videoUtils";
import { buildBatchPayload } from "../../lib/frameChainer";
import { getAdStage1Status } from "../../modes/ad/stage1";
import { getMode } from "../../modes/registry";
import { useSession } from "../../context/SessionContext";
import { FORMAT_CLASS, Section, Spinner } from "../ui";

export function RenderTab({
  project,
  patch,
}: {
  project: Project;
  patch: ProjectUpdater;
}) {
  const [error, setError] = useState<string | null>(null);
  const { openPaywall, refreshAccount, costs } = useSession();

  // Estados para selección y renderizado por lote de video
  const [selectedForBatch, setSelectedForBatch] = useState<string[]>([]);
  const [showBatchModal, setShowBatchModal] = useState(false);
  const [copiedPayload, setCopiedPayload] = useState(false);
  const [bulkRendering, setBulkRendering] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<{
    current: number;
    total: number;
    shotNumber: number;
    title: string;
    statusText: string;
  } | null>(null);
  const abortBulkRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Estados de Telemetría Watchdog 2.0 y Gateway GPU
  const [gatewayStatus, setGatewayStatus] = useState<{
    online: boolean;
    status: string;
    isWarning: boolean;
    warningSeconds: number;
    note: string;
  }>({
    online: false,
    status: "offline",
    isWarning: false,
    warningSeconds: 0,
    note: "",
  });
  const [showWarningModal, setShowWarningModal] = useState(false);

  // Sondeo de presencia y estado del Watchdog 2.0
  useEffect(() => {
    let active = true;
    const checkGateway = async () => {
      try {
        const res = await fetch("/api/wan/register");
        if (res.ok && active) {
          const data = await res.json();
          setGatewayStatus({
            online: !!data.online,
            status: data.status || "offline",
            isWarning: !!data.isWarning,
            warningSeconds: data.warningSeconds || 0,
            note: data.note || "",
          });
          if (data.isWarning) {
            setShowWarningModal(true);
          } else {
            setShowWarningModal(false);
          }
        }
      } catch {}
    };

    void checkGateway();
    const interval = setInterval(checkGateway, 10000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, []);

  const handleKeepalive = async () => {
    try {
      await fetch("/api/wan/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "keepalive" }),
      });
      setShowWarningModal(false);
      setGatewayStatus((prev) => ({ ...prev, isWarning: false, status: "running" }));
    } catch {}
  };

  const handleManualShutdown = async () => {
    try {
      await fetch("/api/wan/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "shutdown" }),
      });
      setShowWarningModal(false);
      setGatewayStatus((prev) => ({ ...prev, online: false, status: "offline", isWarning: false }));
    } catch {}
  };

  const updateShot = (id: string, partial: Partial<Shot>) =>
    patch((prev) => ({
      shots: (prev.shots || []).map((s) => (s.id === id ? { ...s, ...partial } : s)),
    }));

  const toggleShotSelection = (shotId: string) => {
    setSelectedForBatch((prev) =>
      prev.includes(shotId) ? prev.filter((id) => id !== shotId) : [...prev, shotId]
    );
  };

  const selectAllShots = () => {
    setSelectedForBatch((project.shots || []).map((s) => s.id));
  };

  const selectEmptyShots = () => {
    setSelectedForBatch((project.shots || []).filter((s) => !s.videoUrl).map((s) => s.id));
  };

  const clearSelection = () => {
    setSelectedForBatch([]);
  };

  // Sondeo periódico para planos que se están renderizando en segundo plano
  useEffect(() => {
    if (bulkRendering) return; // Si el renderizado por lote está activo, él mismo gestiona el sondeo

    const pending = (project.shots || []).filter((s) => s.status === "rendering" && s.operationName);
    if (pending.length === 0) return;

    const timer = setInterval(async () => {
      for (const shot of pending) {
        try {
          const res = await videoStatus(shot.operationName!);
          if (res.done && res.videoUrl) {
            updateShot(shot.id, {
              status: "ready",
              videoUrl: res.videoUrl,
              error: undefined,
              isQueued: false,
            });
            void refreshAccount();
          } else if (res.status === "queued" || res.isQueued) {
            updateShot(shot.id, {
              status: "rendering",
              isQueued: true,
              error: undefined,
            });
          } else if (res.status === "running") {
            updateShot(shot.id, {
              status: "rendering",
              isQueued: false,
              error: undefined,
            });
          } else if (res.error) {
            updateShot(shot.id, { status: "error", error: res.error, isQueued: false });
          }
        } catch (err: any) {
          // Resiliencia: un microcorte puntual o fallo de conexión transitorio no destruye el estado del plano
          console.warn(`[RenderTab Sondeo]: aviso transitorio consultando plano ${shot.number}:`, err?.message);
        }
      }
    }, 7000);

    return () => clearInterval(timer);
  }, [project.shots, bulkRendering]);

  // Auto-sincronización en tiempo real con Supabase para mostrar videos recién completados por Kaggle
  useEffect(() => {
    if (bulkRendering) return;
    const hasUnfinished = (project.shots || []).some((s) => !s.videoUrl);
    if (!hasUnfinished) return;

    const syncTimer = setInterval(async () => {
      try {
        const res = await fetch("/api/projects/sync");
        if (res.ok) {
          const data = await res.json();
          const currentP = (data.projects || []).find((p: Project) => p.id === project.id);
          if (currentP && Array.isArray(currentP.shots)) {
            patch((prev) => {
              let updated = false;
              const mergedShots = (prev.shots || []).map((localShot) => {
                const remoteShot = currentP.shots.find((rs: Shot) => rs.id === localShot.id);
                if (remoteShot && remoteShot.videoUrl && remoteShot.videoUrl !== localShot.videoUrl) {
                  updated = true;
                  return {
                    ...localShot,
                    videoUrl: remoteShot.videoUrl,
                    status: "ready" as const,
                    duration: remoteShot.duration || 4.06,
                    seconds: remoteShot.seconds || localShot.seconds || 4,
                    error: undefined,
                    isQueued: false,
                    operationName: undefined,
                  };
                }
                return localShot;
              });
              return updated ? { shots: mergedShots } : prev;
            });
          }
        }
      } catch {}
    }, 8000);

    return () => clearInterval(syncTimer);
  }, [project.id, project.shots, patch, bulkRendering]);

  // Orquestador Secuencial con Frame-Chaining Continuo (Micro-Storyboards)
  async function renderShotSequential(
    shot: Shot,
    signal?: AbortSignal,
    onProgress?: (text: string) => void
  ): Promise<{ videoUrl: string; segments: string[] }> {
    const targetSeconds = shot.seconds || 4;
    // Fórmula inequívoca Wan: cada clip aporta ~2.1s (33 frames a 16fps)
    // 8s -> 4 tramos, 10s -> 5 tramos, 6s -> 3 tramos, 4s -> 2 tramos, 2s -> 1 tramo
    const totalSegments = Math.max(1, Math.min(8, Math.ceil((targetSeconds - 0.2) / 2.1)));
    const segments: string[] = [];
    let currentInputImage = shot.imageUrl;

    for (let segIdx = 0; segIdx < totalSegments; segIdx++) {
      if (signal?.aborted) throw new Error("Generación cancelada por el usuario.");

      const segNum = segIdx + 1;
      const isContinuation = segIdx > 0;
      const segmentPrompt = isContinuation
        ? `${shot.videoPrompt}, continuous seamless camera motion, smooth cinematic continuation, phase ${segNum}`
        : shot.videoPrompt;

      const progressLabel =
        totalSegments > 1
          ? `Tramo ${segNum}/${totalSegments} (${((segNum - 1) * 2.1).toFixed(1)}s - ${(segNum * 2.1).toFixed(1)}s)`
          : "Clip (2.1s)";

      let statusRes: any = null;
      let attempt = 0;
      const maxAttempts = 2; // Intento inicial + 1 auto-reintento del Watchdog si Kaggle duerme la cola

      while (attempt < maxAttempts) {
        attempt++;
        if (signal?.aborted) throw new Error("Generación cancelada por el usuario.");

        if (onProgress) {
          onProgress(
            attempt > 1
              ? `${progressLabel}: Cola de GPU atascada. Watchdog relanzando tramo limpiamente (intento ${attempt})...`
              : `${progressLabel}: Enviando a Wan 2.2 en Kaggle...`
          );
        }

        const res = await startVideo(segmentPrompt, project.format, currentInputImage, 2);
        const tracked = res.jobId || res.operationName;
        if (!tracked) throw new Error(res.error || "No se pudo iniciar el render del tramo.");

        updateShot(shot.id, { operationName: tracked, status: "rendering" });

        if (onProgress) {
          onProgress(`${progressLabel}: GPU activa procesando tramo...`);
        }

        try {
          statusRes = await waitForJobFull(
            tracked,
            "video",
            signal,
            (statusText) => {
              if (onProgress) {
                onProgress(`${progressLabel}: ${statusText}`);
              }
            }
          );

          if (statusRes.done && statusRes.videoUrl) {
            break;
          } else if (statusRes.error) {
            throw new Error(statusRes.error);
          }
        } catch (jobErr: any) {
          const isQueueTimeout =
            /tiempo m[áa]ximo de cola|cola congelada|kaggle est[áa] saturado|watchdog|sesi[óo]n inalcanzable/i.test(
              jobErr?.message || ""
            );
          if (isQueueTimeout && attempt < maxAttempts && !signal?.aborted) {
            console.warn(`[Video Watchdog] Reintento automático de tramo ${segNum} tras estancamiento en Kaggle:`, jobErr.message);
            try {
              await cancelVideoJob(tracked);
            } catch {}
            continue;
          }
          throw jobErr;
        }
      }

      if (statusRes.done && statusRes.videoUrl) {
        segments.push(statusRes.videoUrl);

        // Si faltan tramos por generar, extraemos el último fotograma exacto del video recién terminado
        if (segNum < totalSegments) {
          if (onProgress) {
            onProgress(`${progressLabel} listo. Extrayendo último frame para continuidad...`);
          }
          try {
            currentInputImage = await extractLastFrameFromVideo(statusRes.videoUrl);
          } catch (extractErr) {
            console.warn("Fallo al extraer último frame en browser, usando keyframe base:", extractErr);
          }
        }
      } else if (statusRes.error) {
        throw new Error(statusRes.error);
      }
    }

    if (segments.length === 0) {
      throw new Error("No se generó ningún segmento de video.");
    }

    return {
      videoUrl: segments[0],
      segments,
    };
  }

  // Renderizado individual de un plano con encadenamiento
  async function render(shot: Shot) {
    // Regla de Oro (Etapa 1 — Modo Anuncio): ninguna foto cruda sube a WAN sin componerse en el Set
    const stage1 = getAdStage1Status(shot, project);
    if (!stage1.readyForWan) {
      setError(
        `🛡️ Regla de Oro (Etapa 1): ${stage1.reason} Ve a Storyboard y pulsa "Componer en Set" (o sube una imagen personalizada del plano) antes de renderizar en WAN 2.1.`
      );
      return;
    }

    setError(null);
    updateShot(shot.id, { status: "rendering", error: undefined });
    try {
      const res = await renderShotSequential(shot);
      updateShot(shot.id, {
        status: "ready",
        videoUrl: res.videoUrl,
        videoSegments: res.segments,
        error: undefined,
      });
      void refreshAccount();
    } catch (err: any) {
      if (isPaymentRequired(err)) openPaywall(err.message);
      else setError(err?.message || "No se pudo iniciar el render.");
      updateShot(shot.id, { status: "error", error: err?.message });
    }
  }

  const handleCopyPayloadJson = () => {
    const targetShots = (project.shots || []).filter((s) => selectedForBatch.includes(s.id));
    if (targetShots.length === 0) return;
    const payload = buildBatchPayload({
      projectId: project.id,
      shots: targetShots,
      aspectRatio: project.format || "safe_9:16",
      fps: 16,
      steps: 20,
    });
    navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
    setCopiedPayload(true);
    setTimeout(() => setCopiedPayload(false), 3000);
  };

  // Renderizado por lotes dinámico: Si el túnel local no está online, despacha el lote completo a Kaggle GPU
  async function renderBatch(targetIds?: string[]) {
    const ids = targetIds || (selectedForBatch.length > 0 ? selectedForBatch : (project.shots || []).map((s) => s.id));
    const targetShots = (project.shots || [])
      .filter((s) => ids.includes(s.id))
      .sort((a, b) => a.number - b.number);

    if (targetShots.length === 0) return;

    // Regla de Oro (Etapa 1 — Modo Anuncio): verificar que todos los planos seleccionados pasaron Etapa 1
    const uncomposedShots = targetShots.filter((s) => !getAdStage1Status(s, project).readyForWan);
    if (uncomposedShots.length > 0) {
      const list = uncomposedShots.map((s) => `P${s.number}`).join(", ");
      setError(
        `🛡️ Regla de Oro (Etapa 1 — Anuncio): Los planos ${list} aún tienen fotos crudas sin componer en tu Set. Ve primero a la pestaña Storyboard y ejecuta "Componer en Set" (o sube una imagen personalizada) antes de lanzar el lote a WAN 2.1.`
      );
      return;
    }

    setBulkRendering(true);
    abortBulkRef.current = false;
    abortControllerRef.current = new AbortController();
    setError(null);

    // Si el servidor ComfyUI en caliente no está conectado, despachamos el lote dinámico directamente a Kaggle GPU (Wan 2.1)
    if (!gatewayStatus.online) {
      setBulkProgress({
        current: 0,
        total: targetShots.length,
        shotNumber: 0,
        title: "Despacho a Kaggle GPU (Wan 2.1)",
        statusText: `🚀 Empujando lote dinámico de ${targetShots.length} planos seleccionados a la GPU de Kaggle...`,
      });

      try {
        const res = await fetch("/api/generate/batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId: project.id,
            shotIds: ids,
            aspectRatio: project.format || "safe_9:16",
            steps: 20,
          }),
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData?.error || "Error al despachar el lote a Kaggle.");
        }

        const data = await res.json();
        patch((prev) => ({
          shots: (prev.shots || []).map((s) =>
            ids.includes(s.id)
              ? { ...s, status: "rendering" as const, isQueued: true, operationName: data.jobId }
              : s
          ),
        }));

        setBulkProgress({
          current: targetShots.length,
          total: targetShots.length,
          shotNumber: 0,
          title: "¡Lote en Proceso en Kaggle GPU!",
          statusText: `🎉 Los ${targetShots.length} planos están procesándose en la nube. Se actualizarán automáticamente aquí a medida que finalicen.`,
        });

        setTimeout(() => {
          setBulkRendering(false);
          setBulkProgress(null);
        }, 5000);
        return;
      } catch (kErr: any) {
        console.error("[Kaggle Batch Dispatch error]:", kErr);
        setError(kErr?.message || "Error al despachar lote a Kaggle.");
        setBulkRendering(false);
        setBulkProgress(null);
        return;
      }
    }

    let count = 0;
    for (const shot of targetShots) {
      if (abortBulkRef.current) break;

      count++;
      setBulkProgress({
        current: count,
        total: targetShots.length,
        shotNumber: shot.number,
        title: shot.title,
        statusText: "Iniciando encadenamiento de video...",
      });

      updateShot(shot.id, { status: "rendering", error: undefined });

      try {
        const res = await renderShotSequential(
          shot,
          abortControllerRef.current?.signal,
          (statusText) => {
            setBulkProgress((prev) => (prev ? { ...prev, statusText } : null));
          }
        );

        updateShot(shot.id, {
          status: "ready",
          videoUrl: res.videoUrl,
          videoSegments: res.segments,
          error: undefined,
        });
        void refreshAccount();
      } catch (err: any) {
        if (isPaymentRequired(err)) {
          openPaywall(err.message);
          break;
        }
        if (err?.message?.includes("cancelad")) {
          break;
        }
        console.error(`Error en render de Plano ${shot.number}:`, err);
        updateShot(shot.id, { status: "error", error: err?.message || "Fallo en render de video" });
      }
    }

    setBulkRendering(false);
    setBulkProgress(null);
  }

  function handleCancelBulk() {
    abortBulkRef.current = true;
    abortControllerRef.current?.abort();
    setBulkRendering(false);
    setBulkProgress(null);
  }

  // Detener todo y purgar procesos colgados / zombies
  const [cleaningZombies, setCleaningZombies] = useState(false);

  const handleStopAllAndCleanZombies = async () => {
    setCleaningZombies(true);
    // 1. Cancelar cualquier lote o sondeo activo en el cliente
    abortBulkRef.current = true;
    abortControllerRef.current?.abort();
    setBulkRendering(false);
    setBulkProgress(null);
    setError(null);

    // 2. Resetear todos los planos a estado limpio
    patch((prev) => ({
      shots: (prev.shots || []).map((s) => {
        if (s.videoUrl) {
          return { ...s, status: "ready" as const, error: undefined, operationName: undefined };
        }
        return { ...s, status: undefined, error: undefined, operationName: undefined };
      }),
    }));

    // 3. Notificar al backend para actualizar ai_jobs zombies en Supabase y ComfyUI
    try {
      await fetch("/api/wan/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reset_zombies" }),
      });
    } catch (e) {
      console.warn("Fallo al purgar zombies en backend:", e);
    } finally {
      setCleaningZombies(false);
    }
  };

  const resetSingleShot = (shotId: string) => {
    updateShot(shotId, { status: undefined, error: undefined, operationName: undefined, isQueued: false });
  };

  const handleCancelShot = async (shotId: string, operationName?: string) => {
    try {
      if (operationName) {
        await cancelVideoJob(operationName).catch(() => {});
      }
    } catch {}
    updateShot(shotId, {
      status: undefined,
      error: undefined,
      operationName: undefined,
      isQueued: false,
    });
  };

  const ready = (project.shots || []).filter((s) => s.videoUrl).length;
  const totalShots = (project.shots || []).length;
  const shotsWithoutVideo = (project.shots || []).filter((s) => !s.videoUrl).length;
  const renderingShotsCount = (project.shots || []).filter((s) => s.status === "rendering").length;
  const errorShotsCount = (project.shots || []).filter((s) => s.status === "error" && !s.videoUrl).length;
  const hasZombiesOrActive = renderingShotsCount > 0 || bulkRendering || errorShotsCount > 0;

  return (
    <div className="space-y-5">
      {/* Barra de control superior con chips y herramientas de lote */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="chip chip-active">{project.format}</span>
          <span className="chip">{totalShots} planos</span>
          <span className="chip">{ready} renderizados</span>
          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-zinc-900 border border-zinc-800 text-[11px]">
            <span
              className={`w-2 h-2 rounded-full ${
                gatewayStatus.online
                  ? "bg-emerald-400 animate-pulse shadow-sm shadow-emerald-500/50"
                  : gatewayStatus.status === "booting"
                  ? "bg-blue-400 animate-ping"
                  : gatewayStatus.status === "warning"
                  ? "bg-amber-400 animate-bounce"
                  : "bg-zinc-500"
              }`}
            />
            <span className="text-zinc-400 font-medium">
              {gatewayStatus.online
                ? "GPU Wan 2.2 Lista (Warm)"
                : gatewayStatus.status === "booting"
                ? "Arrancando GPU..."
                : gatewayStatus.status === "warning"
                ? `Apagado en ${gatewayStatus.warningSeconds}s`
                : "GPU en Reposo"}
            </span>
          </div>
        </div>

        {/* Controles de Lote de Video */}
        <div className="flex flex-wrap items-center gap-2">
          {/* Botón Kill-Switch / Limpiar procesos colgados y zombies */}
          {(hasZombiesOrActive || cleaningZombies) && (
            <button
              type="button"
              className="btn btn-ghost text-[11.5px] border border-red-500/40 bg-red-500/10 text-red-300 hover:bg-red-500/25 hover:text-white flex items-center gap-1.5 transition font-semibold cursor-pointer shadow-xs"
              onClick={handleStopAllAndCleanZombies}
              disabled={cleaningZombies}
              title="Detiene de golpe todos los renders activos, limpia procesos colgados (zombies) y resetea los estados a reposo"
            >
              {cleaningZombies ? <Spinner size={12} /> : <StopCircle size={13} className="text-red-400" />}
              <span>{bulkRendering ? "Detener todo" : `Limpiar zombies (${renderingShotsCount + errorShotsCount})`}</span>
            </button>
          )}

          <button
            type="button"
            className={`btn btn-ghost text-[11.5px] border flex items-center gap-1.5 transition ${
              selectedForBatch.length > 0
                ? "border-signal/50 bg-signal/15 text-signal hover:bg-signal/25 font-semibold shadow-xs"
                : "border-zinc-800 hover:border-zinc-700 text-zinc-300 hover:text-white"
            }`}
            onClick={() => setShowBatchModal(true)}
            title="Selecciona planos específicos para renderizar en lote"
          >
            <ListFilter size={13} className={selectedForBatch.length > 0 ? "text-signal" : "text-zinc-400"} />
            <span>
              {selectedForBatch.length > 0 ? `Lote (${selectedForBatch.length} seleccionados)` : "Seleccionar lote"}
            </span>
            <ChevronDown size={11} className={selectedForBatch.length > 0 ? "text-signal" : "text-zinc-500"} />
          </button>

          {selectedForBatch.length > 0 ? (
            <>
              <button
                type="button"
                className="btn btn-primary text-[11.5px] border border-signal/50 bg-signal/25 text-signal hover:bg-signal hover:text-black font-bold flex items-center gap-1.5 shadow-md cursor-pointer transition-all"
                onClick={() => renderBatch(selectedForBatch)}
                disabled={bulkRendering}
                title={`Renderizar únicamente los ${selectedForBatch.length} planos seleccionados en orden`}
              >
                {bulkRendering ? <Spinner size={13} /> : <Sparkles size={13} />}
                <span>🎬 Renderizar selección ({selectedForBatch.length})</span>
              </button>
              <button
                type="button"
                className="btn btn-ghost text-[11px] text-zinc-500 hover:text-red-400 px-2 py-1 border border-zinc-800/80 hover:border-red-500/30 rounded-lg transition"
                onClick={clearSelection}
                title="Deseleccionar todos los planos"
              >
                <X size={12} /> Desmarcar
              </button>
            </>
          ) : shotsWithoutVideo > 0 && ready > 0 ? (
            <button
              type="button"
              className="btn btn-primary text-[11.5px] border border-signal/40 bg-signal/15 text-signal hover:bg-signal hover:text-black font-semibold flex items-center gap-1.5 cursor-pointer shadow-md"
              onClick={() => renderBatch((project.shots || []).filter((s) => !s.videoUrl).map((s) => s.id))}
              disabled={bulkRendering}
              title={`Renderizar los ${shotsWithoutVideo} planos pendientes`}
            >
              {bulkRendering ? <Spinner size={13} /> : <Wand2 size={13} />}
              <span>Renderizar pendientes ({shotsWithoutVideo})</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-ghost text-[11.5px] border border-zinc-800 hover:border-zinc-700 text-zinc-300 hover:text-white flex items-center gap-1.5 transition"
              onClick={() => renderBatch()}
              disabled={bulkRendering || totalShots === 0}
              title="Renderizar todos los planos en lote"
            >
              <Sparkles size={13} className="text-signal" />
              <span>Renderizar lote ({totalShots})</span>
            </button>
          )}
        </div>
      </div>

      {/* Banner de Progreso Activo de Renderizado por Lote */}
      {bulkRendering && bulkProgress && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-signal/50 bg-gradient-to-r from-signal/15 via-zinc-900 to-zinc-950 p-4 shadow-xl shadow-signal/10 animate-in fade-in">
          <div className="flex items-center gap-3.5">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-signal/40 bg-signal/20 text-signal shadow-inner">
              <Spinner size={18} />
            </div>
            <div>
              <div className="text-[13px] font-bold text-white flex items-center gap-2">
                <span>Renderizando Video por Lote ({bulkProgress.current} de {bulkProgress.total})</span>
                <span className="rounded bg-signal/20 text-signal px-2 py-0.5 text-[11px] font-mono border border-signal/40">
                  Plano {bulkProgress.shotNumber}
                </span>
              </div>
              <div className="text-[11.5px] text-zinc-300 font-medium truncate max-w-lg mt-0.5">
                "{bulkProgress.title}" · <span className="text-signal/90 font-mono text-[11px]">{bulkProgress.statusText}</span>
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={handleCancelBulk}
            className="flex items-center gap-1.5 rounded-xl border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-[11.5px] font-bold text-red-300 hover:bg-red-500/25 transition cursor-pointer"
          >
            <StopCircle size={14} /> Detener lote
          </button>
        </div>
      )}

      {getMode(project.mode).capabilities.stage1Gate && (() => {
        const pendingStage1 = (project.shots || []).filter((s) => !getAdStage1Status(s, project).readyForWan);
        if (pendingStage1.length === 0) return null;
        return (
          <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-[11.5px] text-amber-200">
            <CircleAlert size={14} className="mt-0.5 shrink-0 text-amber-400" />
            <div>
              <span className="font-bold text-amber-300">Regla de Oro activa (Etapa 1 · Anuncio): </span>
              <span>
                {pendingStage1.length === 1
                  ? `El plano P${pendingStage1[0].number} aún tiene la foto cruda sin componer en tu Set.`
                  : `Los planos ${pendingStage1.map((s) => `P${s.number}`).join(", ")} aún tienen la foto cruda sin componer en tu Set.`}
                {" "}Compón primero la escena en la pestaña <strong>Storyboard</strong> (botón <em>Componer en Set</em>) o sube una imagen personalizada antes de enviar a WAN 2.1.
              </span>
            </div>
          </div>
        );
      })()}

      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-red-500/25 bg-red-500/5 px-3 py-2.5 text-[11.5px] text-red-300">
          <CircleAlert size={13} className="mt-0.5 shrink-0" /> {error}
        </div>
      )}

      {(project.shots || []).length === 0 && (
        <div className="panel px-5 py-10 text-center text-[12px] text-zinc-500">
          Sin planos que renderizar.
        </div>
      )}

      {/* Cuadrícula de Planos de Video */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {(project.shots || []).map((shot) => {
          const rendering = shot.status === "rendering";
          const isChecked = selectedForBatch.includes(shot.id);

          return (
            <div
              key={shot.id}
              className={`panel overflow-hidden transition-all duration-200 ${
                isChecked ? "ring-2 ring-signal/50 border-signal/50" : ""
              }`}
            >
              <div
                className={`relative ${FORMAT_CLASS[project.format] || "aspect-video"} max-h-[280px] w-full bg-black`}
              >
                {shot.videoUrl ? (
                  shot.videoUrl.toLowerCase().includes(".webp") ? (
                    <img
                      src={shot.videoUrl}
                      alt={shot.title}
                      className="h-full w-full object-contain"
                    />
                  ) : (
                    <video
                      src={shot.videoUrl}
                      controls
                      playsInline
                      className="h-full w-full object-contain"
                      poster={shot.imageUrl}
                    />
                  )
                ) : shot.imageUrl ? (
                  <img
                    src={shot.imageUrl}
                    alt={shot.title}
                    className="h-full w-full object-cover opacity-60"
                  />
                ) : (
                  <div className="flex h-full items-center justify-center bg-gradient-to-br from-zinc-900 to-black text-zinc-800">
                    <Clapperboard size={26} />
                  </div>
                )}

                {rendering && !shot.videoUrl && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/75 text-[11px] text-zinc-300 backdrop-blur-xs p-3 text-center z-10">
                    <Spinner size={18} />
                    <span className="font-medium text-white">Renderizando clip Wan 2.1…</span>
                    <span className="text-[10px] text-zinc-400">
                      puede tardar varios minutos
                    </span>
                    {!bulkRendering && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          resetSingleShot(shot.id);
                        }}
                        className="mt-1 flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900/90 px-2 py-0.5 text-[10px] text-zinc-300 hover:border-red-500/40 hover:text-red-300 transition cursor-pointer"
                        title="Cancelar o desbloquear este plano"
                      >
                        <X size={10} /> Cancelar / Resetear
                      </button>
                    )}
                  </div>
                )}

                {/* Badges superiores con checkbox de selección por lote */}
                <div className="absolute left-2 top-2 flex items-center gap-1.5 z-10">
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleShotSelection(shot.id);
                    }}
                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border transition cursor-pointer select-none ${
                      isChecked
                        ? "bg-signal text-black border-signal shadow-sm"
                        : "border-white/50 bg-black/70 text-transparent hover:border-white"
                    }`}
                    title="Marcar / desmarcar para lote"
                  >
                    <Check size={12} className="stroke-[3]" />
                  </div>
                  <span className="rounded bg-black/75 px-2 py-0.5 text-[10.5px] font-bold text-zinc-100 border border-white/10">
                    P{shot.number}
                  </span>
                  <span className="rounded bg-black/75 px-1.5 py-0.5 text-[10px] text-zinc-400 font-mono border border-white/10">
                    {shot.seconds}s
                  </span>
                </div>
              </div>

              <div className="p-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-[12.5px] font-semibold text-zinc-100">
                      {shot.title}
                    </div>
                    <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-zinc-500">
                      {shot.videoPrompt}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {shot.videoUrl && (
                      <a
                        href={shot.videoUrl}
                        download={`shot-${shot.number}.mp4`}
                        className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                        title="Descargar clip"
                      >
                        <Download size={13} />
                      </a>
                    )}
                    <button
                      className="btn btn-ghost !px-2.5 !py-1.5 !text-[11px]"
                      onClick={() => render(shot)}
                      disabled={rendering || bulkRendering}
                      title={shot.videoUrl ? "Volver a renderizar" : "Renderizar plano"}
                    >
                      {rendering ? (
                        <Spinner />
                      ) : shot.videoUrl ? (
                        <RotateCw size={12} />
                      ) : (
                        <Play size={12} />
                      )}
                      {shot.videoUrl ? "Rehacer" : "Render"}
                    </button>
                  </div>
                </div>
                {shot.status === "rendering" && !shot.videoUrl && (
                  <div className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-amber-500/10 border border-amber-500/25 px-2.5 py-1.5 text-[11px] text-amber-300">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="relative flex h-2 w-2 shrink-0">
                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
                        <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500"></span>
                      </span>
                      <span className="truncate">
                        {shot.isQueued
                          ? "Servidores ocupados (en cola). Aguarda o cancela:"
                          : "Renderizando en GPU Wan 2.1..."}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleCancelShot(shot.id, shot.operationName)}
                      className="btn btn-ghost !px-2 !py-0.5 !text-[10px] text-zinc-300 hover:text-red-400 border border-zinc-700/60 hover:border-red-500/40 rounded transition shrink-0 cursor-pointer"
                      title="Cancelar proceso y liberar plano"
                    >
                      Cancelar
                    </button>
                  </div>
                )}
                {shot.status === "error" && shot.error && !shot.videoUrl && (
                  <div className="mt-2 flex items-center justify-between gap-1 rounded bg-red-500/10 border border-red-500/20 px-2 py-1 text-[10.5px] text-red-400/90">
                    <span className="truncate flex-1">{shot.error}</span>
                    <button
                      type="button"
                      onClick={() => resetSingleShot(shot.id)}
                      className="text-zinc-400 hover:text-zinc-200 shrink-0 ml-1 p-0.5 rounded hover:bg-red-500/20 transition cursor-pointer"
                      title="Limpiar mensaje de error"
                    >
                      <X size={11} />
                    </button>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Modal de Selección de Lote de Video */}
      {showBatchModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="relative w-full max-w-2xl rounded-2xl border border-zinc-800 bg-zinc-950 p-6 shadow-2xl">
            {/* Cabecera */}
            <div className="flex items-center justify-between border-b border-zinc-800 pb-4">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-signal/30 bg-signal/10 text-signal shadow-inner">
                  <Sparkles size={18} />
                </div>
                <div>
                  <h3 className="font-display text-base font-bold text-white flex items-center gap-2">
                    Renderizado de Video por Lote (Wan 2.1)
                    <span className="rounded-md bg-zinc-800 px-2 py-0.5 text-[11px] font-normal text-zinc-400">
                      {totalShots} planos
                    </span>
                  </h3>
                  <p className="text-[12px] text-zinc-400">
                    Selecciona los planos que deseas procesar en cadena continua sin interrupciones.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowBatchModal(false)}
                className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-900 hover:text-white transition cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            {/* Filtros rápidos */}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-zinc-900/60 p-2.5 border border-zinc-800/80">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold text-zinc-400">Filtros rápidos:</span>
                <button
                  type="button"
                  onClick={selectAllShots}
                  className="rounded-lg border border-zinc-700 bg-zinc-800/80 px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:border-signal/50 hover:text-white transition cursor-pointer"
                >
                  Seleccionar todos ({totalShots})
                </button>
                <button
                  type="button"
                  onClick={selectEmptyShots}
                  className="rounded-lg border border-zinc-700 bg-zinc-800/80 px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:border-signal/50 hover:text-white transition cursor-pointer"
                >
                  Solo sin video ({shotsWithoutVideo})
                </button>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={clearSelection}
                  className="text-[11px] text-zinc-500 hover:text-red-400 transition cursor-pointer px-1"
                >
                  Deseleccionar todos
                </button>
              </div>
            </div>

            {/* Cuadrícula de planos con selección individual */}
            <div className="mt-4 max-h-[360px] overflow-y-auto pr-1 space-y-1.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {(project.shots || []).map((shot) => {
                  const isChecked = selectedForBatch.includes(shot.id);
                  return (
                    <div
                      key={shot.id}
                      onClick={() => toggleShotSelection(shot.id)}
                      className={`flex items-center justify-between gap-3 p-2.5 rounded-xl border transition cursor-pointer select-none ${
                        isChecked
                          ? "border-signal/60 bg-signal/10 ring-1 ring-signal/30"
                          : "border-zinc-800/80 bg-zinc-900/40 hover:border-zinc-700 hover:bg-zinc-900/80"
                      }`}
                    >
                      <div className="flex items-center gap-3 overflow-hidden">
                        <div
                          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition ${
                            isChecked
                              ? "bg-signal text-black border-signal shadow-sm"
                              : "border-zinc-700 bg-zinc-800/50 text-transparent"
                          }`}
                        >
                          <Check size={14} className="stroke-[3]" />
                        </div>

                        {shot.imageUrl && (
                          <img
                            src={shot.imageUrl}
                            alt={shot.title}
                            className="h-10 w-10 shrink-0 rounded-md object-cover border border-zinc-800"
                          />
                        )}

                        <div className="overflow-hidden">
                          <div className="flex items-center gap-1.5">
                            <span className="font-bold text-[12px] text-white">Plano {shot.number}</span>
                            <span className="text-[10px] text-zinc-500 font-mono">({shot.seconds}s)</span>
                          </div>
                          <div className="truncate text-[11px] text-zinc-400">{shot.title}</div>
                        </div>
                      </div>

                      <div className="shrink-0 text-[10px]">
                        {shot.videoUrl ? (
                          <span className="rounded-full bg-emerald-500/10 border border-emerald-500/30 px-2 py-0.5 text-emerald-400 font-medium">
                            Listo
                          </span>
                        ) : (
                          <span className="rounded-full bg-zinc-800 border border-zinc-700 px-2 py-0.5 text-zinc-400">
                            Pendiente
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Footer con resumen y botón de ejecución */}
            <div className="mt-5 flex items-center justify-between border-t border-zinc-800 pt-4">
              <div className="text-[12px] text-zinc-400">
                <span className="font-bold text-signal text-sm">{selectedForBatch.length}</span>{" "}
                {selectedForBatch.length === 1 ? "plano seleccionado" : "planos seleccionados"} ·{" "}
                <span className="text-zinc-300">
                  {selectedForBatch.length * costs.video} {selectedForBatch.length * costs.video === 1 ? "crédito" : "créditos"} estimados
                </span>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={selectedForBatch.length === 0}
                  onClick={handleCopyPayloadJson}
                  className="btn btn-ghost !px-2.5 !py-1.5 text-[11px] text-zinc-300 hover:text-white border border-zinc-700/60 flex items-center gap-1.5 cursor-pointer rounded-lg"
                  title="Copiar JSON del lote para ejecutarlo en un cuaderno de Kaggle u otro entorno"
                >
                  {copiedPayload ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
                  <span>{copiedPayload ? "¡JSON Copiado!" : "Copiar Payload JSON"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowBatchModal(false)}
                  className="btn btn-ghost text-[12px] text-zinc-400 hover:text-white cursor-pointer"
                >
                  Cerrar
                </button>
                <button
                  type="button"
                  disabled={selectedForBatch.length === 0 || bulkRendering}
                  onClick={() => {
                    setShowBatchModal(false);
                    renderBatch(selectedForBatch);
                  }}
                  className="btn btn-primary text-[12px] border border-signal/50 bg-signal text-black font-bold flex items-center gap-1.5 shadow-lg shadow-signal/20 disabled:opacity-50 cursor-pointer"
                >
                  <Sparkles size={14} />
                  <span>Iniciar Renderizado ({selectedForBatch.length})</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Sección Informativa del Montaje */}
      <Section
        title="Montaje Automático del Video Final"
        subtitle="¡Todo el ensamble ocurre en un solo clic en la pestaña Publicar!"
        action={
          <span className="rounded-full bg-signal/15 px-3 py-1 text-[11px] font-semibold text-signal flex items-center gap-1.5 border border-signal/25">
            <Sparkles size={13} /> CineMaster Activo
          </span>
        }
      >
        <div className="rounded-xl border border-signal/20 bg-signal/5 p-4 text-[12px] leading-relaxed text-zinc-300">
          <p className="font-semibold text-white mb-2 flex items-center gap-1.5">
            ✨ Ya no necesitas unir los clips ni sincronizar los audios manualmente:
          </p>
          <ol className="grid grid-cols-1 gap-2.5 text-zinc-400 sm:grid-cols-2 text-[11.5px]">
            <li className="flex items-start gap-2">
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-signal/20 font-bold text-signal text-[10px]">1</span>
              <span>Renderiza tus planos con Wan 2.1 I2V de forma individual o en lote continuo.</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-signal/20 font-bold text-signal text-[10px]">2</span>
              <span>Dirígete a la pestaña <strong>Publicar</strong>.</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-signal/20 font-bold text-signal text-[10px]">3</span>
              <span>En <strong>CineMaster</strong> se reproducen los clips en cadena con audios, música y subtítulos virales.</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-signal/20 font-bold text-signal text-[10px]">4</span>
              <span>Haz clic en <strong>Descargar Video Master</strong> para obtener el video completo final.</span>
            </li>
          </ol>
        </div>
      </Section>

      {/* Modal Interactivo de Presencia Humana Watchdog 2.0 */}
      {showWarningModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 animate-in fade-in">
          <div className="max-w-md w-full bg-zinc-900 border border-amber-500/50 rounded-2xl p-6 shadow-2xl text-center space-y-4">
            <div className="w-12 h-12 rounded-full bg-amber-500/20 text-amber-400 mx-auto flex items-center justify-center text-2xl font-bold">
              ⏱️
            </div>
            <div>
              <h3 className="text-base font-bold text-white">¿Sigues en la sala de dirección?</h3>
              <p className="text-xs text-zinc-400 mt-1 leading-relaxed">
                El servidor GPU Wan 2.2 se apagará automáticamente en{" "}
                <span className="text-amber-400 font-mono font-bold text-sm">
                  {gatewayStatus.warningSeconds || 120}s
                </span>{" "}
                por inactividad para conservar tus horas de cómputo.
              </p>
            </div>
            <div className="flex gap-3 justify-center pt-2">
              <button
                type="button"
                onClick={handleKeepalive}
                className="px-5 py-2.5 bg-signal hover:bg-signal/90 text-black font-bold text-xs rounded-xl shadow-lg shadow-signal/20 transition cursor-pointer"
              >
                Mantener Encendido
              </button>
              <button
                type="button"
                onClick={handleManualShutdown}
                className="px-4 py-2.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 font-medium text-xs rounded-xl border border-zinc-700 transition cursor-pointer"
              >
                Apagar Ahora
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
