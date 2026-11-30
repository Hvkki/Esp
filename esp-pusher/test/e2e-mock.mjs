// End-to-end test against `wrangler dev` in mock mode (BUILD_MODE=mock in .dev.vars).
// Plays Claude (via the official MCP SDK client) and the phone (via the PWA's HTTP API).
//   npx wrangler dev   (in another terminal)
//   node test/e2e-mock.mjs [base_url]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const BASE = process.argv[2] || "http://127.0.0.1:8787";
const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const MCP_TOKEN = vars.MCP_TOKEN, PHONE_TOKEN = vars.PHONE_TOKEN;

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log("  ok   " + name); }
  else { failed++; console.log("  FAIL " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra).slice(0, 400) : "")); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const phone = (path, init = {}) => fetch(BASE + "/api/phone/" + path, {
  ...init, headers: { authorization: "Bearer " + PHONE_TOKEN, "content-type": "application/json", ...(init.headers || {}) },
});
const pj = async (path, body) => (await phone(path, { method: "POST", body: JSON.stringify(body ?? {}) })).json();

async function connect(url, headers) {
  const client = new Client({ name: "e2e", version: "1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return client;
}
async function tool(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  let data = null;
  try { data = JSON.parse(r.content?.[0]?.text ?? "null"); } catch { data = r.content?.[0]?.text; }
  return { isError: !!r.isError, data, text: r.content?.[0]?.text };
}
async function waitBuild(client, id) {
  for (let i = 0; i < 30; i++) {
    const s = await tool(client, "build_status", { build_id: id });
    if (s.data?.state === "succeeded" || s.data?.state === "failed") return s.data;
    await sleep(1000);
  }
  return null;
}

console.log("auth");
check("health is public", (await fetch(BASE + "/api/health")).status === 200);
check("/mcp without token -> 401", (await fetch(BASE + "/mcp", { method: "POST", body: "{}" })).status === 401);
check("/mcp wrong bearer -> 401", (await fetch(BASE + "/mcp", { method: "POST", headers: { authorization: "Bearer nope" }, body: "{}" })).status === 401);
check("/mcp/<wrong> -> 401", (await fetch(BASE + "/mcp/nope", { method: "POST", body: "{}" })).status === 401);
check("phone API wrong token -> 401", (await fetch(BASE + "/api/phone/poll", { method: "POST", headers: { authorization: "Bearer x" } })).status === 401);
check("kernel API wrong token -> 401", (await fetch(BASE + "/api/kernel/bxxxxxxxx/complete", { method: "POST", headers: { authorization: "Bearer x" }, body: "{}" })).status === 401);
check("GET /mcp -> 405", (await fetch(BASE + "/mcp", { headers: { authorization: "Bearer " + MCP_TOKEN } })).status === 405);
check("PWA served at /", (await (await fetch(BASE + "/")).text()).includes("<html") );

console.log("mcp (bearer header)");
const c = await connect(BASE + "/mcp", { authorization: "Bearer " + MCP_TOKEN });
const tools = (await c.listTools()).tools.map((t) => t.name).sort();
check("6 tools listed", JSON.stringify(tools) === JSON.stringify(["build_firmware", "build_status", "flash_status", "get_serial_log", "list_builds", "push_to_phone"]), tools);

console.log("mcp (token in URL path, for claude.ai custom connectors)");
const c2 = await connect(BASE + "/mcp/" + MCP_TOKEN, {});
check("path-token client lists tools", (await c2.listTools()).tools.length === 6);
await c2.close();

console.log("builds");
const blink = {
  "src/main.cpp": readFileSync(new URL("../examples/blink/src/main.cpp", import.meta.url), "utf8"),
};
const ini = readFileSync(new URL("../examples/blink/platformio.ini", import.meta.url), "utf8");
const bad = await tool(c, "build_firmware", { files: { "../evil.cpp": "x" } });
check("path traversal rejected", bad.isError && /invalid file path/.test(bad.text), bad.text);
const empty = await tool(c, "build_firmware", { files: {} });
check("empty files rejected", empty.isError, empty.text);

const b1 = await tool(c, "build_firmware", { files: blink, platformio_ini: ini, mock: true });
check("mock build accepted", !b1.isError && b1.data?.build_id && b1.data.state === "running", b1.data);
const s1 = await waitBuild(c, b1.data.build_id);
check("mock build succeeded", s1?.state === "succeeded", s1);
check("4 artifacts at S3 offsets", JSON.stringify(s1?.artifacts?.map((a) => [a.name, a.offset])) ===
  JSON.stringify([["bootloader.bin", "0x0"], ["partitions.bin", "0x8000"], ["boot_app0.bin", "0xe000"], ["firmware.bin", "0x10000"]]), s1?.artifacts);
check("log tail returned", /SUCCESS/.test(s1?.log_tail || ""), s1?.log_tail);

const b2 = await tool(c, "build_firmware", { files: [{ path: "src/main.cpp", content: "void setup(){}\n#error broken\nvoid loop(){}" }], mock: true });
const s2 = await waitBuild(c, b2.data.build_id);
check("compile error -> failed", s2?.state === "failed" && s2.error_kind === "compile", s2);
check("compiler_errors extracted", (s2?.compiler_errors || []).some((l) => /main\.cpp:2:2: error/.test(l)), s2?.compiler_errors);
const pBad = await tool(c, "push_to_phone", { build_id: b2.data.build_id });
check("push of failed build refused", pBad.isError && /failed/.test(pBad.text), pBad.text);
const unk = await tool(c, "build_status", { build_id: "bnope123" });
check("unknown build -> isError", unk.isError, unk.text);

console.log("phone flow");
const fs0 = await tool(c, "flash_status");
// Fresh state says never_seen; state persisted from earlier wrangler dev runs says offline/background.
check("phone not online yet", ["never_seen", "offline", "background"].includes(fs0.data?.phone?.status), fs0.data?.phone);
const push1 = await tool(c, "push_to_phone", { build_id: b1.data.build_id });
check("push queued (pending, dry run)", push1.data?.state === "pending" && push1.data.dry_run === true, push1.data);
check("push warns phone not online", /not online/.test(push1.data?.message || ""), push1.data?.message);

let poll = await pj("poll", { port: "USB 303a:1001", visible: true });
check("phone sees pending job", poll.job?.state === "pending" && poll.job.build_id === b1.data.build_id, poll.job);
check("phone sees build list", poll.builds?.length >= 2);
const fs1 = await tool(c, "flash_status");
check("phone now online", fs1.data?.phone?.status === "online" && fs1.data.phone.port === "USB 303a:1001", fs1.data?.phone);

// Supersede: a second push replaces the pending one
const push2 = await tool(c, "push_to_phone", { build_id: b1.data.build_id });
poll = await pj("poll", {});
check("new push supersedes old pending job", poll.job?.id === push2.data.job_id && push2.data.job_id !== push1.data.job_id);
const decl = await pj(`jobs/${push2.data.job_id}/decline`);
check("decline works", decl.state === "declined", decl);
const fsD = await tool(c, "flash_status");
check("flash_status shows declined", fsD.data?.current_job?.state === "declined", fsD.data?.current_job);

const push3 = await tool(c, "push_to_phone", { build_id: b1.data.build_id });
const man = await pj(`jobs/${push3.data.job_id}/start`);
check("start returns manifest", man.files?.length === 4 && man.job?.state === "flashing", man);
for (const f of man.files || []) {
  const buf = Buffer.from(await (await phone(f.url.replace("/api/phone/", ""))).arrayBuffer());
  check(`download ${f.name} sha256 ok`, createHash("sha256").update(buf).digest("hex") === f.sha256 && buf.length === f.size);
}
const again = await pj(`jobs/${push3.data.job_id}/start`);
check("job cannot be started twice", again.ok === false, again);
const busy = await tool(c, "push_to_phone", { build_id: b1.data.build_id });
check("push while flashing refused", busy.isError && /flashing/.test(busy.text), busy.text);
await pj(`jobs/${push3.data.job_id}/update`, { stage: "writing firmware.bin", pct: 42, chip: "ESP32-S3 (QFN56) rev v0.2", log: ["Connected", "Writing"] });
const fs2 = await tool(c, "flash_status");
check("progress visible to Claude", fs2.data?.current_job?.pct === 42 && /ESP32-S3/.test(fs2.data.current_job.chip), fs2.data?.current_job);
await pj(`jobs/${push3.data.job_id}/update`, { done: true, ok: true, stage: "done" });
const fs3 = await tool(c, "flash_status");
check("job done", fs3.data?.current_job?.state === "done" && fs3.data.current_job.pct === 100, fs3.data?.current_job);

// Failure path
const push4 = await tool(c, "push_to_phone", { build_id: b1.data.build_id });
await pj(`jobs/${push4.data.job_id}/start`);
await pj(`jobs/${push4.data.job_id}/update`, { done: true, ok: false, error: "Failed to connect to ESP32-S3: No serial data received." });
const fs4 = await tool(c, "flash_status");
check("flash failure reported", fs4.data?.current_job?.state === "failed" && /No serial data/.test(fs4.data.current_job.error), fs4.data?.current_job);

console.log("serial log");
await phone("serial", { method: "DELETE" });
const sl0 = await tool(c, "get_serial_log");
check("empty serial log has note", sl0.data?.line_count === 0 && sl0.data.note, sl0.data);
await phone("serial", { method: "POST", body: "esp-pusher blink: built\nblink 1\nbli", headers: { "content-type": "text/plain" } });
await phone("serial", { method: "POST", body: "nk 2\nblink 3\n", headers: { "content-type": "text/plain" } });
const sl = await tool(c, "get_serial_log", { lines: 2 });
check("serial lines joined across batches", sl.data?.lines === "blink 2\nblink 3", sl.data);

console.log("list");
const lb = await tool(c, "list_builds", { limit: 5 });
check("list_builds newest first", lb.data?.builds?.[0]?.build_id === b2.data.build_id && lb.data.count >= 2, lb.data);

await c.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
