# esp-pusher

Ask Claude to write ESP32-S3 firmware, have it **compiled in the cloud**, and **flash it from your Android phone**
over a USB OTG cable. No PC at runtime.

```
 Claude ──MCP──►  Cloudflare Worker  ──kernels/push──►  Kaggle kernel (PlatformIO, pio run)
 (connector)      │  /mcp   MCP server                    │
                  │  /api   relay + state  ◄──binaries────┘  (one-time upload token)
                  │  /      phone PWA
                  │  Durable Object (SQLite) = build/flash state + binaries (or R2)
                  ▼
           Android Chrome (PWA) ──Web Serial / WebUSB──► ESP32-S3 (native USB, OTG cable)
           you tap "Flash"; serial output streams back to Claude
```

| Piece | Where | What it does |
|---|---|---|
| `src/` | Cloudflare Worker | MCP server, relay API, Kaggle client, cron cleanup |
| `src/kernel_template.py` | runs on Kaggle | restores the toolchain cache, builds with PlatformIO 6.2.0, uploads `bootloader.bin`, `partitions.bin`, `boot_app0.bin`, `firmware.bin`, `build.log` |
| `public/` | served at `/` | phone flasher PWA (esptool-js 0.7.1 from esm.sh) |
| `examples/blink/` | | sample Arduino project to test the whole chain |
| `scripts/setup.sh` | any shell | deploys, sets all secrets, writes your two links |
| `scripts/build_cache.sh` | any shell | builds the Kaggle toolchain cache dataset that makes builds fast |
| `test/` | | mock end-to-end test, PWA smoke test, real Kaggle build test |

## Build speed

A cold Kaggle build takes **~4 min**: PlatformIO downloads ~1 GB of toolchain and framework, then compiles the
Arduino core on 4 slow CPUs. esp-pusher attaches a private Kaggle dataset, `<you>/esp-pusher-cache`, to every
kernel. It holds the PlatformIO wheels, the installed toolchain/framework (only the S3 parts) and a precompiled
Arduino core, built at the exact paths the kernel uses. Only your own files compile.

| Measured (production, blink) | cold | cached |
|---|---|---|
| end to end (`build_firmware` → `succeeded`) | 245 s | **33 s** |
| cache restore | | 13 s |
| `pio run` | 185 s | 1.3 s |

The rest is Kaggle VM start-up, which can vary. The cache applies fully when you use the default `platformio.ini`
(or one with the same settings). A different config still reuses the toolchain, so there's no download, but it
recompiles the Arduino core (~1 min). If the dataset is missing, builds fall back to cold automatically.
Rebuild the cache with `scripts/build_cache.sh` after changing `PLATFORMIO_VERSION` or the platform pin.
Set `PIO_CACHE_DATASET = "off"` to disable it.

## MCP tools

| Tool | |
|---|---|
| `build_firmware(files, platformio_ini?, board="esp32-s3-devkitc-1", mock?)` | async; returns `build_id`. `files` = `{"src/main.cpp": "..."}` or `[{path, content}]` |
| `build_status(build_id, log_lines?)` | state, phase, `compiler_errors`, `log_tail`, artifacts with offsets |
| `push_to_phone(build_id)` | queues a flash request; **the phone must tap Flash**; never auto-flashes |
| `flash_status()` | phone online/offline, board port, job state + progress + error |
| `get_serial_log(lines=100)` | what the board printed on USB serial, streamed by the phone |
| `list_builds(limit?)` | recent builds |

Flash layout: `0x0` bootloader, `0x8000` partitions, `0xe000` boot_app0, `0x10000` firmware (the bootloader offset
is chosen per chip, so 0x1000 on ESP32/S2).

---

## Setup

You need: a free **Cloudflare** account, a **phone-verified Kaggle** account, an Android phone with **Chrome**, a
USB OTG adapter or USB-C to USB-C **data** cable, and an ESP32-S3 board.

Steps marked 📱 work from the phone's browser. Only step 3 needs a shell; see the options there.

### 1. Kaggle 📱

