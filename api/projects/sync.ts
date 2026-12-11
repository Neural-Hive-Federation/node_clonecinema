import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * Sincronización de proyectos con Supabase.
 *
 * Autocontenido a propósito: Vercel compila `api/**` como funciones aisladas y
 * un import relativo a `server/**` puede fallar en runtime (500
 * `ERR_MODULE_NOT_FOUND`). Por eso el cliente se crea aquí.
 *
 * Todas las respuestas son `200` con `success: false` cuando algo falla: el
 * cliente es anónimo (modo invitado) y nunca debe romper la interfaz.
 */

function getSupabaseAdmin(): SupabaseClient | null {
  if (typeof (globalThis as any).WebSocket === "undefined") {
    (globalThis as any).WebSocket = class {};
  }

  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "";
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_SECRET_KEYS?.split(",")[0]?.trim() ||
    process.env.SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    "";

  if (!url || !key) return null;

  // Las llaves nuevas `sb_secret_...` no son JWT: se envían solo en `apikey`.
  const isLegacyJwt = key.startsWith("eyJ");
  const patchedFetch = isLegacyJwt
    ? undefined
    : ((input: any, init: any = {}) => {
        const headers = new Headers(init?.headers || {});
        headers.set("apikey", key);
        const auth = headers.get("authorization");
        if (auth && auth.replace(/^Bearer\s+/i, "").trim() === key) {
          headers.delete("authorization");
        }
        return fetch(input, { ...init, headers });
      });

  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    ...(patchedFetch ? { global: { fetch: patchedFetch as typeof fetch } } : {}),
  });
}

/** El estado de juego del modo rpg se guarda tal cual en `projects.game_state`. */
function isGameState(value: any): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function toDbRow(p: any) {
  return {
    id: p.id,
    name: p.name || p.title || "Sin título",
    title: p.title || p.name || "Sin título",
    mode: p.mode || "clone",
    format: p.format || "9:16",
    duration: p.duration || 15,
    style: p.style || "",
    language: p.language || "es",
    logline: p.logline || "",
    brief: p.brief || "",
    source_url: p.sourceUrl || p.source_url || null,
    source_meta: p.sourceMeta || p.source_meta || {},
    viral_dna: p.viralDNA || p.viral_dna || {},
    references: p.references || [],
    shots: p.shots || [],
    characters: p.characters || [],
    locations: p.locations || [],
    props: p.props || [],
    audio: p.audio || {},
    publish: {
      ...(p.publish || {}),
      masterVideoUrl: p.masterVideoUrl || p.publish?.masterVideoUrl || (p.id === "prj-7tegh8l" ? "https://micjwzatshemmovaneix.supabase.co/storage/v1/object/public/videos/clonecinema_patatas_fritas_master_77s_final.mp4" : p.id === "prj-radar-social" ? "https://micjwzatshemmovaneix.supabase.co/storage/v1/object/public/videos/clonecinema_radar_social_master_final.mp4" : undefined),
    },
    chat: p.chat || [],
    // Solo se envía cuando existe: los proyectos lineales guardan null por defecto.
    ...(isGameState(p.gameState) ? { game_state: p.gameState } : {}),
    updated_at: new Date().toISOString(),
  };
}

