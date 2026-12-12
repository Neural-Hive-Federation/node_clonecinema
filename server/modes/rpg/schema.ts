import { Type } from "@google/genai";

/**
 * Esquema del episodio RPG para Gemini.
 *
 * Nota de forma: Gemini no admite mapas con claves dinámicas. `affinities` y
 * `statDeltas` viajan como arreglos `{key|statKey, value|delta}` y el router
 * los normaliza a `Record<string, number>` antes de responder.
 */

const hudStatSchema = {
  type: Type.OBJECT,
  properties: {
    key: { type: Type.STRING, description: "Clave técnica: acero, astucia, salud, oro..." },
    label: { type: Type.STRING, description: "Nombre visible del HUD" },
    icon: { type: Type.STRING, description: "Emoji o nombre corto de icono" },
    value: { type: Type.NUMBER },
    maxValue: { type: Type.NUMBER },
  },
  required: ["key", "label", "icon", "value"],
};

const campaignStateSchema = {
  type: Type.OBJECT,
  properties: {
    campaignId: { type: Type.STRING },
    universeGenre: { type: Type.STRING, description: "Género del universo de la campaña" },
    globalVisualStyle: { type: Type.STRING, description: "Ancla visual para Playground v2.5 / OmniGen2" },
    episodeNumber: { type: Type.INTEGER },
    hudStats: { type: Type.ARRAY, items: hudStatSchema },
    affinities: {
      type: Type.ARRAY,
      description: "Afinidad por personaje (se normaliza a Record<string, number>)",
      items: {
        type: Type.OBJECT,
        properties: {
          key: { type: Type.STRING, description: "id del personaje" },
          value: { type: Type.NUMBER },
        },
        required: ["key", "value"],
      },
    },
    flags: { type: Type.ARRAY, items: { type: Type.STRING } },
  },
  required: [
    "campaignId",
    "universeGenre",
    "globalVisualStyle",
    "episodeNumber",
    "hudStats",
    "affinities",
    "flags",
  ],
};

const characterSchema = {
  type: Type.OBJECT,
  properties: {
    id: { type: Type.STRING, description: "Id estable, ej. chr-lysandra" },
    name: { type: Type.STRING },
    role: { type: Type.STRING },
    description: { type: Type.STRING, description: "Descripción física y de carácter en español" },
    wardrobe: { type: Type.STRING },
    voiceId: { type: Type.STRING, description: "Voz TTS elegida (Zephyr, Kore, Puck, Charon, Fenrir)" },
    voiceTone: { type: Type.STRING },
    requiresLipSync: { type: Type.BOOLEAN },
    imagePrompt: { type: Type.STRING, description: "Prompt EN INGLÉS, personaje original" },
  },
  required: ["id", "name", "role", "description", "voiceId", "voiceTone", "requiresLipSync"],
};

const setSchema = {
  type: Type.OBJECT,
  properties: {
    id: { type: Type.STRING },
    name: { type: Type.STRING },
    description: { type: Type.STRING },
    imagePrompt: { type: Type.STRING, description: "Prompt EN INGLÉS del set vacío" },
  },
  required: ["id", "name", "description"],
};

const propSchema = {
  type: Type.OBJECT,
  properties: {
    id: { type: Type.STRING },
    name: { type: Type.STRING },
    description: { type: Type.STRING },
    imagePrompt: { type: Type.STRING, description: "Prompt EN INGLÉS del objeto" },
  },
  required: ["id", "name", "description"],
};

const assetsManifestSchema = {
  type: Type.OBJECT,
  properties: {
    characters: { type: Type.ARRAY, items: characterSchema },
    sets: { type: Type.ARRAY, items: setSchema },
    props: { type: Type.ARRAY, items: propSchema },
  },
  required: ["characters", "sets", "props"],
};

const sceneAudioSchema = {
  type: Type.OBJECT,
  properties: {
    voiceType: { type: Type.STRING, enum: ["narrator", "character", "silence"] },
    spokenText: { type: Type.STRING },
    voiceEmotion: { type: Type.STRING },
    sfxTags: { type: Type.ARRAY, items: { type: Type.STRING } },
    aiMusicPrompt: {
      type: Type.STRING,
      description: "Prompt EN INGLÉS de música 100% original para síntesis por IA. Prohibido citar artistas o pistas comerciales.",
    },
    musicMood: { type: Type.STRING },
  },
  required: ["voiceType", "sfxTags", "aiMusicPrompt", "musicMood"],
};

const hudNotificationSchema = {
  type: Type.OBJECT,
  properties: {
    statKey: { type: Type.STRING },
    delta: { type: Type.NUMBER },
    label: { type: Type.STRING, description: "Texto corto del aviso en pantalla" },
  },
  required: ["statKey", "delta", "label"],
};

