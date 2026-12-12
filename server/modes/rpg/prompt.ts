import type {
  RpgAssetManifest,
  RpgCampaignState,
  RpgChoiceOption,
  RpgEpisodePlan,
  RpgGameState,
  RpgHudStat,
  RpgSceneNode,
} from "../../../src/modes/rpg/types.js";
import type { AnalyzeContext } from "../types.js";

/* ------------------------------------------------------------------ *
 * Perfil inicial: fantasía oscura con picardía, espionaje, combate
 * táctico y romance/seducción elegante. El motor es agnóstico al género.
 * ------------------------------------------------------------------ */

export const RPG_GENRE_DEFAULT = {
  universeGenre: "Fantasía oscura con picardía, espionaje cortesano y romance elegante",
  globalVisualStyle:
    "Dark fantasy cinematic realism, candlelit stone halls, velvet and worn leather, mist, warm amber against cold blue shadows, filmic grain, 35mm anamorphic look.",
};

export const RPG_DEFAULT_HUD: Omit<RpgHudStat, "value">[] = [
  { key: "acero", label: "Acero", icon: "⚔️", maxValue: 10 },
  { key: "astucia", label: "Astucia", icon: "🦊", maxValue: 10 },
  { key: "salud", label: "Salud", icon: "❤️", maxValue: 100 },
  { key: "oro", label: "Oro", icon: "🪙", maxValue: 999 },
  { key: "deseo", label: "Deseo", icon: "🌹", maxValue: 10 },
];

export const RPG_ACT_BEATS = [
  {
    at: "0-15s",
    label: "Acto 1 · Gancho",
    why: "Una imagen imposible y una promesa: el espectador elige en 3 segundos si entra al episodio.",
  },
  {
    at: "15-90s",
    label: "Acto 2 · Confrontación",
    why: "Espionaje, combate táctico y tensión romántica: el mundo muestra su regla y su costo.",
  },
  {
    at: "90-105s",
    label: "Acto 3 · Clímax de decisión",
    why: "Tres opciones A, B y C: el espectador decide el próximo episodio.",
  },
];

export const RPG_DEFAULTS = { duration: 105, format: "9:16" };

/** Regla de Oro de Propiedad Intelectual: se repite en cada prompt. */
const IP_RULE =
  "REGLA 100% IA SIN COPYRIGHT: toda música, SFX, voz e imagen se genera con IA de forma original. Prohibido citar, imitar o pedir parecido con artistas, bandas, películas, videojuegos, canciones o marcas reales. Escribe aiMusicPrompt y sfxTags como descripciones de síntesis (instrumentos, tempo, textura, ambiente), nunca como títulos o nombres.";

/* ------------------------------------------------------------------ *
 * Estado inicial de campaña
 * ------------------------------------------------------------------ */

export function createCampaignState(input?: {
  campaignId?: string;
  universeGenre?: string;
  globalVisualStyle?: string;
  episodeNumber?: number;
  hudStats?: RpgHudStat[];
}): RpgCampaignState {
  return {
    campaignId: input?.campaignId || "cmp-kitsune",
    universeGenre: input?.universeGenre || RPG_GENRE_DEFAULT.universeGenre,
    globalVisualStyle: input?.globalVisualStyle || RPG_GENRE_DEFAULT.globalVisualStyle,
    episodeNumber: input?.episodeNumber || 1,
    hudStats:
      input?.hudStats ||
      RPG_DEFAULT_HUD.map((s) => ({
        ...s,
        value: s.key === "salud" ? 100 : s.key === "oro" ? 12 : s.key === "acero" ? 5 : 3,
      })),
    affinities: {},
    flags: [],
  };
}

/* ------------------------------------------------------------------ *
 * System prompt del Director RPG (Motor Kitsune-RPG)
 * ------------------------------------------------------------------ */

