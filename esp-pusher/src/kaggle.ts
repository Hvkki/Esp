import type { Env } from "./types";
import kernelTemplate from "./kernel_template.py";

const WWW = "https://www.kaggle.com/api/v1";
const RPC = "https://api.kaggle.com/v1/kernels.KernelsApiService";
// Kaggle answers 404 to requests without a recognisable User-Agent.
const UA = "esp-pusher/0.1 (+cloudflare-worker)";

export class KaggleError extends Error {
  constructor(message: string, public status = 0) { super(message); }
}

export function kaggleConfigured(env: Env): boolean {
  return !!(env.KAGGLE_USERNAME && env.KAGGLE_KEY);
}

/** New-style tokens (KGAT_...) are Bearer tokens; legacy 32-hex keys use HTTP Basic username:key. */
function authHeader(env: Env): string {
  const key = (env.KAGGLE_KEY || "").trim();
  if (/^KGAT_/i.test(key)) return `Bearer ${key}`;
  return "Basic " + btoa(`${env.KAGGLE_USERNAME}:${key}`);
}

async function call(env: Env, url: string, init: RequestInit = {}): Promise<any> {
  if (!kaggleConfigured(env)) throw new KaggleError("Kaggle credentials missing: run `wrangler secret put KAGGLE_USERNAME` and `wrangler secret put KAGGLE_KEY`");
  const res = await fetch(url, {
    ...init,
    headers: {
      authorization: authHeader(env),
      "user-agent": UA,
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 300) }; }
  if (!res.ok || (body && typeof body.code === "number" && body.code >= 400)) {
    const msg = body?.message || body?.error || body?.raw || `HTTP ${res.status}`;
    const hint = res.status === 401 ? " (Kaggle rejected the credentials: check KAGGLE_USERNAME / KAGGLE_KEY)" :
                 res.status === 403 ? " (forbidden: the Kaggle account may need phone verification)" :
                 res.status === 429 ? " (Kaggle rate limit, try again in a minute)" : "";
    throw new KaggleError(`Kaggle API ${res.status}: ${msg}${hint}`, res.status);
  }
  return body;
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function kernelSlugFor(buildId: string): string {
  // Kaggle derives the slug from the title; keep them identical (lowercase, digits, dashes).
  return `esp-pusher-${buildId}`;
}

/** Fill the Python kernel template. Values are JSON-encoded, which is also valid Python string syntax. */
export function renderKernel(params: {
  workerUrl: string; buildId: string; uploadToken: string; board: string;
  files: Record<string, string>; platformioIni: string | null; pioVersion: string;
}): string {
  const payload = b64(new TextEncoder().encode(JSON.stringify({
    files: params.files, platformio_ini: params.platformioIni, board: params.board,
  })));
  const subs: Record<string, string> = {
    '"__WORKER_URL__"': JSON.stringify(params.workerUrl),
    '"__BUILD_ID__"': JSON.stringify(params.buildId),
    '"__UPLOAD_TOKEN__"': JSON.stringify(params.uploadToken),
    '"__PIO_VERSION__"': JSON.stringify(params.pioVersion),
    '"__PAYLOAD_B64__"': JSON.stringify(payload),
  };
  let src = kernelTemplate as string;
  for (const [k, v] of Object.entries(subs)) {
    if (!src.includes(k)) throw new Error(`kernel template is missing placeholder ${k}`);
    src = src.split(k).join(v);
  }
  return src;
}

export interface PushResult { ref: string; url: string; versionNumber?: number; cacheMissing?: boolean }

/** Toolchain cache dataset ("owner/slug"), or null when disabled. Default: <KAGGLE_USERNAME>/esp-pusher-cache. */
export function cacheDataset(env: Env): string | null {
  const v = (env.PIO_CACHE_DATASET ?? "").trim();
  if (v.toLowerCase() === "off") return null;
  return v || `${env.KAGGLE_USERNAME}/esp-pusher-cache`;
}

export async function pushKernel(env: Env, buildId: string, source: string): Promise<PushResult> {
  const cache = cacheDataset(env);
  try {
    return await pushKernelWith(env, buildId, source, cache ? [cache] : []);
  } catch (e) {
    if (cache && e instanceof KaggleError && /dataset/i.test(e.message)) {
      return { ...(await pushKernelWith(env, buildId, source, [])), cacheMissing: true };
    }
    throw e;
  }
}

async function pushKernelWith(env: Env, buildId: string, source: string, datasets: string[]): Promise<PushResult> {
  const slug = kernelSlugFor(buildId);
  const body = {
    slug: `${env.KAGGLE_USERNAME}/${slug}`,
    newTitle: slug,
    text: source,
    language: "python",
    kernelType: "script",
    isPrivate: true,
    enableGpu: false,
    enableTpu: false,
    enableInternet: true,
    datasetDataSources: datasets,
    kernelDataSources: [],
    competitionDataSources: [],
    modelDataSources: [],
    categoryIds: [],
  };
  const r = await call(env, `${WWW}/kernels/push`, { method: "POST", body: JSON.stringify(body) });
  if (r?.error) throw new KaggleError(`Kaggle refused the kernel: ${r.error}`);
  if (datasets.length && (r?.invalidDatasetSources || []).length) {
    throw new KaggleError(`cache dataset not usable: ${r.invalidDatasetSources.join(", ")}`);
  }
  return { ref: r?.ref || `/${env.KAGGLE_USERNAME}/${slug}`, url: r?.url || `https://www.kaggle.com/code/${env.KAGGLE_USERNAME}/${slug}`, versionNumber: r?.versionNumber };
}

/** Returns lowercase status: queued | running | complete | error | cancelrequested | cancelacknowledged | newscript */
export async function kernelStatus(env: Env, slug: string): Promise<{ status: string; failureMessage?: string }> {
  const [user, kslug] = slug.split("/");
  const r = await call(env, `${WWW}/kernels/status?userName=${encodeURIComponent(user)}&kernelSlug=${encodeURIComponent(kslug)}`);
  return { status: String(r?.status || "unknown").toLowerCase().replace(/^kernel_worker_status_/, "").replace(/_/g, ""), failureMessage: r?.failureMessage || undefined };
}

/** Last lines of the kernel's stdout/stderr, for failures where the kernel never reported back. */
export async function kernelLogTail(env: Env, slug: string, lines = 60): Promise<string> {
  const [user, kslug] = slug.split("/");
  const r = await call(env, `${WWW}/kernels/output?userName=${encodeURIComponent(user)}&kernelSlug=${encodeURIComponent(kslug)}&pageSize=5`);
  const raw: string = r?.log || "";
  let text = "";
  try {
    const entries = JSON.parse(raw) as { data?: string }[];
    text = entries.map((e) => e.data || "").join("");
  } catch {
    text = raw;
  }
  const all = text.replace(/\r\n/g, "\n").split("\n");
  return all.slice(-lines).join("\n");
}

export async function deleteKernel(env: Env, slug: string): Promise<void> {
  const [user, kslug] = slug.split("/");
  const r = await call(env, `${RPC}/DeleteKernel`, { method: "POST", body: JSON.stringify({ userName: user, kernelSlug: kslug }) });
  if (r?.errorMessage) throw new KaggleError(`Kaggle delete failed: ${r.errorMessage}`);
}

/** Files the kernel saved to /kaggle/working (signed download URLs, no auth needed to fetch). */
export async function kernelOutputFiles(env: Env, slug: string): Promise<Record<string, string>> {
  const [user, kslug] = slug.split("/");
  const out: Record<string, string> = {};
  let token = "";
  for (let page = 0; page < 5; page++) {
    const r = await call(env, `${WWW}/kernels/output?userName=${encodeURIComponent(user)}&kernelSlug=${encodeURIComponent(kslug)}&pageSize=50${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`);
    for (const f of (r?.files || []) as { fileName?: string; url?: string }[]) if (f.fileName && f.url) out[f.fileName] = f.url;
    token = r?.nextPageToken || "";
    if (!token) break;
  }
  return out;
}