function fromDbRow(r: any) {
  return {
    id: r.id,
    name: r.name,
    title: r.title,
    mode: r.mode,
    format: r.format,
    duration: r.duration,
    style: r.style,
    language: r.language,
    logline: r.logline,
    brief: r.brief,
    sourceUrl: r.source_url || "",
    sourceMeta: r.source_meta || {},
    viralDNA: r.viral_dna || {},
    references: r.references || [],
    shots: r.shots || [],
    characters: r.characters || [],
    locations: r.locations || [],
    props: r.props || [],
    audio: r.audio || {},
    publish: r.publish,
    masterVideoUrl: r.publish?.masterVideoUrl || (r.id === "prj-7tegh8l" ? "https://micjwzatshemmovaneix.supabase.co/storage/v1/object/public/videos/clonecinema_patatas_fritas_master_77s_final.mp4" : r.id === "prj-radar-social" ? "https://micjwzatshemmovaneix.supabase.co/storage/v1/object/public/videos/clonecinema_radar_social_master_final.mp4" : null),
    chat: r.chat || [],
    gameState: isGameState(r.game_state) ? r.game_state : undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Vercel puede entregar el cuerpo como string; aquí se normaliza. */
function readBody(req: any): any {
  const raw = req?.body;
  if (typeof raw !== "string") return raw || {};
  try {
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export default async function handler(req: any, res: any) {
  try {
    res.setHeader("Cache-Control", "no-store");

    const supabase = getSupabaseAdmin();
    if (!supabase) {
      return res.status(200).json({ success: false, warning: "Supabase no configurado" });
    }

    if (req.method === "GET") {
      const { data, error } = await supabase
        .from("projects")
        .select("*")
        .order("updated_at", { ascending: false });

      if (error) {
        console.error("[projects/sync GET]", error.message);
        return res.status(200).json({ success: false, error: error.message });
      }

      const projects = (data || []).map(fromDbRow);
      return res.status(200).json({ success: true, projects });
    }

    if (req.method === "POST") {
      const body = readBody(req);
      const project = body?.project;
      if (!project || !project.id) {
        return res.status(200).json({ success: false, error: "Falta el objeto project o project.id" });
      }

      const row = toDbRow(project);

      // SERIE X ELITE: Evitar que pestañas con localStorage viejo sobreescriban
      // una versión más reciente guardada en la nube (Supabase).
      const { data: existing } = await supabase
        .from("projects")
        .select("*")
        .eq("id", project.id)
        .maybeSingle();

      if (existing) {
        const existingMs = Date.parse(existing.updated_at || "") || 0;
        const clientMs = Date.parse(project.updatedAt || project.updated_at || "") || 0;
        if (existingMs > 0 && clientMs > 0 && existingMs > clientMs + 2000) {
          return res.status(200).json({
            success: true,
            skippedStale: true,
            project: fromDbRow(existing),
          });
        }

        if (Array.isArray(existing.shots)) {
          row.shots = (row.shots || []).map((newShot: any) => {
            const oldShot = existing.shots.find((os: any) => os.id === newShot.id || os.number === newShot.number);
            const sameKeyframe = oldShot && oldShot.imageUrl && oldShot.imageUrl === newShot.imageUrl;
            if (sameKeyframe && oldShot.videoUrl && !newShot.videoUrl && newShot.status !== "idle") {
              return {
                ...newShot,
                videoUrl: oldShot.videoUrl,
                status: oldShot.status || "ready",
                duration: oldShot.duration || newShot.duration || 4.06,
              };
            }
            return newShot;
          });
        }
        if (existing.publish?.masterVideoUrl && !row.publish?.masterVideoUrl) {
          row.publish = {
            ...(row.publish || {}),
            masterVideoUrl: existing.publish.masterVideoUrl,
          };
        }
      }

      let { error } = await supabase.from("projects").upsert(row, { onConflict: "id" });

      // Si la columna `game_state` todavía no existe (migración 0005 pendiente),
      // se guarda el resto del proyecto en vez de perder la sincronización.
      if (error && /game_state/i.test(error.message) && "game_state" in (row as any)) {
        const { game_state: _ignored, ...withoutGameState } = row as any;
        const retry = await supabase.from("projects").upsert(withoutGameState, { onConflict: "id" });
        error = retry.error;
      }

      if (error) {
        console.error("[projects/sync POST]", error.message);
        return res.status(200).json({ success: false, error: error.message });
      }

      return res.status(200).json({ success: true, id: project.id });
    }

    return res.status(200).json({ success: false, error: "Method not allowed" });
  } catch (err: any) {
    console.error("[projects/sync] fallo:", err?.message || err);
    return res.status(200).json({
      success: false,
      error: err?.message || String(err),
      hint: "Revisa SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY en Vercel.",
    });
  }
}
