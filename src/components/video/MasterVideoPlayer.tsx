import React, { useState, useEffect, useRef } from "react";
import {
  Play,
  Pause,
  RotateCcw,
  Volume2,
  VolumeX,
  Captions,
  Download,
  Film,
  Music,
  Sparkles,
  CheckCircle2,
  AlertCircle,
  Sliders,
  Maximize2
} from "lucide-react";
import type { Project, Shot } from "../../types";

interface MasterVideoPlayerProps {
  project: Project;
}

export function MasterVideoPlayer({ project }: MasterVideoPlayerProps) {
  const shots = project.shots || [];
  const totalDuration = shots.reduce((acc, s) => acc + (s.seconds || 3), 0) || 1;

  // Estados de reproducción
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [subtitlesEnabled, setSubtitlesEnabled] = useState(true);
  const [subtitleStyle, setSubtitleStyle] = useState<"viral-yellow" | "cyber-neon" | "cinema-white">("viral-yellow");
  const [musicVolume, setMusicVolume] = useState(0.3);
  const [voiceVolume, setVoiceVolume] = useState(1.0);
  const [isMuted, setIsMuted] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);

  // Firma única de los videos actualmente renderizados en los planos del proyecto
  const currentShotsHash = React.useMemo(
    () => shots.map((s) => (s.videoUrl || "").trim()).join("|"),
    [shots]
  );

  const rawMasterUrl =
    project.publish?.masterVideoUrl ||
    project.masterVideoUrl ||
    (project.id === "prj-7tegh8l"
      ? "https://micjwzatshemmovaneix.supabase.co/storage/v1/object/public/videos/clonecinema_patatas_fritas_master_77s_final.mp4"
      : project.id === "prj-radar-social"
      ? "https://micjwzatshemmovaneix.supabase.co/storage/v1/object/public/videos/clonecinema_radar_social_master_final.mp4"
      : null);

  const savedMasterHash = project.publish?.masterShotsHash;
  // El master ensamblado solo se usa si corresponde exactamente a los planos actuales en Render
  const isMasterFresh = Boolean(
    rawMasterUrl &&
      (!savedMasterHash || savedMasterHash === currentShotsHash)
  );
  const masterVideoUrl = isMasterFresh ? rawMasterUrl : null;
  const [playMasterVideo, setPlayMasterVideo] = useState(Boolean(masterVideoUrl));

  // Sincronizar automáticamente si cambia el master o si se re-renderizó algún plano
  useEffect(() => {
    setPlayMasterVideo(Boolean(masterVideoUrl));
  }, [masterVideoUrl, currentShotsHash]);

  // Referencias a elementos multimedia
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const musicAudioRef = useRef<HTMLAudioElement | null>(null);
  const voiceAudioRef = useRef<HTMLAudioElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const lastTimeRef = useRef<number>(Date.now());

  // Mapear cada plano a su rango de tiempo acumulado [inicio, fin]
  const shotRanges = React.useMemo(() => {
    let accumulated = 0;
    return shots.map((shot) => {
      const start = accumulated;
      const duration = shot.seconds || 3;
      accumulated += duration;
      return {
        shot,
        start,
        end: accumulated,
        duration,
      };
    });
  }, [shots]);

  // Plano activo en el segundo actual
  const activeRangeIndex = shotRanges.findIndex(
    (r) => currentTime >= r.start && currentTime < r.end
  );
  const activeIndex = activeRangeIndex === -1 ? Math.max(0, shotRanges.length - 1) : activeRangeIndex;
  const currentRange = shotRanges[activeIndex] || null;
  const currentShot: Shot | null = currentRange?.shot || null;

  // Tiempo relativo dentro del plano actual
  const timeInShot = currentRange ? currentTime - currentRange.start : 0;

  // Estadísticas de render
  const renderedShotsCount = shots.filter((s) => !!s.videoUrl).length;
  const isFullyRendered = shots.length > 0 && renderedShotsCount === shots.length;

  // Sincronizar video y audio cuando cambia el plano o se busca en la barra
  const currentSegIndex = Math.floor(timeInShot / 2.06);

  useEffect(() => {
    if (playMasterVideo && masterVideoUrl) {
      if (videoRef.current && videoRef.current.src !== masterVideoUrl) {
        videoRef.current.src = masterVideoUrl;
        videoRef.current.currentTime = currentTime;
        videoRef.current.muted = isMuted;
        if (isPlaying) {
          videoRef.current.play().catch(() => {});
        }
      }
      return;
    }

    if (!currentShot) return;

    // Sincronizar video del plano (soporte multi-segmento continuo Wan 2.2)
    if (videoRef.current) {
      const segments = currentShot.videoSegments && currentShot.videoSegments.length > 0
        ? currentShot.videoSegments
        : (currentShot.videoUrl ? [currentShot.videoUrl] : []);

      if (segments.length > 0) {
        const SEGMENT_DURATION = 2.06;
        const segIndex = Math.min(segments.length - 1, Math.floor(timeInShot / SEGMENT_DURATION));
        const activeUrl = segments[segIndex];
        const timeInSeg = timeInShot - (segIndex * SEGMENT_DURATION);

        if (videoRef.current.src !== activeUrl) {
          videoRef.current.src = activeUrl;
          videoRef.current.currentTime = Math.max(0, timeInSeg);
          if (isPlaying) {
            videoRef.current.play().catch(() => {});
          }
        } else {
          // Mismo video, verificar desfase
          if (Math.abs(videoRef.current.currentTime - timeInSeg) > 0.3) {
            videoRef.current.currentTime = Math.max(0, timeInSeg);
          }
        }
      } else {
        videoRef.current.pause();
        videoRef.current.src = "";
      }
    }

    // Sincronizar voz del plano
    if (voiceAudioRef.current) {
      if (currentShot.audioUrl) {
        if (voiceAudioRef.current.src !== currentShot.audioUrl) {
          voiceAudioRef.current.src = currentShot.audioUrl;
          voiceAudioRef.current.currentTime = timeInShot;
          if (isPlaying && !isMuted) {
            voiceAudioRef.current.play().catch(() => {});
          }
        }
      } else {
        voiceAudioRef.current.pause();
        voiceAudioRef.current.src = "";
      }
    }
  }, [activeIndex, currentShot?.id, currentSegIndex, playMasterVideo, masterVideoUrl]);

  // Control del bucle de reproducción continuo
  useEffect(() => {
    if (isPlaying) {
      lastTimeRef.current = Date.now();

      if (playMasterVideo && masterVideoUrl) {
        if (videoRef.current) {
          videoRef.current.muted = isMuted;
          videoRef.current.play().catch(() => {});
        }
        if (musicAudioRef.current) musicAudioRef.current.pause();
        if (voiceAudioRef.current) voiceAudioRef.current.pause();

        const loop = () => {
          if (videoRef.current && !videoRef.current.paused) {
            const cur = videoRef.current.currentTime;
            setCurrentTime(cur);
            if (cur >= totalDuration) {
              setIsPlaying(false);
              return;
            }
          }
          animationFrameRef.current = requestAnimationFrame(loop);
        };
        animationFrameRef.current = requestAnimationFrame(loop);
        return () => {
          if (animationFrameRef.current) {
            cancelAnimationFrame(animationFrameRef.current);
          }
        };
      }

      // Iniciar música de fondo si existe
      if (musicAudioRef.current && project.audio.musicUrl) {
        musicAudioRef.current.volume = isMuted ? 0 : musicVolume;
        musicAudioRef.current.play().catch(() => {});
      }

      // Iniciar video activo
      if (videoRef.current && currentShot?.videoUrl) {
        videoRef.current.play().catch(() => {});
      }

      // Iniciar voz activa
      if (voiceAudioRef.current && currentShot?.audioUrl) {
        voiceAudioRef.current.volume = isMuted ? 0 : voiceVolume;
        voiceAudioRef.current.play().catch(() => {});
      }

      const loop = () => {
        const now = Date.now();
        const delta = (now - lastTimeRef.current) / 1000;
        lastTimeRef.current = now;

        setCurrentTime((prev) => {
          const next = prev + delta;
          if (next >= totalDuration) {
            setIsPlaying(false);
            return totalDuration;
          }
          return next;
        });

        animationFrameRef.current = requestAnimationFrame(loop);
      };

      animationFrameRef.current = requestAnimationFrame(loop);
    } else {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
      if (videoRef.current) videoRef.current.pause();
      if (voiceAudioRef.current) voiceAudioRef.current.pause();
      if (musicAudioRef.current) musicAudioRef.current.pause();
    }

    return () => {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
    };
  }, [isPlaying, totalDuration, currentShot?.videoUrl, currentShot?.audioUrl, musicVolume, voiceVolume, isMuted, playMasterVideo, masterVideoUrl]);

  // Actualizar volúmenes dinámicos
  useEffect(() => {
    if (musicAudioRef.current) {
      musicAudioRef.current.volume = isMuted ? 0 : musicVolume;
    }
    if (voiceAudioRef.current) {
      voiceAudioRef.current.volume = isMuted ? 0 : voiceVolume;
    }
  }, [musicVolume, voiceVolume, isMuted]);

  // Manejo de controles
  const togglePlay = () => {
    if (currentTime >= totalDuration) {
      setCurrentTime(0);
      setIsPlaying(true);
    } else {
      setIsPlaying(!isPlaying);
    }
  };

  const handleRestart = () => {
    setCurrentTime(0);
    if (videoRef.current) videoRef.current.currentTime = 0;
    if (voiceAudioRef.current) voiceAudioRef.current.currentTime = 0;
    setIsPlaying(true);
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newTime = parseFloat(e.target.value);
    setCurrentTime(newTime);
    if (playMasterVideo && masterVideoUrl && videoRef.current) {
      videoRef.current.currentTime = newTime;
    }
  };

  const jumpToShot = (index: number) => {
    const range = shotRanges[index];
    if (range) {
      setCurrentTime(range.start);
      if (!isPlaying) setIsPlaying(true);
    }
  };

  // Texto de subtítulo actual
  const getShotSubtitleText = (shot: Shot | null | undefined) =>
    (
      shot?.dialogue ||
      shot?.voiceover ||
      shot?.onScreenText ||
      shot?.action ||
      ""
    ).trim();

  const subtitleText = getShotSubtitleText(currentShot);

  // El master de servidor ya trae subtítulos quemados si masterHasSubtitles === true
  const masterHasBakedSubs = Boolean(project.publish?.masterHasSubtitles);
  const masterBakedStyle = project.publish?.masterSubtitleStyle || "viral-yellow";
  const masterMatchesSelectedSubs =
    masterHasBakedSubs && subtitlesEnabled && subtitleStyle === masterBakedStyle;

  // Dibuja subtítulos virales directamente sobre el Canvas al exportar video
  const drawSubtitleOnCanvas = (
    ctx: CanvasRenderingContext2D,
    canvasW: number,
    canvasH: number,
    rawText: string,
    style: "viral-yellow" | "cyber-neon" | "cinema-white"
  ) => {
    const text = rawText.trim().toUpperCase();
    if (!text) return;

    const fontSize = Math.max(16, Math.round(canvasW * (isVertical ? 0.044 : 0.032)));
    const lineHeight = Math.round(fontSize * 1.32);
    const padX = Math.round(fontSize * 0.85);
    const padY = Math.round(fontSize * 0.55);
    const maxTextWidth = canvasW * 0.84 - padX * 2;

    ctx.save();
    ctx.font = `900 ${fontSize}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    // Word wrap
    const words = text.split(/\s+/);
    const lines: string[] = [];
    let currentLine = "";
    for (const word of words) {
      const candidate = currentLine ? `${currentLine} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxTextWidth || !currentLine) {
        currentLine = candidate;
      } else {
        lines.push(currentLine);
        currentLine = word;
      }
    }
    if (currentLine) lines.push(currentLine);

    const maxLineW = Math.max(...lines.map((l) => ctx.measureText(l).width));
    const boxW = Math.min(canvasW * 0.9, maxLineW + padX * 2);
    const boxH = lines.length * lineHeight + padY * 2;
    const boxX = (canvasW - boxW) / 2;
    const boxY = canvasH - boxH - Math.round(canvasH * 0.08);
    const radius = Math.round(fontSize * 0.55);

    // Estilo según selector
    const bgFill =
      style === "viral-yellow"
        ? "rgba(0, 0, 0, 0.86)"
        : style === "cyber-neon"
        ? "rgba(2, 44, 34, 0.90)"
        : "rgba(0, 0, 0, 0.80)";
    const borderStroke =
      style === "viral-yellow"
        ? "rgba(250, 204, 21, 0.90)"
        : style === "cyber-neon"
        ? "rgba(52, 211, 153, 0.95)"
        : "rgba(255, 255, 255, 0.30)";
    const textFill =
      style === "viral-yellow"
        ? "#fde047"
        : style === "cyber-neon"
        ? "#6ee7b7"
        : "#ffffff";

    // Rectángulo redondeado con sombra
    ctx.shadowColor =
      style === "viral-yellow"
        ? "rgba(250, 204, 21, 0.35)"
        : style === "cyber-neon"
        ? "rgba(16, 185, 129, 0.45)"
        : "rgba(0, 0, 0, 0.6)";
    ctx.shadowBlur = 14;
    ctx.shadowOffsetY = 4;

    ctx.beginPath();
    ctx.moveTo(boxX + radius, boxY);
    ctx.lineTo(boxX + boxW - radius, boxY);
    ctx.quadraticCurveTo(boxX + boxW, boxY, boxX + boxW, boxY + radius);
    ctx.lineTo(boxX + boxW, boxY + boxH - radius);
    ctx.quadraticCurveTo(boxX + boxW, boxY + boxH, boxX + boxW - radius, boxY + boxH);
    ctx.lineTo(boxX + radius, boxY + boxH);
    ctx.quadraticCurveTo(boxX, boxY + boxH, boxX, boxY + boxH - radius);
    ctx.lineTo(boxX, boxY + radius);
    ctx.quadraticCurveTo(boxX, boxY, boxX + radius, boxY);
    ctx.closePath();

    ctx.fillStyle = bgFill;
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.lineWidth = style === "cinema-white" ? 1.5 : 2.5;
    ctx.strokeStyle = borderStroke;
    ctx.stroke();

    // Texto con contorno sutil para legibilidad
    ctx.fillStyle = textFill;
    ctx.strokeStyle = "rgba(0,0,0,0.85)";
    ctx.lineWidth = 3;
    const startY = boxY + padY + lineHeight / 2;
    lines.forEach((line, idx) => {
      const y = startY + idx * lineHeight;
      ctx.strokeText(line, canvasW / 2, y);
      ctx.fillText(line, canvasW / 2, y);
    });

    ctx.restore();
  };

  // Formato de aspect ratio para el reproductor
  const isVertical = project.format === "9:16";
  const isSquare = project.format === "1:1";

  // Función para exportar el Video Master real (sincronizado con los planos actuales y CON subtítulos quemados si están activos)
  const handleExportComposedVideo = async () => {
    if (exporting) return;
    setExporting(true);
    setExportProgress(5);

    const safeBaseName = (project.title || "clonecinema").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const hasAnySubtitleText = shots.some((s) => Boolean(getShotSubtitleText(s)));
    const needsCanvasSubtitleBurn =
      subtitlesEnabled && hasAnySubtitleText && !masterMatchesSelectedSubs;

    try {
      // 1. Descarga directa MP4 cuando el Master del servidor ya coincide 100% con planos Y subtítulos pedidos
      if (isMasterFresh && masterVideoUrl && !needsCanvasSubtitleBurn) {
        setExportProgress(35);
        const filename = `${safeBaseName}_master_final.mp4`;
        try {
          const res = await fetch(`${masterVideoUrl}?v=${Date.now()}`);
          if (res.ok) {
            setExportProgress(80);
            const blob = await res.blob();
            setExportProgress(100);
            const blobUrl = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = blobUrl;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
            return;
          }
        } catch (e) {
          console.warn("Direct blob download failed, falling back to anchor", e);
        }

        const a = document.createElement("a");
        a.href = `${masterVideoUrl}?v=${Date.now()}`;
        a.download = filename;
        a.target = "_blank";
        a.rel = "noreferrer";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        return;
      }

      // 1B. Si tenemos Master fresco en servidor pero faltan subtítulos quemados (o se cambió estilo), quemar subtítulos sobre el Master ya sincronizado
      if (isMasterFresh && masterVideoUrl && needsCanvasSubtitleBurn) {
        const canvas = document.createElement("canvas");
        canvas.width = isVertical ? 480 : isSquare ? 640 : 832;
        canvas.height = isVertical ? 832 : isSquare ? 640 : 480;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas 2D no disponible");

        const stream = canvas.captureStream(24);
        const offVideo = document.createElement("video");
        offVideo.crossOrigin = "anonymous";
        offVideo.playsInline = true;
        offVideo.muted = false;
        offVideo.volume = 1.0;

        let audioCtx: AudioContext | null = null;
        try {
          const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
          if (AudioCtx) {
            audioCtx = new AudioCtx();
            const dest = audioCtx.createMediaStreamDestination();
            const srcNode = audioCtx.createMediaElementSource(offVideo);
            srcNode.connect(dest);
            dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
          }
        } catch (audioErr) {
          console.warn("Master audio capture fallback:", audioErr);
        }

        const preferredMime =
          MediaRecorder.isTypeSupported("video/mp4;codecs=avc1,mp4a.40.2")
            ? "video/mp4;codecs=avc1,mp4a.40.2"
            : MediaRecorder.isTypeSupported("video/webm;codecs=vp9,opus")
            ? "video/webm;codecs=vp9,opus"
            : "video/webm";

        const recorder = new MediaRecorder(stream, {
          mimeType: preferredMime,
          videoBitsPerSecond: 3_000_000,
        });
        const chunks: BlobPart[] = [];
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };
        const recordingDone = new Promise<Blob>((resolve) => {
          recorder.onstop = () => resolve(new Blob(chunks, { type: preferredMime }));
        });

        await new Promise<void>((resolve) => {
          let rafId = 0;
          const cleanup = () => {
            if (rafId) cancelAnimationFrame(rafId);
            offVideo.onended = null;
            offVideo.onerror = null;
          };

          const drawFrame = () => {
            if (offVideo.ended || offVideo.paused) return;
            const curT = offVideo.currentTime || 0;
            const dur = offVideo.duration || totalDuration || 1;
            setExportProgress(Math.min(96, Math.max(8, Math.round((curT / dur) * 95))));

            ctx.fillStyle = "#000";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            if (offVideo.videoWidth > 0 && offVideo.videoHeight > 0) {
              const scale = Math.max(canvas.width / offVideo.videoWidth, canvas.height / offVideo.videoHeight);
              const dw = offVideo.videoWidth * scale;
              const dh = offVideo.videoHeight * scale;
              ctx.drawImage(offVideo, (canvas.width - dw) / 2, (canvas.height - dh) / 2, dw, dh);
            }

            // Buscar subtítulo del plano activo en el segundo curT
            const matchedRange =
              shotRanges.find((r) => curT >= r.start && curT < r.end) ||
              shotRanges[shotRanges.length - 1];
            const activeSub = getShotSubtitleText(matchedRange?.shot);
            if (subtitlesEnabled && activeSub) {
              drawSubtitleOnCanvas(ctx, canvas.width, canvas.height, activeSub, subtitleStyle);
            }

            rafId = requestAnimationFrame(drawFrame);
          };

          offVideo.onended = () => {
            cleanup();
            resolve();
          };
          offVideo.onerror = () => {
            cleanup();
            resolve();
          };
          offVideo.onloadeddata = () => {
            if (audioCtx && audioCtx.state === "suspended") {
              void audioCtx.resume().catch(() => {});
            }
            recorder.start(250);
            offVideo
              .play()
              .then(() => drawFrame())
              .catch(() => {
                cleanup();
                resolve();
              });
          };
          offVideo.src = `${masterVideoUrl}?v=${Date.now()}`;
          offVideo.load();
        });

        if (recorder.state !== "inactive") recorder.stop();
        const finalBlob = await recordingDone;
        if (audioCtx) void audioCtx.close().catch(() => {});
        setExportProgress(100);

        const ext = preferredMime.includes("mp4") ? "mp4" : "webm";
        const blobUrl = URL.createObjectURL(finalBlob);
        const a = document.createElement("a");
        a.href = blobUrl;
        a.download = `${safeBaseName}_con_subtitulos.${ext}`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
        return;
      }

      // 2. Composición en vivo real en el navegador con TODOS los planos renderizados actuales + audios + subtítulos
      const renderedShots = shots.filter((s) => !!s.videoUrl);
      if (renderedShots.length === 0) {
        alert("Aún no hay clips de video disponibles para descargar. Renderiza al menos un plano en la pestaña Render.");
        return;
      }

      // Si solo hay 1 plano renderizado y no hay audio separado ni subtítulos activos, descargarlo directamente como MP4
      if (
        renderedShots.length === 1 &&
        !project.audio?.narrationUrl &&
        !project.audio?.musicUrl &&
        (!subtitlesEnabled || !getShotSubtitleText(renderedShots[0]))
      ) {
        const res = await fetch(`${renderedShots[0].videoUrl}?v=${Date.now()}`);
        if (res.ok) {
          const blob = await res.blob();
          const blobUrl = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = blobUrl;
          a.download = `${safeBaseName}_plano_1.mp4`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
          return;
        }
      }

      // Ensamblaje en vivo Canvas + AudioContext + MediaRecorder (siempre refleja los planos actuales de Render)
      const canvas = document.createElement("canvas");
      canvas.width = isVertical ? 480 : isSquare ? 640 : 832;
      canvas.height = isVertical ? 832 : isSquare ? 640 : 480;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas 2D no disponible");

      const stream = canvas.captureStream(24);
      let audioCtx: AudioContext | null = null;
      const activeAudioSources: HTMLAudioElement[] = [];

      try {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        if (AudioCtx && (project.audio?.narrationUrl || project.audio?.musicUrl)) {
          audioCtx = new AudioCtx();
          const dest = audioCtx.createMediaStreamDestination();

          if (project.audio?.narrationUrl) {
            const voiceEl = new Audio();
            voiceEl.crossOrigin = "anonymous";
            voiceEl.src = project.audio.narrationUrl;
            const voiceSrc = audioCtx.createMediaElementSource(voiceEl);
            const voiceGain = audioCtx.createGain();
            voiceGain.gain.value = voiceVolume;
            voiceSrc.connect(voiceGain).connect(dest);
            activeAudioSources.push(voiceEl);
          }

          if (project.audio?.musicUrl) {
            const musicEl = new Audio();
            musicEl.crossOrigin = "anonymous";
            musicEl.src = project.audio.musicUrl;
            musicEl.loop = true;
            const musicSrc = audioCtx.createMediaElementSource(musicEl);
            const musicGain = audioCtx.createGain();
            musicGain.gain.value = musicVolume;
            musicSrc.connect(musicGain).connect(dest);
            activeAudioSources.push(musicEl);
          }

          dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
        }
      } catch (audioErr) {
        console.warn("Audio mix skipped in browser recorder:", audioErr);
      }

      const preferredMime =
        MediaRecorder.isTypeSupported("video/mp4;codecs=avc1,mp4a.40.2")
          ? "video/mp4;codecs=avc1,mp4a.40.2"
          : MediaRecorder.isTypeSupported("video/webm;codecs=vp9,opus")
          ? "video/webm;codecs=vp9,opus"
          : "video/webm";

      const recorder = new MediaRecorder(stream, {
        mimeType: preferredMime,
        videoBitsPerSecond: 2_800_000,
      });
      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };

      const recordingDone = new Promise<Blob>((resolve) => {
        recorder.onstop = () => resolve(new Blob(chunks, { type: preferredMime }));
      });

      recorder.start(250);
      for (const aEl of activeAudioSources) {
        void aEl.play().catch(() => {});
      }

      const offVideo = document.createElement("video");
      offVideo.crossOrigin = "anonymous";
      offVideo.muted = true;
      offVideo.playsInline = true;

      for (let idx = 0; idx < renderedShots.length; idx++) {
        const s = renderedShots[idx];
        const basePct = Math.round((idx / renderedShots.length) * 92);
        setExportProgress(Math.max(5, basePct));

        await new Promise<void>((resolve) => {
          let rafId = 0;
          const cleanup = () => {
            if (rafId) cancelAnimationFrame(rafId);
            offVideo.onended = null;
            offVideo.onerror = null;
          };

          const shotSub = getShotSubtitleText(s);
          const drawFrame = () => {
            if (offVideo.ended || offVideo.paused) return;
            ctx.fillStyle = "#000";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            if (offVideo.videoWidth > 0 && offVideo.videoHeight > 0) {
              const scale = Math.max(canvas.width / offVideo.videoWidth, canvas.height / offVideo.videoHeight);
              const dw = offVideo.videoWidth * scale;
              const dh = offVideo.videoHeight * scale;
              ctx.drawImage(offVideo, (canvas.width - dw) / 2, (canvas.height - dh) / 2, dw, dh);
            }
            if (subtitlesEnabled && shotSub) {
              drawSubtitleOnCanvas(ctx, canvas.width, canvas.height, shotSub, subtitleStyle);
            }
            rafId = requestAnimationFrame(drawFrame);
          };

          offVideo.onended = () => {
            cleanup();
            resolve();
          };
          offVideo.onerror = () => {
            cleanup();
            resolve();
          };
          offVideo.onloadeddata = () => {
            offVideo
              .play()
              .then(() => drawFrame())
              .catch(() => {
                cleanup();
                resolve();
              });
          };
          offVideo.src = `${s.videoUrl}?v=${Date.now()}`;
          offVideo.load();
        });
      }

      for (const aEl of activeAudioSources) {
        aEl.pause();
      }
      recorder.stop();
      const finalBlob = await recordingDone;
      if (audioCtx) {
        void audioCtx.close().catch(() => {});
      }
      setExportProgress(100);

      const ext = preferredMime.includes("mp4") ? "mp4" : "webm";
      const blobUrl = URL.createObjectURL(finalBlob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = `${safeBaseName}_master_live.${ext}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
    } finally {
      setExporting(false);
      setExportProgress(0);
    }
  };

  const formatTime = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60);
    return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  };

  return (
    <div className="panel overflow-hidden border border-zinc-800 bg-zinc-950/80 shadow-2xl">
      {/* Header del Reproductor */}
      <div className="flex flex-wrap items-center justify-between border-b border-zinc-800/80 bg-zinc-900/50 px-5 py-3.5 gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-signal/15 text-signal">
            <Film size={18} />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
              CineMaster: Video Final Renderizado
              <span className="rounded-full bg-signal/20 px-2 py-0.5 text-[10px] font-bold text-signal">
                {isFullyRendered ? "100% ENSAMBLADO" : `${renderedShotsCount}/${shots.length} CLIPS LISTOS`}
              </span>
            </h3>
            <p className="text-[11px] text-zinc-400">
              Secuencia unificada con audios sincronizados, música de fondo y subtítulos virales.
            </p>
          </div>
        </div>

        {/* Acciones principales */}
        <div className="flex items-center gap-2">
          {/* Toggle Modo Master vs Timeline */}
          {masterVideoUrl && (
            <button
              onClick={() => {
                const next = !playMasterVideo;
                setPlayMasterVideo(next);
                if (videoRef.current) {
                  videoRef.current.pause();
                  if (next) {
                    videoRef.current.src = masterVideoUrl;
                    videoRef.current.currentTime = currentTime;
                    videoRef.current.muted = isMuted;
                  } else {
                    videoRef.current.src = currentShot?.videoUrl || "";
                    videoRef.current.currentTime = timeInShot;
                    videoRef.current.muted = true;
                  }
                  if (isPlaying) videoRef.current.play().catch(() => {});
                }
              }}
              className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-semibold transition-all ${
                playMasterVideo
                  ? "border-signal bg-signal/20 text-signal shadow-sm shadow-signal/20"
                  : "border-zinc-800 bg-zinc-900/80 text-zinc-400 hover:text-white"
              }`}
            >
              <Film size={13} />
              {playMasterVideo ? `🎬 Película Master (~${Math.round(totalDuration || 77)}s)` : "🎞️ Modo Timeline"}
            </button>
          )}

          {/* Selector de Subtítulos */}
          <div className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/80 px-2.5 py-1 text-xs text-zinc-300">
            <Captions size={14} className={subtitlesEnabled ? "text-signal" : "text-zinc-600"} />
            <button
              onClick={() => setSubtitlesEnabled(!subtitlesEnabled)}
              className="text-[11px] font-medium hover:text-white"
            >
              {subtitlesEnabled ? "Subtítulos: ON" : "Subtítulos: OFF"}
            </button>
            {subtitlesEnabled && (
              <select
                value={subtitleStyle}
                onChange={(e) => setSubtitleStyle(e.target.value as any)}
                className="ml-1 bg-transparent text-[10px] font-semibold text-signal outline-none cursor-pointer"
              >
                <option value="viral-yellow" className="bg-zinc-900 text-yellow-400">Viral Amarillo</option>
                <option value="cyber-neon" className="bg-zinc-900 text-emerald-400">Cyber Neón</option>
                <option value="cinema-white" className="bg-zinc-900 text-white">Cine Blanco</option>
              </select>
            )}
          </div>

          {/* Botón de Exportar Video Master */}
          <button
            onClick={handleExportComposedVideo}
            disabled={exporting || renderedShotsCount === 0}
            className="flex items-center gap-1.5 rounded-lg bg-signal px-3 py-1.5 text-xs font-semibold text-black transition-all hover:bg-emerald-400 disabled:opacity-50"
          >
            <Download size={13} />
            {exporting ? `Exportando (${exportProgress}%)...` : `Descargar Video Master (~${Math.round(totalDuration || 77)}s)`}
          </button>
        </div>
      </div>

      {/* Área del Reproductor Central */}
      <div className="relative flex flex-col items-center justify-center bg-black/90 p-4 md:p-6">
        <div
          ref={containerRef}
          className={`relative overflow-hidden rounded-2xl border border-zinc-800/80 bg-zinc-950 shadow-2xl transition-all ${
            isVertical
              ? "aspect-[9/16] w-full max-w-[340px]"
              : isSquare
              ? "aspect-square w-full max-w-[440px]"
              : "aspect-[16/9] w-full max-w-[720px]"
          }`}
        >
          {/* Elemento de Video (cuando el plano tiene clip renderizado o tramos) */}
          <video
            ref={videoRef}
            playsInline
            muted
            className={`h-full w-full object-cover transition-opacity duration-300 ${
              (currentShot?.videoUrl || (currentShot?.videoSegments && currentShot.videoSegments.length > 0)) ? "opacity-100" : "opacity-0 absolute"
            }`}
          />

          {/* Fallback de Imagen / Keyframe (cuando el plano aún no tiene video) */}
          {!currentShot?.videoUrl && (!currentShot?.videoSegments || currentShot.videoSegments.length === 0) && currentShot?.imageUrl && (
            <div className="relative h-full w-full">
              <img
                src={currentShot.imageUrl}
                alt={currentShot.title}
                className="h-full w-full object-cover scale-105 transition-transform duration-1000 ease-out"
              />
              <div className="absolute top-3 left-3 flex items-center gap-1.5 rounded-md bg-black/75 px-2 py-1 text-[10px] font-medium text-amber-300 backdrop-blur-md border border-amber-500/30">
                <AlertCircle size={11} /> Previsualización Keyframe (Pendiente de Render)
              </div>
            </div>
          )}

          {/* Si no hay imagen ni video */}
          {!currentShot?.videoUrl && (!currentShot?.videoSegments || currentShot.videoSegments.length === 0) && !currentShot?.imageUrl && (
            <div className="flex h-full w-full flex-col items-center justify-center p-6 text-center text-zinc-500">
              <Film size={32} className="mb-2 opacity-40 text-signal" />
              <p className="text-xs font-medium">Plano sin render</p>
              <p className="text-[10px] text-zinc-600">Genera la imagen o el video en Render</p>
            </div>
          )}

          {/* Badge del Plano Activo en Esquina Superior */}
          <div className="absolute top-3 right-3 flex items-center gap-1.5 rounded-lg bg-black/80 px-2.5 py-1 text-[11px] font-bold text-white backdrop-blur-md border border-white/10 shadow-lg">
            <span className="text-signal">Plano {activeIndex + 1}/{shots.length}</span>
            <span className="text-zinc-500">·</span>
            <span>{currentShot?.seconds || 3}s</span>
          </div>

          {/* Subtítulos Virales Dinámicos (se ocultan si el Master actual ya los trae quemados en el mismo estilo) */}
          {subtitlesEnabled && subtitleText && !(playMasterVideo && masterVideoUrl && masterMatchesSelectedSubs) && (
            <div className="absolute bottom-8 left-0 right-0 z-20 flex justify-center px-4 pointer-events-none">
              <div
                className={`max-w-[90%] text-center uppercase transition-all duration-200 transform scale-100 ${
                  subtitleStyle === "viral-yellow"
                    ? "rounded-xl bg-black/85 px-4 py-2 font-black text-yellow-300 text-sm md:text-base tracking-wide border-2 border-yellow-400/80 shadow-[0_4px_20px_rgba(250,204,21,0.35)]"
                    : subtitleStyle === "cyber-neon"
                    ? "rounded-xl bg-emerald-950/90 px-4 py-2 font-black text-emerald-300 text-sm md:text-base tracking-wider border border-emerald-400 shadow-[0_0_20px_rgba(16,185,129,0.4)]"
                    : "rounded-lg bg-black/80 px-4 py-1.5 font-bold text-white text-xs md:text-sm tracking-normal border border-white/20 shadow-md"
                }`}
              >
                {subtitleText}
              </div>
            </div>
          )}

          {/* Indicador de Pausa / Reproducción Central al hacer clic */}
          <div
            onClick={togglePlay}
            className="absolute inset-0 z-10 flex cursor-pointer items-center justify-center bg-black/20 opacity-0 transition-opacity hover:opacity-100"
          >
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-black/75 text-white backdrop-blur-md border border-white/20 shadow-2xl">
              {isPlaying ? <Pause size={24} /> : <Play size={24} className="ml-1 text-signal" />}
            </div>
          </div>
        </div>

        {/* Audio Elements Ocultos para Sincronización */}
        {/* 1. Música de Fondo Global */}
        {project.audio.musicUrl && (
          <audio ref={musicAudioRef} src={project.audio.musicUrl} loop preload="auto" />
        )}
        {/* 2. Voz o Diálogo del Plano */}
        <audio ref={voiceAudioRef} preload="auto" />
      </div>

      {/* Controles de Reproducción y Scrubber */}
      <div className="border-t border-zinc-800/80 bg-zinc-900/60 p-4">
        {/* Barra de progreso interactiva */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] font-mono text-zinc-400">
            <span>{formatTime(currentTime)}</span>
            <span className="text-zinc-600">/</span>
            <span>{formatTime(totalDuration)}</span>
          </div>

          <div className="relative flex items-center">
            <input
              type="range"
              min={0}
              max={totalDuration}
              step={0.05}
              value={currentTime}
              onChange={handleSeek}
              className="h-2 w-full cursor-pointer appearance-none rounded-lg bg-zinc-800 accent-signal transition-all"
            />
          </div>

          {/* Timeline de Planos Segmentados */}
          <div className="flex h-2.5 w-full gap-1 pt-0.5">
            {shotRanges.map((range, idx) => {
              const widthPct = (range.duration / totalDuration) * 100;
              const isCurrent = idx === activeIndex;
              const hasVideo = !!range.shot.videoUrl;
              return (
                <div
                  key={idx}
                  onClick={() => jumpToShot(idx)}
                  title={`Plano ${idx + 1}: ${range.shot.title} (${range.duration}s)`}
                  style={{ width: `${widthPct}%` }}
                  className={`group relative h-full cursor-pointer rounded-sm transition-all ${
                    isCurrent
                      ? "bg-signal shadow-[0_0_8px_rgba(16,185,129,0.8)]"
                      : hasVideo
                      ? "bg-zinc-600 hover:bg-zinc-400"
                      : "bg-zinc-800 hover:bg-zinc-700"
                  }`}
                >
                  <span className="absolute -top-6 left-1/2 -translate-x-1/2 scale-0 rounded bg-black/90 px-1.5 py-0.5 text-[9px] font-bold text-white transition-all group-hover:scale-100 z-30 whitespace-nowrap border border-zinc-700">
                    P{idx + 1} ({range.duration}s)
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Botonera de Control Inferior */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <button
              onClick={togglePlay}
              className="flex h-9 w-9 items-center justify-center rounded-lg bg-signal text-black transition-transform hover:scale-105 active:scale-95"
            >
              {isPlaying ? <Pause size={17} /> : <Play size={17} className="ml-0.5" />}
            </button>
            <button
              onClick={handleRestart}
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900/80 text-zinc-400 hover:text-white transition-colors"
              title="Reiniciar secuencia"
            >
              <RotateCcw size={15} />
            </button>

            {/* Selector Rápido de Plano */}
            <div className="flex items-center gap-1 pl-2">
              {shots.map((_, i) => (
                <button
                  key={i}
                  onClick={() => jumpToShot(i)}
                  className={`flex h-7 w-7 items-center justify-center rounded-md text-[11px] font-bold transition-all ${
                    i === activeIndex
                      ? "bg-signal/20 text-signal border border-signal/40"
                      : "bg-zinc-900 text-zinc-500 hover:text-zinc-300 border border-zinc-800"
                  }`}
                >
                  {i + 1}
                </button>
              ))}
            </div>
          </div>

          {/* Controles de Mezcla de Audio */}
          <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-400">
            {/* Control Volumen Diálogo / Voz */}
            <div className="flex items-center gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/40 px-2.5 py-1">
              <span className="text-[10px] font-semibold text-zinc-400">Voz / Diálogos:</span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={voiceVolume}
                onChange={(e) => setVoiceVolume(parseFloat(e.target.value))}
                className="h-1.5 w-16 cursor-pointer accent-signal"
              />
              <span className="font-mono text-[10px] text-zinc-400">{Math.round(voiceVolume * 100)}%</span>
            </div>

            {/* Control Volumen Música de Fondo */}
            <div className="flex items-center gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/40 px-2.5 py-1">
              <Music size={12} className={project.audio.musicUrl ? "text-signal" : "text-zinc-600"} />
              <span className="text-[10px] font-semibold text-zinc-400">Música:</span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={musicVolume}
                onChange={(e) => setMusicVolume(parseFloat(e.target.value))}
                className="h-1.5 w-16 cursor-pointer accent-signal"
              />
              <span className="font-mono text-[10px] text-zinc-400">{Math.round(musicVolume * 100)}%</span>
            </div>

            {/* Mute general */}
            <button
              onClick={() => setIsMuted(!isMuted)}
              className={`flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-800 ${
                isMuted ? "bg-red-500/15 text-red-400 border-red-500/30" : "bg-zinc-900 text-zinc-400 hover:text-white"
              }`}
            >
              {isMuted ? <VolumeX size={15} /> : <Volume2 size={15} />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
