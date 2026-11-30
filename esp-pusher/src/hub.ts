import { DurableObject } from "cloudflare:workers";
import type { Artifact, BuildRecord, Env, ErrorKind, FlashJob, PhoneInfo } from "./types";
import { BlobStore } from "./blobs";
import { ago, extractErrors, intVar, newBuildId, randomId, safeEqual, sha256Hex, tailLines, uploadToken } from "./util";
import { deleteKernel, KaggleError, kaggleConfigured, kernelLogTail, kernelOutputFiles, kernelSlugFor, kernelStatus, pushKernel, renderKernel } from "./kaggle";

export const ARTIFACT_NAMES = ["bootloader.bin", "partitions.bin", "boot_app0.bin", "firmware.bin"] as const;
export const UPLOAD_NAMES = new Set<string>([...ARTIFACT_NAMES, "build.log"]);
const DEFAULT_OFFSETS: Record<string, number> = { "bootloader.bin": 0x0, "partitions.bin": 0x8000, "boot_app0.bin": 0xe000, "firmware.bin": 0x10000 };

const MAX_FILES = 200;
const MAX_SOURCE_BYTES = 1_000_000;
const MOCK_BUILD_MS = 4000;
const PHONE_ONLINE_MS = 20_000;
const PHONE_BACKGROUND_MS = 180_000;
const JOB_EXPIRE_MS = 30 * 60_000;
const SERIAL_KEEP_ROWS = 400;
const KEEP_NEWEST_BUILDS = 5;

export class UserError extends Error {}

export interface MaintenanceReport { refreshed: number; kernels_deleted: number; builds_deleted: number; orphans_deleted: number; errors: string[] }

export interface BuildArgs {
  files: Record<string, string> | { path: string; content: string }[];
  platformio_ini?: string | null;
  board?: string;
  mock?: boolean;
}

function normalizeFiles(input: BuildArgs["files"]): Record<string, string> {
  let entries: [string, string][];
  if (Array.isArray(input)) entries = input.map((f) => [String(f?.path ?? ""), String(f?.content ?? "")]);
  else if (input && typeof input === "object") entries = Object.entries(input).map(([k, v]) => [k, String(v ?? "")]);
  else throw new UserError("files must be an object {\"src/main.cpp\": \"...\"} or an array [{path, content}]");
  if (entries.length === 0) throw new UserError("files is empty: pass at least src/main.cpp");
  if (entries.length > MAX_FILES) throw new UserError(`too many files (${entries.length} > ${MAX_FILES})`);
  const out: Record<string, string> = {};
  let total = 0;
  for (let [p, c] of entries) {
    p = p.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!p || p.startsWith("/") || p.split("/").some((s) => s === ".." || s === "") || !/^[A-Za-z0-9._\-+/ ]{1,200}$/.test(p)) {
      throw new UserError(`invalid file path "${p}": use relative paths like src/main.cpp (no "..", no leading /)`);
    }
    if (p.startsWith(".pio/")) throw new UserError(`"${p}": .pio/ is a build output folder, don't send it`);
    total += c.length;
    out[p] = c;
  }
  if (total > MAX_SOURCE_BYTES) throw new UserError(`project too large (${total} bytes > ${MAX_SOURCE_BYTES}); send sources only, not build outputs or libraries that PlatformIO can download (use lib_deps)`);
  return out;
}

