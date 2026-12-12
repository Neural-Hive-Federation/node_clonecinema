import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  Clapperboard,
  Download,
  Film,
  Gauge,
  ImagePlus,
  Lock,
  Play,
  Plus,
  Power,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  TriangleAlert,
  Unlock,
  Upload,
  Users,
  Wand2,
} from "lucide-react";
import type { ChatMessage, Project, ProjectUpdater } from "../../types";
import type {
  RpgAssetKind,
  RpgChoiceLetter,
  RpgChoiceOption,
  RpgEpisodePlan,
  RpgGameState,
  RpgSceneAudio,
  RpgSceneNode,
} from "./types";
import {
  addAssetToManifest,
  auditRpgEpisode,
  rpgAssetPrompt,
  type RpgAssetSuggestion,
  type RpgAuditIssue,
} from "./audit";
import { cancelVideoJob, generateImage, generateImageBatch } from "../../lib/api";
import { uploadImageFile } from "../../lib/imageUpload";
import { uid } from "../../lib/project";
import { Spinner } from "../../components/ui";

/* ------------------------------------------------------------------ *
 * Tipos locales
 * ------------------------------------------------------------------ */

interface NodeState {
  wan: boolean;
  sadtalker: boolean;
  loading: boolean;
}

interface ActivityEntry {
  id: string;
  time: string;
  tone: "info" | "ok" | "error";
  text: string;
}

/** Un ítem elegible del lote único: activo de la Biblia Visual o frame de escena. */
interface BulkCandidate {
  key: string;
  kind: RpgAssetKind | "frames";
  id: string;
  sceneNum?: number;
  group: string;
  label: string;
  prompt: string;
  references?: { character?: string; location?: string; prop?: string };
  hasImage: boolean;
}

interface RenderJobView {
  jobId: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  phase: string;
  progress: number;
  message: string;
  masterVideoUrl: string | null;
  error: string | null;
}

const PHASE_LABEL: Record<string, string> = {
  queued: "En cola",
  assets: "Activos visuales",
  audio: "Voz, música y SFX",
  video: "Clips por escena",
  assembly: "Ensamblaje maestro",
  completed: "Completado",
  failed: "Error",
};

const ACT_LABEL: Record<string, string> = {
  hook: "Acto 1 · Gancho",
  confrontation: "Acto 2 · Confrontación",
  decision_climax: "Acto 3 · Clímax de Decisión",
};

const ACT_ORDER: RpgSceneNode["act"][] = ["hook", "confrontation", "decision_climax"];

/**
 * Motor real de imagen del modo RPG: `api/generate/image.ts` empuja el kernel
 * `wilycol/clonecinema-flux-image` a la cola de Kaggle, y ese kernel corre
 * `playgroundai/playground-v2.5-1024px-aesthetic`. No usa túnel: es cola `ai_jobs`.
 */
const RPG_IMAGE_MODEL = "Playground v2.5";
const RPG_IMAGE_ENGINE_MODE = "creative_general";

/** Id corto y legible de un job de Kaggle. */
function shortJobId(jobId?: string | null): string {
  if (!jobId) return "—";
  return jobId.replace(/-/g, "").slice(0, 8);
}

/** Mensaje exacto de un error, con el código HTTP y el código del servidor. */
function errorDetail(err: any): string {
  const tags: string[] = [];
  if (err?.status) tags.push(`HTTP ${err.status}`);
  if (err?.code) tags.push(`código ${err.code}`);
  if (err?.name && err.name !== "Error") tags.push(err.name);
  const message =
    (typeof err === "string" && err) ||
    err?.message ||
    (err ? String(err) : "") ||
    "Error desconocido (sin mensaje).";
  return tags.length ? `${message} [${tags.join(" · ")}]` : message;
}

/** Traduce el estado del polling a texto visible en la tarjeta. */
function statusText(status: string, shortId: string): string {
  const value = (status || "").toLowerCase();
  if (/queue|pending|expected|col/.test(value)) return `En cola de GPU (job ${shortId})...`;
  if (/run|process|generat|start/.test(value)) return `Generando en ${RPG_IMAGE_MODEL}...`;
  if (/upload|sav|r2|store|fetch/.test(value)) return "Guardando en R2...";
  if (/done|complete|success|ready/.test(value)) return "Guardando en R2...";
  return value ? `Estado: ${status}` : "Esperando estado de Kaggle...";
}

/* ------------------------------------------------------------------ *
 * Vista principal
 * ------------------------------------------------------------------ */

