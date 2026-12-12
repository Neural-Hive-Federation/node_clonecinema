/**
 * Contrato del modo RPG Interactivo.
 * Es independiente de `Shot` y de `projects.shots`: toda la estructura
 * narrativa vive en `projects.game_state` (jsonb).
 */

export type RpgAct = "hook" | "confrontation" | "decision_climax";

export type RpgRenderMode = "wan_chained" | "talking_portrait";

export type RpgChoiceLetter = "A" | "B" | "C";

/** Estadística del HUD. Agnóstica al género: acero, astucia, salud, oro, karma... */
export interface RpgHudStat {
  key: string;
  label: string;
  icon: string;
  value: number;
  maxValue?: number;
}

export interface RpgCampaignState {
  campaignId: string;
  universeGenre: string;
  globalVisualStyle: string;
  episodeNumber: number;
  hudStats: RpgHudStat[];
  affinities: Record<string, number>;
  flags: string[];
}

/** Familias de activos de la Biblia Visual. */
export type RpgAssetKind = "characters" | "sets" | "props";

/** URLs de los activos generados para el episodio en curso. */
export interface RpgAssetUrls {
  characters: Record<string, string>;
  sets: Record<string, string>;
  props: Record<string, string>;
}

/** Estado persistido en `projects.game_state`. */
export interface RpgGameState extends RpgCampaignState {
  /** Última letra resuelta (A/B/C). */
  lastChoice?: RpgChoiceLetter;
  /** Semilla narrativa que abre el episodio siguiente. */
  nextEpisodeSeed?: string;
  /** Último episodio planificado: el ejecutor lo toma para renderizar. */
  lastEpisode?: RpgEpisodePlan;
  /** Retratos, sets y props ya generados (ids del manifiesto). */
  assetUrls?: RpgAssetUrls;
  /** Frame inicial por escena (sceneNum → URL), generado o subido a mano. */
  sceneFrames?: Record<string, string>;
  /** MP4 maestro del último episodio ensamblado. */
  masterVideoUrl?: string;
  /** Job de render en curso o terminado. */
  renderJobId?: string;
}

export interface RpgAssetCharacter {
  id: string;
  name: string;
  role: string;
  description: string;
  wardrobe?: string;
  voiceId: string;
  voiceTone: string;
  requiresLipSync: boolean;
  imagePrompt?: string;
}

export interface RpgAssetSet {
  id: string;
  name: string;
  description: string;
  imagePrompt?: string;
}

export interface RpgAssetProp {
  id: string;
  name: string;
  description: string;
  imagePrompt?: string;
}

/** Activos únicos del episodio: garantizan consistencia visual y de voz. */
export interface RpgAssetManifest {
  characters: RpgAssetCharacter[];
  sets: RpgAssetSet[];
  props: RpgAssetProp[];
}

export interface RpgSceneAudio {
  voiceType: "narrator" | "character" | "silence";
  spokenText?: string;
  voiceEmotion?: string;
  sfxTags: string[];
  /** Siempre original: se sintetiza por IA, nunca una pista comercial. */
  aiMusicPrompt: string;
  musicMood: string;
}

export interface RpgHudNotification {
  statKey: string;
  delta: number;
  label: string;
}

export interface RpgSceneNode {
  sceneNum: number;
  act: RpgAct;
  renderMode: RpgRenderMode;
  setId: string;
  characterIds: string[];
  speakingCharacterId?: string;
  propIds: string[];
  durationSec: number;
  wanClipsCount: number;
  initialImagePrompt: string;
  chainMotionPrompts: string[];
  cameraMotion: string;
  audio: RpgSceneAudio;
  hudNotification?: RpgHudNotification;
}

export interface RpgChoiceConsequences {
  statDeltas: Record<string, number>;
  affinityDelta?: { characterId: string; value: number };
  addFlags: string[];
  nextEpisodeSeed: string;
}

export interface RpgChoiceRequirement {
  statKey?: string;
  minValue: number;
  unlocked: boolean;
}

export interface RpgChoiceOption {
  letter: RpgChoiceLetter;
  title: string;
  shortDescription: string;
  requirement: RpgChoiceRequirement;
  consequences: RpgChoiceConsequences;
}

export interface RpgSeoSocial {
  youtubeTitle: string;
  seoDescription: string;
  hashtags: string[];
  ctaCommentText: string;
  aspectRatio: "9:16" | "16:9" | "1:1";
}

export interface RpgEpisodePlan {
  campaignState: RpgCampaignState;
  episodeTitle: string;
  /** Sinopsis editable del episodio (opcional). */
  synopsis?: string;
  assetsManifest: RpgAssetManifest;
  scenes: RpgSceneNode[];
  /** Exactamente tres opciones: A, B y C. */
  choices: RpgChoiceOption[];
  seoSocial: RpgSeoSocial;
}

/** Episodio planificado + HUD listo para persistir en game_state. */
export interface RpgEpisodeResult {
  campaignState: RpgCampaignState;
  episodeTitle: string;
  assetsManifest: RpgAssetManifest;
  scenes: RpgSceneNode[];
  choices: RpgChoiceOption[];
  seoSocial: RpgSeoSocial;
  gameState: RpgGameState;
}

export interface RpgResolveChoiceRequest {
  gameState: RpgCampaignState;
  letter: RpgChoiceLetter;
  /** Opción elegida. Sin ella solo se aplica el avance de episodio. */
  choice?: RpgChoiceOption;
}

export interface RpgResolveChoiceResponse {
  gameState: RpgGameState;
  applied: RpgChoiceOption | null;
  nextEpisodeSeed: string;
}

/** Géneros con los que arranca el modo. */
export interface RpgGenrePreset {
  id: string;
  label: string;
  universeGenre: string;
  globalVisualStyle: string;
  hudStats: Omit<RpgHudStat, "value">[];
}
