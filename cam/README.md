# ESP·CAM: ESP32-S3 + OV5640 camera with a Vercel dashboard

Live view, high-quality stills and a photo gallery for an **ESP32-S3 camera board (OV5640)**,
controlled from a web dashboard hosted on **Vercel**. The board only makes *outgoing* HTTPS
connections, so it works behind any Wi-Fi or phone hotspot with no port forwarding.

```
 browser ──► Vercel (dashboard + API) ◄── HTTPS ── ESP32-S3 + OV5640 ── Wi-Fi / hotspot
              │  Runtime Cache: newest live frame, commands, device status
              └─ Blob (private): high-quality photos
```

| Folder | What |
|---|---|
| `web/` | Vercel project: static dashboard (`public/`), serverless API (`api/`), shared code (`lib/`) |
| `firmware/` | PlatformIO / Arduino firmware for the board |

## How it works

* **Idle:** the board checks in every 2.5 s (dashboard open) or 12 s (nobody around) and fetches pending commands.
* **Live:** while the dashboard is open the server tells the board `watch = true`; the board then pushes JPEG
  frames as fast as the link allows: 4 parallel keep-alive connections upload the newest frame (older waiting frames are dropped, never queued). Target 20+ fps at VGA on a good link. The browser long-polls `/api/live` in 4 parallel requests.
* **HQ photo:** the dashboard sends a `photo` command. The board switches the sensor to the chosen size
  (up to 2560x1920), lets auto-exposure settle, uploads one JPEG to a private Blob store, and switches back.
* **Commands are crash-safe:** the last executed command id is saved in flash before it runs, so a `reboot`
  command can never loop.

## Dashboard features

Live canvas with fps / frame age, pause, fullscreen, save current frame; HQ photo (5 sizes, JPEG quality);
live size / quality / fps cap; brightness, contrast, saturation, sharpness, mirror, flip, white balance,
exposure; device telemetry (Wi-Fi, RSSI, IP, uptime, RAM, PSRAM, temperature); gallery with thumbnails,
lightbox, download, delete; browser flasher (`/flash.html`).

## Deploy (Vercel)

```bash
cd web
npm install
npx vercel link                      # create / pick a project
# Storage -> Create -> Blob (access: Private), connect it to the project.
# Environment variables (Production):
#   DEVICE_TOKEN        long random string, the board sends it as a Bearer token
#   DASHBOARD_PASSWORD  what you type on the login page
#   SESSION_SECRET      long random string, signs the login cookie
# (BLOB_READ_WRITE_TOKEN is added by connecting the Blob store.)
npx vercel deploy --prod
```

No Redis needed: live frames and commands use the Vercel **Runtime Cache**.

## Firmware

```bash
cd firmware
cp src/secrets.example.h src/secrets.h     # host, DEVICE_TOKEN, Wi-Fi networks (gitignored)
pio run -e s3cam_octal -t upload           # 8 MB octal PSRAM boards (N16R8 / N8R8), the usual
pio run -e s3cam_quad  -t upload           # 2 MB quad PSRAM boards (N16R2 / N8R2)
pio device monitor
```

**Which env?** If the board boot-loops with `PSRAM ID read error`, use the other one.

**No toolchain?** Build both variants, merge them (`esptool.py merge_bin`, offsets `0x0 bootloader`,
`0x8000 partitions`, `0xe000 boot_app0`, `0x10000 firmware`), put the images in `web/fw/octal.bin` and
`web/fw/quad.bin`, deploy, and flash from `/flash.html` in Chrome or Edge on a computer.
**The images contain your Wi-Fi password and device token**, so they are gitignored and only served to a
signed-in user.

### Wi-Fi

* `KNOWN_NETS` in `secrets.h` is matched by **name prefix** (`"MyPhone"` matches `MyPhone 5G 1A2B`);
  the strongest match in range wins.
* **2.4 GHz only.** On an Android hotspot: Settings -> Mobile hotspot -> Band -> 2.4 GHz.
* Nothing known in range for ~30 s? The board opens `ESPCAM-SETUP` (password `espcam-setup`); join it,
  open `192.168.4.1`, pick a network. It is stored in flash. After 5 minutes it goes back to scanning.

### Pins

Defaults match the common "ESP32-S3-CAM" boards (Freenove ESP32-S3-WROOM CAM layout). Another board: override
the `CAM_PIN_*` macros in `platformio.ini` (`build_flags = -DCAM_PIN_XCLK=10 ...`). A sensor that is not
found shows up as `camera init 0x105` in the dashboard's "Board reports" tile and on the serial monitor.

### TLS

The board verifies the server certificate against the Mozilla root list (`firmware/certs/x509_crt_bundle.bin`,
117 roots, built by `scripts/make_cert_bundle.py`). Refresh with `python scripts/make_cert_bundle.py`.

## Security notes

* The dashboard is behind a password (cookie: HMAC-signed, HttpOnly, Secure, SameSite=Strict, 30 days).
  Every photo and frame is served only to a signed-in browser. Photos live in a **private** Blob store.
* The board authenticates with `DEVICE_TOKEN`. Rotate it by changing the Vercel env var and `secrets.h`.
* Change the dashboard password any time in Vercel -> Settings -> Environment Variables, then redeploy.
* Do not commit `src/secrets.h` or `web/fw/*.bin` (both are gitignored).

## Limits worth knowing

* Vercel request bodies max out at 4.5 MB: a 5 MP JPEG at quality 8-12 is ~0.5-1.2 MB, fine.
* The live view is relayed through serverless functions, so it is a few frames per second, not a smooth
  video stream. A 640x480 stream at quality 14 is ~25-40 KB per frame.
* Idle polling every 12 s costs ~7k function calls a day; fine for the Hobby plan.
* OV5640 autofocus is not driven by this firmware (fixed-focus modules are unaffected).

## Tests

```bash
cd web
CAM_URL=https://your-project.vercel.app DEVICE_TOKEN=... DASHBOARD_PASSWORD=... node test/e2e.mjs
```

Simulates the board (frames, poll, command ack, 5 MP photo upload) against a deployment and reads everything
back through the dashboard API: auth, live relay, commands, private storage, thumbnails, delete.