export function RpgStudioView({
  project,
  patch,
  onBackToChat,
  onOpenChat,
}: {
  project: Project;
  patch: ProjectUpdater;
  onBackToChat: () => void;
  onOpenChat: () => void;
}) {
  const gameState = project.gameState as RpgGameState | undefined;
  const episode = gameState?.lastEpisode;

  const [nodes, setNodes] = useState<NodeState>({ wan: false, sadtalker: false, loading: true });
  const [job, setJob] = useState<RenderJobView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | "render" | "choice" | "shutdown">(null);
  const [appliedLetter, setAppliedLetter] = useState<RpgChoiceLetter | null>(null);
  const pollRef = useRef<number | null>(null);

  // Control quirúrgico: activos, frames, auditoría y arrastre.
  const [busyAsset, setBusyAsset] = useState<string | null>(null);
  const [assetProgress, setAssetProgress] = useState<{ done: number; total: number } | null>(null);
  // Lote único: selección del desplegable, claves en vuelo y estado del despacho.
  const [bulkSelection, setBulkSelection] = useState<string[]>([]);
  const [bulkBusy, setBulkBusy] = useState<string[]>([]);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkRunning, setBulkRunning] = useState(false);
  const [draggingAsset, setDraggingAsset] = useState<string | null>(null);
  const [issues, setIssues] = useState<RpgAuditIssue[] | null>(null);
  const [autoAudit, setAutoAudit] = useState(false);

  // Telemetría: error y fase por activo/frame, más el registro de actividad.
  const [assetErrors, setAssetErrors] = useState<Record<string, string>>({});
  const [assetPhase, setAssetPhase] = useState<Record<string, string>>({});
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  const [activityOpen, setActivityOpen] = useState(false);

  // Cancelación: un AbortController y el job de Kaggle por tarjeta.
  const assetAborts = useRef<Record<string, AbortController>>({});
  const assetJobIds = useRef<Record<string, string>>({});

  const pushActivity = useCallback((tone: ActivityEntry["tone"], text: string) => {
    const entry: ActivityEntry = {
      id: uid("log"),
      time: new Date().toLocaleTimeString([], { hour12: false }),
      tone,
      text,
    };
    setActivity((prev) => [...prev.slice(-249), entry]);
  }, []);

  const setAssetError = useCallback((key: string, message: string) => {
    setAssetErrors((prev) => ({ ...prev, [key]: message }));
  }, []);

  const clearAssetError = useCallback((key: string) => {
    setAssetErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const setPhase = useCallback((key: string, text: string) => {
    setAssetPhase((prev) => ({ ...prev, [key]: text }));
  }, []);

  const clearPhase = useCallback((key: string) => {
    setAssetPhase((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  /* ------------------------- Nodos GPU ------------------------- */

  const refreshNodes = useCallback(async () => {
    setNodes((prev) => ({ ...prev, loading: true }));
    const [wan, sad] = await Promise.all([
      fetch("/api/wan/status")
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetch("/api/modes/rpg/node/status")
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ]);
    setNodes({
      wan: Boolean(wan?.online),
      sadtalker: Boolean(sad?.online),
      loading: false,
    });
  }, []);

  useEffect(() => {
    void refreshNodes();
    const timer = window.setInterval(() => void refreshNodes(), 25_000);
    return () => window.clearInterval(timer);
  }, [refreshNodes]);

  async function shutdownNodes() {
    if (busy) return;
    setBusy("shutdown");
    setError(null);
    try {
      await Promise.all([
        fetch("/api/wan/shutdown", { method: "POST" }).catch(() => null),
        fetch("/api/modes/rpg/node/shutdown", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "USER_MANUAL_SHUTDOWN" }),
        }).catch(() => null),
      ]);
      await refreshNodes();
    } finally {
      setBusy(null);
    }
  }

  /* ------------------------- Edición del episodio ------------------------- */

  /** Aplica un cambio al episodio. `patch` lo guarda y sincroniza solo. */
  const updateEpisode = useCallback(
    (mutate: (plan: RpgEpisodePlan) => RpgEpisodePlan) => {
      patch((prev) => {
        const current = (prev.gameState as RpgGameState | undefined)?.lastEpisode;
        if (!current) return {};
        return {
          gameState: {
            ...(prev.gameState as RpgGameState),
            lastEpisode: mutate(current),
          },
        };
      });
    },
    [patch]
  );

  const updateScene = (sceneNum: number, changes: Partial<RpgSceneNode>) => {
    updateEpisode((plan) => ({
      ...plan,
      scenes: plan.scenes.map((scene) =>
        scene.sceneNum === sceneNum ? { ...scene, ...changes } : scene
      ),
    }));
  };

  const updateSceneAudio = (sceneNum: number, changes: Partial<RpgSceneAudio>) => {
    updateEpisode((plan) => ({
      ...plan,
      scenes: plan.scenes.map((scene) =>
        scene.sceneNum === sceneNum ? { ...scene, audio: { ...scene.audio, ...changes } } : scene
      ),
    }));
  };

  function addScene(act: RpgSceneNode["act"]) {
    if (!episode) return;
    const sceneNum = Math.max(0, ...episode.scenes.map((s) => s.sceneNum)) + 1;
    const firstChar = episode.assetsManifest.characters[0]?.id;
    const firstSet = episode.assetsManifest.sets[0]?.id || "";
    const scene: RpgSceneNode = {
      sceneNum,
      act,
      renderMode: act === "decision_climax" ? "talking_portrait" : "wan_chained",
      setId: firstSet,
      characterIds: firstChar ? [firstChar] : [],
      propIds: [],
      durationSec: 12,
      wanClipsCount: 3,
      initialImagePrompt: "",
      chainMotionPrompts: [],
      cameraMotion: "Plano fijo",
      audio: {
        voiceType: "narrator",
        spokenText: "",
        sfxTags: [],
        aiMusicPrompt: `${episode.campaignState.globalVisualStyle} Original cinematic score, no vocals.`,
        musicMood: "Neutro",
      },
    };
    updateEpisode((plan) => ({ ...plan, scenes: [...plan.scenes, scene] }));
  }

  function removeScene(sceneNum: number) {
    updateEpisode((plan) => ({
      ...plan,
      scenes: plan.scenes.filter((scene) => scene.sceneNum !== sceneNum),
    }));
  }

  function moveScene(sceneNum: number, direction: -1 | 1) {
    updateEpisode((plan) => {
      const index = plan.scenes.findIndex((scene) => scene.sceneNum === sceneNum);
      const target = index + direction;
      if (index < 0 || target < 0 || target >= plan.scenes.length) return plan;
      const scenes = [...plan.scenes];
      const [moved] = scenes.splice(index, 1);
      scenes.splice(target, 0, moved);
      return { ...plan, scenes };
    });
  }

  /* ------------------------- Biblia visual ------------------------- */

  const saveAssetUrl = (kind: RpgAssetKind, id: string, url: string) => {
    patch((prev) => {
      const state = prev.gameState as RpgGameState | undefined;
      if (!state) return {};
      const assetUrls = state.assetUrls || { characters: {}, sets: {}, props: {} };
      return {
        gameState: {
          ...state,
          assetUrls: { ...assetUrls, [kind]: { ...assetUrls[kind], [id]: url } },
        },
      };
    });
  };

  const saveSceneFrame = (sceneNum: number, url: string) => {
    patch((prev) => {
      const state = prev.gameState as RpgGameState | undefined;
      if (!state) return {};
      return {
        gameState: { ...state, sceneFrames: { ...(state.sceneFrames || {}), [String(sceneNum)]: url } },
      };
    });
  };

  const aspectFor = (kind: RpgAssetKind): string => {
    const planAspect = episode?.seoSocial?.aspectRatio || project.format || "9:16";
    if (kind === "props") return "1:1";
    if (kind === "sets") return planAspect;
    return planAspect === "16:9" ? "16:9" : "9:16";
  };

  /**
   * Genera un activo con telemetría completa. Devuelve `true` solo si la URL
   * quedó guardada en `gameState.assetUrls`. Nunca falla en silencio.
   */
  async function runAssetGeneration(kind: RpgAssetKind, id: string, prompt: string): Promise<boolean> {
    const key = `${kind}:${id}`;
    if (!prompt.trim()) {
      const message = "Este activo no tiene prompt. Escribe una descripción o sube tu propia imagen.";
      setAssetError(key, message);
      setError(`${key}: ${message}`);
      pushActivity("error", `${key} · ${message}`);
      return false;
    }

    const aspect = aspectFor(kind);
    const startedAt = Date.now();
    let shortJob = "—";
    const controller = new AbortController();
    assetAborts.current[key] = controller;

    setError(null);
    clearAssetError(key);
    setBusyAsset(key);
    setPhase(key, "Despachando a Kaggle...");
    pushActivity("info", `POST /api/generate/image · ${key} · ${aspect} · ${RPG_IMAGE_ENGINE_MODE}`);

    try {
      const url = await generateImage(
        prompt,
        aspect,
        undefined,
        undefined,
        controller.signal,
        (status) => {
          setPhase(key, statusText(status, shortJob));
          pushActivity("info", `${key} · sondéo job ${shortJob}: ${status || "sin estado"}`);
        },
        undefined,
        false,
        "rpg",
        RPG_IMAGE_ENGINE_MODE,
        (jobId) => {
          shortJob = shortJobId(jobId);
          assetJobIds.current[key] = jobId;
          pushActivity("info", `${key} · job Kaggle ${jobId}`);
        }
      );

      if (!url || typeof url !== "string") {
        throw new Error("El job terminó sin devolver `imageUrl` ni `output_url`.");
      }

      setPhase(key, "Guardando en R2...");
      saveAssetUrl(kind, id, url);
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      pushActivity("ok", `${key} · guardado en gameState.assetUrls (${seconds}s)`);
      return true;
    } catch (err: any) {
      const cancelled = controller.signal.aborted;
      const message = cancelled ? "Cancelado por el usuario." : errorDetail(err);
      setAssetError(key, message);
      if (!cancelled) setError(`${key}: ${message}`);
      pushActivity(cancelled ? "info" : "error", `${key} · ${message}`);
      return false;
    } finally {
      delete assetAborts.current[key];
      delete assetJobIds.current[key];
      setBusyAsset(null);
      clearPhase(key);
    }
  }

  /**
   * Cancela una generación en curso: aborta el sondeo local, marca el job como
   * `cancelled` en Supabase (POST /api/jobs/:id con action=cancel) y libera la
   * tarjeta al instante. El servidor intenta detener la sesión de Kaggle.
   */
  async function cancelGeneration(key: string) {
    const controller = assetAborts.current[key];
    const jobId = assetJobIds.current[key];
    delete assetAborts.current[key];
    delete assetJobIds.current[key];

    if (controller) controller.abort();
    setBusyAsset(null);
    clearPhase(key);
    setAssetError(key, "Cancelado por el usuario.");
    pushActivity(
      "info",
      `${key} · cancelación pedida${jobId ? ` (job ${shortJobId(jobId)})` : ""}`
    );

    if (jobId) {
      await cancelVideoJob(jobId).catch(() => null);
    }
  }

  function generateAsset(kind: RpgAssetKind, id: string) {
    if (!episode) return;
    const asset = (episode.assetsManifest[kind] as any[]).find((item) => item.id === id);
    if (!asset) return;
    void runAssetGeneration(
      kind,
      id,
      rpgAssetPrompt(kind, asset, episode.campaignState.globalVisualStyle)
    );
  }

  async function generateBible() {
    if (!episode || busyAsset || assetProgress) return;
    const jobs: { kind: RpgAssetKind; id: string; prompt: string }[] = [
      ...episode.assetsManifest.characters.map((item) => ({
        kind: "characters" as const,
        id: item.id,
        prompt: rpgAssetPrompt("characters", item, episode.campaignState.globalVisualStyle),
      })),
      ...episode.assetsManifest.sets.map((item) => ({
        kind: "sets" as const,
        id: item.id,
        prompt: rpgAssetPrompt("sets", item, episode.campaignState.globalVisualStyle),
      })),
      ...episode.assetsManifest.props.map((item) => ({
        kind: "props" as const,
        id: item.id,
        prompt: rpgAssetPrompt("props", item, episode.campaignState.globalVisualStyle),
      })),
    ];
    if (jobs.length === 0) {
      const message = "La Biblia Visual no tiene activos que generar.";
      setError(message);
      pushActivity("error", message);
      return;
    }

    setError(null);
    setAssetProgress({ done: 0, total: jobs.length });
    pushActivity("info", `Lote Biblia Visual: ${jobs.length} activo(s)`);
    let failures = 0;
    try {
      for (let index = 0; index < jobs.length; index += 1) {
        const item = jobs[index];
        const ok = await runAssetGeneration(item.kind, item.id, item.prompt);
        if (!ok) failures += 1;
        setAssetProgress({ done: index + 1, total: jobs.length });
      }
    } finally {
      setAssetProgress(null);
    }
    pushActivity(
      failures ? "error" : "ok",
      `Lote Biblia Visual terminado: ${jobs.length - failures}/${jobs.length} con imagen.`
    );
  }

  /* ------------------------- Lote único (1 sesión de Kaggle) ------------------------- */

  const bulkCandidates = useMemo<BulkCandidate[]>(() => {
    if (!episode) return [];
    const style = episode.campaignState.globalVisualStyle;
    const urls = gameState?.assetUrls;
    const frames = gameState?.sceneFrames || {};
    const list: BulkCandidate[] = [];
    for (const item of episode.assetsManifest.characters) {
      list.push({
        key: `characters:${item.id}`,
        kind: "characters",
        id: item.id,
        group: "Personajes",
        label: item.name,
        prompt: rpgAssetPrompt("characters", item, style),
        hasImage: Boolean(urls?.characters?.[item.id]),
      });
    }
    for (const item of episode.assetsManifest.sets) {
      list.push({
        key: `sets:${item.id}`,
        kind: "sets",
        id: item.id,
        group: "Sets / Locaciones",
        label: item.name,
        prompt: rpgAssetPrompt("sets", item, style),
        hasImage: Boolean(urls?.sets?.[item.id]),
      });
    }
    for (const item of episode.assetsManifest.props) {
      list.push({
        key: `props:${item.id}`,
        kind: "props",
        id: item.id,
        group: "Props / Objetos",
        label: item.name,
        prompt: rpgAssetPrompt("props", item, style),
        hasImage: Boolean(urls?.props?.[item.id]),
      });
    }
    for (const scene of episode.scenes) {
      const prompt = (scene.initialImagePrompt || "").trim();
      if (!prompt) continue;
      const characterId = scene.speakingCharacterId || scene.characterIds[0];
      list.push({
        key: `frame:${scene.sceneNum}`,
        kind: "frames",
        id: String(scene.sceneNum),
        sceneNum: scene.sceneNum,
        group: "Frames iniciales de escena",
        label: `Escena ${scene.sceneNum}`,
        prompt,
        hasImage: Boolean(frames[String(scene.sceneNum)]),
        references: {
          character: characterId ? urls?.characters?.[characterId] : undefined,
          location: scene.setId ? urls?.sets?.[scene.setId] : undefined,
          prop: scene.propIds[0] ? urls?.props?.[scene.propIds[0]] : undefined,
        },
      });
    }
    return list;
  }, [episode, gameState]);

  const bulkGroups = useMemo(() => {
    const order = ["Personajes", "Sets / Locaciones", "Props / Objetos", "Frames iniciales de escena"];
    return order
      .map((name) => ({ name, items: bulkCandidates.filter((item) => item.group === name) }))
      .filter((group) => group.items.length > 0);
  }, [bulkCandidates]);

  const bulkCount = bulkCandidates.filter((item) => bulkSelection.includes(item.key)).length;

  const toggleBulkItem = (key: string) =>
    setBulkSelection((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]
    );

  const selectAllEmptyBulk = () =>
    setBulkSelection(
      bulkCandidates
        .filter((item) => !item.hasImage)
        .slice(0, 12)
        .map((item) => item.key)
    );

  /**
   * Envía toda la selección en UNA sola petición: Kaggle arranca la GPU una vez,
   * carga Playground v2.5 una vez y procesa las imágenes en serie.
   */
  async function generateSelectedBatch() {
    if (!episode || bulkRunning) return;
    const selected = bulkCandidates.filter((item) => bulkSelection.includes(item.key));
    if (selected.length === 0) {
      const message = "Elige al menos un activo o frame para el lote.";
      setError(message);
      pushActivity("error", message);
      return;
    }

    const capped = selected.slice(0, 12);
    const aspect = episode.seoSocial?.aspectRatio || project.format || "9:16";
    const startedAt = Date.now();
    const controller = new AbortController();
    let shortJob = "—";

    setError(null);
    setBulkOpen(false);
    setBulkRunning(true);
    setBulkBusy(capped.map((item) => item.key));

    for (const item of capped) {
      clearAssetError(item.key);
      assetAborts.current[item.key] = controller;
      setPhase(item.key, "En cola del lote...");
    }

    pushActivity(
      "info",
      `POST /api/generate/image · lote de ${capped.length} imagen(es) · ${aspect} · ${RPG_IMAGE_ENGINE_MODE} · 1 sola sesión de Kaggle`
    );

    try {
      const urls = await generateImageBatch(
        capped.map((item) => ({
          shotId: item.key,
          prompt: item.prompt,
          references: item.references,
          strength: item.kind === "frames" ? 0.55 : undefined,
        })),
        aspect,
        controller.signal,
        (status) => {
          for (const item of capped) setPhase(item.key, statusText(status, shortJob));
          pushActivity("info", `Lote · job ${shortJob}: ${status || "sin estado"}`);
        },
        "rpg",
        RPG_IMAGE_ENGINE_MODE,
        (jobId) => {
          shortJob = shortJobId(jobId);
          for (const item of capped) assetJobIds.current[item.key] = jobId;
          pushActivity("info", `Lote · job Kaggle ${jobId} (${capped.length} imágenes, 1 sesión)`);
        }
      );

      let saved = 0;
      capped.forEach((item, index) => {
        const url = urls[index];
        if (!url || typeof url !== "string") {
          setAssetError(item.key, "El lote terminó sin URL para este ítem.");
          return;
        }
        setPhase(item.key, "Guardando en R2...");
        if (item.kind === "frames" && item.sceneNum != null) {
          saveSceneFrame(item.sceneNum, url);
        } else {
          saveAssetUrl(item.kind as RpgAssetKind, item.id, url);
        }
        saved += 1;
      });

      const seconds = Math.round((Date.now() - startedAt) / 1000);
      pushActivity(
        saved === capped.length ? "ok" : "error",
        `Lote terminado: ${saved}/${capped.length} imágenes en 1 sola sesión (${seconds}s).`
      );
      if (saved !== capped.length) {
        setError(`El lote entregó ${saved}/${capped.length} imágenes. Revisa las tarjetas marcadas.`);
      }
    } catch (err: any) {
      const cancelled = controller.signal.aborted;
      const message = cancelled ? "Cancelado por el usuario." : errorDetail(err);
      for (const item of capped) setAssetError(item.key, message);
      if (!cancelled) setError(`Lote: ${message}`);
      pushActivity(cancelled ? "info" : "error", `Lote · ${message}`);
    } finally {
      for (const item of capped) {
        delete assetAborts.current[item.key];
        delete assetJobIds.current[item.key];
        clearPhase(item.key);
      }
      setBulkBusy([]);
      setBulkRunning(false);
    }
  }

  /** Corta el lote completo: aborta el sondeo y pide la cancelación del job. */
  async function cancelBatch() {
    const keys = [...bulkBusy];
    const jobId = keys.map((key) => assetJobIds.current[key]).find(Boolean);
    const controller = keys.map((key) => assetAborts.current[key]).find(Boolean);

    if (controller && !controller.signal.aborted) controller.abort();
    for (const key of keys) {
      delete assetAborts.current[key];
      delete assetJobIds.current[key];
      clearPhase(key);
      setAssetError(key, "Cancelado por el usuario.");
    }
    pushActivity("info", `Lote · cancelación pedida${jobId ? ` (job ${shortJobId(jobId)})` : ""}`);

    if (jobId) await cancelVideoJob(jobId).catch(() => null);
  }

  async function uploadAsset(kind: RpgAssetKind, id: string, file: File) {
    const key = `${kind}:${id}`;
    setBusyAsset(key);
    clearAssetError(key);
    setError(null);
    pushActivity("info", `${key} · subiendo imagen propia (${Math.round(file.size / 1024)} KB)`);
    try {
      const url = await uploadImageFile(file);
      saveAssetUrl(kind, id, url);
      pushActivity("ok", `${key} · imagen propia guardada`);
    } catch (err: any) {
      const message = errorDetail(err);
      setAssetError(key, message);
      setError(`${key}: ${message}`);
      pushActivity("error", `${key} · ${message}`);
    } finally {
      setBusyAsset(null);
    }
  }

  async function generateSceneFrame(scene: RpgSceneNode) {
    if (!episode) return;
    const key = `frame:${scene.sceneNum}`;
    const prompt = (scene.initialImagePrompt || "").trim();
    if (!prompt) {
      const message = "Esta escena no tiene prompt visual. Escríbelo antes de generar el frame.";
      setAssetError(key, message);
      setError(`${key}: ${message}`);
      pushActivity("error", `${key} · ${message}`);
      return;
    }

    const characterId = scene.speakingCharacterId || scene.characterIds[0];
    const references = {
      character: characterId ? gameState?.assetUrls?.characters?.[characterId] : undefined,
      location: gameState?.assetUrls?.sets?.[scene.setId],
      prop: scene.propIds[0] ? gameState?.assetUrls?.props?.[scene.propIds[0]] : undefined,
    };
    const refCount = Object.values(references).filter(Boolean).length;
    const startedAt = Date.now();
    let shortJob = "—";

    const controller = new AbortController();
    assetAborts.current[key] = controller;

    setBusyAsset(key);
    clearAssetError(key);
    setError(null);
    setPhase(key, "Despachando a Kaggle...");
    pushActivity(
      "info",
      `POST /api/generate/image · ${key} · ${episode.seoSocial.aspectRatio} · ${refCount} referencia(s)`
    );

    try {
      const url = await generateImage(
        prompt,
        episode.seoSocial.aspectRatio,
        references,
        undefined,
        controller.signal,
        (status) => {
          setPhase(key, statusText(status, shortJob));
          pushActivity("info", `${key} · sondéo job ${shortJob}: ${status || "sin estado"}`);
        },
        undefined,
        false,
        "rpg",
        RPG_IMAGE_ENGINE_MODE,
        (jobId) => {
          shortJob = shortJobId(jobId);
          assetJobIds.current[key] = jobId;
          pushActivity("info", `${key} · job Kaggle ${jobId}`);
        }
      );

      if (!url || typeof url !== "string") {
        throw new Error("El job terminó sin devolver `imageUrl` ni `output_url`.");
      }

      setPhase(key, "Guardando en R2...");
      saveSceneFrame(scene.sceneNum, url);
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      pushActivity("ok", `${key} · guardado en gameState.sceneFrames (${seconds}s)`);
    } catch (err: any) {
      const cancelled = controller.signal.aborted;
      const message = cancelled ? "Cancelado por el usuario." : errorDetail(err);
      setAssetError(key, message);
      if (!cancelled) setError(`${key}: ${message}`);
      pushActivity(cancelled ? "info" : "error", `${key} · ${message}`);
    } finally {
      delete assetAborts.current[key];
      delete assetJobIds.current[key];
      setBusyAsset(null);
      clearPhase(key);
    }
  }

  async function uploadSceneFrame(sceneNum: number, file: File) {
    const key = `frame:${sceneNum}`;
    setBusyAsset(key);
    clearAssetError(key);
    setError(null);
    pushActivity("info", `${key} · subiendo frame propio (${Math.round(file.size / 1024)} KB)`);
    try {
      saveSceneFrame(sceneNum, await uploadImageFile(file));
      pushActivity("ok", `${key} · frame propio guardado`);
    } catch (err: any) {
      const message = errorDetail(err);
      setAssetError(key, message);
      setError(`${key}: ${message}`);
      pushActivity("error", `${key} · ${message}`);
    } finally {
      setBusyAsset(null);
    }
  }

  /* ------------------------- Auditor de coherencia ------------------------- */

  const runAudit = () => {
    if (!episode) return;
    setAutoAudit(true);
    setIssues(auditRpgEpisode(episode, gameState));
  };

  useEffect(() => {
    if (!autoAudit || !episode) return;
    const timer = window.setTimeout(() => setIssues(auditRpgEpisode(episode, gameState)), 900);
    return () => window.clearTimeout(timer);
  }, [autoAudit, episode, gameState]);

  function implementSuggestion(suggestion: RpgAssetSuggestion) {
    updateEpisode((plan) => addAssetToManifest(plan, suggestion));
    setIssues((prev) => (prev ? prev.filter((i) => i.suggestion?.id !== suggestion.id) : prev));
    void runAssetGeneration(suggestion.kind, suggestion.id, suggestion.imagePrompt);
  }

  /* ------------------------- Render ------------------------- */

  const stopPolling = () => {
    if (pollRef.current) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  useEffect(() => () => stopPolling(), []);

  async function startRender() {
    if (busy || !episode) return;
    setBusy("render");
    setError(null);
    try {
      const res = await fetch("/api/modes/rpg/render-episode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: project.id, episodePlan: episode }),
      });
      const data = await res.json();
      if (!res.ok || !data?.jobId) {
        throw new Error(data?.error || "No se pudo iniciar el render.");
      }

      setJob({
        jobId: data.jobId,
        status: "queued",
        phase: "queued",
        progress: 0,
        message: "Episodio aceptado.",
        masterVideoUrl: null,
        error: null,
      });

      stopPolling();
      pollRef.current = window.setInterval(async () => {
        try {
          const statusRes = await fetch(`/api/modes/rpg/status/${data.jobId}`);
          if (!statusRes.ok) return;
          const status = await statusRes.json();
          setJob({
            jobId: data.jobId,
            status: status.status,
            phase: status.phase,
            progress: Number(status.progress) || 0,
            message: status.message || "",
            masterVideoUrl: status.masterVideoUrl || null,
            error: status.error || null,
          });

          if (status.masterVideoUrl) {
            patch((prev) => ({
              gameState: { ...(prev.gameState as RpgGameState), masterVideoUrl: status.masterVideoUrl },
            }));
          }
          if (
            status.status === "completed" ||
            status.status === "failed" ||
            status.status === "cancelled"
          ) {
            stopPolling();
            setBusy(null);
            if (status.status === "failed") setError(status.error || "El render falló.");
            if (status.status === "cancelled") setError("Cancelado por el usuario.");
          }
        } catch {
          /* un fallo de red no corta el sondeo */
        }
      }, 3500);
    } catch (err: any) {
      setError(err?.message || "No se pudo iniciar el render.");
      setBusy(null);
    }
  }

  /** Cancela el episodio: corta el sondeo y marca el job como cancelado. */
  async function cancelRender() {
    const jobId = job?.jobId;
    stopPolling();
    setBusy(null);
    setJob((prev) =>
      prev
        ? {
            ...prev,
            status: "cancelled",
            phase: "failed",
            message: "Cancelado por el usuario.",
            error: "Cancelado por el usuario.",
          }
        : prev
    );
    setError("Cancelado por el usuario.");
    pushActivity(
      "info",
      `Render maestro · cancelación pedida${jobId ? ` (job ${shortJobId(jobId)})` : ""}`
    );
    if (jobId) await cancelVideoJob(jobId).catch(() => null);
  }

  /* ------------------------- Decisión ------------------------- */

  async function applyChoice(choice: RpgChoiceOption) {
    if (busy || !gameState) return;
    setBusy("choice");
    setError(null);
    setAppliedLetter(choice.letter);
    try {
      const resolveRes = await fetch("/api/modes/rpg/resolve-choice", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gameState, letter: choice.letter, choice }),
      });
      const resolved = await resolveRes.json();
      if (!resolveRes.ok || !resolved?.gameState) {
        throw new Error(resolved?.error || "No se pudo aplicar la decisión.");
      }

      const nextGame: RpgGameState = {
        ...resolved.gameState,
        lastEpisode: episode,
      };
      patch({ gameState: nextGame });

      // Episodio N+1 con toda la memoria de consecuencias inyectada.
      const chatRes = await fetch("/api/modes/rpg/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: { ...project, gameState: nextGame },
          brief: resolved.nextEpisodeSeed,
          previousCampaignState: nextGame,
          selectedChoice: choice,
          episodeSeed: resolved.nextEpisodeSeed,
          format: project.format,
          action: "generate_episode",
        }),
      });
      const chatData = await chatRes.json();
      if (!chatRes.ok || !chatData?.episodePlan) {
        throw new Error(chatData?.error || "El Director no pudo escribir el siguiente episodio.");
      }

      const plan: RpgEpisodePlan = chatData.episodePlan;
      const stamp = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const messages: ChatMessage[] = [
        {
          id: uid("msg"),
          role: "user",
          content: `Decisión ${choice.letter}: ${choice.title}`,
          timestamp: stamp,
        },
        {
          id: uid("msg"),
          role: "assistant",
          content:
            chatData.reply ||
            `Episodio ${plan.campaignState.episodeNumber} listo: ${plan.scenes.length} escenas y 3 decisiones.`,
          timestamp: stamp,
        },
      ];

      patch((prev) => ({
        gameState: {
          ...(chatData.gameState || plan.campaignState),
          lastEpisode: plan,
        } as RpgGameState,
        chat: [...prev.chat, ...messages],
      }));

      onOpenChat();
    } catch (err: any) {
      setError(err?.message || "No se pudo preparar el siguiente episodio.");
      setAppliedLetter(null);
    } finally {
      setBusy(null);
    }
  }

  /* ------------------------- Derivados ------------------------- */

  const stats = gameState?.hudStats || [];
  const statValue = (key?: string) =>
    key ? Number(stats.find((s) => s.key === key)?.value ?? 0) : 0;

  const scenesByAct = useMemo(() => {
    const map: Record<string, RpgSceneNode[]> = { hook: [], confrontation: [], decision_climax: [] };
    for (const scene of episode?.scenes || []) {
      (map[scene.act] || map.confrontation).push(scene);
    }
    return map;
  }, [episode]);

  const masterVideoUrl = job?.masterVideoUrl || gameState?.masterVideoUrl || null;
  const aspect = episode?.seoSocial?.aspectRatio || (project.format as "9:16" | "16:9" | "1:1") || "9:16";
  // Imágenes en vuelo del cliente: activo/frame suelto, lote de la Biblia Visual
  // o fase de activos del render maestro.
  const imageQueue = bulkBusy.length
    ? bulkBusy.length
    : assetProgress
    ? Math.max(assetProgress.total - assetProgress.done, 1)
    : busyAsset
      ? 1
      : job && (job.status === "running" || job.status === "queued") && job.phase === "assets"
        ? 1
        : 0;
  const failedCount = Object.keys(assetErrors).length;
  const auditErrors = (issues || []).filter((i) => i.severity === "error").length;
  const auditWarnings = (issues || []).filter((i) => i.severity === "warning").length;

  /* ------------------------- Render UI ------------------------- */

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-ink-950">
      <header className="shrink-0 border-b border-zinc-800/70 px-3.5 sm:px-6 pt-3 sm:pt-4 pb-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <button
              onClick={onBackToChat}
              className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-zinc-500 transition hover:text-zinc-300"
            >
              <ArrowLeft size={12} /> Volver al chat
            </button>
            <div className="flex items-center gap-2">
              <span className="rounded-md bg-purple-500/15 px-2 py-0.5 text-[10.5px] font-bold uppercase tracking-wider text-purple-300">
                RPG Interactivo
              </span>
              <span className="text-[11px] text-zinc-500">
                Episodio #{gameState?.episodeNumber ?? 1}
              </span>
            </div>
            <h1 className="mt-1 truncate font-display text-lg sm:text-xl font-semibold text-white">
              {episode?.episodeTitle || project.title || project.name || "Campaña sin título"}
            </h1>
            <p className="mt-0.5 max-w-2xl truncate text-[11.5px] text-zinc-500">
              {gameState?.universeGenre || "Define el género en el chat del Director RPG."}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <NodePill
              label="Wan Video"
              online={nodes.wan}
              loading={nodes.loading}
              onRefresh={refreshNodes}
            />
            <NodePill
              label="SadTalker"
              online={nodes.sadtalker}
              loading={nodes.loading}
              onRefresh={refreshNodes}
            />
            <ImageEnginePill
              model={RPG_IMAGE_MODEL}
              engineMode={RPG_IMAGE_ENGINE_MODE}
              queue={imageQueue}
            />
            <button
              onClick={shutdownNodes}
              disabled={busy === "shutdown" || (!nodes.wan && !nodes.sadtalker)}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-300 transition hover:border-red-500/50 hover:text-red-300 disabled:opacity-40"
              title="Apagar los nodos GPU y conservar cuota"
            >
              {busy === "shutdown" ? <Spinner size={11} /> : <Power size={11} />}
              Apagar GPU
            </button>
          </div>
        </div>

        {/* HUD vivo */}
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {stats.length === 0 && (
            <span className="text-[11.5px] text-zinc-500">
              Sin HUD todavía: pide el primer episodio en el chat.
            </span>
          )}
          {stats.map((stat) => (
            <span
              key={stat.key}
              className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/70 px-2.5 py-1 text-[11.5px] text-zinc-200"
            >
              <span>{stat.icon}</span>
              <span className="text-zinc-400">{stat.label}</span>
              <span className="font-mono font-semibold text-white">
                {stat.value}
                {stat.maxValue ? <span className="text-zinc-500">/{stat.maxValue}</span> : null}
              </span>
            </span>
          ))}
          {Object.entries(gameState?.affinities || {}).map(([id, value]) => (
            <span
              key={id}
              className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-2.5 py-1 text-[11px] text-rose-200"
              title="Afinidad con personaje"
            >
              {id.replace("chr-", "")} {value > 0 ? `+${value}` : value}
            </span>
          ))}
          {(gameState?.flags || []).slice(0, 6).map((flag) => (
            <span
              key={flag}
              className="rounded-lg border border-zinc-800 bg-zinc-900/50 px-2 py-1 text-[10.5px] text-zinc-400"
              title="Bandera narrativa"
            >
              #{flag}
            </span>
          ))}
        </div>
      </header>

      {/* Consola de actividad: audita sin abrir DevTools. */}
      <div className="pointer-events-none fixed bottom-3 right-3 z-40 flex w-[min(92vw,430px)] flex-col items-end gap-2">
        {activityOpen && (
          <div className="pointer-events-auto w-full overflow-hidden rounded-xl border border-zinc-700 bg-ink-950/95 shadow-2xl backdrop-blur">
            <div className="flex items-center justify-between border-b border-zinc-800 px-2.5 py-1.5">
              <span className="flex items-center gap-1.5 text-[11px] font-bold text-zinc-200">
                <Activity size={11} className="text-sky-300" /> Registro de actividad
                <span className="rounded bg-zinc-800 px-1 text-[9.5px] font-semibold text-zinc-400">
                  {activity.length}
                </span>
              </span>
              <div className="flex items-center gap-1">
                <button
                  onClick={() => setActivity([])}
                  title="Vaciar registro"
                  className="rounded border border-zinc-700 p-1 text-zinc-400 transition hover:text-white"
                >
                  <Trash2 size={10} />
                </button>
                <button
                  onClick={() => setActivityOpen(false)}
                  title="Minimizar registro"
                  className="rounded border border-zinc-700 p-1 text-zinc-400 transition hover:text-white"
                >
                  <ArrowDown size={10} />
                </button>
              </div>
            </div>
            <div className="max-h-56 overflow-y-auto px-2.5 py-2 font-mono text-[10px] leading-relaxed">
              {activity.length === 0 ? (
                <p className="text-zinc-600">Sin eventos todavía.</p>
              ) : (
                activity
                  .slice()
                  .reverse()
                  .map((entry) => (
                    <div key={entry.id} className="flex gap-1.5">
                      <span className="shrink-0 text-zinc-600">{entry.time}</span>
                      <span
                        className={
                          entry.tone === "error"
                            ? "break-words text-red-400"
                            : entry.tone === "ok"
                              ? "break-words text-emerald-400"
                              : "break-words text-zinc-300"
                        }
                      >
                        {entry.text}
                      </span>
                    </div>
                  ))
              )}
            </div>
          </div>
        )}
        <button
          onClick={() => setActivityOpen((open) => !open)}
          className="pointer-events-auto flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900/95 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-200 shadow-lg transition hover:border-sky-400/60"
        >
          <Activity size={11} className="text-sky-300" /> Registro de actividad
          {failedCount > 0 && (
            <span className="rounded bg-red-500/20 px-1 text-[9.5px] font-bold text-red-300">
              {failedCount}
            </span>
          )}
          {activityOpen ? <ArrowDown size={10} /> : <ArrowUp size={10} />}
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 sm:px-6 py-4 pb-28 sm:pb-8">
        <div className="mx-auto max-w-6xl space-y-5">
          {error && (
            <div className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/5 px-3 py-2.5 text-[11.5px] text-red-300">
              <TriangleAlert size={13} className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">
                {error}
                {failedCount > 0 ? ` · ${failedCount} tarjeta(s) con error` : ""}
              </span>
              <button
                onClick={() => setActivityOpen(true)}
                className="shrink-0 rounded border border-red-500/40 px-1.5 py-0.5 text-[10px] font-semibold text-red-200 transition hover:bg-red-500/15"
              >
                Ver registro
              </button>
            </div>
          )}

          {!episode && (
            <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-6">
              <div className="flex items-center gap-2 text-purple-300">
                <Sparkles size={15} />
                <span className="text-[11px] font-semibold uppercase tracking-[0.16em]">
                  Campaña sin episodio
                </span>
              </div>
              <h2 className="mt-2 font-display text-xl text-white">
                Pide el Episodio 1 en el chat del Director RPG
              </h2>
              <p className="mt-1.5 max-w-xl text-[12.5px] leading-relaxed text-zinc-400">
                El Director escribe los tres actos, el HUD, los activos y las opciones A/B/C.
                Cuando el episodio exista, aquí aparecen la biblia visual, el render y las decisiones.
              </p>
              <button
                onClick={onOpenChat}
                className="mt-4 rounded-xl bg-signal px-3.5 py-2 text-[12px] font-bold text-black transition hover:bg-lime-300"
              >
                Abrir chat del Director
              </button>
            </div>
          )}

          {episode && (
            <>
              {/* 1. Editor del episodio */}
              <section className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SectionTitle icon={<Wand2 size={14} />} title="Editor del episodio" />
                  <span className="text-[10.5px] text-zinc-500">
                    Cada cambio se guarda en el proyecto y se sincroniza solo.
                  </span>
                </div>
                <div className="mt-3 grid gap-3 md:grid-cols-2">
                  <label className="space-y-1">
                    <span className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-500">
                      Título
                    </span>
                    <input
                      className="field w-full text-[12px]"
                      value={episode.episodeTitle}
                      onChange={(e) =>
                        updateEpisode((plan) => ({ ...plan, episodeTitle: e.target.value }))
                      }
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-500">
                      Género
                    </span>
                    <input
                      className="field w-full text-[12px]"
                      value={episode.campaignState.universeGenre}
                      onChange={(e) =>
                        updateEpisode((plan) => ({
                          ...plan,
                          campaignState: { ...plan.campaignState, universeGenre: e.target.value },
                        }))
                      }
                    />
                  </label>
                  <label className="space-y-1 md:col-span-2">
                    <span className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-500">
                      Sinopsis
                    </span>
                    <textarea
                      className="field min-h-[62px] w-full resize-y text-[12px] leading-relaxed"
                      value={episode.synopsis ?? episode.seoSocial.seoDescription}
                      onChange={(e) =>
                        updateEpisode((plan) => ({ ...plan, synopsis: e.target.value }))
                      }
                    />
                  </label>
                  <label className="space-y-1 md:col-span-2">
                    <span className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-500">
                      Estilo visual global
                    </span>
                    <textarea
                      className="field min-h-[52px] w-full resize-y text-[11.5px] leading-relaxed"
                      value={episode.campaignState.globalVisualStyle}
                      onChange={(e) =>
                        updateEpisode((plan) => ({
                          ...plan,
                          campaignState: { ...plan.campaignState, globalVisualStyle: e.target.value },
                        }))
                      }
                    />
                  </label>
                </div>
              </section>

              {/* 2. Biblia visual */}
              <section className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SectionTitle icon={<Users size={14} />} title="Biblia visual del episodio" />
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={runAudit}
                      className="flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-200 transition hover:border-purple-400/60 hover:text-white"
                    >
                      <ShieldCheck size={11} /> Auditar coherencia
                    </button>
                    <button
                      onClick={() => setBulkOpen((open) => !open)}
                      disabled={bulkRunning}
                      className="flex items-center gap-1.5 rounded-lg border border-signal/40 bg-signal/10 px-2.5 py-1.5 text-[11px] font-bold text-signal transition hover:bg-signal/20 disabled:opacity-40"
                      title="Elige activos y frames y genéralos en una sola sesión de Kaggle"
                    >
                      {bulkRunning ? <Spinner size={11} /> : <Sparkles size={11} />}
                      {bulkRunning
                        ? `Lote en vuelo (${bulkBusy.length})`
                        : "Generar lote"}
                      <ChevronDown size={11} />
                    </button>
                  </div>
                </div>
                {bulkOpen && (
                  <div className="mt-2 rounded-xl border border-zinc-700 bg-zinc-950/95 p-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                        Generar lote · 1 sesión de Kaggle
                      </span>
                      <button
                        onClick={selectAllEmptyBulk}
                        disabled={bulkRunning}
                        className="rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-[10px] font-semibold text-zinc-300 transition hover:border-signal/50 hover:text-white disabled:opacity-40"
                      >
                        Seleccionar todos los vacíos
                      </button>
                    </div>
                    <div className="mt-2 max-h-56 space-y-2 overflow-y-auto pr-1">
                      {bulkGroups.map((group) => (
                        <div key={group.name}>
                          <p className="text-[9.5px] font-bold uppercase tracking-wider text-zinc-500">
                            {group.name}
                          </p>
                          {group.items.map((item) => (
                            <label
                              key={item.key}
                              className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-[11px] text-zinc-300 transition hover:bg-zinc-900"
                            >
                              <input
                                type="checkbox"
                                checked={bulkSelection.includes(item.key)}
                                onChange={() => toggleBulkItem(item.key)}
                                disabled={bulkRunning}
                                className="h-3 w-3 accent-signal"
                              />
                              <span className="min-w-0 flex-1 truncate">{item.label}</span>
                              <span
                                className={`shrink-0 text-[9.5px] ${
                                  item.hasImage ? "text-emerald-400/80" : "text-zinc-600"
                                }`}
                              >
                                {item.hasImage ? "con imagen" : "vacío"}
                              </span>
                            </label>
                          ))}
                        </div>
                      ))}
                      {bulkGroups.length === 0 && (
                        <p className="text-[10.5px] text-zinc-600">
                          No hay activos ni frames con prompt visual.
                        </p>
                      )}
                    </div>
                    <p className="mt-1.5 text-[9.5px] leading-relaxed text-zinc-500">
                      Máximo 12 imágenes por lote. Kaggle arranca la GPU una vez y carga
                      Playground v2.5 una sola vez.
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <button
                        onClick={() => void generateSelectedBatch()}
                        disabled={bulkCount === 0 || bulkRunning || Boolean(busyAsset)}
                        className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-signal px-3 py-1.5 text-[11px] font-bold text-black transition hover:bg-lime-300 disabled:opacity-40"
                      >
                        {bulkRunning ? <Spinner size={11} /> : <Sparkles size={11} />}
                        {`Generar ${Math.min(bulkCount, 12)} imágenes en 1 lote`}
                      </button>
                      {bulkRunning && (
                        <button
                          onClick={() => void cancelBatch()}
                          className="rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-[11px] font-bold text-red-200 transition hover:bg-red-500/20"
                          title="Cortar el sondeo y cancelar el job en Kaggle"
                        >
                          Cancelar lote
                        </button>
                      )}
                      <button
                        onClick={() => setBulkOpen(false)}
                        className="rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-300 transition hover:text-white"
                      >
                        Cerrar
                      </button>
                    </div>
                  </div>
                )}
                <p className="mt-1 text-[10.5px] text-zinc-500">
                  Arrastra una imagen propia sobre cualquier tarjeta o genera solo ese activo.
                  Las URLs se guardan en <code className="text-zinc-400">gameState.assetUrls</code> y
                  el Autopilot las reutiliza.
                </p>
                <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {episode.assetsManifest.characters.map((character) => (
                    <AssetCard
                      key={character.id}
                      image={gameState?.assetUrls?.characters?.[character.id]}
                      title={character.name}
                      subtitle={character.role}
                      body={character.description}
                      tags={[
                        character.voiceId,
                        character.requiresLipSync ? "lip-sync" : "voz en off",
                      ]}
                      busy={busyAsset === `characters:${character.id}` || bulkBusy.includes(`characters:${character.id}`)}
                      dragging={draggingAsset === `characters:${character.id}`}
                      onDragState={(active) =>
                        setDraggingAsset(active ? `characters:${character.id}` : null)
                      }
                      onUpload={(file) => void uploadAsset("characters", character.id, file)}
                      onGenerate={() => generateAsset("characters", character.id)}
                      onRetry={() => generateAsset("characters", character.id)}
                      onCancel={() => void cancelGeneration(`characters:${character.id}`)}
                      phase={assetPhase[`characters:${character.id}`]}
                      errorMessage={assetErrors[`characters:${character.id}`]}
                    />
                  ))}
                  {episode.assetsManifest.sets.map((set) => (
                    <AssetCard
                      key={set.id}
                      image={gameState?.assetUrls?.sets?.[set.id]}
                      title={set.name}
                      subtitle="Set"
                      body={set.description}
                      busy={busyAsset === `sets:${set.id}` || bulkBusy.includes(`sets:${set.id}`)}
                      dragging={draggingAsset === `sets:${set.id}`}
                      onDragState={(active) => setDraggingAsset(active ? `sets:${set.id}` : null)}
                      onUpload={(file) => void uploadAsset("sets", set.id, file)}
                      onGenerate={() => generateAsset("sets", set.id)}
                      onRetry={() => generateAsset("sets", set.id)}
                      onCancel={() => void cancelGeneration(`sets:${set.id}`)}
                      phase={assetPhase[`sets:${set.id}`]}
                      errorMessage={assetErrors[`sets:${set.id}`]}
                    />
                  ))}
                  {episode.assetsManifest.props.map((prop) => (
                    <AssetCard
                      key={prop.id}
                      image={gameState?.assetUrls?.props?.[prop.id]}
                      title={prop.name}
                      subtitle="Prop"
                      body={prop.description}
                      busy={busyAsset === `props:${prop.id}` || bulkBusy.includes(`props:${prop.id}`)}
                      dragging={draggingAsset === `props:${prop.id}`}
                      onDragState={(active) => setDraggingAsset(active ? `props:${prop.id}` : null)}
                      onUpload={(file) => void uploadAsset("props", prop.id, file)}
                      onGenerate={() => generateAsset("props", prop.id)}
                      onRetry={() => generateAsset("props", prop.id)}
                      onCancel={() => void cancelGeneration(`props:${prop.id}`)}
                      phase={assetPhase[`props:${prop.id}`]}
                      errorMessage={assetErrors[`props:${prop.id}`]}
                    />
                  ))}
                </div>
              </section>

              {/* 3. Auditor */}
              {issues && (
                <section
                  className={`rounded-2xl border p-4 ${
                    auditErrors
                      ? "border-red-500/30 bg-red-500/5"
                      : auditWarnings
                      ? "border-amber-500/25 bg-amber-500/5"
                      : "border-emerald-500/25 bg-emerald-500/5"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <SectionTitle
                      icon={auditWarnings || auditErrors ? <ShieldAlert size={14} /> : <ShieldCheck size={14} />}
                      title="Auditor de coherencia"
                    />
                    <span className="text-[10.5px] text-zinc-400">
                      {auditErrors} error(es) · {auditWarnings} aviso(s)
                    </span>
                  </div>

                  {issues.length === 0 ? (
                    <p className="mt-2 text-[11.5px] text-emerald-300">
                      Todo en coherencia: escenas, decisiones y HUD coinciden con la Biblia Visual.
                    </p>
                  ) : (
                    <ul className="mt-3 space-y-2">
                      {issues.map((issue) => (
                        <li
                          key={issue.id}
                          className="rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-[11.5px] font-semibold text-zinc-100">
                                {issue.severity === "error" ? "● " : "○ "}
                                {issue.title}
                              </p>
                              <p className="mt-0.5 text-[10.5px] leading-relaxed text-zinc-500">
                                {issue.detail}
                              </p>
                            </div>
                            {issue.suggestion && (
                              <button
                                onClick={() => implementSuggestion(issue.suggestion!)}
                                className="shrink-0 rounded-lg border border-signal/40 bg-signal/10 px-2 py-1 text-[10px] font-bold text-signal transition hover:bg-signal/20"
                              >
                                Implementar en Biblia Visual
                              </button>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}

              {/* 4. Escenas por acto */}
              <section className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SectionTitle icon={<Clapperboard size={14} />} title="Escenas por acto" />
                  <span className="text-[10.5px] text-zinc-500">
                    Edita diálogo, prompts, cámara, música y modo de render.
                  </span>
                </div>
                <div className="mt-3 space-y-4">
                  {ACT_ORDER.map((act) => {
                    const scenes = scenesByAct[act] || [];
                    return (
                      <div key={act}>
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="text-[11px] font-bold uppercase tracking-wider text-purple-300">
                              {ACT_LABEL[act]}
                            </span>
                            <span className="text-[10.5px] text-zinc-600">
                              {scenes.length} escena(s)
                            </span>
                          </div>
                          <button
                            onClick={() => addScene(act)}
                            className="flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-[10.5px] font-semibold text-zinc-300 transition hover:border-signal/50 hover:text-white"
                          >
                            <Plus size={10} /> Añadir escena
                          </button>
                        </div>
                        {scenes.length === 0 && (
                          <p className="rounded-lg border border-dashed border-zinc-800 px-3 py-2 text-[10.5px] text-zinc-600">
                            Sin escenas en este acto.
                          </p>
                        )}
                        <div className="grid gap-2.5 md:grid-cols-2">
                          {scenes.map((scene) => (
                            <SceneCard
                              key={scene.sceneNum}
                              scene={scene}
                              frameUrl={gameState?.sceneFrames?.[String(scene.sceneNum)]}
                              busyAsset={
                                bulkBusy.includes(`frame:${scene.sceneNum}`)
                                  ? `frame:${scene.sceneNum}`
                                  : busyAsset
                              }
                              onUpdate={(changes) => updateScene(scene.sceneNum, changes)}
                              onUpdateAudio={(changes) => updateSceneAudio(scene.sceneNum, changes)}
                              onRemove={() => removeScene(scene.sceneNum)}
                              onMove={(direction) => moveScene(scene.sceneNum, direction)}
                              onGenerateFrame={() => void generateSceneFrame(scene)}
                              onUploadFrame={(file) => void uploadSceneFrame(scene.sceneNum, file)}
                              frameError={assetErrors[`frame:${scene.sceneNum}`]}
                              framePhase={assetPhase[`frame:${scene.sceneNum}`]}
                              onRetryFrame={() => void generateSceneFrame(scene)}
                              onCancelFrame={() => void cancelGeneration(`frame:${scene.sceneNum}`)}
                            />
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* 5. Render + reproductor */}
              <section className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SectionTitle icon={<Film size={14} />} title="Render maestro" />
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={startRender}
                      disabled={busy === "render" || job?.status === "running"}
                      className="flex items-center gap-1.5 rounded-xl bg-signal px-3.5 py-2 text-[12px] font-bold text-black transition hover:bg-lime-300 disabled:opacity-40"
                    >
                      {busy === "render" || job?.status === "running" ? (
                        <Spinner size={12} />
                      ) : (
                        <Play size={12} className="fill-black" />
                      )}
                      {job?.status === "running" ? "Renderizando…" : "Renderizar Episodio"}
                    </button>
                    {(busy === "render" ||
                      job?.status === "running" ||
                      job?.status === "queued") && (
                      <button
                        onClick={() => void cancelRender()}
                        className="flex items-center gap-1.5 rounded-xl border border-red-500/40 bg-red-500/10 px-3 py-2 text-[12px] font-bold text-red-200 transition hover:bg-red-500/20"
                        title="Cortar el sondeo y cancelar la sesión de Kaggle"
                      >
                        Cancelar
                      </button>
                    )}
                  </div>
                </div>

                {job && (
                  <div className="mt-3">
                    <div className="flex items-center justify-between text-[11px] text-zinc-400">
                      <span>
                        {PHASE_LABEL[job.phase] || job.phase} · {job.message}
                      </span>
                      <span className="font-mono text-zinc-300">{job.progress}%</span>
                    </div>
                    <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-zinc-800">
                      <div
                        className="h-full rounded-full bg-signal transition-all"
                        style={{ width: `${Math.max(2, job.progress)}%` }}
                      />
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {["assets", "audio", "video", "assembly"].map((phase) => {
                        const order = ["assets", "audio", "video", "assembly"];
                        const current = order.indexOf(job.phase);
                        const index = order.indexOf(phase);
                        const done = job.status === "completed" || index < current;
                        const active = index === current && job.status !== "completed";
                        return (
                          <span
                            key={phase}
                            className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                              done
                                ? "bg-signal/15 text-signal"
                                : active
                                ? "bg-zinc-800 text-zinc-200"
                                : "bg-zinc-900 text-zinc-600"
                            }`}
                          >
                            {done ? "✓ " : ""}
                            {PHASE_LABEL[phase]}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                )}

                {masterVideoUrl ? (
                  <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,320px)_1fr]">
                    <video
                      src={masterVideoUrl}
                      controls
                      playsInline
                      className={`w-full rounded-xl border border-zinc-800 bg-black ${
                        aspect === "9:16" ? "aspect-[9/16]" : aspect === "1:1" ? "aspect-square" : "aspect-video"
                      }`}
                    />
                    <div className="min-w-0">
                      <div className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                        Kit SEO social
                      </div>
                      <h3 className="mt-1 text-[13.5px] font-semibold text-zinc-100">
                        {episode.seoSocial.youtubeTitle}
                      </h3>
                      <p className="mt-1.5 text-[11.5px] leading-relaxed text-zinc-400">
                        {episode.seoSocial.seoDescription}
                      </p>
                      <div className="mt-2 flex flex-wrap gap-1">
                        {episode.seoSocial.hashtags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10.5px] text-zinc-300"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                      <div className="mt-2 rounded-lg border border-signal/25 bg-signal/5 px-2.5 py-2 text-[11.5px] text-signal">
                        CTA: {episode.seoSocial.ctaCommentText}
                      </div>
                      <a
                        href={masterVideoUrl}
                        download
                        className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-[11.5px] font-semibold text-zinc-200 transition hover:border-signal/50 hover:text-white"
                      >
                        <Download size={12} /> Descargar MP4
                      </a>
                    </div>
                  </div>
                ) : (
                  <p className="mt-3 text-[11.5px] text-zinc-500">
                    Sin video maestro todavía. El render usa los nodos GPU y tarda varios minutos.
                  </p>
                )}
              </section>

              {/* 6. Decisiones */}
              <section className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4">
                <SectionTitle icon={<Sparkles size={14} />} title="Decisión del espectador" />
                <p className="mt-1 text-[11.5px] text-zinc-500">
                  Aplicar una decisión guarda el HUD, la afinidad y las banderas, y pide el Episodio{" "}
                  {(gameState?.episodeNumber ?? 1) + 1} al Director.
                </p>
                <div className="mt-3 grid gap-3 md:grid-cols-3">
                  {episode.choices.map((choice) => {
                    const unlocked = choice.requirement.statKey
                      ? statValue(choice.requirement.statKey) >= choice.requirement.minValue
                      : choice.requirement.unlocked;
                    return (
                      <div
                        key={choice.letter}
                        className={`flex flex-col rounded-xl border p-3 ${
                          unlocked
                            ? "border-signal/30 bg-zinc-950/60"
                            : "border-zinc-800 bg-zinc-950/40 opacity-80"
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <span
                            className={`flex h-7 w-7 items-center justify-center rounded-full text-[12px] font-bold ${
                              unlocked ? "bg-signal text-black" : "bg-zinc-800 text-zinc-400"
                            }`}
                          >
                            {choice.letter}
                          </span>
                          <span className="text-[12.5px] font-semibold text-zinc-100">
                            {choice.title}
                          </span>
                        </div>
                        <p className="mt-1.5 text-[11.5px] leading-relaxed text-zinc-400">
                          {choice.shortDescription}
                        </p>

                        <div className="mt-2 flex items-center gap-1 text-[10.5px] font-semibold">
                          {unlocked ? (
                            <Unlock size={10} className="text-signal" />
                          ) : (
                            <Lock size={10} className="text-zinc-500" />
                          )}
                          <span className={unlocked ? "text-signal" : "text-zinc-500"}>
                            {unlocked ? "LISTO" : "BLOQUEADO"}
                            {choice.requirement.statKey
                              ? ` · ${choice.requirement.statKey} ${statValue(choice.requirement.statKey)} ≥ ${choice.requirement.minValue}`
                              : ""}
                          </span>
                        </div>

                        <div className="mt-2 space-y-0.5 text-[10.5px] text-zinc-500">
                          {Object.entries(choice.consequences.statDeltas).map(([key, delta]) => (
                            <div key={key}>
                              {key} {delta > 0 ? `+${delta}` : delta}
                            </div>
                          ))}
                          {choice.consequences.affinityDelta && (
                            <div>
                              afinidad {choice.consequences.affinityDelta.characterId.replace("chr-", "")}{" "}
                              {choice.consequences.affinityDelta.value > 0 ? "+" : ""}
                              {choice.consequences.affinityDelta.value}
                            </div>
                          )}
                          {choice.consequences.addFlags.length > 0 && (
                            <div>#{choice.consequences.addFlags.join(" #")}</div>
                          )}
                        </div>

                        <button
                          onClick={() => applyChoice(choice)}
                          disabled={!unlocked || busy === "choice"}
                          className="mt-3 flex items-center justify-center gap-1.5 rounded-lg bg-zinc-800 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-100 transition hover:bg-signal hover:text-black disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          {busy === "choice" && appliedLetter === choice.letter ? (
                            <Spinner size={11} />
                          ) : (
                            <Check size={11} />
                          )}
                          Aplicar {choice.letter} y preparar Episodio{" "}
                          {(gameState?.episodeNumber ?? 1) + 1}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Subcomponentes
 * ------------------------------------------------------------------ */

function SectionTitle({ icon, title }: { icon: React.ReactNode; title: string }) {
  return (
    <div className="flex items-center gap-2 text-zinc-300">
      <span className="text-purple-300">{icon}</span>
      <h2 className="text-[12px] font-bold uppercase tracking-[0.14em]">{title}</h2>
    </div>
  );
}

function ImageEnginePill({
  model,
  engineMode,
  queue,
}: {
  model: string;
  engineMode: string;
  queue: number;
}) {
  const working = queue > 0;
  const tone = working
    ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
    : "border-sky-500/25 bg-sky-500/10 text-sky-300";
  const state = working ? `Generando (${queue} en cola)...` : "Listo · Cola Kaggle";
  return (
    <div
      className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold ${tone}`}
      title={`Motor de imágenes del Estudio RPG: ${model} (engine ${engineMode}). Cola AI_JOBS de Kaggle, sin túnel.`}
    >
      {working ? <Spinner size={10} /> : <Wand2 size={11} />}
      <span>Imagen: {model}</span>
      <span className="text-[10px] font-normal opacity-80">{state}</span>
    </div>
  );
}

function NodePill({
  label,
  online,
  loading,
  onRefresh,
}: {
  label: string;
  online: boolean;
  loading: boolean;
  onRefresh: () => void;
}) {
  return (
    <button
      onClick={onRefresh}
      title={`${label}: ${online ? "online" : "offline"}. Clic para actualizar.`}
      className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition ${
        online
          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
          : "border-zinc-700 bg-zinc-900 text-zinc-400"
      }`}
    >
      {loading ? <Spinner size={10} /> : online ? <Activity size={11} /> : <Server size={11} />}
      {label}
      <span className="text-[10px] font-normal opacity-80">{online ? "Online" : "Offline"}</span>
      <RefreshCw size={9} className="opacity-50" />
    </button>
  );
}

function AssetCard({
  image,
  title,
  subtitle,
  body,
  tags,
  busy,
  phase,
  errorMessage,
  dragging,
  onDragState,
  onUpload,
  onGenerate,
  onRetry,
  onCancel,
}: {
  image?: string;
  title: string;
  subtitle: string;
  body: string;
  tags?: string[];
  busy: boolean;
  phase?: string;
  errorMessage?: string;
  dragging: boolean;
  onDragState: (active: boolean) => void;
  onUpload: (file: File) => void;
  onGenerate: () => void;
  onRetry?: () => void;
  onCancel?: () => void;
}) {
  const inputId = `rpg-asset-${subtitle}-${title}`.replace(/[^a-zA-Z0-9-]/g, "-");
  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950/60">
      <div
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onDragState(true);
        }}
        onDragLeave={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onDragState(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onDragState(false);
          const file = e.dataTransfer.files?.[0];
          if (file) onUpload(file);
        }}
        className={`relative aspect-[4/3] w-full bg-zinc-900 transition ${
          dragging ? "ring-2 ring-signal ring-inset" : ""
        }`}
        title="Arrastra y suelta una imagen propia aquí"
      >
        {image ? (
          <img src={image} alt={title} className="h-full w-full object-cover" />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-[10.5px] text-zinc-600">
            <ImagePlus size={18} />
            Arrastra una imagen o genera
          </div>
        )}
        {dragging && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/70 text-signal">
            <Upload size={18} />
            <span className="text-[10px] font-bold">Soltar</span>
          </div>
        )}
        {busy && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-black/80 px-2 text-center backdrop-blur-xs">
            <Spinner size={16} />
            <span className="text-[10px] font-semibold leading-snug text-zinc-100">
              {phase || "En vuelo..."}
            </span>
          </div>
        )}
      </div>
      <div className="p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-[12px] font-semibold text-zinc-100">{title}</span>
          <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 text-[9.5px] uppercase text-zinc-400">
            {subtitle}
          </span>
        </div>
        <p className="mt-1 line-clamp-2 text-[10.5px] leading-relaxed text-zinc-500">{body}</p>
        {tags && tags.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {tags.map((tag) => (
              <span key={tag} className="rounded bg-zinc-800/80 px-1.5 py-0.5 text-[9.5px] text-zinc-400">
                {tag}
              </span>
            ))}
          </div>
        )}
        {errorMessage && (
          <div className="mt-2 rounded-lg border border-red-500/40 bg-red-500/10 px-2 py-1.5">
            <p className="break-words text-[10.5px] leading-relaxed text-red-300">{errorMessage}</p>
            {onRetry && (
              <button
                onClick={onRetry}
                disabled={busy}
                className="mt-1.5 inline-flex items-center gap-1 rounded border border-red-400/50 bg-red-500/15 px-2 py-1 text-[10px] font-bold text-red-200 transition hover:bg-red-500/25 disabled:opacity-40"
              >
                <RefreshCw size={9} /> Reintentar
              </button>
            )}
          </div>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <button
            onClick={onGenerate}
            disabled={busy}
            className="inline-flex items-center gap-1 rounded-lg border border-signal/40 bg-signal/10 px-2 py-1 text-[10px] font-bold text-signal transition hover:bg-signal/20 disabled:opacity-40"
          >
            {busy ? <Spinner size={10} /> : <Sparkles size={10} />}
            {image ? "Regenerar" : "Generar imagen"}
          </button>
          {busy && onCancel && (
            <button
              onClick={onCancel}
              className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/10 px-2 py-1 text-[10px] font-bold text-red-200 transition hover:bg-red-500/20"
              title="Detener el sondeo y cancelar el job en Kaggle"
            >
              Cancelar
            </button>
          )}
          <input
            id={inputId}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onUpload(file);
              e.target.value = "";
            }}
          />
          <label
            htmlFor={inputId}
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-[10px] font-semibold text-zinc-300 transition hover:border-zinc-500 hover:text-white"
          >
            <Upload size={10} /> Subir
          </label>
        </div>
      </div>
    </div>
  );
}

function SceneCard({
  scene,
  frameUrl,
  busyAsset,
  onUpdate,
  onUpdateAudio,
  onRemove,
  onMove,
  onGenerateFrame,
  onUploadFrame,
  frameError,
  framePhase,
  onRetryFrame,
  onCancelFrame,
}: {
  scene: RpgSceneNode;
  frameUrl?: string;
  busyAsset: string | null;
  frameError?: string;
  framePhase?: string;
  onRetryFrame?: () => void;
  onCancelFrame?: () => void;
  onUpdate: (changes: Partial<RpgSceneNode>) => void;
  onUpdateAudio: (changes: Partial<RpgSceneAudio>) => void;
  onRemove: () => void;
  onMove: (direction: -1 | 1) => void;
  onGenerateFrame: () => void;
  onUploadFrame: (file: File) => void;
}) {
  const busyFrame = busyAsset === `frame:${scene.sceneNum}`;
  const inputId = `rpg-frame-${scene.sceneNum}`;

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[12px] font-semibold text-zinc-100">Escena {scene.sceneNum}</span>
        <div className="flex items-center gap-1">
          <button
            onClick={() => onMove(-1)}
            title="Subir escena"
            className="rounded border border-zinc-800 bg-zinc-900 p-1 text-zinc-400 transition hover:text-white"
          >
            <ArrowUp size={10} />
          </button>
          <button
            onClick={() => onMove(1)}
            title="Bajar escena"
            className="rounded border border-zinc-800 bg-zinc-900 p-1 text-zinc-400 transition hover:text-white"
          >
            <ArrowDown size={10} />
          </button>
          <button
            onClick={onRemove}
            title="Eliminar escena"
            className="rounded border border-zinc-800 bg-zinc-900 p-1 text-zinc-400 transition hover:border-red-500/40 hover:text-red-300"
          >
            <Trash2 size={10} />
          </button>
        </div>
      </div>

      <div className="mt-2 grid grid-cols-2 gap-2">
        <select
          className="field py-1 text-[11px]"
          value={scene.act}
          onChange={(e) => onUpdate({ act: e.target.value as RpgSceneNode["act"] })}
        >
          {ACT_ORDER.map((act) => (
            <option key={act} value={act}>
              {ACT_LABEL[act]}
            </option>
          ))}
        </select>
        <select
          className="field py-1 text-[11px]"
          value={scene.renderMode}
          onChange={(e) => onUpdate({ renderMode: e.target.value as RpgSceneNode["renderMode"] })}
        >
          <option value="wan_chained">wan_chained (acción)</option>
          <option value="talking_portrait">talking_portrait (lip-sync)</option>
        </select>
      </div>

      <label className="mt-2 block space-y-1">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
          Diálogo / voiceover
        </span>
        <textarea
          className="field min-h-[52px] w-full resize-y text-[11.5px] leading-relaxed"
          value={scene.audio.spokenText || ""}
          onChange={(e) => onUpdateAudio({ spokenText: e.target.value })}
        />
      </label>

      <label className="mt-2 block space-y-1">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
          Prompt visual (EN)
        </span>
        <textarea
          className="field min-h-[52px] w-full resize-y text-[11px] leading-relaxed"
          value={scene.initialImagePrompt}
          onChange={(e) => onUpdate({ initialImagePrompt: e.target.value })}
        />
      </label>

      <label className="mt-2 block space-y-1">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
          Prompts de movimiento (uno por línea)
        </span>
        <textarea
          className="field min-h-[64px] w-full resize-y text-[10.5px] leading-relaxed"
          value={scene.chainMotionPrompts.join("\n")}
          onChange={(e) =>
            onUpdate({
              chainMotionPrompts: e.target.value
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean),
            })
          }
        />
      </label>

      <div className="mt-2 grid grid-cols-2 gap-2">
        <label className="space-y-1">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Cámara
          </span>
          <input
            className="field w-full py-1 text-[11px]"
            value={scene.cameraMotion}
            onChange={(e) => onUpdate({ cameraMotion: e.target.value })}
          />
        </label>
        <label className="space-y-1">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Duración / clips
          </span>
          <div className="flex gap-1">
            <input
              type="number"
              min={4}
              max={60}
              className="field w-full py-1 text-[11px]"
              value={scene.durationSec}
              onChange={(e) => {
                const duration = Math.max(4, Math.min(60, Number(e.target.value) || 12));
                onUpdate({ durationSec: duration, wanClipsCount: Math.ceil(duration / 5) });
              }}
            />
            <input
              type="number"
              min={1}
              max={12}
              className="field w-full py-1 text-[11px]"
              value={scene.wanClipsCount}
              onChange={(e) => onUpdate({ wanClipsCount: Math.max(1, Number(e.target.value) || 1) })}
            />
          </div>
        </label>
      </div>

      <label className="mt-2 block space-y-1">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
          Música (EN)
        </span>
        <input
          className="field w-full py-1 text-[10.5px]"
          value={scene.audio.aiMusicPrompt}
          onChange={(e) => onUpdateAudio({ aiMusicPrompt: e.target.value })}
        />
      </label>

      <div className="mt-2 grid grid-cols-2 gap-2">
        <label className="space-y-1">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Ambiente
          </span>
          <input
            className="field w-full py-1 text-[11px]"
            value={scene.audio.musicMood}
            onChange={(e) => onUpdateAudio({ musicMood: e.target.value })}
          />
        </label>
        <label className="space-y-1">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            SFX (coma)
          </span>
          <input
            className="field w-full py-1 text-[11px]"
            value={scene.audio.sfxTags.join(", ")}
            onChange={(e) =>
              onUpdateAudio({
                sfxTags: e.target.value
                  .split(",")
                  .map((tag) => tag.trim())
                  .filter(Boolean),
              })
            }
          />
        </label>
      </div>

      {(frameError || (busyFrame && framePhase)) && (
        <div
          className={`mt-2 rounded-lg border px-2 py-1.5 ${
            frameError ? "border-red-500/40 bg-red-500/10" : "border-zinc-800 bg-zinc-900/60"
          }`}
        >
          {frameError ? (
            <>
              <p className="break-words text-[10.5px] leading-relaxed text-red-300">Frame: {frameError}</p>
              {onRetryFrame && (
                <button
                  onClick={onRetryFrame}
                  disabled={busyFrame}
                  className="mt-1.5 inline-flex items-center gap-1 rounded border border-red-400/50 bg-red-500/15 px-2 py-1 text-[10px] font-bold text-red-200 transition hover:bg-red-500/25 disabled:opacity-40"
                >
                  <RefreshCw size={9} /> Reintentar
                </button>
              )}
            </>
          ) : (
            <p className="text-[10.5px] text-zinc-400">{framePhase}</p>
          )}
        </div>
      )}

      <div className="mt-2 flex items-center gap-2">
        <div
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const file = e.dataTransfer.files?.[0];
            if (file) onUploadFrame(file);
          }}
          className="h-16 w-16 shrink-0 overflow-hidden rounded-lg border border-zinc-700 bg-zinc-900"
          title="Arrastra aquí el frame inicial de la escena"
        >
          {busyFrame ? (
            <div className="flex h-full w-full items-center justify-center">
              <Spinner size={12} />
            </div>
          ) : frameUrl ? (
            <img src={frameUrl} alt={`Frame escena ${scene.sceneNum}`} className="h-full w-full object-cover" />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-zinc-600">
              <ImagePlus size={14} />
            </div>
          )}
        </div>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <button
            onClick={onGenerateFrame}
            disabled={busyFrame || !scene.initialImagePrompt.trim()}
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-[10px] font-semibold text-zinc-300 transition hover:border-signal/50 hover:text-white disabled:opacity-40"
            title="Pre-renderiza solo el primer frame de esta escena"
          >
            {busyFrame ? <Spinner size={10} /> : <Sparkles size={10} />}
            {frameUrl ? "Regenerar frame" : "Generar frame"}
          </button>
          {busyFrame && onCancelFrame && (
            <button
              onClick={onCancelFrame}
              className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/10 px-2 py-1 text-[10px] font-bold text-red-200 transition hover:bg-red-500/20"
              title="Detener el sondeo y cancelar el job en Kaggle"
            >
              Cancelar
            </button>
          )}
          <input
            id={inputId}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onUploadFrame(file);
              e.target.value = "";
            }}
          />
          <label
            htmlFor={inputId}
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1 text-[10px] text-zinc-400 transition hover:text-white"
          >
            <Upload size={10} /> Frame
          </label>
          {scene.hudNotification && (
            <span className="inline-flex items-center gap-1 rounded bg-signal/10 px-1.5 py-0.5 text-[10px] font-semibold text-signal">
              <Gauge size={10} /> {scene.hudNotification.label}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