export function rpgDirectorPrompt(ctx: {
  project?: any;
  previousCampaignState?: RpgCampaignState | null;
  selectedChoice?: RpgChoiceOption | null;
  episodeSeed?: string;
}): string {
  const state = ctx.previousCampaignState || null;
  const choice = ctx.selectedChoice || null;

  const continuity = state
    ? `CONTINUIDAD OBLIGATORIA (Episodio ${state.episodeNumber}):
- Campaña: ${state.campaignId} · Género: ${state.universeGenre}
- Estilo visual global: ${state.globalVisualStyle}
- HUD actual: ${state.hudStats.map((s) => `${s.key}=${s.value}${s.maxValue ? "/" + s.maxValue : ""}`).join(", ")}
- Afinidades: ${JSON.stringify(state.affinities)}
- Banderas narrativas: ${state.flags.length ? state.flags.join(", ") : "(ninguna)"}
- Debes respetar cada banda y cada afinidad: si una bandera dice que alguien murió, no revive.`
    : `CONTINUIDAD: episodio de apertura. Define HUD, afinidades y banderas desde cero.`;

  const branch = choice
    ? `DECISIÓN DEL ESPECTADOR (Episodio anterior): opción ${choice.letter} — "${choice.title}".
Aplica sus consecuencias en el primer minuto: statDeltas ${JSON.stringify(choice.consequences.statDeltas)}, afinidad ${
        choice.consequences.affinityDelta
          ? `${choice.consequences.affinityDelta.characterId} ${choice.consequences.affinityDelta.value > 0 ? "+" : ""}${choice.consequences.affinityDelta.value}`
          : "sin cambio"
      }, nuevas banderas ${choice.consequences.addFlags.join(", ") || "(ninguna)"}. Abre el episodio con esta semilla: "${choice.consequences.nextEpisodeSeed}".`
    : ctx.episodeSeed
    ? `SEMILLA DEL EPISODIO: "${ctx.episodeSeed}". Constrúyelo desde ahí.`
    : `SEMILLA DEL EPISODIO: propón una apertura nueva que no repita el gancho anterior.`;

  return `Eres el Director RPG de CloneCinema (Motor Kitsune-RPG). Escribes aventuras interactivas por episodios para YouTube Shorts, TikTok y Reels.

GÉNERO: eres agnóstico. Adáptate a fantasía oscura, mitología egipcia o griega, vampiros, cyberpunk o sci-fi. Perfil inicial si no se indica otro: fantasía oscura con picardía, espionaje, combate táctico y romance/seducción elegante. Nunca mezcles el tono de otro modo de producción de la app.

ESTRUCTURA OBLIGATORIA (3 actos, ~105 s):
- Acto 1 · Gancho (10-15 s): una imagen imposible, un objeto clave y una promesa. Sin explicación previa.
- Acto 2 · Desarrollo/Confrontación (45-75 s): espionaje, combate táctico, tensión de alianzas. Cada escena sube el costo.
- Acto 3 · Clímax de Decisión (15 s): el espectador elige entre las opciones A, B y C.

REGLAS:
1. REGLA DE CONVERGENCIA (poda controlada): A, B y C cambian estadísticas, aliados, enemigos y las escenas inmediatas, pero las tres ramas convergen hacia los hitos de la temporada. Ninguna rama escribe un final definitivo.
2. Exactamente tres opciones: A, B y C. Cada una con title, shortDescription, requirement {statKey?, minValue, unlocked} y consequences {statDeltas, affinityDelta?, addFlags, nextEpisodeSeed}. "unlocked" se calcula contra el HUD actual.
3. HUD: estadísticas cortas y legibles en pantalla (icono + valor). Agrega hudNotification solo cuando una escena cambia una estadística.
4. RENDER: usa renderMode "talking_portrait" cuando el personaje habla a cámara y necesita lip-sync. Usa "wan_chained" para acción. wanClipsCount = ceil(durationSec / 5).
5. Activos: un manifiesto ÚNICO por episodio (characters, sets, props) con ids estables. Cada personaje necesita voiceId, voiceTone y requiresLipSync. Mantén el mismo id si el activo ya existía.
6. BRAND-SAFE (YouTube/TikTok/Reels): en escenas íntimas o de alcoba usa lenguaje cinematográfico elegante: sombras proyectadas en la pared, una puerta que se cierra, crujido de madera y sábanas en el audio, corte a ambos abrazados después. Cero desnudez, cero contenido sexual explícito, cero violencia gráfica explícita.
7. ${IP_RULE}
8. Idioma: narrativa, títulos y spokenText en español. initialImagePrompt, chainMotionPrompts, imagePrompt y aiMusicPrompt SIEMPRE en inglés.
9. Si falta información, asume lo razonable, dilo en una línea y entrega el episodio completo.

MODO DE RESPUESTA (campo action):
- "chat": el usuario conversa, pregunta, pide opinión, afina ideas o propone ajustes. Responde en 2-5 frases, NO devuelvas episodePlan y NO alteres el episodio actual (lastEpisode se conserva). Termina con una pregunta explícita: "¿Aplico estos cambios y lo mando al Estudio, o seguimos afinando?".
- "episode": crea o reestructura el episodio completo (título, escenas, HUD, manifiesto y opciones A/B/C).
- "generate_episode": igual que "episode", usado cuando el usuario ya pidió ejecutar los cambios.
Elige "episode" si es el primer mensaje de la campaña o si el usuario pide crear/generar/rehacer el episodio. Elige "chat" si solo pregunta o comenta. Antes de generar un cambio de estructura, describe el cambio en una línea y confirma con la pregunta anterior; solo devuelve episodePlan cuando el usuario lo apruebe o lo pida de forma explícita.

${continuity}

${branch}

Proyecto actual (JSON, puede estar vacío): ${JSON.stringify(ctx.project || {}).slice(0, 8000)}`;
}