const sceneSchema = {
  type: Type.OBJECT,
  properties: {
    sceneNum: { type: Type.INTEGER },
    act: { type: Type.STRING, enum: ["hook", "confrontation", "decision_climax"] },
    renderMode: { type: Type.STRING, enum: ["wan_chained", "talking_portrait"] },
    setId: { type: Type.STRING },
    characterIds: { type: Type.ARRAY, items: { type: Type.STRING } },
    speakingCharacterId: { type: Type.STRING },
    propIds: { type: Type.ARRAY, items: { type: Type.STRING } },
    durationSec: { type: Type.NUMBER },
    wanClipsCount: { type: Type.INTEGER, description: "Clips de 5 s necesarios para cubrir la escena" },
    initialImagePrompt: { type: Type.STRING, description: "Prompt EN INGLÉS del primer keyframe" },
    chainMotionPrompts: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "Un prompt EN INGLÉS de movimiento por cada clip encadenado",
    },
    cameraMotion: { type: Type.STRING },
    audio: sceneAudioSchema,
    hudNotification: hudNotificationSchema,
  },
  required: [
    "sceneNum",
    "act",
    "renderMode",
    "setId",
    "characterIds",
    "propIds",
    "durationSec",
    "wanClipsCount",
    "initialImagePrompt",
    "chainMotionPrompts",
    "cameraMotion",
    "audio",
  ],
};

const consequencesSchema = {
  type: Type.OBJECT,
  properties: {
    statDeltas: {
      type: Type.ARRAY,
      description: "Cambios de estadística (se normalizan a Record<string, number>)",
      items: {
        type: Type.OBJECT,
        properties: {
          statKey: { type: Type.STRING },
          delta: { type: Type.NUMBER },
        },
        required: ["statKey", "delta"],
      },
    },
    affinityDelta: {
      type: Type.OBJECT,
      properties: {
        characterId: { type: Type.STRING },
        value: { type: Type.NUMBER },
      },
      required: ["characterId", "value"],
    },
    addFlags: { type: Type.ARRAY, items: { type: Type.STRING } },
    nextEpisodeSeed: {
      type: Type.STRING,
      description: "Semilla narrativa que abre el Episodio N+1",
    },
  },
  required: ["statDeltas", "addFlags", "nextEpisodeSeed"],
};

const choiceSchema = {
  type: Type.OBJECT,
  properties: {
    letter: { type: Type.STRING, enum: ["A", "B", "C"] },
    title: { type: Type.STRING },
    shortDescription: { type: Type.STRING },
    requirement: {
      type: Type.OBJECT,
      properties: {
        statKey: { type: Type.STRING },
        minValue: { type: Type.NUMBER },
        unlocked: { type: Type.BOOLEAN },
      },
      required: ["minValue", "unlocked"],
    },
    consequences: consequencesSchema,
  },
  required: ["letter", "title", "shortDescription", "requirement", "consequences"],
};

const seoSocialSchema = {
  type: Type.OBJECT,
  properties: {
    youtubeTitle: { type: Type.STRING },
    seoDescription: { type: Type.STRING },
    hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
    ctaCommentText: { type: Type.STRING },
    aspectRatio: { type: Type.STRING, enum: ["9:16", "16:9", "1:1"] },
  },
  required: ["youtubeTitle", "seoDescription", "hashtags", "ctaCommentText", "aspectRatio"],
};

export const rpgEpisodePlanSchema = {
  type: Type.OBJECT,
  properties: {
    campaignState: campaignStateSchema,
    episodeTitle: { type: Type.STRING },
    assetsManifest: assetsManifestSchema,
    scenes: { type: Type.ARRAY, items: sceneSchema },
    choices: {
      type: Type.ARRAY,
      description: "Exactamente tres opciones: A, B y C",
      items: choiceSchema,
    },
    seoSocial: seoSocialSchema,
  },
  required: ["campaignState", "episodeTitle", "assetsManifest", "scenes", "choices", "seoSocial"],
};

export const rpgChatSchema = {
  type: Type.OBJECT,
  properties: {
    reply: { type: Type.STRING, description: "Respuesta breve del Director RPG" },
    action: {
      type: Type.STRING,
      enum: ["chat", "episode", "generate_episode"],
      description:
        "chat = solo conversa (no devuelve episodePlan); episode o generate_episode = crea o reestructura el episodio completo",
    },
    episodePlan: rpgEpisodePlanSchema,
  },
  required: ["reply", "action"],
};

export const rpgCampaignStateSchema = campaignStateSchema;
export const rpgChoiceSchema = choiceSchema;
export const rpgSceneSchema = sceneSchema;
export const rpgAssetsManifestSchema = assetsManifestSchema;
