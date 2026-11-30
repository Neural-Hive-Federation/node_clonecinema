/**
 * CloneCinema — Módulo Auto-Calculador de Clips para Frame Chaining Continuo.
 * 
 * Permite generar planos de cualquier duración (4s, 6s, 8s, 10s...) manteniendo
 * continuidad fotograma a fotograma sin cortes ni saltos bruscos.
 */

export interface ChainedClipSpec {
  clipIndex: number;
  phase: number;
  totalClips: number;
  prompt: string;
  frames: number;
  durationSec: number;
  isFirst: boolean;
  isLast: boolean;
}

export interface ChainedPlan {
  targetSeconds: number;
  totalClips: number;
  totalFrames: number;
  totalDurationSec: number;
  fps: number;
  clips: ChainedClipSpec[];
  chainPrompts: string[];
  estimatedCostUsd: {
    runpodRtx4090: number; // ~$0.015 por clip (Wan 14B)
    runpodServerless: number;
    comfyApi: number;      // ~$0.08 por clip
  };
}

/**
 * Modificadores cinemáticos según la fase del clip dentro del plano
 */
const PHASE_MODIFIERS: Record<string, string> = {
  start: "opening dynamic movement, cinematic camera push, natural momentum, high temporal coherence",
  continuation: "seamless continuous action continuation, subtle motion evolution, smooth physics, phase {phase}",
  climax: "continued cinematic flow, seamless physical interaction, dynamic depth of field, phase {phase}",
  end: "resolving motion into steady composition, smooth deceleration, cinematic finish, phase {phase}",
};

/**
 * Calcula automáticamente la segmentación de clips y genera los prompts encadenados.
 * 
 * Fórmula matemática Wan 2.1 (16 fps):
 * Clip 1: 33 frames = 2.06s
 * Clips sucesivos: 32 frames nuevos (el frame 0 es el frame 32 del clip anterior) = 2.00s netos.
 * Total frames(N) = 33 + (N - 1) * 32 = 1 + 32 * N.
 * Duración = (1 + 32 * N) / 16 segundos.
 */
export function calculateChainedPlan(
  targetSeconds: number,
  basePrompt: string,
  options: {
    fps?: number;
    maxClips?: number;
    customModifiers?: string[];
  } = {}
): ChainedPlan {
  const fps = options.fps || 16;
  const maxClips = options.maxClips || 8; // Hasta 8 clips encadenados (16.8s)

  // Fórmula inequívoca Wan: cada clip aporta ~2.1s (33 frames a 16fps)
  // 8s -> 4 clips, 10s -> 5 clips, 6s -> 3 clips, 4s -> 2 clips, 2s -> 1 clip
  const rawClips = Math.ceil((Math.max(1.0, targetSeconds) - 0.2) / 2.1);
  const totalClips = Math.max(1, Math.min(rawClips, maxClips));

  const totalFrames = 1 + 32 * totalClips;
  const totalDurationSec = Number((totalFrames / fps).toFixed(2));

  const cleanedBase = basePrompt.trim().replace(/\.+$/, "");
  const clips: ChainedClipSpec[] = [];
  const chainPrompts: string[] = [];

  for (let i = 0; i < totalClips; i++) {
    const clipIndex = i;
    const phase = i + 1;
    const isFirst = i === 0;
    const isLast = i === totalClips - 1;

    let modifier = "";
    if (totalClips === 1) {
      modifier = "cinematic camera push, smooth natural motion, high temporal coherence";
    } else if (isFirst) {
      modifier = PHASE_MODIFIERS.start;
    } else if (isLast) {
      modifier = PHASE_MODIFIERS.end.replace("{phase}", String(phase));
    } else if (phase === Math.ceil(totalClips / 2)) {
      modifier = PHASE_MODIFIERS.climax.replace("{phase}", String(phase));
    } else {
      modifier = PHASE_MODIFIERS.continuation.replace("{phase}", String(phase));
    }

    const prompt = `${cleanedBase}, ${modifier}`;
    chainPrompts.push(prompt);

    clips.push({
      clipIndex,
      phase,
      totalClips,
      prompt,
      frames: 33,
      durationSec: isFirst ? 2.06 : 2.0,
      isFirst,
      isLast,
    });
  }

  // Estimación económica de render (segundos de GPU y costo)
  const runpodRtx4090 = Number((totalClips * 0.015).toFixed(3)); // 40s x $0.000372/s
  const runpodServerless = Number((totalClips * 0.022).toFixed(3));
  const comfyApi = Number((totalClips * 0.08).toFixed(3));

  return {
    targetSeconds,
    totalClips,
    totalFrames,
    totalDurationSec,
    fps,
    clips,
    chainPrompts,
    estimatedCostUsd: {
      runpodRtx4090,
      runpodServerless,
      comfyApi,
    },
  };
}

/**
 * Construye el payload optimizado y ultraligero (< 10 KB) para el orquestador
 * utilizando URLs de Supabase en lugar de Base64 incrustado.
 */
export function buildChainedPayload(params: {
  jobId: string;
  imageUrl: string;
  durationSeconds: number;
  basePrompt: string;
  aspectRatio?: "9:16" | "16:9" | "1:1";
  seed?: number;
  fps?: number;
}) {
  const plan = calculateChainedPlan(params.durationSeconds, params.basePrompt, {
    fps: params.fps || 16,
  });

  return {
    job_id: params.jobId,
    mode: "chained_i2v",
    image_url: params.imageUrl,
    aspect_ratio: params.aspectRatio || "9:16",
    num_frames: 33,
    fps: plan.fps,
    seed: params.seed || Math.floor(Math.random() * 1000000000),
    steps: 30,
    guide_scale: 5.0,
    shift: 3.0,
    target_duration_sec: plan.totalDurationSec,
    total_clips: plan.totalClips,
    chain_prompts: plan.chainPrompts,
  };
}

/**
 * Construye dinámicamente un Payload de Lote (Batch) a partir de cualquier lista
 * arbitraria de planos seleccionados por el usuario, sin restricciones de orden.
 */
export function buildBatchPayload(params: {
  batchId?: string;
  projectId: string;
  aspectRatio?: string;
  fps?: number;
  steps?: number;
  shots: Array<{
    id: string;
    number: number;
    title?: string;
    imageUrl?: string;
    videoPrompt: string;
    seconds?: number;
  }>;
}) {
  const fps = params.fps || 16;
  const steps = params.steps || 20;

  const batchShots = params.shots.map((s) => {
    const dur = s.seconds || 4;
    const plan = calculateChainedPlan(dur, s.videoPrompt, { fps });
    return {
      shot_id: s.id,
      shot_number: s.number,
      title: s.title || `Plano ${s.number}`,
      image_url: s.imageUrl || "",
      chain_prompts: plan.chainPrompts,
      steps,
      fps,
      target_duration_sec: plan.totalDurationSec,
    };
  });

  return {
    batch_id: params.batchId || `wan_batch_${Date.now()}`,
    project_id: params.projectId,
    mode: "batch_shots",
    aspect_ratio: params.aspectRatio || "safe_9:16",
    fps,
    total_shots: batchShots.length,
    shots: batchShots,
  };
}