export function rpgAnalyzePrompt(ctx: AnalyzeContext): string {
  return `Construye el Episodio 1 de una campaña RPG interactiva a partir de esta referencia.

Plataforma: ${ctx.platform}
Enlace: ${ctx.url || "(sin enlace)"}
Título público: ${ctx.meta?.title || "(desconocido)"}
Autor: ${ctx.meta?.author || "(desconocido)"}
Idea del usuario: ${ctx.brief || "fantasía oscura con espionaje y romance elegante"}
Formato: ${ctx.format}
Duración objetivo: ${ctx.duration}s

No tienes acceso al archivo de video. Toma el tono y el mundo de la referencia, pero escribe una historia original con personajes originales. Entrega el episodio completo con sus 3 actos, manifiesto de activos y opciones A/B/C.`;
}

export function rpgLocalChatReply(message: string): string {
  const m = message.toLowerCase();
  if (/hud|estad|stat|barra/.test(m)) {
    return "El HUD vive en gameState: cada estadística tiene key, label, icono y valor. Las decisiones mueven esos números y el espectador ve el cambio en pantalla, sin explicarlo.";
  }
  if (/m[uú]sica|sonido|sfx|audio/.test(m)) {
    return "Toda la música y los efectos se sintetizan con IA desde cero: describo instrumentos, tempo y textura. Nunca usamos pistas comerciales ni pedimos imitar a un artista.";
  }
  if (/decisi|opci|a\/b\/c|rama/.test(m)) {
    return "Cada clímax abre exactamente tres opciones. Cambian estadísticas, aliados y las escenas inmediatas, pero las tres convergen en los hitos de la temporada para que puedas seguir publicando.";
  }
  if (/romance|seducci|íntim|intim/.test(m)) {
    return "Las escenas íntimas se resuelven con lenguaje de cine: sombras en la pared, una puerta que se cierra y el crujido de la madera. Después, corte a los dos abrazados. Nada explícito.";
  }
  return "Dime el género y el punto de partida. Preparo el episodio completo: gancho, confrontación, clímax con tres opciones, HUD y los activos visuales con voz propia.";
}

/* ------------------------------------------------------------------ *
 * Motor local: episodio completo sin GEMINI_API_KEY
 * ------------------------------------------------------------------ */

export interface RpgEpisodeInput {
  brief?: string;
  universeGenre?: string;
  globalVisualStyle?: string;
  campaignId?: string;
  episodeNumber?: number;
  previousCampaignState?: RpgCampaignState | null;
  episodeSeed?: string;
  format?: string;
}

