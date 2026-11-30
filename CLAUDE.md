# Notes for Claude

## Flashing the user's ESP32-S3 (esp-pusher)

The user can have firmware built in the cloud and flashed from their Android phone. Use the CLI, not ad-hoc curl:

```bash
node esp-pusher/cli/esp.mjs go <project-dir | file.cpp ...>   # build, wait, queue on phone, wait for flash, show serial
node esp-pusher/cli/esp.mjs build <dir|files> [--mock]        # build only (prints compiler_errors on failure)
node esp-pusher/cli/esp.mjs push <build_id>                    # queue a finished build on the phone
node esp-pusher/cli/esp.mjs flash [--wait]                     # phone online? job state/progress/error
node esp-pusher/cli/esp.mjs serial [N]                         # what the board printed
node esp-pusher/cli/esp.mjs list
```

- Credentials: the CLI finds the key file the user uploads (`esp-pusher.key`, two lines: `ESP_PUSHER_URL`,
  `ESP_PUSHER_TOKEN`). Never print the token, commit the key file, or ask the user to paste the token in chat.
  If no key is found, ask the user to upload their `esp-pusher.key` file.
- Projects are PlatformIO. With no `platformio.ini` the server uses ESP32-S3 + Arduino with USB CDC on boot
  (see `esp-pusher/examples/blink`). Builds take ~35 s with that default config.
- The phone must have the esp-pusher page open. If the user turned on **Flash automatically** on that page
  (`flash` shows `auto_flash: true`), the phone flashes queued builds by itself; otherwise tell the user to tap
  **Flash**. Either way, only say it worked once the job state is `done`.
- The user's board is an ESP32-S3 (QFN56, 16 MB flash) currently on its UART port (CH343). With the default config
  `Serial` prints on the native USB port, so `serial` stays empty on the UART port. To read output over UART, add
  `-DARDUINO_USB_CDC_ON_BOOT=0` (Serial -> UART0) to `build_flags` in a custom `platformio.ini`.
- On a compile error, read `compiler_errors`, fix the code, rebuild. Use `--mock` only to test the phone UI.
- Details: `esp-pusher/README.md`.
