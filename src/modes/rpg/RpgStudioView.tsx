import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowLeft,
  Check,
  Clapperboard,
  Download,
  Film,
  Gauge,
  Lock,
  Play,
  Power,
  RefreshCw,
  Server,
  Sparkles,
  TriangleAlert,
  Unlock,
  Users,
} from "lucide-react";
import type { ChatMessage, Project, ProjectUpdater } from "../../types";
import type {
  RpgChoiceLetter,
  RpgChoiceOption,
  RpgEpisodePlan,
  RpgGameState,
  RpgSceneNode,
} from "./types";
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

interface RenderJobView {
  jobId: string;
  status: "queued" | "running" | "completed" | "failed";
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
  const gameState = project.gameState;
  const episode = gameState?.lastEpisode;

  const [nodes, setNodes] = useState<NodeState>({ wan: false, sadtalker: false, loading: true });
  const [job, setJob] = useState<RenderJobView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | "render" | "choice" | "shutdown">(null);
  const [appliedLetter, setAppliedLetter] = useState<RpgChoiceLetter | null>(null);
  const pollRef = useRef<number | null>(null);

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
          if (status.status === "completed" || status.status === "failed") {
            stopPolling();
            setBusy(null);
            if (status.status === "failed") setError(status.error || "El render falló.");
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

      <div className="min-h-0 flex-1 overflow-y-auto px-3 sm:px-6 py-4 pb-28 sm:pb-8">
        <div className="mx-auto max-w-6xl space-y-5">
          {error && (
            <div className="flex items-start gap-2 rounded-xl border border-amber-500/25 bg-amber-500/5 px-3 py-2.5 text-[11.5px] text-amber-300">
              <TriangleAlert size={13} className="mt-0.5 shrink-0" />
              <span>{error}</span>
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
              {/* 2. Biblia visual */}
              <section className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4">
                <SectionTitle icon={<Users size={14} />} title="Biblia visual del episodio" />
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
                    />
                  ))}
                  {episode.assetsManifest.sets.map((set) => (
                    <AssetCard
                      key={set.id}
                      image={gameState?.assetUrls?.sets?.[set.id]}
                      title={set.name}
                      subtitle="Set"
                      body={set.description}
                    />
                  ))}
                  {episode.assetsManifest.props.map((prop) => (
                    <AssetCard
                      key={prop.id}
                      image={gameState?.assetUrls?.props?.[prop.id]}
                      title={prop.name}
                      subtitle="Prop"
                      body={prop.description}
                    />
                  ))}
                </div>
              </section>

              {/* Escenas por acto */}
              <section className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4">
                <SectionTitle icon={<Clapperboard size={14} />} title="Escenas por acto" />
                <div className="mt-3 space-y-4">
                  {ACT_ORDER.map((act) => {
                    const scenes = scenesByAct[act] || [];
                    if (!scenes.length) return null;
                    return (
                      <div key={act}>
                        <div className="mb-2 flex items-center gap-2">
                          <span className="text-[11px] font-bold uppercase tracking-wider text-purple-300">
                            {ACT_LABEL[act]}
                          </span>
                          <span className="text-[10.5px] text-zinc-600">{scenes.length} escena(s)</span>
                        </div>
                        <div className="grid gap-2.5 md:grid-cols-2">
                          {scenes.map((scene) => (
                            <div
                              key={scene.sceneNum}
                              className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[12px] font-semibold text-zinc-100">
                                  Escena {scene.sceneNum}
                                </span>
                                <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-mono text-zinc-300">
                                  {scene.renderMode}
                                </span>
                              </div>
                              <div className="mt-1 text-[10.5px] text-zinc-500">
                                {scene.durationSec}s · {scene.wanClipsCount} clip(s) · {scene.cameraMotion}
                              </div>
                              {scene.audio.spokenText && (
                                <p className="mt-2 text-[11.5px] leading-relaxed text-zinc-300">
                                  “{scene.audio.spokenText}”
                                </p>
                              )}
                              <p className="mt-2 text-[10.5px] italic leading-relaxed text-zinc-500">
                                ♪ {scene.audio.aiMusicPrompt}
                              </p>
                              <div className="mt-2 flex flex-wrap gap-1">
                                {scene.audio.sfxTags.map((tag) => (
                                  <span
                                    key={tag}
                                    className="rounded bg-zinc-800/80 px-1.5 py-0.5 text-[10px] text-zinc-400"
                                  >
                                    {tag}
                                  </span>
                                ))}
                              </div>
                              {scene.hudNotification && (
                                <div className="mt-2 inline-flex items-center gap-1 rounded bg-signal/10 px-1.5 py-0.5 text-[10px] font-semibold text-signal">
                                  <Gauge size={10} /> {scene.hudNotification.label}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* 3. Render + reproductor */}
              <section className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SectionTitle icon={<Film size={14} />} title="Render maestro" />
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

              {/* 4. Decisiones */}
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
}: {
  image?: string;
  title: string;
  subtitle: string;
  body: string;
  tags?: string[];
}) {
  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950/60">
      <div className="aspect-[4/3] w-full bg-zinc-900">
        {image ? (
          <img src={image} alt={title} className="h-full w-full object-cover" />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-[10.5px] text-zinc-600">
            Sin imagen todavía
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
      </div>
    </div>
  );
}