1. Sign up at kaggle.com.
2. **Verify your phone number**: kaggle.com → profile picture → **Settings** → **Phone verification**.
   **Required**: Kaggle only gives internet access to kernels of phone-verified accounts, and the builder needs
   internet to install PlatformIO and the ESP32 toolchain. Without it every build fails with `error_kind: "no_internet"`.
3. **Settings → API → Generate New Token**. Copy the token (`KGAT_...`) into your password manager. A legacy key from
   *Create Legacy API Key* (`kaggle.json`) also works.

### 2. Cloudflare 📱

1. Sign up at dash.cloudflare.com (Free plan is enough).
2. Open **Workers & Pages** once. This creates your `*.workers.dev` subdomain.
3. *(Optional)* R2 is **not** needed: binaries are stored in the Durable Object's SQLite storage (free plan,
   5 GB). If you prefer R2 (it requires a payment method on file), enable it, uncomment `[[r2_buckets]]` in
   `wrangler.toml`, and `setup.sh` will create the bucket.
4. **My Profile → API Tokens → Create Token → template "Edit Cloudflare Workers"** → pick your account → Create.
   Copy the token. Store it as an environment secret; don't paste it into a chat.

### 3. Deploy (needs a shell, not necessarily your PC)

This is the only step that needs a shell, because `wrangler deploy` uploads the code and sets the secrets. Any of these works:

- **A Claude Code cloud session (no PC):** give Claude the Cloudflare token as an environment secret (not in chat)
  and ask it to run `scripts/setup.sh`. The Kaggle values can be provided the same way.
- **GitHub Codespaces from the phone browser:** open this repo → Code → Codespaces → New, then run the commands below.
- **Any computer with Node 20+.**

```bash
cd esp-pusher
export CLOUDFLARE_API_TOKEN=...        # from step 2
export KAGGLE_USERNAME=...             # optional, asked if missing
export KAGGLE_KEY=KGAT_...             # optional, asked if missing (hidden input)
bash scripts/setup.sh
```

The script runs `wrangler deploy` (and creates the R2 bucket if you enabled R2), generates random `MCP_TOKEN`,
`PHONE_TOKEN` and `UPLOAD_TOKEN_SECRET`, uploads every secret in one `wrangler secret bulk` call (they are
never written to the repo or printed in logs), and writes **`secrets.local.txt`** (gitignored) with:

- `CLAUDE_CONNECTOR_URL=https://esp-pusher.<you>.workers.dev/mcp/<MCP_TOKEN>`
- `PHONE_PAIRING_LINK=https://esp-pusher.<you>.workers.dev/#pair=<PHONE_TOKEN>`

To do it by hand instead: `npx wrangler deploy`, then
`npx wrangler secret put NAME` for `MCP_TOKEN`, `PHONE_TOKEN`, `UPLOAD_TOKEN_SECRET`, `KAGGLE_USERNAME` and `KAGGLE_KEY`.
Re-running `setup.sh` keeps the existing tokens; `setup.sh --rotate` makes new ones, and then you must re-add the
connector and re-pair the phone.

Check: `https://esp-pusher.<you>.workers.dev/api/health` shows `"kaggle_configured": true` and every secret `true`.

Then build the toolchain cache once (about 10 min, ~8 GB of temporary disk, any Linux shell):
`KAGGLE_USERNAME=... KAGGLE_API_TOKEN=... bash scripts/build_cache.sh`. Without it builds still work, they just take ~4 min.

### 4. Add the connector in Claude 📱

**claude.ai / Claude apps:** Settings → **Connectors** → **Add custom connector**
- Name: `esp-pusher`
- Remote MCP server URL: your `CLAUDE_CONNECTOR_URL` (the one ending in `/mcp/<MCP_TOKEN>`)
- Leave the OAuth Client ID / Secret fields empty.

Connectors you add on claude.ai also show up in the Android and iOS apps. Enable it in a chat from the tools menu.

**Claude Code** (supports headers, so the token stays out of the URL):
```bash
claude mcp add --transport http esp-pusher https://esp-pusher.<you>.workers.dev/mcp \
  --header "Authorization: Bearer <MCP_TOKEN>"
```