export class Hub extends DurableObject<Env> {
  private phone: PhoneInfo | null = null;
  private phonePersisted = 0;
  private blobs!: BlobStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.blobs = new BlobStore(ctx.storage.sql, env.BUCKET);
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS serial (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, text TEXT NOT NULL)");
      this.phone = (await ctx.storage.get<PhoneInfo>("phone")) ?? null;
    });
  }

  // ───────────────────────── storage helpers ─────────────────────────
  private async getBuildRec(id: string): Promise<BuildRecord | undefined> {
    if (!/^b[0-9a-z]{6,24}$/.test(id || "")) return undefined;
    return this.ctx.storage.get<BuildRecord>(`build:${id}`);
  }
  private async putBuild(b: BuildRecord) {
    b.updated = Date.now();
    await this.ctx.storage.put(`build:${b.id}`, b);
  }
  /** Re-read then modify: other requests may have interleaved during an outbound fetch. */
  private async patchBuild(id: string, fn: (b: BuildRecord) => void): Promise<BuildRecord | undefined> {
    const b = await this.getBuildRec(id);
    if (!b) return undefined;
    fn(b);
    await this.putBuild(b);
    return b;
  }
  private async allBuilds(limit = 1000): Promise<BuildRecord[]> {
    const m = await this.ctx.storage.list<BuildRecord>({ prefix: "build:", reverse: true, limit });
    return [...m.values()];
  }
  private async currentJob(): Promise<FlashJob | undefined> {
    const id = await this.ctx.storage.get<string>("job:current");
    return id ? this.ctx.storage.get<FlashJob>(`job:${id}`) : undefined;
  }
  private async putJob(j: FlashJob) {
    j.updated = Date.now();
    await this.ctx.storage.put(`job:${j.id}`, j);
  }

  // ───────────────────────── builds ─────────────────────────
  async createBuild(args: BuildArgs, origin: string): Promise<Record<string, unknown>> {
    const files = normalizeFiles(args.files);
    let ini = args.platformio_ini ?? null;
    if (!ini && files["platformio.ini"]) ini = files["platformio.ini"];
    delete files["platformio.ini"];
    if (ini && ini.length > 64_000) throw new UserError("platformio_ini is too large");
    const board = (args.board || "esp32-s3-devkitc-1").trim();
    if (!/^[A-Za-z0-9_.\-]{2,64}$/.test(board)) throw new UserError(`invalid board id "${board}"`);
    const mock = args.mock === true || (this.env.BUILD_MODE || "kaggle").toLowerCase() === "mock";

    const id = newBuildId();
    const now = Date.now();
    const rec: BuildRecord = {
      id, created: now, updated: now, started: now, state: "queued", phase: "creating",
      mode: mock ? "mock" : "kaggle", board, file_count: Object.keys(files).length,
      source_bytes: Object.values(files).reduce((a, c) => a + c.length, 0), file_names: Object.keys(files).sort(),
    };
    await this.blobs.put(`builds/${id}/source.json`, JSON.stringify({ files, platformio_ini: ini, board }));

    if (mock) {
      rec.state = "running";
      rec.phase = "mock build: pretending to compile (no Kaggle)";
      await this.putBuild(rec);
      await this.ensureAlarm(now + MOCK_BUILD_MS);
      return { build_id: id, state: rec.state, mode: "mock", message: `Mock build started. It finishes in ~${MOCK_BUILD_MS / 1000}s with dummy binaries. Poll build_status("${id}").` };
    }

    if (!kaggleConfigured(this.env)) {
      rec.state = "failed"; rec.error_kind = "config"; rec.finished = now;
      rec.error = "Kaggle is not configured: set KAGGLE_USERNAME and KAGGLE_KEY with `wrangler secret put`, or use mock mode.";
      rec.phase = "failed";
      await this.putBuild(rec);
      return { build_id: id, state: rec.state, error: rec.error };
    }
    const workerUrl = (this.env.PUBLIC_URL || origin).replace(/\/+$/, "");
    const warnings: string[] = [];
    if (/\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(workerUrl)) {
      warnings.push(`Worker URL is ${workerUrl}: Kaggle cannot reach localhost, so this build cannot upload. Deploy first or set PUBLIC_URL.`);
    }
    rec.nonce = randomId(16);
    rec.phase = "pushing kernel to Kaggle";
    rec.kernel_slug = `${this.env.KAGGLE_USERNAME}/${kernelSlugFor(id)}`;
    await this.putBuild(rec);
    try {
      const token = await uploadToken(this.env, id, rec.nonce);
      const src = renderKernel({
        workerUrl, buildId: id, uploadToken: token, board, files, platformioIni: ini,
        pioVersion: this.env.PLATFORMIO_VERSION || "6.2.0",
      });
      const pushed = await pushKernel(this.env, id, src);
      const b = await this.patchBuild(id, (b) => {
        if (b.state === "queued") { b.state = "running"; b.phase = "queued on Kaggle (waiting for a VM)"; }
        b.kernel_url = pushed.url;
        b.kaggle_status = "queued";
        b.kaggle_checked = Date.now();
      });
      return {
        build_id: id, state: b?.state, mode: "kaggle", kernel_url: pushed.url,
        message: pushed.cacheMissing
          ? `Build queued on Kaggle WITHOUT the toolchain cache dataset (not found), so expect 4-5 min. Run scripts/build_cache.sh to create it. Poll build_status("${id}") every ~30 s.`
          : `Build queued on Kaggle with the toolchain cache: usually 1-2 min, mostly Kaggle VM start-up. Poll build_status("${id}") every ~20-30 s.`,
        ...(warnings.length ? { warnings } : {}),
      };
    } catch (e: any) {
      const msg = e instanceof KaggleError ? e.message : `could not start Kaggle kernel: ${e?.message || e}`;
      await this.patchBuild(id, (b) => {
        b.state = "failed"; b.phase = "failed"; b.error_kind = "kaggle"; b.error = msg; b.finished = Date.now(); delete b.nonce;
      });
      return { build_id: id, state: "failed", error: msg };
    }
  }

  /** Poll Kaggle / enforce timeouts for a running build. */
  private async refresh(b: BuildRecord, force = false): Promise<BuildRecord> {
    if (b.state !== "running" && b.state !== "queued") return b;
    const now = Date.now();
    const timeoutMs = intVar(this.env.BUILD_TIMEOUT_MIN, 45) * 60_000;
    if (now - (b.started || b.created) > timeoutMs) {
      return (await this.failBuild(b.id, "timeout", `no result from the Kaggle kernel after ${Math.round(timeoutMs / 60000)} min (Kaggle queue or a hung build). Retry build_firmware; check ${b.kernel_url || "the Kaggle kernel page"}.`))!;
    }
    if (b.mode !== "kaggle" || !b.kernel_slug || !kaggleConfigured(this.env)) return b;
    if (!force && b.kaggle_checked && now - b.kaggle_checked < 20_000) return b;
    let st: { status: string; failureMessage?: string };
    try {
      st = await kernelStatus(this.env, b.kernel_slug);
    } catch (e: any) {
      return (await this.patchBuild(b.id, (x) => { x.kaggle_checked = now; x.kaggle_status = `status check failed: ${e?.message || e}`; }))!;
    }
    const fresh = (await this.patchBuild(b.id, (x) => { x.kaggle_checked = now; x.kaggle_status = st.status; }))!;
    if (fresh.state !== "running" && fresh.state !== "queued") return fresh;
    if (["error", "cancelrequested", "cancelacknowledged", "complete"].includes(st.status)) {
      // Kernel ended without calling /complete. Give a finishing upload 60 s of grace.
      if (st.status === "complete" && fresh.phase.startsWith("uploading") && now - fresh.updated < 60_000) return fresh;
      // Fallback: the kernel saves manifest.json + binaries as Kaggle outputs; collect them from there.
      try {
        const ingested = await this.ingestKaggleOutputs(fresh);
        if (ingested) return ingested;
      } catch (e: any) {
        console.log(`output fallback for ${fresh.id} failed: ${e?.message || e}`);
      }
      let tail = "";
      try { tail = await kernelLogTail(this.env, fresh.kernel_slug!, 60); } catch (e: any) { tail = `(could not fetch kernel log: ${e?.message || e})`; }
      const noNet = /Name or service not known|Temporary failure in name resolution|getaddrinfo failed|Network is unreachable|No address associated/i.test(tail);
      const unreachable = /CANNOT REACH THE WORKER/.test(tail);
      const kind: ErrorKind = noNet ? "no_internet" : unreachable ? "upload" : "kaggle";
      const msg = noNet
        ? "The Kaggle kernel had no internet access. Kaggle only allows internet for phone-verified accounts: verify at kaggle.com > Settings > Phone verification, then rebuild."
        : unreachable
          ? "The Kaggle kernel could not reach this Worker (see log_tail). Check that the Worker is deployed and PUBLIC_URL, if set, is its public https URL."
          : `Kaggle kernel ended with status "${st.status}" without reporting a result${st.failureMessage ? `: ${st.failureMessage}` : ""}.`;
      return (await this.failBuild(fresh.id, kind, msg, tail))!;
    }
    if (st.status === "running" && fresh.phase.startsWith("queued")) {
      return (await this.patchBuild(fresh.id, (x) => { x.phase = "kernel running"; }))!;
    }
    return fresh;
  }

  /** Pull a finished kernel's results from its Kaggle outputs (used when the kernel could not call back). */
  private async ingestKaggleOutputs(b: BuildRecord): Promise<BuildRecord | undefined> {
    const files = await kernelOutputFiles(this.env, b.kernel_slug!);
    if (!files["manifest.json"]) return undefined;
    const manifest = (await (await fetch(files["manifest.json"])).json()) as any;
    if (manifest?.build_id && manifest.build_id !== b.id) return undefined;
    if (files["build.log"]) {
      const log = await (await fetch(files["build.log"])).arrayBuffer();
      await this.blobs.put(`builds/${b.id}/build.log`, log);
    }
    if (manifest?.ok) {
      for (const a of (manifest.artifacts || []) as { name: string; sha256: string }[]) {
        if (!ARTIFACT_NAMES.includes(a.name as any) || !files[a.name]) continue;
        const data = await (await fetch(files[a.name])).arrayBuffer();
        const sha = await sha256Hex(data);
        if (sha !== a.sha256) throw new Error(`${a.name}: sha256 mismatch from Kaggle outputs`);
        await this.blobs.put(`builds/${b.id}/${a.name}`, data);
        await this.recordUpload(b.id, a.name, data.byteLength, sha);
      }
    }
    // Same path as a normal callback; the nonce still exists so kernelComplete accepts it.
    await this.kernelComplete(b.id, manifest);
    return this.patchBuild(b.id, (x) => {
      if (x.state === "succeeded") x.phase = "done (collected from Kaggle outputs: the kernel could not reach the Worker)";
    });
  }

  private async failBuild(id: string, kind: ErrorKind, msg: string, tail?: string) {
    return this.patchBuild(id, (b) => {
      if (b.state === "succeeded" || b.state === "failed") return;
      b.state = "failed"; b.phase = "failed"; b.error_kind = kind; b.error = msg; b.finished = Date.now();
      if (tail) b.log_tail = tail;
      delete b.nonce;
    });
  }

  async buildStatus(id: string, logLines = 40): Promise<Record<string, unknown>> {
    let b = await this.getBuildRec(id);
    if (!b) throw new UserError(`unknown build_id "${id}" (list_builds shows recent ones)`);
    b = await this.refresh(b);
    return this.describeBuild(b, logLines, true);
  }

  private async describeBuild(b: BuildRecord, logLines: number, withLog: boolean): Promise<Record<string, unknown>> {
    const now = Date.now();
    const out: Record<string, unknown> = {
      build_id: b.id, state: b.state, phase: b.phase, mode: b.mode, board: b.board,
      created: new Date(b.created).toISOString(), age: ago(now - b.created),
    };
    if (b.finished) out.duration_s = Math.round((b.finished - (b.started || b.created)) / 1000);
    else out.running_for_s = Math.round((now - (b.started || b.created)) / 1000);
    if (b.kernel_url) out.kernel_url = b.kernel_url;
    if (b.kaggle_status) out.kaggle_status = b.kaggle_status;
    if (b.error) { out.error = b.error; out.error_kind = b.error_kind; }
    if (b.errors?.length) out.compiler_errors = b.errors;
    if (b.artifacts?.length) {
      out.artifacts = b.artifacts.map((a) => ({ name: a.name, offset: "0x" + a.offset.toString(16), size: a.size }));
    }
    if (b.env_name) out.env = b.env_name;
    if (b.mcu) out.mcu = b.mcu;
    if (withLog) {
      let log = b.log_tail || "";
      if (b.has_log && (b.state === "succeeded" || b.state === "failed")) {
        const t = await this.blobs.text(`builds/${b.id}/build.log`);
        if (t !== null) log = t;
      }
      if (log) out.log_tail = tailLines(log, Math.min(Math.max(logLines, 5), 400));
    }
    if (b.state === "succeeded") out.next = `push_to_phone("${b.id}") to queue it for flashing (you confirm with a tap on the phone).`;
    if (b.state === "running" || b.state === "queued") out.next = "still building: poll build_status again in ~30-60 s";
    return out;
  }

  async listBuilds(limit = 20): Promise<Record<string, unknown>> {
    const list = await this.allBuilds(Math.min(Math.max(limit, 1), 100));
    const now = Date.now();
    const builds = list.map((b) => ({
      build_id: b.id, state: b.state, phase: b.phase, mode: b.mode, board: b.board, age: ago(now - b.created),
      files: b.file_names.slice(0, 6).join(", ") + (b.file_names.length > 6 ? ", ..." : ""),
      ...(b.error ? { error: b.error.slice(0, 200) } : {}),
    }));
    return { count: builds.length, builds };
  }

  // ───────────────────────── kernel callbacks ─────────────────────────
  /** Verify a one-time upload token. Returns the build if valid and still open. */
  async checkUploadToken(id: string, token: string): Promise<boolean> {
    const b = await this.getBuildRec(id);
    if (!b || !b.nonce || (b.state !== "running" && b.state !== "queued")) return false;
    return safeEqual(token, await uploadToken(this.env, id, b.nonce));
  }

  async kernelPhase(id: string, phase: string, tail?: string) {
    await this.patchBuild(id, (b) => {
      if (b.state === "queued") b.state = "running";
      b.phase = String(phase).slice(0, 200);
      if (tail) b.log_tail = String(tail).slice(-8000);
    });
  }

  async recordUpload(id: string, name: string, size: number, sha256: string) {
    await this.patchBuild(id, (b) => {
      b.uploads = { ...(b.uploads || {}), [name]: { size, sha256 } };
      if (name === "build.log") b.has_log = true;
      if (b.phase !== "uploading binaries") b.phase = "uploading binaries";
    });
  }

  async kernelComplete(id: string, body: any) {
    let log = "";
    log = (await this.blobs.text(`builds/${id}/build.log`)) ?? "";
    const b = await this.patchBuild(id, (b) => {
      delete b.nonce; // revoke the upload token
      b.finished = Date.now();
      b.exit_code = typeof body?.exit_code === "number" ? body.exit_code : undefined;
      if (body?.env) b.env_name = String(body.env);
      if (body?.mcu) b.mcu = String(body.mcu);
      if (log) { b.log_tail = tailLines(log, 60); b.has_log = true; }
      if (body?.ok) {
        const arts: Artifact[] = [];
        for (const a of (body.artifacts || []) as any[]) {
          const up = b.uploads?.[a.name];
          if (!up || !ARTIFACT_NAMES.includes(a.name)) continue;
          const offset = Number.isInteger(a.offset) ? a.offset : DEFAULT_OFFSETS[a.name];
          arts.push({ name: a.name, offset, size: up.size, sha256: up.sha256 });
        }
        if (!arts.find((a) => a.name === "firmware.bin")) {
          b.state = "failed"; b.error_kind = "upload"; b.error = "kernel reported success but firmware.bin was not uploaded";
        } else {
          b.state = "succeeded"; b.artifacts = arts.sort((x, y) => x.offset - y.offset);
        }
      } else {
        b.state = "failed";
        b.error_kind = (["compile", "internal", "upload", "no_internet"].includes(body?.error_kind) ? body.error_kind : "internal") as ErrorKind;
        b.error = String(body?.error || "build failed").slice(0, 500);
        if (log) b.errors = extractErrors(log);
      }
      b.phase = b.state === "succeeded" ? "done" : "failed";
    });
    return b?.state;
  }

  // ───────────────────────── mock builds ─────────────────────────
  private async ensureAlarm(at: number) {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > at) await this.ctx.storage.setAlarm(at);
  }

  async alarm() {
    const now = Date.now();
    for (const b of await this.allBuilds(50)) {
      if (b.mode !== "mock" || b.state !== "running") continue;
      if (now - (b.started || b.created) < MOCK_BUILD_MS - 200) { await this.ensureAlarm((b.started || b.created) + MOCK_BUILD_MS); continue; }
      await this.finishMock(b);
    }
  }

  private async finishMock(b: BuildRecord) {
    const srcText = await this.blobs.text(`builds/${b.id}/source.json`);
    const src = srcText ? (JSON.parse(srcText) as { files: Record<string, string> }) : { files: {} };
    const bad = Object.entries(src.files).find(([, c]) => /MOCK_COMPILE_ERROR|^\s*#error\b/m.test(c));
    const lines = [
      `[mock] esp-pusher mock build ${b.id} for ${b.board}`,
      `[mock] files: ${b.file_names.join(", ")}`,
      "Processing esp32s3 (platform: espressif32; board: " + b.board + "; framework: arduino)",
    ];
    if (bad) {
      const ln = bad[1].split("\n").findIndex((l) => /MOCK_COMPILE_ERROR|#error/.test(l)) + 1;
      lines.push(`Compiling .pio/build/esp32s3/src/${bad[0].replace(/^src\//, "")}.o`,
        `${bad[0]}:${ln}:2: error: #error "mock compile error requested"`,
        "*** [.pio/build/esp32s3/src/main.cpp.o] Error 1",
        "========================= [FAILED] Took 4.00 seconds =========================");
      const log = lines.join("\n") + "\n";
      await this.blobs.put(`builds/${b.id}/build.log`, log);
      await this.patchBuild(b.id, (x) => {
        x.state = "failed"; x.phase = "failed"; x.finished = Date.now(); x.exit_code = 1; x.error_kind = "compile";
        x.error = "compile failed (pio run exit 1)"; x.errors = extractErrors(log); x.has_log = true; x.log_tail = log;
      });
      return;
    }
    const arts: Artifact[] = [];
    for (const name of ARTIFACT_NAMES) {
      // Dummy images: valid-looking ESP image header byte then filler. The phone never writes these
      // to flash (mock jobs are dry runs), they only exercise download + progress UI.
      const size = name === "firmware.bin" ? 64 * 1024 : name === "bootloader.bin" ? 16 * 1024 : name === "boot_app0.bin" ? 8192 : 3072;
      const data = new Uint8Array(size).fill(0xff);
      data[0] = 0xe9;
      new TextEncoder().encodeInto(`esp-pusher mock ${name} ${b.id}`, data.subarray(16));
      await this.blobs.put(`builds/${b.id}/${name}`, data);
      arts.push({ name, offset: DEFAULT_OFFSETS[name], size, sha256: await sha256Hex(data) });
    }
    lines.push("Linking .pio/build/esp32s3/firmware.elf", "Building .pio/build/esp32s3/firmware.bin",
      "========================= [SUCCESS] Took 4.00 seconds =========================");
    const log = lines.join("\n") + "\n";
    await this.blobs.put(`builds/${b.id}/build.log`, log);
    await this.patchBuild(b.id, (x) => {
      x.state = "succeeded"; x.phase = "done"; x.finished = Date.now(); x.exit_code = 0; x.artifacts = arts;
      x.has_log = true; x.log_tail = log; x.env_name = "esp32s3"; x.mcu = "esp32s3";
    });
  }

  // ───────────────────────── phone / flashing ─────────────────────────
  private phoneSummary(): Record<string, unknown> {
    const p = this.phone;
    if (!p) return { status: "never_seen", note: "The phone has never opened the flasher page. Open the esp-pusher URL in Chrome on the phone." };
    const dt = Date.now() - p.last_seen;
    const status = dt < PHONE_ONLINE_MS ? "online" : dt < PHONE_BACKGROUND_MS ? "background" : "offline";
    return {
      status, last_seen: ago(dt), port: p.port || "no board connected", serial_open: !!p.serial_open, auto_flash: !!p.auto_flash,
      ...(status === "offline" ? { note: "Phone is offline: open the esp-pusher page in Chrome on the phone (it polls only while open)." } : {}),
      ...(status === "background" ? { note: "Flasher page is in the background; bring Chrome to the front to see the request." } : {}),
    };
  }

  private async expireJob(j: FlashJob | undefined): Promise<FlashJob | undefined> {
    if (j && j.state === "pending" && Date.now() - j.created > JOB_EXPIRE_MS) {
      j.state = "expired"; j.error = "not confirmed on the phone within 30 min";
      await this.putJob(j);
    }
    if (j && j.state === "flashing" && Date.now() - j.updated > 10 * 60_000) {
      j.state = "failed"; j.error = "phone stopped reporting progress (page closed, cable unplugged or phone asleep)";
      await this.putJob(j);
    }
    return j;
  }

  async pushToPhone(buildId: string, by: "claude" | "phone"): Promise<Record<string, unknown>> {
    let b = await this.getBuildRec(buildId);
    if (!b) throw new UserError(`unknown build_id "${buildId}"`);
    b = await this.refresh(b);
    if (b.state !== "succeeded") {
      throw new UserError(b.state === "failed" ? `build ${buildId} failed (${b.error}); fix it and rebuild first` : `build ${buildId} is still ${b.state} (${b.phase}); wait for state=succeeded`);
    }
    const cur = await this.expireJob(await this.currentJob());
    if (cur?.state === "flashing") throw new UserError(`the phone is flashing build ${cur.build_id} right now (${cur.stage || ""} ${cur.pct ?? 0}%); wait for it to finish`);
    if (cur?.state === "pending") { cur.state = "superseded"; cur.error = `replaced by build ${buildId}`; await this.putJob(cur); }
    const now = Date.now();
    const job: FlashJob = {
      id: "j" + now.toString(36) + randomId(2), build_id: buildId, created: now, updated: now, state: "pending",
      requested_by: by, dry_run: b.mode === "mock",
    };
    await this.putJob(job);
    await this.ctx.storage.put("job:current", job.id);
    const phone = this.phoneSummary();
    return {
      job_id: job.id, build_id: buildId, state: job.state, dry_run: job.dry_run, phone,
      message: (phone.status === "online" && phone.auto_flash
        ? "Queued. Auto-flash is on: the phone flashes it now without a tap. Poll flash_status until done."
        : phone.status === "online"
        ? "Queued. The phone shows a Flash button now; nothing is written until you tap it."
        : "Queued, but the phone is not online. Open the esp-pusher page on the phone; the request waits there for your tap (expires in 30 min).")
        + (job.dry_run ? " Mock build: the phone will do a dry run (connect + detect chip, no flash write)." : ""),
    };
  }

  async flashStatus(): Promise<Record<string, unknown>> {
    const j = await this.expireJob(await this.currentJob());
    const hist = await this.ctx.storage.list<FlashJob>({ prefix: "job:j", reverse: true, limit: 5 });
    const fmt = (x: FlashJob) => ({
      job_id: x.id, build_id: x.build_id, state: x.state, dry_run: x.dry_run, stage: x.stage, pct: x.pct,
      chip: x.chip, error: x.error, updated: ago(Date.now() - x.updated),
    });
    return {
      phone: this.phoneSummary(),
      current_job: j ? { ...fmt(j), ...(j.log?.length ? { flasher_log: j.log.slice(-15) } : {}) } : null,
      recent_jobs: [...hist.values()].filter((x) => x.id !== j?.id).map(fmt),
    };
  }

  /** Phone heartbeat + everything the UI needs. */
  async phonePoll(info: Partial<PhoneInfo>): Promise<Record<string, unknown>> {
    const now = Date.now();
    const prev = this.phone;
    this.phone = {
      last_seen: now,
      user_agent: info.user_agent?.slice(0, 200) ?? prev?.user_agent,
      port: info.port?.slice(0, 120) ?? prev?.port,
      serial_open: info.serial_open ?? prev?.serial_open,
      visible: info.visible ?? prev?.visible,
      auto_flash: info.auto_flash ?? prev?.auto_flash,
    };
    // Persist at most once a minute (or when the port changes) to stay inside free-plan write limits.
    if (now - this.phonePersisted > 60_000 || prev?.port !== this.phone.port || prev?.serial_open !== this.phone.serial_open || prev?.auto_flash !== this.phone.auto_flash) {
      this.phonePersisted = now;
      await this.ctx.storage.put("phone", this.phone);
    }
    const job = await this.expireJob(await this.currentJob());
    const builds = (await this.allBuilds(15)).map((b) => ({
      build_id: b.id, state: b.state, phase: b.phase, mode: b.mode, board: b.board, created: b.created,
      files: b.file_names.slice(0, 4), error: b.error,
      size: b.artifacts?.find((a) => a.name === "firmware.bin")?.size,
    }));
    return { now, job: job ?? null, builds };
  }

  async jobManifest(jobId: string): Promise<Record<string, unknown>> {
    const j = await this.ctx.storage.get<FlashJob>(`job:${jobId}`);
    if (!j) throw new UserError("unknown job");
    if (j.state !== "pending") throw new UserError(`job is ${j.state}, not pending`);
    const b = await this.getBuildRec(j.build_id);
    if (!b || b.state !== "succeeded" || !b.artifacts?.length) throw new UserError("build has no binaries (it may have been cleaned up)");
    j.state = "flashing"; j.stage = "starting"; j.pct = 0;
    await this.putJob(j);
    return {
      job: j,
      build: { build_id: b.id, board: b.board, mcu: b.mcu, mode: b.mode },
      files: b.artifacts.map((a) => ({ ...a, url: `/api/phone/artifact/${b.id}/${a.name}` })),
    };
  }

  async jobUpdate(jobId: string, upd: { stage?: string; pct?: number; chip?: string; log?: string[]; done?: boolean; ok?: boolean; error?: string; decline?: boolean }) {
    const j = await this.ctx.storage.get<FlashJob>(`job:${jobId}`);
    if (!j) throw new UserError("unknown job");
    if (upd.decline) {
      if (j.state !== "pending") throw new UserError(`job is ${j.state}`);
      j.state = "declined"; j.error = "declined on the phone";
    } else {
      if (j.state !== "flashing") throw new UserError(`job is ${j.state}, not flashing`);
      if (upd.stage) j.stage = String(upd.stage).slice(0, 120);
      if (typeof upd.pct === "number") j.pct = Math.max(0, Math.min(100, Math.round(upd.pct)));
      if (upd.chip) j.chip = String(upd.chip).slice(0, 120);
      if (Array.isArray(upd.log)) j.log = [...(j.log || []), ...upd.log.map((l) => String(l).slice(0, 300))].slice(-40);
      if (upd.done) {
        j.state = upd.ok ? "done" : "failed";
        if (!upd.ok) j.error = String(upd.error || "flash failed").slice(0, 500);
        if (upd.ok) j.pct = 100;
      }
    }
    await this.putJob(j);
    return { ok: true, state: j.state };
  }

  // ───────────────────────── blobs (for Worker routes) ─────────────────────────
  async putBlob(key: string, data: ArrayBuffer) { await this.blobs.put(key, data); }
  async getBlob(key: string): Promise<ArrayBuffer | null> {
    const b = await this.blobs.get(key);
    return b ? (b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer) : null;
  }
  storageBackend(): string { return this.blobs.backend; }

  // ───────────────────────── serial monitor ─────────────────────────
  async appendSerial(text: string) {
    if (!text) return;
    const t = text.slice(-16_000);
    this.ctx.storage.sql.exec("INSERT INTO serial (ts, text) VALUES (?, ?)", Date.now(), t);
    const row = this.ctx.storage.sql.exec<{ m: number }>("SELECT MAX(seq) AS m FROM serial").one();
    if (row.m % 50 === 0) this.ctx.storage.sql.exec("DELETE FROM serial WHERE seq <= ?", row.m - SERIAL_KEEP_ROWS);
  }

  async serialLog(lines = 100): Promise<Record<string, unknown>> {
    const n = Math.min(Math.max(Math.floor(lines) || 100, 1), 2000);
    const rows = this.ctx.storage.sql.exec<{ ts: number; text: string }>(
      "SELECT ts, text FROM serial ORDER BY seq DESC LIMIT ?", SERIAL_KEEP_ROWS).toArray().reverse();
    const all = rows.map((r) => r.text).join("").replace(/\r\n/g, "\n").split("\n");
    if (all.length && all[all.length - 1] === "") all.pop();
    const last = rows.length ? rows[rows.length - 1].ts : 0;
    return {
      lines: all.slice(-n).join("\n"),
      line_count: Math.min(n, all.length),
      last_data: last ? ago(Date.now() - last) : "never",
      phone: this.phoneSummary(),
      ...(rows.length === 0 ? { note: "No serial data yet. The phone streams the board's USB serial while the flasher page has the monitor open." } : {}),
    };
  }

  async clearSerial() {
    this.ctx.storage.sql.exec("DELETE FROM serial");
  }

  // ───────────────────────── maintenance (cron) ─────────────────────────
  async maintenance(): Promise<MaintenanceReport> {
    const now = Date.now();
    const report: MaintenanceReport = { refreshed: 0, kernels_deleted: 0, builds_deleted: 0, orphans_deleted: 0, errors: [] };
    await this.expireJob(await this.currentJob());
    const builds = await this.allBuilds(1000);
    const kh = parseFloat(this.env.KERNEL_RETENTION_HOURS ?? "");
    const kernelKeepMs = (Number.isFinite(kh) && kh >= 0 ? kh : 24) * 3600_000;
    const retainMs = intVar(this.env.RETENTION_DAYS, 7) * 86400_000;

    for (const [i, b] of builds.entries()) {
      try {
        if (b.state === "running" || b.state === "queued") {
          if (b.mode === "mock" && now - (b.started || b.created) > MOCK_BUILD_MS) await this.finishMock(b);
          else { await this.refresh(b, true); report.refreshed++; }
          continue;
        }
        const tooOld = i >= KEEP_NEWEST_BUILDS && now - b.created > retainMs;
        if (b.kernel_slug && !b.kernel_deleted && kaggleConfigured(this.env) && (tooOld || (b.finished && now - b.finished > kernelKeepMs))) {
          try { await deleteKernel(this.env, b.kernel_slug); report.kernels_deleted++; }
          catch (e: any) { if (!(e instanceof KaggleError && (e.status === 404 || e.status === 403))) { report.errors.push(`${b.id}: ${e.message}`); if (!tooOld) continue; } }
          await this.patchBuild(b.id, (x) => { x.kernel_deleted = true; });
        }
        if (tooOld) {
          await this.deleteR2Prefix(`builds/${b.id}/`);
          await this.ctx.storage.delete(`build:${b.id}`);
          report.builds_deleted++;
        }
      } catch (e: any) {
        report.errors.push(`${b.id}: ${e?.message || e}`);
      }
    }
    // R2 objects whose build record no longer exists (older than a day).
    const known = new Set((await this.allBuilds(1000)).map((b) => b.id));
    const stale = (await this.blobs.list("builds/")).filter((o) => !known.has(o.key.split("/")[1]) && now - o.uploaded > 86400_000).map((o) => o.key);
    if (stale.length) { await this.blobs.delete(stale); report.orphans_deleted += stale.length; }
    // Keep the 20 newest jobs.
    const jobs = await this.ctx.storage.list({ prefix: "job:j", reverse: true });
    const oldJobs = [...jobs.keys()].slice(20);
    if (oldJobs.length) await this.ctx.storage.delete(oldJobs);
    return report;
  }

  private async deleteR2Prefix(prefix: string) {
    await this.blobs.deletePrefix(prefix);
  }

}
