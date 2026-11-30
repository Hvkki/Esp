#!/usr/bin/env node
// esp-pusher command-line client: the same tools as the MCP connector, for Claude Code sessions.
// No dependencies (Node 18+). Credentials come from a key file with two lines:
//   ESP_PUSHER_URL=https://esp-pusher.<you>.workers.dev
//   ESP_PUSHER_TOKEN=<MCP_TOKEN>
// Lookup order: --key <file>, $ESP_PUSHER_KEY, ./esp-pusher.key, ~/esp-pusher.key, any uploaded *esp-pusher*.key
// under /root/.claude/uploads. ESP_PUSHER_URL / ESP_PUSHER_TOKEN environment variables also work.
//
// Usage:
//   node esp.mjs build <project-dir | file...> [--mock] [--board ID] [--no-wait]
//   node esp.mjs status <build_id> [--lines N]
//   node esp.mjs push <build_id>            queue on the phone (you tap Flash there)
//   node esp.mjs flash [--wait]             flash status (--wait: until done/failed)
//   node esp.mjs serial [N]                 last N lines the board printed
//   node esp.mjs list
//   node esp.mjs go <project-dir | file...> build, wait, push, wait for the flash, print serial
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, basename } from "node:path";
import { homedir } from "node:os";

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
const bool = (name) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };

function findUploadedKey() {
  const root = "/root/.claude/uploads";
  if (!existsSync(root)) return null;
  const stack = [root];
  while (stack.length) {
    const d = stack.pop();
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) stack.push(p);
      else if (/esp-pusher.*\.(key|env|txt)$/i.test(n)) return p;
    }
  }
  return null;
}

