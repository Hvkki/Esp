export interface Env {
  HUB: DurableObjectNamespace<import("./hub").Hub>;
  BUCKET?: R2Bucket; // optional: without it, binaries are stored in the Durable Object
  ASSETS: Fetcher;

  // vars
  BUILD_MODE?: string; // "kaggle" | "mock"
  BUILD_TIMEOUT_MIN?: string;
  RETENTION_DAYS?: string;
  KERNEL_RETENTION_HOURS?: string;
  PLATFORMIO_VERSION?: string;
  PUBLIC_URL?: string;
  PIO_CACHE_DATASET?: string; // "" = <KAGGLE_USERNAME>/esp-pusher-cache, "off" = no cache

  // secrets
  MCP_TOKEN?: string;
  PHONE_TOKEN?: string;
  UPLOAD_TOKEN_SECRET?: string;
  KAGGLE_USERNAME?: string;
  KAGGLE_KEY?: string;
}

export type BuildState = "queued" | "running" | "succeeded" | "failed";
export type ErrorKind = "compile" | "kaggle" | "timeout" | "upload" | "no_internet" | "config" | "internal";

export interface Artifact {
  name: string;          // bootloader.bin, partitions.bin, boot_app0.bin, firmware.bin
  offset: number;        // flash address
  size: number;
  sha256: string;
}

export interface BuildRecord {
  id: string;
  created: number;
  updated: number;
  started?: number;
  finished?: number;
  state: BuildState;
  phase: string;               // human readable current step
  mode: "kaggle" | "mock";
  board: string;
  env_name?: string;
  mcu?: string;
  file_count: number;
  source_bytes: number;
  file_names: string[];
  // Kaggle
  kernel_slug?: string;        // owner/slug
  kernel_url?: string;
  kaggle_status?: string;
  kaggle_checked?: number;
  kernel_deleted?: boolean;
  // one-time upload token nonce; deleted on completion => token revoked
  nonce?: string;
  // results
  exit_code?: number;
  error?: string;
  error_kind?: ErrorKind;
  errors?: string[];           // extracted compiler diagnostics
  log_tail?: string;           // last lines of build log (live while compiling)
  has_log?: boolean;
  artifacts?: Artifact[];
  uploads?: Record<string, { size: number; sha256: string }>;
}

export type JobState = "pending" | "flashing" | "done" | "failed" | "declined" | "superseded" | "expired";

export interface FlashJob {
  id: string;
  build_id: string;
  created: number;
  updated: number;
  state: JobState;
  requested_by: "claude" | "phone";
  dry_run: boolean;            // mock builds: connect + detect chip, but don't write flash
  stage?: string;
  pct?: number;
  chip?: string;
  error?: string;
  log?: string[];              // last flasher log lines from the phone
}

export interface PhoneInfo {
  last_seen: number;
  user_agent?: string;
  port?: string;               // "connected: USB 303a:1001" etc.
  serial_open?: boolean;
  visible?: boolean;
  auto_flash?: boolean;        // phone flashes pending jobs without a tap
}