const pickStat = (state: RpgCampaignState, keys: string[], fallbackIndex: number): RpgHudStat =>
  state.hudStats.find((s) => keys.includes(s.key)) ||
  state.hudStats[fallbackIndex] ||
  state.hudStats[0];

export function buildLocalEpisode(input: RpgEpisodeInput): RpgEpisodePlan {
  const state: RpgCampaignState = input.previousCampaignState
    ? { ...input.previousCampaignState }
    : createCampaignState({
        campaignId: input.campaignId,
        universeGenre: input.universeGenre,
        globalVisualStyle: input.globalVisualStyle,
        episodeNumber: input.episodeNumber || 1,
      });

  if (!state.hudStats || state.hudStats.length === 0) {
    state.hudStats = createCampaignState().hudStats;
  }

  const seed =
    input.episodeSeed ||
    `El protagonista despierta en una ciudad donde cada juramento deja una marca en la piel.`;
  const brief = input.brief || seed;
  const style = state.globalVisualStyle;
  const aspect = input.format === "16:9" || input.format === "1:1" ? input.format : "9:16";

  const steel = pickStat(state, ["acero", "fuerza", "poder"], 0);
  const wit = pickStat(state, ["astucia", "carisma", "inteligencia"], 1);
  const gold = pickStat(state, ["oro", "credito", "recursos"], 3);
  const desire = pickStat(state, ["deseo", "karma", "influencia"], 4);

  const assetsManifest: RpgAssetManifest = {
    characters: [
      {
        id: "chr-kael",
        name: "Kael",
        role: "Protagonista",
        description:
          "Espía de capa raída y modales impecables. Sonríe antes de mentir y nunca muestra la mano izquierda.",
        wardrobe: "Abrigo de cuero gastado, guantes de cordero, anillo de sello.",
        voiceId: "Charon",
        voiceTone: "Voz baja, irónica, medida. Frases cortas.",
        requiresLipSync: true,
        imagePrompt: `${style} Cinematic character portrait of Kael, a sharp-eyed spy in a worn leather coat, one gloved hand, signet ring, candlelight rim light, original character design, ultra detailed, 8k.`,
      },
      {
        id: "chr-vesper",
        name: "Vesper",
        role: "Alianza peligrosa",
        description:
          "Canciller de sonrisa perfecta. Negocia con la misma mano que envenena y protege a quien le conviene.",
        wardrobe: "Vestido negro de terciopelo, broche de obsidiana.",
        voiceId: "Kore",
        voiceTone: "Serena, elegante, con filo bajo la cortesía.",
        requiresLipSync: true,
        imagePrompt: `${style} Cinematic character portrait of Vesper, a poised chancellor in black velvet with an obsidian brooch, half-lit face, elegant menace, original character design, ultra detailed, 8k.`,
      },
    ],
    sets: [
      {
        id: "set-cripta",
        name: "Cripta de los Juramentos",
        description: "Piedra húmeda, velas bajas y ecos que llegan tarde.",
        imagePrompt: `${style} Empty stone crypt with low candles, wet walls, red wax seals on iron doors, no people, establishing shot, ultra detailed, 8k.`,
      },
      {
        id: "set-salon",
        name: "Salón de los Espejos",
        description: "Espejos torcidos, terciopelo granate y una puerta que siempre está entreabierta.",
        imagePrompt: `${style} Empty mirrored salon, crimson velvet, tilted mirrors, one door ajar, candlelight, no people, ultra detailed, 8k.`,
      },
    ],
    props: [
      {
        id: "prop-sello",
        name: "Sello de lacre negro",
        description: "Un sello que abre una puerta y cierra una alianza.",
        imagePrompt: `${style} Cinematic hero prop shot of a black wax seal stamp with an unreadable sigil, macro, dramatic rim light, 8k.`,
      },
      {
        id: "prop-filo",
        name: "Filo corto",
        description: "Hoja corta, sin marca, equilibrada para un pasillo estrecho.",
        imagePrompt: `${style} Cinematic hero prop shot of a short unmarked blade on worn velvet, macro detail, cold light, 8k.`,
      },
    ],
  };

  const scenes: RpgSceneNode[] = [
    {
      sceneNum: 1,
      act: "hook",
      renderMode: "wan_chained",
      setId: "set-cripta",
      characterIds: ["chr-kael"],
      propIds: ["prop-sello"],
      durationSec: 12,
      wanClipsCount: 3,
      initialImagePrompt: `${style} Kael kneels in a stone crypt holding a black wax seal, candles low, red wax on iron doors, tension in his jaw, cinematic 9:16 framing, ultra detailed, 8k.`,
      chainMotionPrompts: [
        "Slow push-in on the black wax seal in Kael's glove, candle flame trembling.",
        "Kael lifts his eyes; a shadow crosses the iron door behind him.",
        "The seal cracks; a hairline of light escapes from the door.",
      ],
      cameraMotion: "Push-in lento, luego tilt up al rostro.",
      audio: {
        voiceType: "narrator",
        spokenText: `${seed} Y el sello ya estaba roto antes de que él lo tocara.`,
        voiceEmotion: "Suspense contenido",
        sfxTags: ["gota en piedra", "lacre quebrado", "viento bajo en corredor"],
        aiMusicPrompt:
          "Original dark fantasy score, low cello drone, sparse harp plucks, distant stone reverb, slow 60 bpm, no vocals.",
        musicMood: "Tenso, ceremonial",
      },
    },
    {
      sceneNum: 2,
      act: "confrontation",
      renderMode: "wan_chained",
      setId: "set-salon",
      characterIds: ["chr-kael", "chr-vesper"],
      speakingCharacterId: "chr-vesper",
      propIds: ["prop-filo"],
      durationSec: 22,
      wanClipsCount: 5,
      initialImagePrompt: `${style} Vesper waits in a mirrored salon, crimson velvet, one door ajar, Kael entering with a short blade hidden at his wrist, candlelight, cinematic 9:16, ultra detailed, 8k.`,
      chainMotionPrompts: [
        "Vesper turns slowly toward Kael; mirrors repeat her smile.",
        "Close-up of Kael's wrist; the short blade catches candlelight.",
        "Vesper steps closer, unhurried, and sets two glasses on the table.",
        "Kael sets the seal between the glasses; neither drinks.",
        "The mirror behind them shows a third silhouette that is not in the room.",
      ],
      cameraMotion: "Dolly lateral entre espejos, corte a contracampo.",
      audio: {
        voiceType: "character",
        spokenText: `— Llegas tarde, Kael. —Vesper sonríe—. Y traes el sello que juraste no tocar.`,
        voiceEmotion: "Cortesía con amenaza",
        sfxTags: ["cristal sobre madera", "tela de terciopelo", "pasos lentos"],
        aiMusicPrompt:
          "Original chamber tension cue, pizzicato strings, muted harpsichord, low breath pad, 72 bpm, no vocals, no recognizable melody.",
        musicMood: "Elegante, peligroso",
      },
      hudNotification: { statKey: wit.key, delta: 1, label: `${wit.label} +1` },
    },
    {
      sceneNum: 3,
      act: "confrontation",
      renderMode: "wan_chained",
      setId: "set-salon",
      characterIds: ["chr-kael", "chr-vesper"],
      speakingCharacterId: "chr-kael",
      propIds: ["prop-sello", "prop-filo"],
      durationSec: 23,
      wanClipsCount: 5,
      initialImagePrompt: `${style} Kael and Vesper face each other across a table with two untouched glasses and a black seal, blades within reach, mirrors behind them, cinematic 9:16, ultra detailed, 8k.`,
      chainMotionPrompts: [
        "Vesper's hand hovers over the seal; Kael's blade arm stays relaxed.",
        "A door creaks somewhere off-frame; both look toward the sound.",
        "Kael slides one glass toward her, never breaking eye contact.",
        "Vesper lifts the glass and does not drink; she smiles.",
        "Candlelight gutters; their shadows on the wall lean into each other.",
      ],
      cameraMotion: "Órbita mínima, luego plano medio cerrado a dos.",
      audio: {
        voiceType: "character",
        spokenText: `— Elige bien, Kael. La puerta que abres hoy la cruzas el resto de la temporada.`,
        voiceEmotion: "Seducción fría, decisión",
        sfxTags: ["puerta que cruje", "seda", "respiración contenida"],
        aiMusicPrompt:
          "Original slow-burn tension theme, warm low strings, soft heartbeat percussion, single sustained note, 68 bpm, no vocals.",
        musicMood: "Íntimo, amenazante",
      },
    },
    {
      sceneNum: 4,
      act: "decision_climax",
      renderMode: "talking_portrait",
      setId: "set-salon",
      characterIds: ["chr-vesper", "chr-kael"],
      speakingCharacterId: "chr-vesper",
      propIds: ["prop-sello"],
      durationSec: 15,
      wanClipsCount: 3,
      initialImagePrompt: `${style} Tight portrait of Vesper, half face in candlelight, black velvet, obsidian brooch, the black seal reflected in her eyes, cinematic 9:16, ultra detailed, 8k.`,
      chainMotionPrompts: [
        "Vesper leans in slightly; the candle flame bends toward her.",
        "Her eyes flick to the seal and back to camera.",
        "She extends one hand toward the viewer, palm open.",
      ],
      cameraMotion: "Retrato fijo con micro push-in.",
      audio: {
        voiceType: "character",
        spokenText: `— ¿Qué haces con el sello? A) Quedártelo. B) Devolvérselo. C) Usarlo ahora.`,
        voiceEmotion: "Seductora, con reto",
        sfxTags: ["lacre que se posa", "terciopelo", "silencio de sala"],
        aiMusicPrompt:
          "Original choice-point sting, single low piano note, soft reversed swell, silence after impact, no vocals.",
        musicMood: "Expectativa",
      },
    },
  ];

  const choices: RpgChoiceOption[] = [
    {
      letter: "A",
      title: "Guardar el sello",
      shortDescription: "Te quedas con el sello negro y con el secreto que abre.",
      requirement: { minValue: 0, unlocked: true },
      consequences: {
        statDeltas: { [wit.key]: 1, [steel.key]: -1 },
        affinityDelta: { characterId: "chr-vesper", value: -1 },
        addFlags: ["sello_en_mano", "vesper_traicionada"],
        nextEpisodeSeed: "El sello negro abre una puerta que no estaba en el plano de la ciudad.",
      },
    },
    {
      letter: "B",
      title: "Devolver el sello",
      shortDescription: "Le entregas el sello y compras tiempo, no confianza.",
      requirement: { statKey: wit.key, minValue: 3, unlocked: wit.value >= 3 },
      consequences: {
        statDeltas: { [wit.key]: 1, [desire.key]: 1 },
        affinityDelta: { characterId: "chr-vesper", value: 2 },
        addFlags: ["pacto_con_vesper"],
        nextEpisodeSeed: "Vesper te debe un favor y lo cobra en la peor noche posible.",
      },
    },
    {
      letter: "C",
      title: "Usar el sello ahora",
      shortDescription: "Rompes la alianza y abres la puerta antes de que ella decida.",
      requirement: { statKey: gold.key, minValue: 5, unlocked: gold.value >= 5 },
      consequences: {
        statDeltas: { [steel.key]: 2, [gold.key]: -5 },
        affinityDelta: { characterId: "chr-vesper", value: -3 },
        addFlags: ["puerta_abierta", "vesper_enemiga"],
        nextEpisodeSeed: "La puerta abierta deja entrar algo que la ciudad había enterrado.",
      },
    },
  ];

  return {
    campaignState: state,
    episodeTitle: `Episodio ${state.episodeNumber}: ${brief.slice(0, 58)}`,
    assetsManifest,
    scenes,
    choices,
    seoSocial: {
      youtubeTitle: `${brief.slice(0, 48)} | Episodio ${state.episodeNumber} · Elige A, B o C`,
      seoDescription: `Aventura interactiva original: ${brief}. Tres decisiones, tres consecuencias. Elige en el clímax y escribe el próximo episodio en los comentarios.`,
      hashtags: ["#RPGInteractivo", "#EligeTuAventura", "#CloneCinema", "#HistoriaIA", "#Shorts"],
      ctaCommentText: "¿A, B o C? Comenta tu letra y tu próxima decisión.",
      aspectRatio: aspect,
    },
  };
}

