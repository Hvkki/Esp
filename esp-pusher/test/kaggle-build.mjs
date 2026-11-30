// Real Kaggle build of examples/blink through the MCP API. Usage: node test/kaggle-build.mjs [base_url] [mcp_token]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readFileSync } from "node:fs";

const BASE = process.argv[2] || "http://127.0.0.1:8787";
const TOKEN = process.argv[3] || readFileSync(new URL("../.dev.vars", import.meta.url), "utf8").match(/^MCP_TOKEN=(.*)$/m)[1];
const c = new Client({ name: "kaggle-build-test", version: "1.0" });
await c.connect(new StreamableHTTPClientTransport(new URL(BASE + "/mcp"), { requestInit: { headers: { authorization: "Bearer " + TOKEN } } }));
const call = async (name, args) => JSON.parse((await c.callTool({ name, arguments: args })).content[0].text);

const files = { "src/main.cpp": readFileSync(new URL("../examples/blink/src/main.cpp", import.meta.url), "utf8") };
const start = await call("build_firmware", { files });
console.log(new Date().toISOString(), JSON.stringify(start));
const t0 = Date.now();
let s;
while (Date.now() - t0 < 40 * 60_000) {
  await new Promise((r) => setTimeout(r, 10_000));
  s = await call("build_status", { build_id: start.build_id, log_lines: 15 });
  console.log(new Date().toISOString(), s.state, "|", s.phase, "| kaggle:", s.kaggle_status);
  if (s.state === "succeeded" || s.state === "failed") break;
}
console.log(JSON.stringify(s, null, 1));
await c.close();
