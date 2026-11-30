// Headless smoke test of the phone PWA against `wrangler dev` (needs Playwright + Chromium installed).
//   node test/pwa-smoke.cjs [base_url]
// Covers pairing, polling, the build list, the flash-request card, dismiss, the error path when no board
// is selectable, and that the pinned esptool-js / web-serial-polyfill load from esm.sh. Real USB is NOT covered.
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

const BASE = process.argv[2] || "http://127.0.0.1:8787";
const vars = Object.fromEntries(fs.readFileSync(path.join(__dirname, "../.dev.vars"), "utf8").split("\n")
  .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
let passed = 0, failed = 0;
const check = (n, c, x) => { c ? passed++ : failed++; console.log((c ? "  ok   " : "  FAIL ") + n + (!c && x !== undefined ? "  -> " + JSON.stringify(x).slice(0, 300) : "")); };

async function rpc(method, params) {
  const r = await fetch(BASE + "/mcp", { method: "POST", headers: { authorization: "Bearer " + vars.MCP_TOKEN, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return r.json();
}
async function tool(name, args) { const r = await rpc("tools/call", { name, arguments: args }); return JSON.parse(r.result.content[0].text); }

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto(BASE + "/");
  check("unpaired page asks for pairing", await page.isVisible("#pairCard"));

  await page.goto(BASE + "/#pair=" + encodeURIComponent(vars.PHONE_TOKEN));
  await page.waitForFunction(() => document.getElementById("srvPill").textContent === "online", null, { timeout: 10000 });
  check("pairing link stored + hash removed", (await page.evaluate(() => location.hash)) === "" && (await page.evaluate(() => localStorage.getItem("phoneToken"))) === vars.PHONE_TOKEN);
  check("server pill online", (await page.textContent("#srvPill")) === "online");

  // Mock build -> appears in list -> push -> request card
  const b = await tool("build_firmware", { files: { "src/main.cpp": "void setup(){}\nvoid loop(){}\n" }, mock: true });
  for (let i = 0; i < 20; i++) { const s = await tool("build_status", { build_id: b.build_id }); if (s.state === "succeeded") break; await new Promise((r) => setTimeout(r, 500)); }
  const p = await tool("push_to_phone", { build_id: b.build_id });
  check("push says phone online", p.phone.status === "online", p.phone);
  await page.waitForSelector("#reqCard:not(.hidden)", { timeout: 10000 });
  check("flash request card shown", (await page.textContent("#reqInfo")).includes(b.build_id));
  check("dry-run badge on mock", (await page.textContent("#reqInfo")).includes("dry run"));
  check("title flags request", (await page.title()).includes("Flash request"));
  await page.waitForSelector(`[data-flash="${b.build_id}"]`);
  check("build list shows Flash button", true);
  await page.screenshot({ path: process.env.SHOT || "/tmp/pwa.png", fullPage: true });

  await page.click("#declineBtn");
  await page.waitForSelector("#reqCard.hidden", { state: "attached", timeout: 10000 });
  const fs1 = await tool("flash_status", {});
  check("dismiss -> declined", fs1.current_job.state === "declined", fs1.current_job);

  // Flash with no board available (headless has no serial devices): must fail cleanly, job not started
  const p2 = await tool("push_to_phone", { build_id: b.build_id });
  await page.waitForSelector("#reqCard:not(.hidden)", { timeout: 10000 });
  await page.click("#flashBtn");
  await page.waitForFunction(() => document.getElementById("progResult").textContent.includes("failed"), null, { timeout: 15000 });
  check("no-board flash shows error", (await page.textContent("#progResult")).toLowerCase().includes("flash failed"), await page.textContent("#progResult"));
  const fs2 = await tool("flash_status", {});
  check("job still pending (never claimed)", fs2.current_job.state === "pending" && fs2.current_job.job_id === p2.job_id, fs2.current_job);

  // Pinned modules load from esm.sh
  const mods = await page.evaluate(async () => {
    const e = await import("https://esm.sh/esptool-js@0.7.1");
    const w = await import("https://esm.sh/web-serial-polyfill@1.0.15");
    return { esp: typeof e.ESPLoader, tr: typeof e.Transport, usb: typeof e.WebUSBSerialPort, poly: typeof w.SerialPort };
  }).catch((e) => ({ error: e.message }));
  check("esptool-js 0.7.1 + polyfill load from esm.sh", mods.esp === "function" && mods.tr === "function" && mods.usb === "function" && mods.poly === "function", mods);
  check("no page errors", errors.length === 0, errors);

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