**Why a token in the URL?** The claude.ai custom-connector form only takes a URL plus optional OAuth client
credentials; it can't send a fixed `Authorization` header. A secret in the URL path is the simplest option that works
there. The Worker accepts either `/mcp/<token>` or `/mcp` with `Authorization: Bearer <token>`, and compares tokens
in constant time. Treat the connector URL like a password: anyone holding it can trigger builds and queue flash
requests (though nothing flashes without your tap). If it leaks, run `setup.sh --rotate`. Full OAuth would avoid a URL
secret but needs an authorization server; that isn't built (see *Ideas* below).

### 4b. Or use Claude Code with a key file (no connector needed) 📱

The claude.ai connector form wants a sign-in (OAuth), which esp-pusher doesn't offer. In **Claude Code** sessions
(claude.ai/code, works from the phone browser) you can skip the connector:
1. Make a file `esp-pusher.key` with two lines (`setup.sh` values):
   `ESP_PUSHER_URL=https://esp-pusher.<you>.workers.dev` and `ESP_PUSHER_TOKEN=<MCP_TOKEN>`.
2. Start a session on this repo, upload the key file, and ask, e.g. "flash a blink that's twice as fast".
   Claude uses `esp-pusher/cli/esp.mjs` (see the repo's `CLAUDE.md`). Never commit the key file; `*.key` is gitignored.

### 5. Phone 📱

1. Open your `PHONE_PAIRING_LINK` in **Chrome** on the phone. The token is saved on the phone (localStorage) and
   removed from the address bar.
2. Chrome menu → **Add to Home screen / Install app**, so it opens full screen.
3. Plug the board into the phone. Use the board's **USB** port (native USB, GPIO19/20) on DevKitC-1 boards with two
   ports. Tap **Select board** and pick the device (e.g. `USB JTAG/serial debug unit`, `303a:1001`).
   If Android asks which app should handle the USB device, pick Chrome or dismiss the dialog.
4. *(Optional)* Turn on **Flash automatically** in the Board card: queued builds are then flashed without a tap
   (it works only for a board you already picked with Select board, since browsers need one tap to grant USB access).
   Anyone with your connector URL/key could then flash your board, so keep those private.
5. Keep the page **open and in front** while you wait for a flash request. A web page can't run in the background,
   so the server only reaches the phone while the page is open. Claude's `flash_status` shows `online`,
   `background` or `offline`.

The page uses **Web Serial** where Chrome supports it, and otherwise falls back to **WebUSB** with
`web-serial-polyfill` (CDC-ACM devices such as the S3's native USB) or esptool-js's CH340 WebUSB driver. CP210x and
FTDI adapters work only through Web Serial.

### 6. Test the chain

1. **Mock first** (no Kaggle, nothing written to the board). Tell Claude:
   > Use esp-pusher: build examples/blink with mock=true, then push it to my phone.

   The phone shows a "Flash request from Claude" card with a *dry run* badge. Tap **Flash**: it connects, resets the
   chip into download mode, identifies the chip, pretends to write, resets, and opens the serial monitor. This checks
   the cable, permissions, auto-reset and the UI.
   Add `MOCK_COMPILE_ERROR` (or a line starting with `#error`) to a file to test the compile-error path.
2. **Real build:**
   > Build this for my ESP32-S3 with esp-pusher and flash it: (paste or describe the code). Then tell me what it prints.

   With `examples/blink/src/main.cpp` the RGB LED blinks and `get_serial_log` shows
   `esp-pusher blink: built ...` followed by `blink 1`, `blink 2`, ...

To run the whole stack in mock mode, set `BUILD_MODE = "mock"` in `wrangler.toml` and redeploy.

---

## ESP32-S3 native USB notes

- The S3's **USB-Serial/JTAG** controller (VID:PID `303a:1001`) handles both flashing and the serial monitor over one
  cable. esptool-js detects it and uses the USB-JTAG reset sequence, so you normally need no buttons.
- The default `platformio.ini` sets `-DARDUINO_USB_MODE=1 -DARDUINO_USB_CDC_ON_BOOT=1`, so `Serial` goes to that same
  port and the phone can show it.
- **Manual download mode** (if auto-reset fails): hold **BOOT** (GPIO0), plug the cable in or tap **RESET**, release
  **BOOT**. Then tap **Select board** again (the device re-enumerates) and tap **Flash** again.
- When auto-reset fails:
  - The running firmware disabled or took over the USB peripheral (TinyUSB CDC/MSC with `ARDUINO_USB_MODE=0`, deep
    sleep, a crash loop, or GPIO19/20 used as GPIO). Use manual download mode once, then flash firmware that keeps
    `ARDUINO_USB_MODE=1`.
  - Charge-only cable, or the board is on its **UART** port without a working bridge driver.
  - After a manual-mode flash the chip may stay in the ROM bootloader. Tap **RESET** once.
- After flashing, the chip resets and the USB device disconnects and reappears. The page reopens the monitor by
  itself. If it doesn't, tap **Select board**, then **Open monitor**.
- A sketch's first lines can be lost while the port re-enumerates. The blink example waits 1.5 s before printing.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `build_status` → `error_kind: "no_internet"` | Kaggle account isn't phone-verified (step 1.2). |
| `error_kind: "kaggle"`, *Kaggle API 401* | Wrong `KAGGLE_USERNAME`/`KAGGLE_KEY`. Re-run `setup.sh` or `wrangler secret put`. |
| `error_kind: "upload"`, *could not reach the Worker* | The kernel couldn't call back. The Worker then collects the results from Kaggle's kernel outputs on the next status check, so this only appears if that also failed. Check that the Worker is deployed and `PUBLIC_URL` (if set) is right. |
| `error_kind: "timeout"` | No result within `BUILD_TIMEOUT_MIN` (45). Kaggle queue busy or the build hung; open `kernel_url`. |
| `error_kind: "compile"` | Real compiler errors: see `compiler_errors` and `log_tail`. Claude should fix the code and rebuild. |
| Builds take ~4 min | The cache dataset is missing or unusable (`build_firmware` says so). Run `scripts/build_cache.sh`. |
| Builds take ~1.5 min | Your `platformio.ini` differs from the default, so the Arduino core recompiles. Toolchain is still cached. |
| `push_to_phone` says phone not online | Open the PWA on the phone. The request waits 30 min. |
| Phone page says **bad token** | Open the pairing link again (tokens change after `setup.sh --rotate`). |
| *Failed to connect / No serial data received* | Manual download mode (see above), then **Select board** and retry. |
| *chip mismatch* | The build's `board` targets another chip; the phone refuses to flash. |
| *port is busy / already open* | Close the serial monitor or other USB apps; unplug and replug. |
| Nothing appears in `get_serial_log` | Monitor closed, or "send to Claude" unticked, or the firmware prints on UART0 instead of USB (`ARDUINO_USB_CDC_ON_BOOT=1`). |
| Board not in the picker | Data cable/OTG? Android may need **USB controlled by: this device** in the USB notification. |

## Limits, storage and cleanup

- Cloudflare Free plan: Workers 100k requests/day; SQLite Durable Objects (100k row writes/day, 5 GB; binaries are
  stored in 1 MB chunks); cron triggers.
  The phone polls every 4 s while visible (15 s in background), and the serial monitor sends one batch per 2.5 s.
  Heavy all-day use stays well inside the limits.
- A cron runs every 10 minutes. It polls running builds and enforces timeouts, deletes each build's Kaggle kernel
  `KERNEL_RETENTION_HOURS` (24, `0` = right away) after it finishes, deletes builds and binaries older than `RETENTION_DAYS` (7) while
  always keeping the newest 5, removes orphaned binaries, and keeps the last 20 flash jobs.
- Every build gets a unique kernel slug, `esp-pusher-<build_id>`, created **private**.
- Kaggle kernels are private CPU scripts, normally limited to 12 h. Builds take minutes.

## Security model

- Secrets live only in Worker secrets (`wrangler secret`). Nothing secret is in the repo, the PWA, or logs.
- **MCP token**: Claude. **Phone token**: the PWA, which can flash and read builds but can't start builds.
- **Upload tokens**: per build, `HMAC(UPLOAD_TOKEN_SECRET, build_id:nonce)`. They're embedded in that build's
  private kernel and only accepted while the build is running. They're revoked once the kernel reports completion
  (tested: replay → 401).
- Flashing always needs a tap on the phone. The phone checks size and SHA-256 of every binary and refuses a chip that
  doesn't match the build's MCU.
- The PWA loads esptool-js and the polyfill from esm.sh at exact versions (`esptool-js@0.7.1`,
  `web-serial-polyfill@1.0.15`).

## Local development

```bash
cd esp-pusher
npm install
cp .dev.vars.example .dev.vars        # BUILD_MODE=mock, dev tokens
npx wrangler dev                      # http://127.0.0.1:8787
node test/e2e-mock.mjs                # 42 checks: auth, MCP, builds, phone flow, serial log
NODE_PATH=$(npm root -g) node test/pwa-smoke.cjs    # needs Playwright + Chromium
npx tsc --noEmit
```
With real Kaggle credentials in `.dev.vars` and `BUILD_MODE=kaggle`, `node test/kaggle-build.mjs` runs a real cloud
build. Kaggle can't reach localhost, so the result arrives through the kernel-output fallback.

Config (`wrangler.toml` `[vars]`): `BUILD_MODE`, `BUILD_TIMEOUT_MIN`, `RETENTION_DAYS`, `KERNEL_RETENTION_HOURS`,
`PLATFORMIO_VERSION`, `PIO_CACHE_DATASET`, `PUBLIC_URL`. The default project config pins `espressif32 @ 8.0.0` (Arduino core 3.3.12).

## What has and hasn't been tested

Tested:
- **Deployed** to Cloudflare (`wrangler deploy`, secrets via `wrangler secret bulk`, Durable Object storage). Real
  builds through the production MCP endpoint (URL-path token): the Kaggle kernel called back over the internet,
  uploaded all binaries, and the build succeeded in 33 s with the cache. A compile error came back as
  `compiler_errors` (`'ledBlink' was not declared in this scope`).
- Worker under `wrangler dev`, using the official MCP SDK client (bearer header and URL-path token): every tool, auth
  rejections, mock builds, compile-error path, phone job lifecycle (pending → superseded / declined / flashing →
  done / failed), artifact download + SHA-256, serial log batching. 42/42 checks.
- PWA in headless Chromium at phone size: pairing link, polling, build list, flash-request card, dismiss, failure
  when no board is available, esptool-js 0.7.1 + polyfill loading from esm.sh. 13/13 checks.
- Kaggle: kernel push with a `KGAT_` token (private, internet on), status polling, output-fallback collection,
  kernel deletion, one-time upload token revoked after completion (replay → 401), cache restore + object reuse.

- **Real hardware**: Android Chrome (no Web Serial, so the WebUSB polyfill was used) → OTG → ESP32-S3 (QFN56, rev v0.2)
  on its **UART port (CH343, 1a86:55d3)**. Automatic reset into download mode worked with no buttons, and a real blink
  build was flashed (297 KB firmware written in 3 s, hard reset).

**Not tested yet:**
- The board's **native USB port** (USB-Serial/JTAG, 303a:1001) for flashing, and the serial monitor reopening after
  reset. Note: the default config prints `Serial` on the native USB port, so on the UART port the monitor stays empty.
- **Adding the connector in claude.ai** and Claude itself calling the tools (the same endpoint was exercised with
  the MCP SDK client).
- The production cron run. The handler ran locally (`wrangler dev --test-scheduled`) without errors, but age-based
  deletion of old builds hasn't fired yet (nothing was old enough); Kaggle kernel deletion was tested via the API.

## Ideas

- OAuth 2.1 (e.g. `@cloudflare/workers-oauth-provider`) instead of the URL token.
- Web Push notification for new flash requests (VAPID), so the page doesn't have to be in front.
