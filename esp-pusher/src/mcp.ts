// Minimal stateless MCP server over Streamable HTTP (JSON responses, no SSE needed).
import type { Hub } from "./hub";
import { UserError } from "./hub";

const SUPPORTED = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "esp-pusher", version: "0.1.0" };

const INSTRUCTIONS = `esp-pusher builds PlatformIO firmware in the cloud (Kaggle) and queues it to the user's Android phone,
which flashes an ESP32-S3 over USB OTG (after a tap, or automatically if the user enabled auto-flash on the phone).
Workflow: build_firmware -> poll build_status every 30-60 s until state is succeeded or failed (real builds
take 1-2 min with the toolchain cache, 4-5 min without) -> on failure read compiler_errors/log_tail, fix the code and rebuild -> push_to_phone -> poll flash_status
until the job is done -> get_serial_log to read what the board prints. Never claim a board was flashed until
flash_status reports state=done. Default board esp32-s3-devkitc-1 with Arduino; USB CDC on boot is enabled by default
so Serial goes to the native USB port the phone monitors.`;

const TOOLS = [
  {
    name: "build_firmware",
    title: "Build firmware",
    description: "Start an async PlatformIO build of an ESP32 project in the cloud. Returns a build_id immediately; poll build_status. " +
      "If platformio_ini is omitted (and files has no platformio.ini), an Arduino config for the board is used with USB CDC on boot enabled. " +
      "Use lib_deps in platformio.ini for libraries instead of sending library sources.",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          description: 'Project files. Either an object mapping relative path to file content, e.g. {"src/main.cpp": "..."}, or an array of {path, content}.',
          anyOf: [
            { type: "object", additionalProperties: { type: "string" } },
            { type: "array", items: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
          ],
        },
        platformio_ini: { type: "string", description: "Optional full platformio.ini content. Overrides the default and any platformio.ini in files." },
        board: { type: "string", default: "esp32-s3-devkitc-1", description: "PlatformIO board id, used only for the default platformio.ini." },
        mock: { type: "boolean", default: false, description: "Test mode: skip Kaggle and produce dummy binaries in ~4 s (the phone does a dry run, nothing is written to flash)." },
      },
      required: ["files"],
    },
    annotations: { title: "Build firmware", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "build_status",
    title: "Build status",
    description: "State of a build (queued/running/succeeded/failed), current phase, compiler errors and the tail of the build log.",
    inputSchema: {
      type: "object",
      properties: {
        build_id: { type: "string" },
        log_lines: { type: "integer", default: 40, minimum: 5, maximum: 400, description: "How many log lines to return." },
      },
      required: ["build_id"],
    },
    annotations: { title: "Build status", readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "push_to_phone",
    title: "Queue build on phone",
    description: "Queue a succeeded build for flashing on the phone. The user confirms with a tap on the phone, unless they turned on 'Flash automatically' on the phone page (flash_status shows auto_flash). Replaces any earlier unconfirmed request.",
    inputSchema: { type: "object", properties: { build_id: { type: "string" } }, required: ["build_id"] },
    annotations: { title: "Queue build on phone", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "flash_status",
    title: "Flash status",
    description: "Whether the phone is online, which board port it sees, and the state/progress/error of the current flash job plus recent jobs.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "Flash status", readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_serial_log",
    title: "Serial log",
    description: "Last lines the board printed on its USB serial port, as streamed by the phone's serial monitor.",
    inputSchema: { type: "object", properties: { lines: { type: "integer", default: 100, minimum: 1, maximum: 2000 } } },
    annotations: { title: "Serial log", readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "list_builds",
    title: "List builds",
    description: "Recent builds, newest first.",
    inputSchema: { type: "object", properties: { limit: { type: "integer", default: 20, minimum: 1, maximum: 100 } } },
    annotations: { title: "List builds", readOnlyHint: true, openWorldHint: false },
  },
];

type Rpc = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: any; result?: any; error?: any };

async function callTool(hub: DurableObjectStub<Hub>, name: string, args: any, origin: string): Promise<unknown> {
  args = args && typeof args === "object" ? args : {};
  switch (name) {
    case "build_firmware":
      if (args.files === undefined) throw new UserError("files is required");
      return hub.createBuild({ files: args.files, platformio_ini: args.platformio_ini, board: args.board, mock: args.mock === true }, origin);
    case "build_status":
      if (!args.build_id) throw new UserError("build_id is required");
      return hub.buildStatus(String(args.build_id), Number(args.log_lines) || 40);
    case "push_to_phone":
      if (!args.build_id) throw new UserError("build_id is required");
      return hub.pushToPhone(String(args.build_id), "claude");
    case "flash_status":
      return hub.flashStatus();
    case "get_serial_log":
      return hub.serialLog(Number(args.lines) || 100);
    case "list_builds":
      return hub.listBuilds(Number(args.limit) || 20);
    default:
      throw new RpcError(-32602, `unknown tool "${name}"`);
  }
}

class RpcError extends Error {
  constructor(public code: number, message: string) { super(message); }
}

async function handleOne(msg: Rpc, hub: DurableObjectStub<Hub>, origin: string): Promise<Rpc | null> {
  const isNotification = msg.id === undefined || msg.id === null;
  if (msg.method === undefined) return null; // a response from the client: ignore
  try {
    let result: unknown;
    switch (msg.method) {
      case "initialize": {
        const want = msg.params?.protocolVersion;
        result = {
          protocolVersion: SUPPORTED.includes(want) ? want : SUPPORTED[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        };
        break;
      }
      case "ping":
        result = {};
        break;
      case "tools/list":
        result = { tools: TOOLS };
        break;
      case "tools/call": {
        const name = msg.params?.name;
        try {
          const out = await callTool(hub, name, msg.params?.arguments, origin);
          const isErr = !!(out && typeof out === "object" && (out as any).state === "failed" && name === "build_firmware");
          result = { content: [{ type: "text", text: JSON.stringify(out, null, 2) }], structuredContent: out, isError: isErr };
        } catch (e: any) {
          if (e instanceof RpcError) throw e;
          // Tool-level errors go back to the model as isError results, not protocol errors.
          // (Error classes don't survive the Durable Object RPC boundary, so all messages are passed through.)
          result = { content: [{ type: "text", text: String(e?.message || e) }], isError: true };
        }
        break;
      }
      case "resources/list":
        result = { resources: [] };
        break;
      case "prompts/list":
        result = { prompts: [] };
        break;
      default:
        if (msg.method.startsWith("notifications/")) return null;
        throw new RpcError(-32601, `method not found: ${msg.method}`);
    }
    return isNotification ? null : { jsonrpc: "2.0", id: msg.id, result };
  } catch (e: any) {
    if (isNotification) return null;
    const code = e instanceof RpcError ? e.code : -32603;
    return { jsonrpc: "2.0", id: msg.id ?? null, error: { code, message: e?.message || String(e) } };
  }
}

export async function handleMcp(req: Request, hub: DurableObjectStub<Hub>, origin: string): Promise<Response> {
  if (req.method === "GET" || req.method === "DELETE") {
    // Stateless server: no SSE stream, no sessions.
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  }
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  let body: any;
  try {
    body = await req.json();
  } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, { status: 400 });
  }
  const batch = Array.isArray(body);
  const msgs: Rpc[] = batch ? body : [body];
  const out = (await Promise.all(msgs.map((m) => handleOne(m, hub, origin)))).filter((r): r is Rpc => r !== null);
  if (out.length === 0) return new Response(null, { status: 202 });
  return new Response(JSON.stringify(batch ? out : out[0]), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
