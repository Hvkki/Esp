import type { Env } from "./types";

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export function errorJson(status: number, message: string, extra: Record<string, unknown> = {}): Response {
  return json({ ok: false, error: message, ...extra }, status);
}

/** Constant-time string comparison (both sides hashed first so length leaks nothing). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export function bearer(req: Request): string {
  const h = req.headers.get("authorization") || "";
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : "";
}

export function randomId(bytes = 16): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return [...b].map((v) => v.toString(16).padStart(2, "0")).join("");
}

/** Short, sortable, lowercase build id, also safe as part of a Kaggle slug. */
export function newBuildId(): string {
  const t = Date.now().toString(36);
  const r = randomId(3);
  return `b${t}${r}`;
}

async function hmacHex(key: string, msg: string): Promise<string> {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode(msg));
  return [...new Uint8Array(sig)].map((v) => v.toString(16).padStart(2, "0")).join("");
}

/** One-time upload token for a build: HMAC(UPLOAD_TOKEN_SECRET, buildId:nonce). The nonce lives in
 *  the build record and is wiped when the kernel reports completion, which revokes the token. */
export async function uploadToken(env: Env, buildId: string, nonce: string): Promise<string> {
  if (!env.UPLOAD_TOKEN_SECRET) throw new Error("UPLOAD_TOKEN_SECRET is not set (wrangler secret put UPLOAD_TOKEN_SECRET)");
  return "up_" + (await hmacHex(env.UPLOAD_TOKEN_SECRET, `${buildId}:${nonce}`));
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(d)].map((v) => v.toString(16).padStart(2, "0")).join("");
}

export function intVar(v: string | undefined, dflt: number): number {
  const n = parseInt(v ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

export function tailLines(text: string, n: number): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-n).join("\n");
}

/** Pull compiler diagnostics (file:line:col: error: ...) out of a PlatformIO log. */
export function extractErrors(log: string, max = 25): string[] {
  const out: string[] = [];
  for (const line of log.split(/\r?\n/)) {
    if (/(\berror\b|fatal error|undefined reference|\*\*\* \[|Error \d+|multiple definition|not declared|UnknownBoard|UnknownPackage|PlatformioException)/i.test(line)
      && !/^\s*(Compiling|Archiving|Linking|Indexing)\b/.test(line)) {
      out.push(line.trim());
      if (out.length >= max) break;
    }
  }
  return out;
}
