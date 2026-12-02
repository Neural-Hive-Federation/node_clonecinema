/**
 * Cloudflare R2 Zero-Egress Upload Helper for CloneCinema.
 * Uploads media via the authenticated Cloudflare Worker R2 Gateway so heavy
 * MP4s, keyframes, and MP3s are served from *.r2.dev ($0 egress forever)
 * instead of burning Supabase Free egress quota.
 */
export async function uploadBufferToR2(params: {
  key: string;
  body: Buffer | Uint8Array;
  contentType: string;
  bucket?: string;
}): Promise<string | null> {
  const gateway = (process.env.R2_GATEWAY_URL || "").replace(/\/+$/, "");
  const secret = process.env.R2_UPLOAD_SECRET || "";
  const bucket = params.bucket || process.env.R2_BUCKET_NAME || "clonecinema-media";

  if (!gateway || !secret) {
    return null;
  }

  const cleanKey = params.key.replace(/^\/+/, "");
  const url = `${gateway}/upload/${bucket}/${cleanKey}`;

  try {
    const res = await fetch(url, {
      method: "PUT",
      headers: {
        "X-Upload-Key": secret,
        "Content-Type": params.contentType,
        "User-Agent": "CloneCinema/1.0",
      },
      body: params.body as any,
    });

    if (!res.ok) {
      const errTxt = await res.text().catch(() => "");
      console.warn(`[R2 Upload Warning] ${res.status} on ${cleanKey}: ${errTxt.slice(0, 180)}`);
      return null;
    }

    const data = (await res.json()) as { ok?: boolean; publicUrl?: string };
    return data?.publicUrl || null;
  } catch (err: any) {
    console.warn(`[R2 Upload Exception] on ${cleanKey}:`, err?.message || err);
    return null;
  }
}
