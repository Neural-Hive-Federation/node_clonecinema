/**
 * Cliente REST de Kaggle para los kernels del modo RPG.
 *
 * Vercel no tiene la CLI `kaggle` ni un filesystem persistente: todo se hace
 * por HTTP, igual que `api/generate/batch.ts` y `api/jobs/[id].ts`.
 */

const KAGGLE_API_BASE = "https://api.kaggle.com/v1";

export interface KernelRef {
  userName: string;
  kernelSlug: string;
  versionNumber?: number;
}

export function kaggleAuthHeaders(): Record<string, string> {
  const token = (process.env.KAGGLE_KEY || process.env.KAGGLE_API_TOKEN || "").trim();
  if (!token) {
    throw new Error("Kaggle API token no configurado. Define KAGGLE_KEY en el entorno.");
  }
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

export function hasKaggleCredentials(): boolean {
  return Boolean((process.env.KAGGLE_USERNAME || "").trim() && (process.env.KAGGLE_KEY || "").trim());
}

/** `owner/slug@3` -> partes separadas. */
export function parseKernelRef(kernelRef: string): KernelRef {
  const [refPart, verPart] = String(kernelRef || "").split("@");
  const [userName, ...slugParts] = refPart.split("/");
  const version = verPart ? parseInt(verPart, 10) : NaN;
  return {
    userName: userName || process.env.KAGGLE_USERNAME || "",
    kernelSlug: slugParts.join("/") || refPart,
    versionNumber: Number.isFinite(version) ? version : undefined,
  };
}

export async function pushKernelViaRest(params: {
  slug: string;
  title: string;
  text: string;
  enableGpu?: boolean;
}): Promise<{ ref: string; versionNumber: number }> {
  const res = await fetch(`${KAGGLE_API_BASE}/kernels.KernelsApiService/SaveKernel`, {
    method: "POST",
    headers: kaggleAuthHeaders(),
    body: JSON.stringify({
      slug: params.slug,
      newTitle: params.title,
      text: params.text,
      language: "python",
      kernelType: "script",
      isPrivate: true,
      // `NvidiaTeslaT4` es el identificador oficial del acelerador GPU. Kaggle
      // retiró la T4 simple: este pool entrega una máquina con GPU y el kernel
      // usa un solo dispositivo (`cuda:0`), sin reservar la segunda tarjeta.
      machineShape: "NvidiaTeslaT4",
      enableGpu: params.enableGpu !== false,
      enableInternet: true,
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Kaggle SaveKernel error (${res.status}): ${detail.slice(0, 300)}`);
  }

  const data: any = await res.json();
  const versionNumber = Number(data?.versionNumber);
  if (!Number.isInteger(versionNumber) || versionNumber <= 0) {
    throw new Error("Kaggle no devolvió versionNumber: la sesión no quedó registrada.");
  }
  return { ref: data?.ref || params.slug, versionNumber };
}

export async function getKernelSessionStatus(
  kernel: KernelRef
): Promise<{ status: string; failureMessage?: string }> {
  const body: Record<string, unknown> = {
    userName: kernel.userName,
    kernelSlug: kernel.kernelSlug,
  };
  if (kernel.versionNumber) body.versionNumber = kernel.versionNumber;

  const res = await fetch(`${KAGGLE_API_BASE}/kernels.KernelsApiService/GetKernelSessionStatus`, {
    method: "POST",
    headers: kaggleAuthHeaders(),
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Kaggle GetStatus error (${res.status}): ${detail.slice(0, 200)}`);
  }

  const data: any = await res.json();
  const failureMessage =
    typeof data?.failureMessage === "string" && data.failureMessage.trim()
      ? data.failureMessage.trim()
      : undefined;
  return { status: String(data?.status || "QUEUED").toUpperCase(), failureMessage };
}

export async function listKernelSessionOutput(
  kernel: KernelRef
): Promise<{ files?: { fileName: string; url: string }[]; log?: string }> {
  const body: Record<string, unknown> = {
    userName: kernel.userName,
    kernelSlug: kernel.kernelSlug,
  };
  if (kernel.versionNumber) body.versionNumber = kernel.versionNumber;

  const res = await fetch(`${KAGGLE_API_BASE}/kernels.KernelsApiService/ListKernelSessionOutput`, {
    method: "POST",
    headers: kaggleAuthHeaders(),
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Kaggle ListOutput error (${res.status}): ${detail.slice(0, 200)}`);
  }

  return (await res.json()) as any;
}