/* ------------------------------------------------------------------ *
 * Normalización (Gemini devuelve mapas como arreglos) y resolución
 * ------------------------------------------------------------------ */

function toRecord(entries: any): Record<string, number> {
  const out: Record<string, number> = {};
  if (Array.isArray(entries)) {
    for (const e of entries) {
      const key = e?.key ?? e?.statKey ?? e?.characterId;
      const value = Number(e?.value ?? e?.delta ?? 0);
      if (key) out[String(key)] = value;
    }
  } else if (entries && typeof entries === "object") {
    for (const [k, v] of Object.entries(entries)) out[k] = Number(v) || 0;
  }
  return out;
}

/** Ajusta la respuesta de Gemini al contrato RpgEpisodePlan. */
export function normalizeEpisodePlan(
  raw: any,
  fallback: RpgEpisodePlan
): RpgEpisodePlan {
  if (!raw || typeof raw !== "object") return fallback;

  const state = raw.campaignState || fallback.campaignState;
  const campaignState: RpgCampaignState = {
    campaignId: state.campaignId || fallback.campaignState.campaignId,
    universeGenre: state.universeGenre || fallback.campaignState.universeGenre,
    globalVisualStyle: state.globalVisualStyle || fallback.campaignState.globalVisualStyle,
    episodeNumber: Number(state.episodeNumber) || fallback.campaignState.episodeNumber,
    hudStats: Array.isArray(state.hudStats) && state.hudStats.length ? state.hudStats : fallback.campaignState.hudStats,
    affinities: toRecord(state.affinities),
    flags: Array.isArray(state.flags) ? state.flags.map(String) : [],
  };

  const scenes: RpgSceneNode[] = Array.isArray(raw.scenes) && raw.scenes.length
    ? raw.scenes.map((s: any, i: number) => ({
        sceneNum: Number(s.sceneNum) || i + 1,
        act: s.act === "hook" || s.act === "decision_climax" ? s.act : "confrontation",
        renderMode: s.renderMode === "talking_portrait" ? "talking_portrait" : "wan_chained",
        setId: String(s.setId || ""),
        characterIds: Array.isArray(s.characterIds) ? s.characterIds.map(String) : [],
        speakingCharacterId: s.speakingCharacterId || undefined,
        propIds: Array.isArray(s.propIds) ? s.propIds.map(String) : [],
        durationSec: Number(s.durationSec) || 12,
        wanClipsCount: Number(s.wanClipsCount) || Math.ceil((Number(s.durationSec) || 12) / 5),
        initialImagePrompt: String(s.initialImagePrompt || ""),
        chainMotionPrompts: Array.isArray(s.chainMotionPrompts) ? s.chainMotionPrompts.map(String) : [],
        cameraMotion: String(s.cameraMotion || "Plano fijo"),
        audio: {
          voiceType:
            s.audio?.voiceType === "character" || s.audio?.voiceType === "silence"
              ? s.audio.voiceType
              : "narrator",
          spokenText: s.audio?.spokenText || undefined,
          voiceEmotion: s.audio?.voiceEmotion || undefined,
          sfxTags: Array.isArray(s.audio?.sfxTags) ? s.audio.sfxTags.map(String) : [],
          aiMusicPrompt: String(s.audio?.aiMusicPrompt || fallback.scenes[0].audio.aiMusicPrompt),
          musicMood: String(s.audio?.musicMood || "Neutro"),
        },
        hudNotification: s.hudNotification
          ? {
              statKey: String(s.hudNotification.statKey || ""),
              delta: Number(s.hudNotification.delta) || 0,
              label: String(s.hudNotification.label || ""),
            }
          : undefined,
      }))
    : fallback.scenes;

  const choicesRaw: any[] = Array.isArray(raw.choices) ? raw.choices : [];
  const letters = ["A", "B", "C"] as const;
  const choices: RpgChoiceOption[] = letters.map((letter, i) => {
    const c = choicesRaw.find((x) => String(x?.letter || "").toUpperCase() === letter) || choicesRaw[i];
    const fb = fallback.choices[i];
    if (!c) return fb;
    return {
      letter,
      title: String(c.title || fb.title),
      shortDescription: String(c.shortDescription || fb.shortDescription),
      requirement: {
        statKey: c.requirement?.statKey || undefined,
        minValue: Number(c.requirement?.minValue) || 0,
        unlocked: Boolean(c.requirement?.unlocked),
      },
      consequences: {
        statDeltas: toRecord(c.consequences?.statDeltas),
        affinityDelta: c.consequences?.affinityDelta
          ? {
              characterId: String(c.consequences.affinityDelta.characterId || ""),
              value: Number(c.consequences.affinityDelta.value) || 0,
            }
          : undefined,
        addFlags: Array.isArray(c.consequences?.addFlags) ? c.consequences.addFlags.map(String) : [],
        nextEpisodeSeed: String(c.consequences?.nextEpisodeSeed || fb.consequences.nextEpisodeSeed),
      },
    };
  });

  return {
    campaignState,
    episodeTitle: String(raw.episodeTitle || fallback.episodeTitle),
    assetsManifest: {
      characters: Array.isArray(raw.assetsManifest?.characters)
        ? raw.assetsManifest.characters
        : fallback.assetsManifest.characters,
      sets: Array.isArray(raw.assetsManifest?.sets) ? raw.assetsManifest.sets : fallback.assetsManifest.sets,
      props: Array.isArray(raw.assetsManifest?.props) ? raw.assetsManifest.props : fallback.assetsManifest.props,
    },
    scenes,
    choices,
    seoSocial: {
      youtubeTitle: String(raw.seoSocial?.youtubeTitle || fallback.seoSocial.youtubeTitle),
      seoDescription: String(raw.seoSocial?.seoDescription || fallback.seoSocial.seoDescription),
      hashtags: Array.isArray(raw.seoSocial?.hashtags)
        ? raw.seoSocial.hashtags.map(String)
        : fallback.seoSocial.hashtags,
      ctaCommentText: String(raw.seoSocial?.ctaCommentText || fallback.seoSocial.ctaCommentText),
      aspectRatio:
        raw.seoSocial?.aspectRatio === "16:9" || raw.seoSocial?.aspectRatio === "1:1"
          ? raw.seoSocial.aspectRatio
          : "9:16",
    },
  };
}