function loadCreds() {
  const keyArg = flag("--key");
  let url = process.env.ESP_PUSHER_URL, token = process.env.ESP_PUSHER_TOKEN;
  if (url && token) return { url, token };
  const candidates = [keyArg, process.env.ESP_PUSHER_KEY, "esp-pusher.key", join(homedir(), "esp-pusher.key"), findUploadedKey()].filter(Boolean);
  for (const f of candidates) {
    if (!existsSync(f)) continue;
    const kv = Object.fromEntries(readFileSync(f, "utf8").split("\n").map((l) => l.trim()).filter((l) => /^[A-Z_]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    url = kv.ESP_PUSHER_URL || kv.WORKER_URL;
    token = kv.ESP_PUSHER_TOKEN || kv.MCP_TOKEN;
    if (url && token) return { url: url.replace(/\/+$/, ""), token };
  }
  console.error("No esp-pusher key found. Upload your esp-pusher.key file to the chat, or pass --key <file>.");
  process.exit(2);
}

const { url, token } = loadCreds();
let rpcId = 0;
async function tool(name, a = {}) {
  const res = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: a } }),
  });
  if (res.status === 401) { console.error("The server rejected the token (it may have been rotated)."); process.exit(2); }
  const body = await res.json();
  if (body.error) throw new Error(body.error.message);
  const text = body.result?.content?.[0]?.text ?? "";
  if (body.result?.isError) throw new Error(text);
  try { return JSON.parse(text); } catch { return text; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const show = (o) => console.log(typeof o === "string" ? o : JSON.stringify(o, null, 2));

const SKIP = /(^|\/)(\.pio|\.git|node_modules|\.vscode|build)(\/|$)/;
function collectFiles(paths) {
  const files = {};
  for (const p of paths) {
    if (!existsSync(p)) throw new Error(`not found: ${p}`);
    if (statSync(p).isDirectory()) {
      const stack = [p];
      while (stack.length) {
        const d = stack.pop();
        for (const n of readdirSync(d)) {
          const full = join(d, n), rel = relative(p, full).replace(/\\/g, "/");
          if (SKIP.test(rel)) continue;
          if (statSync(full).isDirectory()) stack.push(full);
          else if (/\.(c|cc|cpp|cxx|h|hh|hpp|ino|S|s|ini|txt|csv|json)$/.test(n)) files[rel] = readFileSync(full, "utf8");
        }
      }
    } else {
      const n = basename(p);
      files[/\.(ini)$/.test(n) ? "platformio.ini" : /\.(h|hpp)$/.test(n) ? `include/${n}` : `src/${n.replace(/\.ino$/, ".cpp")}`] = readFileSync(p, "utf8");
    }
  }
  // Arduino .ino needs #include <Arduino.h> to compile as .cpp
  for (const [k, v] of Object.entries(files)) if (k.startsWith("src/") && k.endsWith(".cpp") && /void\s+setup\s*\(/.test(v) && !/#include\s*<Arduino\.h>/.test(v)) files[k] = "#include <Arduino.h>\n" + v;
  if (!Object.keys(files).some((k) => k.startsWith("src/"))) throw new Error("no source files found (expected src/*.cpp or a .cpp/.ino file)");
  return files;
}

async function waitBuild(id) {
  let last = "";
  for (;;) {
    const s = await tool("build_status", { build_id: id, log_lines: 30 });
    if (s.phase !== last) { console.error(`  ${s.state}: ${s.phase}`); last = s.phase; }
    if (s.state === "succeeded" || s.state === "failed") return s;
    await sleep(5000);
  }
}
async function waitFlash() {
  let last = "";
  for (let i = 0; ; i++) {
    const f = await tool("flash_status");
    const j = f.current_job;
    const line = j ? `${j.state} ${j.stage || ""} ${j.pct ?? ""}%` : "no job";
    if (line !== last) { console.error(`  phone ${f.phone.status}: ${line}`); last = line; }
    if (!j || ["done", "failed", "declined", "superseded", "expired"].includes(j.state)) return f;
    await sleep(3000);
  }
}

const cmd = args.shift();
try {
  switch (cmd) {
    case "build":
    case "go": {
      const mock = bool("--mock"), noWait = bool("--no-wait"), board = flag("--board");
      const files = collectFiles(args);
      console.error(`building ${Object.keys(files).join(", ")}${mock ? " (mock)" : ""}`);
      const b = await tool("build_firmware", { files, mock, ...(board ? { board } : {}) });
      if (b.state === "failed") { show(b); process.exit(1); }
      console.error(`build_id ${b.build_id}`);
      if (cmd === "build" && noWait) { show(b); break; }
      const s = await waitBuild(b.build_id);
      if (s.state === "failed") { show({ build_id: s.build_id, state: s.state, error: s.error, compiler_errors: s.compiler_errors, log_tail: s.log_tail }); process.exit(1); }
      if (cmd === "build") { show({ build_id: s.build_id, state: s.state, duration_s: s.duration_s, artifacts: s.artifacts }); break; }
      const p = await tool("push_to_phone", { build_id: s.build_id });
      console.error(`queued on phone (${p.phone.status}): tap Flash on the phone`);
      const f = await waitFlash();
      show(f.current_job);
      if (f.current_job?.state === "done") { await sleep(6000); show((await tool("get_serial_log", { lines: 30 })).lines || "(no serial output yet)"); }
      break;
    }
    case "status": show(await tool("build_status", { build_id: args[0], log_lines: Number(flag("--lines")) || 40 })); break;
    case "push": show(await tool("push_to_phone", { build_id: args[0] })); break;
    case "flash": show(bool("--wait") ? (await waitFlash()) : await tool("flash_status")); break;
    case "serial": { const r = await tool("get_serial_log", { lines: Number(args[0]) || 100 }); console.log(r.lines || r.note || "(empty)"); break; }
    case "list": show(await tool("list_builds", { limit: 20 })); break;
    default:
      console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).slice(0, 16).map((l) => l.slice(3)).join("\n"));
  }
} catch (e) {
  console.error("error:", e.message);
  process.exit(1);
}
