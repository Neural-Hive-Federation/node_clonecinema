import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * Llaves de Supabase: las antiguas son JWT (empiezan con "eyJ"); las nuevas
 * de servicio empiezan con `sb_secret_` y las públicas con `sb_publishable_`.
 */
export function isLegacyJwtKey(key: string): boolean {
  return key.startsWith("eyJ");
}

/**
 * supabase-js manda la llave también en `Authorization: Bearer <llave>`.
 * Las llaves `sb_secret_...` no son JWT y algunos servicios REST las rechazan
 * en ese header, así que se envían solo en `apikey`.
 * El token de un usuario real (JWT) nunca se toca.
 */
export function apiKeyFetch(key: string): typeof fetch | undefined {
  if (!key || isLegacyJwtKey(key)) return undefined;

  return ((input: any, init: any = {}) => {
    const headers = new Headers(init?.headers || {});
    headers.set("apikey", key);
    const auth = headers.get("authorization");
    if (auth && auth.replace(/^Bearer\s+/i, "").trim() === key) {
      headers.delete("authorization");
    }
    return fetch(input, { ...init, headers });
  }) as typeof fetch;
}

/** Cliente con llave de servicio, compatible con JWT antiguos y `sb_secret_`. */
export function createServiceClient(
  url: string,
  key: string,
  options: Record<string, any> = {}
): SupabaseClient {
  const patched = apiKeyFetch(key);
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    ...options,
    ...(patched ? { global: { ...(options.global || {}), fetch: patched } } : {}),
  });
}

/** Llave de servicio desde el entorno, en cualquiera de sus nombres. */
export function serviceKeyFromEnv(): string {
  return (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_SECRET_KEYS?.split(",")[0]?.trim() ||
    process.env.SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    ""
  );
}

export function supabaseUrlFromEnv(): string {
  return process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "";
}

/** Crea el cliente de servicio desde el entorno, o `null` si falta configuración. */
export function serviceClientFromEnv(options: Record<string, any> = {}): SupabaseClient | null {
  const url = supabaseUrlFromEnv();
  const key = serviceKeyFromEnv();
  if (!url || !key) return null;
  return createServiceClient(url, key, options);
}