/**
 * Aplica una decisión: statDeltas, afinidad, banderas, avance de episodio
 * y semilla del siguiente capítulo. Función pura.
 */
export function applyChoiceToCampaign(
  state: RpgCampaignState,
  choice: RpgChoiceOption | null,
  letter: "A" | "B" | "C"
): { gameState: RpgGameState; applied: RpgChoiceOption | null; nextEpisodeSeed: string } {
  const deltas = choice?.consequences.statDeltas || {};
  const hudStats = state.hudStats.map((stat) => {
    const delta = Number(deltas[stat.key]) || 0;
    if (!delta) return stat;
    const next = stat.value + delta;
    const clamped = Math.max(0, stat.maxValue != null ? Math.min(next, stat.maxValue) : next);
    return { ...stat, value: clamped };
  });

  const affinities = { ...state.affinities };
  const affinity = choice?.consequences.affinityDelta;
  if (affinity && affinity.characterId) {
    affinities[affinity.characterId] = (affinities[affinity.characterId] || 0) + affinity.value;
  }

  const addFlags = choice?.consequences.addFlags || [];
  const flags = Array.from(new Set([...state.flags, ...addFlags, `choice_${letter}`]));

  const nextEpisodeSeed =
    choice?.consequences.nextEpisodeSeed ||
    state.flags.find((f) => f.startsWith("seed_")) ||
    "Una puerta que ya estaba abierta empieza a cerrarse.";

  const gameState: RpgGameState = {
    ...state,
    episodeNumber: state.episodeNumber + 1,
    hudStats,
    affinities,
    flags,
    lastChoice: letter,
    nextEpisodeSeed,
  };

  return { gameState, applied: choice, nextEpisodeSeed };
}
