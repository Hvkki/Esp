import type { Env } from "./types";
import { Hub, UPLOAD_NAMES } from "./hub";
import { handleMcp } from "./mcp";
import { kaggleConfigured } from "./kaggle";
import { bearer, errorJson, json, safeEqual, sha256Hex } from "./util";

export { Hub };

const MAX_UPLOAD = 16 * 1024 * 1024;

function hub(env: Env) {
  return env.HUB.get(env.HUB.idFromName("main"));
}

function msg(e: any): string {
  return String(e?.message || e);
}

async function handleKernel(req: Request, env: Env, parts: string[]): Promise<Response> {
  // /api/kernel/:id/phase | /api/kernel/:id/file/:name | /api/kernel/:id/complete
  const [id, action, name] = parts;
  const h = hub(env);
  if (!(await h.checkUploadToken(id, bearer(req)))) {
    return errorJson(401, "invalid or expired upload token (tokens are one-time and end when the build reports completion)");
  }
  try {
    if (action === "phase" && req.method === "POST") {
      const body = (await req.json()) as { phase?: string; tail?: string };
      await h.kernelPhase(id, body.phase || "running", body.tail);
      return json({ ok: true });
    }
    if (action === "file" && req.method === "PUT") {
      if (!UPLOAD_NAMES.has(name)) return errorJson(400, `unexpected file name "${name}"`);
      const len = Number(req.headers.get("content-length") || 0);
      if (len > MAX_UPLOAD) return errorJson(413, "file too large");
      const data = await req.arrayBuffer();
      if (data.byteLength > MAX_UPLOAD) return errorJson(413, "file too large");
      await h.putBlob(`builds/${id}/${name}`, data);
      await h.recordUpload(id, name, data.byteLength, await sha256Hex(data));
      return json({ ok: true, size: data.byteLength });
    }
    if (action === "complete" && req.method === "POST") {
      const state = await h.kernelComplete(id, await req.json());
      return json({ ok: true, state });
    }
  } catch (e) {
    return errorJson(400, msg(e));
  }
  return errorJson(404, "not found");
}

async function handlePhone(req: Request, env: Env, parts: string[]): Promise<Response> {
  if (!env.PHONE_TOKEN) return errorJson(503, "server not configured: PHONE_TOKEN secret is not set");
  if (!(await safeEqual(bearer(req), env.PHONE_TOKEN))) return errorJson(401, "bad phone token: open the pairing link again");
  const h = hub(env);
  const [a, b, c] = parts;
  try {
    if (a === "poll" && req.method === "POST") {
      const info = (await req.json().catch(() => ({}))) as any;
      return json(await h.phonePoll({
        user_agent: req.headers.get("user-agent") || undefined,
        port: typeof info.port === "string" ? info.port : undefined,
        serial_open: typeof info.serial_open === "boolean" ? info.serial_open : undefined,
        visible: typeof info.visible === "boolean" ? info.visible : undefined,
        auto_flash: typeof info.auto_flash === "boolean" ? info.auto_flash : undefined,
      }));
    }
    if (a === "jobs" && b && c === "start" && req.method === "POST") return json(await h.jobManifest(b));
    if (a === "jobs" && b && c === "update" && req.method === "POST") return json(await h.jobUpdate(b, (await req.json()) as any));
    if (a === "jobs" && b && c === "decline" && req.method === "POST") return json(await h.jobUpdate(b, { decline: true }));
    if (a === "builds" && b && c === "push" && req.method === "POST") return json(await h.pushToPhone(b, "phone"));
    if (a === "builds" && b && c === "log" && req.method === "GET") {
      if (!/^b[0-9a-z]{6,24}$/.test(b)) return errorJson(400, "bad build id");
      const obj = await h.getBlob(`builds/${b}/build.log`);
      if (!obj) return errorJson(404, "no log for this build");
      return new Response(obj, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    }
    if (a === "artifact" && b && c && req.method === "GET") {
      if (!/^b[0-9a-z]{6,24}$/.test(b) || !UPLOAD_NAMES.has(c)) return errorJson(400, "bad artifact path");
      const obj = await h.getBlob(`builds/${b}/${c}`);
      if (!obj) return errorJson(404, "artifact not found (build may have been cleaned up)");
      return new Response(obj, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
    }
    if (a === "serial" && req.method === "POST") {
      const text = await req.text();
      await h.appendSerial(text);
      return json({ ok: true });
    }
    if (a === "serial" && req.method === "DELETE") {
      await h.clearSerial();
      return json({ ok: true });
    }
  } catch (e) {
    return errorJson(400, msg(e));
  }
  return errorJson(404, "not found");
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    // ── MCP: /mcp with "Authorization: Bearer <MCP_TOKEN>", or /mcp/<MCP_TOKEN> for clients that can only take a URL ──
    if (path === "/mcp" || path.startsWith("/mcp/")) {
      if (!env.MCP_TOKEN) return errorJson(503, "server not configured: MCP_TOKEN secret is not set");
      const pathToken = path.startsWith("/mcp/") ? decodeURIComponent(path.slice(5).replace(/\/+$/, "")) : "";
      const token = pathToken || bearer(req);
      if (!(await safeEqual(token, env.MCP_TOKEN))) {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json" } });
      }
      return handleMcp(req, hub(env), url.origin);
    }

    if (path.startsWith("/api/")) {
      const parts = path.split("/").filter(Boolean).slice(1); // drop "api"
      if (parts[0] === "health") {
        return json({
          ok: true, service: "esp-pusher", mode: (env.BUILD_MODE || "kaggle").toLowerCase(),
          storage: env.BUCKET ? "r2" : "durable-object",
          kaggle_configured: kaggleConfigured(env),
          secrets: { MCP_TOKEN: !!env.MCP_TOKEN, PHONE_TOKEN: !!env.PHONE_TOKEN, UPLOAD_TOKEN_SECRET: !!env.UPLOAD_TOKEN_SECRET },
        });
      }
      if (parts[0] === "kernel") return handleKernel(req, env, parts.slice(1));
      if (parts[0] === "phone") return handlePhone(req, env, parts.slice(1));
      return errorJson(404, "not found");
    }

    // Everything else: the PWA (static assets normally answer before the Worker runs).
    return env.ASSETS.fetch(req);
  },

  async scheduled(_ctrl: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(hub(env).maintenance().then((r) => {
      if (r.errors.length) console.log("maintenance errors", JSON.stringify(r.errors));
    }));
  },
} satisfies ExportedHandler<Env>;
