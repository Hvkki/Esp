// ESP32-S3 + OV5640 -> Vercel dashboard.  Firmware 1.1.0 (throughput build).
//
// Idle: one heartbeat every few seconds (status + pending commands).
// While somebody has the dashboard open the server says watch=true and the board streams JPEG frames:
//   - the camera fills a small pool of PSRAM slots, always keeping only the NEWEST frame waiting;
//   - NUM_LINKS sender tasks each keep their own TLS connection open and upload frames in parallel,
//     so one slow round trip no longer stalls the stream.
// A "photo" command pauses the stream, switches the sensor to full resolution, uploads one JPEG, and resumes.
// Everything goes OUT over HTTPS (nothing listens on the board), so it works behind any hotspot/NAT.

#include <Arduino.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <WebServer.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <vector>
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#include "ca_roots.h"
#include "esp_camera.h"
#include "link.h"
#include "pins.h"
#include "secrets.h"

#define FW_VERSION "1.1.0"
#define PORTAL_SSID "ESPCAM-SETUP"
#define PORTAL_PASS "espcam-setup"

#ifndef NUM_LINKS
#define NUM_LINKS 4          // parallel keep-alive TLS connections for live frames (2..4)
#endif
#define NUM_SLOTS (NUM_LINKS + 2)
#define SLOT_CAP (128 * 1024)  // largest JPEG we keep in a slot (UXGA at q14 fits)

// ------------------------------------------------------------------ resolutions
struct SizeDef { const char* name; framesize_t fs; uint16_t w, h; };
static const SizeDef SIZES[] = {
    {"QVGA", FRAMESIZE_QVGA, 320, 240},    {"VGA", FRAMESIZE_VGA, 640, 480},
    {"SVGA", FRAMESIZE_SVGA, 800, 600},    {"XGA", FRAMESIZE_XGA, 1024, 768},
    {"HD", FRAMESIZE_HD, 1280, 720},       {"SXGA", FRAMESIZE_SXGA, 1280, 1024},
    {"UXGA", FRAMESIZE_UXGA, 1600, 1200},  {"FHD", FRAMESIZE_FHD, 1920, 1080},
    {"QXGA", FRAMESIZE_QXGA, 2048, 1536},  {"QSXGA", FRAMESIZE_QSXGA, 2560, 1920},
};
static const SizeDef* findSize(const char* n) {
  for (auto& s : SIZES) if (n && !strcasecmp(n, s.name)) return &s;
  return nullptr;
}

// ------------------------------------------------------------------ settings (persisted)
struct Cfg {
  String res = "VGA";
  int q = 14;          // JPEG quality for live frames (lower = better)
  int iv = 0;          // min ms between live frames (0 = as fast as the camera and link allow)
  int brightness = 0, contrast = 0, saturation = 0, sharpness = 0;
  int hmirror = 0, vflip = 0, awb = 1, wb_mode = 0, aec = 1, aecv = 300, agc = 1, agc_gain = 0, ae_level = 0;
} cfg;

static Preferences prefs;
static bool cfgDirty = false;
static uint32_t cfgDirtyAt = 0;

static bool psram = false;
static bool camOk = false;
static const char* camName = "?";
static String lastErr = "";
static uint32_t lastCamRetry = 0;

// ------------------------------------------------------------------ shared state (guarded by `mx`)
static SemaphoreHandle_t mx;
struct Lock {
  Lock() { xSemaphoreTake(mx, portMAX_DELAY); }
  ~Lock() { xSemaphoreGive(mx); }
};
static uint64_t lastSeq = 0;      // last command executed (acked to the server on every request)
struct Cmd { uint64_t seq; String json; };
static std::vector<Cmd> pending;  // commands waiting for the main loop
static int inFlight = 0;          // requests currently using a TLS link
static bool photoBusy = false;    // main loop wants the link pool quiet

struct Slot { uint8_t* buf = nullptr; uint32_t len = 0, w = 0, h = 0; bool used = false; };
static Slot slots[NUM_SLOTS];
static int queuedSlot = -1;       // newest frame waiting for a sender (older waiting frames get dropped)

// ------------------------------------------------------------------ server state (volatile: written by senders)
struct Link {
  WiFiClientSecure tls;
  char head[1024];  // request headers
  char resp[1536];  // response body
};
static Link links[NUM_LINKS];
static volatile bool streaming = false;
static volatile uint32_t pollEvery = 12000;
static volatile uint32_t nextPoll = 0, lastStatusAt = 0, lastServerOk = 0;
static uint32_t sentCount = 0, capCount = 0, dropCount = 0, failCount = 0;  // guarded by mx
static float fpsNow = 0, capNow = 0;
static uint32_t statsAt = 0, statsSent = 0, statsCap = 0, statsTicks = 0;

// ================================================================== settings storage
static void loadCfg() {
  String j = prefs.getString("cfg", "");
  lastSeq = prefs.getULong64("seq", 0);
  if (!j.length()) return;
  JsonDocument d;
  if (deserializeJson(d, j)) return;
  cfg.res = d["res"] | cfg.res;
  cfg.q = d["q"] | cfg.q;
  cfg.iv = d["iv"] | cfg.iv;
  if (!(d["v"] | 0)) cfg.iv = 0;  // settings saved by 1.0.x had an 8 fps cap: start unlimited
  cfg.brightness = d["brightness"] | 0; cfg.contrast = d["contrast"] | 0;
  cfg.saturation = d["saturation"] | 0; cfg.sharpness = d["sharpness"] | 0;
  cfg.hmirror = d["hmirror"] | 0; cfg.vflip = d["vflip"] | 0;
  cfg.awb = d["awb"] | 1; cfg.wb_mode = d["wb_mode"] | 0;
  cfg.aec = d["aec"] | 1; cfg.aecv = d["aecv"] | 300;
  cfg.agc = d["agc"] | 1; cfg.agc_gain = d["agc_gain"] | 0; cfg.ae_level = d["ae_level"] | 0;
}

static void cfgToJson(JsonObject c) {
  c["v"] = 2; c["res"] = cfg.res; c["q"] = cfg.q; c["iv"] = cfg.iv;
  c["brightness"] = cfg.brightness; c["contrast"] = cfg.contrast;
  c["saturation"] = cfg.saturation; c["sharpness"] = cfg.sharpness;
  c["hmirror"] = cfg.hmirror; c["vflip"] = cfg.vflip;
  c["awb"] = cfg.awb; c["wb_mode"] = cfg.wb_mode;
  c["aec"] = cfg.aec; c["aecv"] = cfg.aecv;
  c["agc"] = cfg.agc; c["agc_gain"] = cfg.agc_gain; c["ae_level"] = cfg.ae_level;
}

static void saveCfgIfDue() {
  if (!cfgDirty || millis() - cfgDirtyAt < 4000) return;  // wait for slider drags to finish (spares flash)
  JsonDocument d;
  cfgToJson(d.to<JsonObject>());
  String j; serializeJson(d, j);
  prefs.putString("cfg", j);
  cfgDirty = false;
}

// ================================================================== camera
static bool cameraInit() {
  camera_config_t c = {};
  c.ledc_channel = LEDC_CHANNEL_0;
  c.ledc_timer = LEDC_TIMER_0;
  c.pin_d0 = CAM_PIN_D0; c.pin_d1 = CAM_PIN_D1; c.pin_d2 = CAM_PIN_D2; c.pin_d3 = CAM_PIN_D3;
  c.pin_d4 = CAM_PIN_D4; c.pin_d5 = CAM_PIN_D5; c.pin_d6 = CAM_PIN_D6; c.pin_d7 = CAM_PIN_D7;
  c.pin_xclk = CAM_PIN_XCLK; c.pin_pclk = CAM_PIN_PCLK;
  c.pin_vsync = CAM_PIN_VSYNC; c.pin_href = CAM_PIN_HREF;
  c.pin_sccb_sda = CAM_PIN_SIOD; c.pin_sccb_scl = CAM_PIN_SIOC;
  c.pin_pwdn = CAM_PIN_PWDN; c.pin_reset = CAM_PIN_RESET;
  c.xclk_freq_hz = 20000000;
  c.pixel_format = PIXFORMAT_JPEG;
  c.jpeg_quality = cfg.q;
  if (psram) {
    // Allocate the frame buffers for the biggest size once; smaller sizes reuse them.
    c.frame_size = FRAMESIZE_QSXGA;
    c.fb_count = 2;
    c.fb_location = CAMERA_FB_IN_PSRAM;
    c.grab_mode = CAMERA_GRAB_LATEST;
  } else {
    c.frame_size = FRAMESIZE_VGA;
    c.fb_count = 1;
    c.fb_location = CAMERA_FB_IN_DRAM;
    c.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
  }
  esp_err_t err = esp_camera_init(&c);
  if (err != ESP_OK) {
    char b[80];
    snprintf(b, sizeof b, "camera init 0x%x%s", err, err == 0x105 ? " (sensor not found: check ribbon/pins)" : "");
    lastErr = b;
    Serial.println(lastErr);
    return false;
  }
  sensor_t* s = esp_camera_sensor_get();
  switch (s->id.PID) {
    case 0x5640: camName = "OV5640"; break;
    case 0x26: camName = "OV2640"; break;
    case 0x3660: camName = "OV3660"; break;
    default: camName = "unknown"; break;
  }
  Serial.printf("camera: %s, PSRAM %s\n", camName, psram ? "yes" : "NO");
  lastErr = psram ? "" : "no PSRAM found: wrong env in platformio.ini? (HQ photos limited)";
  return true;
}

static void applyOne(sensor_t* s, const String& k, long v) {
  if (k == "framesize") return;  // handled separately (string)
  else if (k == "quality") s->set_quality(s, constrain(v, 4, 63));
  else if (k == "brightness") s->set_brightness(s, v);
  else if (k == "contrast") s->set_contrast(s, v);
  else if (k == "saturation") s->set_saturation(s, v);
  else if (k == "sharpness") s->set_sharpness(s, v);
  else if (k == "hmirror") s->set_hmirror(s, v);
  else if (k == "vflip") s->set_vflip(s, v);
  else if (k == "awb") s->set_whitebal(s, v);
  else if (k == "wb_mode") s->set_wb_mode(s, v);
  else if (k == "aec") s->set_exposure_ctrl(s, v);
  else if (k == "aec_value") s->set_aec_value(s, v);
  else if (k == "agc") s->set_gain_ctrl(s, v);
  else if (k == "agc_gain") s->set_agc_gain(s, v);
  else if (k == "ae_level") s->set_ae_level(s, v);
}

static void applyLive(sensor_t* s) {
  const SizeDef* sz = findSize(cfg.res.c_str());
  if (sz && (psram || sz->w <= 640)) s->set_framesize(s, sz->fs);
  s->set_quality(s, cfg.q);
}

static void applyAll() {
  sensor_t* s = esp_camera_sensor_get();
  if (!s) return;
  applyLive(s);
  s->set_brightness(s, cfg.brightness); s->set_contrast(s, cfg.contrast);
  s->set_saturation(s, cfg.saturation); s->set_sharpness(s, cfg.sharpness);
  s->set_hmirror(s, cfg.hmirror); s->set_vflip(s, cfg.vflip);
  s->set_whitebal(s, cfg.awb); s->set_wb_mode(s, cfg.wb_mode);
  s->set_exposure_ctrl(s, cfg.aec); if (!cfg.aec) s->set_aec_value(s, cfg.aecv);
  s->set_gain_ctrl(s, cfg.agc); if (!cfg.agc) s->set_agc_gain(s, cfg.agc_gain);
  s->set_ae_level(s, cfg.ae_level);
}

static bool validJpeg(camera_fb_t* fb) {
  return fb && fb->len > 1000 && fb->buf[0] == 0xFF && fb->buf[1] == 0xD8 &&
         fb->buf[fb->len - 2] == 0xFF && fb->buf[fb->len - 1] == 0xD9;
}

static void discardFrames(int n) {
  for (int i = 0; i < n; i++) {
    camera_fb_t* fb = esp_camera_fb_get();
    if (fb) esp_camera_fb_return(fb);
  }
}

// ================================================================== Wi-Fi
static String lower(String s) { s.toLowerCase(); return s; }

static void portal() {
  Serial.println("Starting setup portal: join " PORTAL_SSID " and open http://192.168.4.1");
  WiFi.mode(WIFI_AP_STA);
  WiFi.softAP(PORTAL_SSID, PORTAL_PASS);
  int n = WiFi.scanNetworks();
  String opts;
  for (int i = 0; i < n; i++) {
    String s = WiFi.SSID(i);
    s.replace("&", "&amp;"); s.replace("<", "&lt;"); s.replace("\"", "&quot;");
    opts += "<option value=\"" + s + "\">" + s + " (" + String(WiFi.RSSI(i)) + " dBm)</option>";
  }
  WebServer srv(80);
  srv.on("/", [&]() {
    srv.send(200, "text/html",
             "<meta name=viewport content='width=device-width,initial-scale=1'><body style='font:16px system-ui;max-width:420px;margin:24px auto;padding:0 16px'>"
             "<h2>ESP-CAM Wi-Fi setup</h2><p>2.4 GHz networks only.</p><form method=post action=/save>"
             "<p><select name=s style='width:100%;padding:10px'>" + opts + "</select></p>"
             "<p><input name=m placeholder='or type the network name' style='width:100%;padding:10px'></p>"
             "<p><input name=p type=password placeholder='password' style='width:100%;padding:10px'></p>"
             "<p><button style='padding:12px 20px'>Save and reboot</button></p></form>");
  });
  srv.on("/save", HTTP_POST, [&]() {
    String ssid = srv.arg("m").length() ? srv.arg("m") : srv.arg("s");
    if (!ssid.length()) { srv.send(400, "text/plain", "no network"); return; }
    prefs.putString("ssid", ssid);
    prefs.putString("pass", srv.arg("p"));
    srv.send(200, "text/html", "<body style='font:16px system-ui;padding:24px'>Saved. Rebooting...");
    delay(1500);
    ESP.restart();
  });
  srv.begin();
  uint32_t until = millis() + 5 * 60 * 1000;  // then go back to looking for known networks
  while (millis() < until) { srv.handleClient(); delay(2); }
  srv.stop();
  WiFi.softAPdisconnect(true);
}

static bool wifiConnect() {
  WiFi.mode(WIFI_STA);
  WiFi.setHostname("espcam");
  WiFi.setSleep(false);                   // lowest latency: never doze
  WiFi.setTxPower(WIFI_POWER_19_5dBm);    // maximum transmit power
  String savedSsid = prefs.getString("ssid", ""), savedPass = prefs.getString("pass", "");
  Serial.println("scanning Wi-Fi...");
  int n = WiFi.scanNetworks(false, true);
  String bestSsid, bestPass; int bestRssi = -999;
  for (int i = 0; i < n; i++) {
    String ssid = WiFi.SSID(i);
    int rssi = WiFi.RSSI(i);
    const char* pass = nullptr;
    if (savedSsid.length() && ssid == savedSsid) { pass = savedPass.c_str(); }
    for (auto& k : KNOWN_NETS) if (lower(ssid).startsWith(lower(k.ssidPrefix))) pass = k.pass;
    if (pass && rssi > bestRssi) { bestRssi = rssi; bestSsid = ssid; bestPass = pass; }
  }
  WiFi.scanDelete();
  if (!bestSsid.length()) { Serial.println("no known network in range (2.4 GHz?)"); return false; }
  Serial.printf("joining \"%s\" (%d dBm)\n", bestSsid.c_str(), bestRssi);
  WiFi.begin(bestSsid.c_str(), bestPass.c_str());
  uint32_t t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 20000) delay(250);
  if (WiFi.status() != WL_CONNECTED) { Serial.println("join failed"); return false; }
  Serial.print("connected, IP "); Serial.println(WiFi.localIP());
  lastServerOk = millis();  // restart the "server unreachable" timer
  return true;
}

static bool wifiUp() { return WiFi.status() == WL_CONNECTED; }

static void wifiEnsure() {
  if (wifiUp()) return;
  streaming = false;        // the sender tasks drop their own sockets when they notice
  static int attempts = 0;
  if (wifiConnect()) { attempts = 0; return; }
  if (++attempts >= 3) { attempts = 0; portal(); }
  else delay(4000);
}

// ================================================================== server link
// Stream adapter for the raw HTTP reader (WiFiClientSecure has no timed read of its own).
struct TlsIO {
  WiFiClientSecure& c;
  int readSome(uint8_t* b, size_t n, uint32_t timeoutMs) {
    uint32_t t0 = millis();
    for (;;) {
      int a = c.available();
      if (a > 0) { int r = c.read(b, (size_t)a < n ? (size_t)a : n); return r > 0 ? r : -1; }
      if (!c.connected()) return -1;
      if (millis() - t0 >= timeoutMs) return 0;
      delay(1);
    }
  }
  bool writeAll(const uint8_t* p, size_t n) {
    while (n) {
      size_t k = n > 16384 ? 16384 : n;
      int w = c.write(p, k);
      if (w <= 0) return false;
      p += w; n -= (size_t)w;
    }
    return true;
  }
};

static String statusJson() {
  JsonDocument d;
  d["fw"] = FW_VERSION; d["cam"] = camName;
  d["up"] = millis() / 1000; d["rssi"] = WiFi.RSSI(); d["ssid"] = WiFi.SSID();
  d["ip"] = WiFi.localIP().toString();
  d["heap"] = ESP.getFreeHeap(); d["psram"] = ESP.getFreePsram();
  d["temp"] = temperatureRead();
  { Lock g; d["fps"] = fpsNow; d["cap"] = capNow; d["drop"] = dropCount; d["fail"] = failCount; }
  d["links"] = NUM_LINKS;
  if (lastErr.length()) d["err"] = lastErr;
  cfgToJson(d["cfg"].to<JsonObject>());
  String j; serializeJson(d, j);
  for (size_t i = 0; i < j.length(); i++) if ((uint8_t)j[i] < 32 || (uint8_t)j[i] > 126) j.setCharAt(i, '?');  // header-safe
  return j;
}

// Applies a reply from the server: streaming flag, poll interval, and any new commands.
static void handleReply(const char* resp, bool allowCmds) {
  JsonDocument d;
  if (deserializeJson(d, resp)) return;
  streaming = d["watch"] | false;
  pollEvery = constrain((uint32_t)(d["interval"] | 12000), 1500u, 60000u);
  if (!allowCmds) return;
  Lock g;
  for (JsonObject c : d["cmds"].as<JsonArray>()) {
    uint64_t seq = (uint64_t)c["seq"].as<double>();
    bool queued = false;
    for (auto& p : pending) if (p.seq == seq) queued = true;
    if (seq <= lastSeq || queued) continue;
    Cmd cmd; cmd.seq = seq; serializeJson(c, cmd.json);
    pending.push_back(cmd);
  }
}

// Sends one POST on `L` (reconnecting if needed) and reads the reply into L.resp.
// Returns the HTTP status, or <0 on a transport error. A reused socket that the server closed
// is retried once on a fresh connection.
static int postRaw(Link& L, const char* path, const uint8_t* body, size_t len, const char* ctype, int w, int h,
                   bool withStatus, uint32_t timeoutMs, char* out, size_t outCap, size_t* outLen) {
  String st;
  if (withStatus) st = statusJson();
  uint64_t ack;
  { Lock g; ack = lastSeq; }
  int n = snprintf(L.head, sizeof L.head,
                   "POST %s HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer %s\r\nContent-Type: %s\r\n"
                   "Content-Length: %u\r\nConnection: keep-alive\r\nX-Ack: %llu\r\n",
                   path, SERVER_HOST, DEVICE_TOKEN, ctype, (unsigned)len, (unsigned long long)ack);
  if (w > 0 && n < (int)sizeof L.head) n += snprintf(L.head + n, sizeof L.head - n, "X-W: %d\r\nX-H: %d\r\n", w, h);
  if (withStatus && n < (int)sizeof L.head) n += snprintf(L.head + n, sizeof L.head - n, "X-Status: %s\r\n", st.c_str());
  if (n < (int)sizeof L.head - 2) n += snprintf(L.head + n, sizeof L.head - n, "\r\n");
  if (n >= (int)sizeof L.head) return -5;  // headers did not fit

  for (int attempt = 0; attempt < 2; attempt++) {
    bool fresh = false;
    if (!L.tls.connected()) {
      L.tls.stop();
      fresh = true;
      if (!L.tls.connect(SERVER_HOST, 443, 10000)) return -2;
    }
    TlsIO io{L.tls};
    bool sent = io.writeAll((const uint8_t*)L.head, (size_t)n) && (len == 0 || io.writeAll(body, len));
    if (sent) {
      int status = 0; bool keep = true;
      if (rawhttp::readResponse(io, timeoutMs, out, outCap, outLen, &status, &keep)) {
        if (!keep) L.tls.stop();
        if (status == 200) lastServerOk = millis();
        return status;
      }
    }
    L.tls.stop();
    if (fresh) return -3;  // a brand-new connection failed: a real error, not a stale socket
  }
  return -3;
}

static void doPoll(Link& L) {
  size_t rl = 0;
  int code = postRaw(L, "/api/device/poll", nullptr, 0, "application/json", 0, 0, true, 10000, L.resp, sizeof L.resp, &rl);
  lastStatusAt = millis();
  nextPoll = millis() + pollEvery;
  if (code == 200) handleReply(L.resp, true);
  else Serial.printf("poll failed: %d\n", code);
}

static void doFrame(Link& L, int si, bool mayReportStatus) {
  Slot& sl = slots[si];
  bool withStatus = mayReportStatus && millis() - lastStatusAt > 4000;
  if (withStatus) lastStatusAt = millis();
  size_t rl = 0;
  int code = postRaw(L, "/api/device/frame", sl.buf, sl.len, "image/jpeg", sl.w, sl.h, withStatus, 6000, L.resp, sizeof L.resp, &rl);
  if (code == 200) {
    handleReply(L.resp, true);
    Lock g; sentCount++;
  } else {
    { Lock g; failCount++; }
    if (failCount % 20 == 1) Serial.printf("frame post failed: %d (failures %u)\n", code, (unsigned)failCount);
    vTaskDelay(pdMS_TO_TICKS(50));
  }
}

// ---- slot pool: camera (main loop) produces, senders consume the newest frame
static bool enterSend() {  // a sender may use its link only when no photo is running
  Lock g;
  if (photoBusy) return false;
  inFlight++;
  return true;
}
static void leaveSend() { Lock g; inFlight--; }

static int takeFrame() {
  Lock g;
  if (queuedSlot < 0) return -1;
  int i = queuedSlot;
  queuedSlot = -1;
  return i;
}
static void freeSlot(int i) { Lock g; slots[i].used = false; }

static void senderTask(void* arg) {
  int idx = (int)(intptr_t)arg;
  Link& L = links[idx];
  for (;;) {
    if (!wifiUp()) {
      if (L.tls.connected()) L.tls.stop();
      vTaskDelay(pdMS_TO_TICKS(200));
      continue;
    }
    // link 0 also sends the heartbeat while nobody is watching
    if (idx == 0 && !streaming && millis() >= nextPoll) {
      if (!enterSend()) { vTaskDelay(pdMS_TO_TICKS(20)); continue; }
      doPoll(L);
      leaveSend();
      continue;
    }
    if (!streaming) { vTaskDelay(pdMS_TO_TICKS(20)); continue; }
    if (!enterSend()) { vTaskDelay(pdMS_TO_TICKS(5)); continue; }
    int si = takeFrame();
    if (si < 0) { leaveSend(); vTaskDelay(1); continue; }
    doFrame(L, si, idx == 0);
    freeSlot(si);
    leaveSend();
  }
}

// ---- camera side
static void captureOne() {
  static uint32_t lastCapAt = 0;
  if (cfg.iv > 0 && millis() - lastCapAt < (uint32_t)cfg.iv) { delay(1); return; }  // optional frame-rate cap
  lastCapAt = millis();
  camera_fb_t* fb = esp_camera_fb_get();
  if (!fb) { delay(2); return; }
  { Lock g; capCount++; }
  if (!validJpeg(fb) || fb->len > SLOT_CAP) {
    if (fb->len > SLOT_CAP) lastErr = "frame larger than a slot: lower the resolution or raise the JPEG quality value";
    esp_camera_fb_return(fb);
    return;
  }
  int si = -1;
  {
    Lock g;
    for (int i = 0; i < NUM_SLOTS; i++) if (!slots[i].used) { si = i; break; }
    if (si < 0) {  // all slots busy: reuse the waiting one (it is older than this frame)
      si = queuedSlot;
      queuedSlot = -1;
      if (si >= 0) dropCount++;
    }
    if (si < 0) { dropCount++; esp_camera_fb_return(fb); return; }
    slots[si].used = true;
  }
  memcpy(slots[si].buf, fb->buf, fb->len);
  slots[si].len = fb->len; slots[si].w = fb->width; slots[si].h = fb->height;
  esp_camera_fb_return(fb);
  Lock g;
  if (queuedSlot >= 0) { slots[queuedSlot].used = false; dropCount++; }  // replaced by this newer frame
  queuedSlot = si;
}

static void statsTick() {
  uint32_t t = millis();
  if (t - statsAt < 1000) return;
  uint32_t dt = t - statsAt;
  uint32_t sent, cap;
  { Lock g; sent = sentCount; cap = capCount; }
  fpsNow = (sent - statsSent) * 1000.0f / dt;
  capNow = (cap - statsCap) * 1000.0f / dt;
  statsSent = sent; statsCap = cap; statsAt = t;
  if (++statsTicks % 10 == 0 && (fpsNow > 0 || capNow > 0))
    Serial.printf("live: sent %.1f fps, camera %.1f fps, heap %u\n", fpsNow, capNow, (unsigned)ESP.getFreeHeap());
}

// ================================================================== commands
static bool takePhoto(const char* resName, int q) {
  const SizeDef* sz = findSize(resName);
  sensor_t* s = esp_camera_sensor_get();
  if (!sz || !s || !camOk) return false;
  if (!psram && sz->w > 640) sz = findSize("VGA");
  Serial.printf("photo: %s q=%d\n", sz->name, q);

  s->set_framesize(s, sz->fs);
  s->set_quality(s, q);
  delay(300);
  for (int i = 0; i < 4; i++) { discardFrames(1); delay(120); }  // let auto exposure / white balance settle

  camera_fb_t* fb = nullptr;
  int curQ = q;
  for (int tries = 0; tries < 3; tries++) {
    fb = esp_camera_fb_get();
    if (validJpeg(fb)) break;
    if (fb) { Serial.println("photo: truncated frame, retrying with lower quality"); esp_camera_fb_return(fb); fb = nullptr; }
    curQ += 4; s->set_quality(s, curQ);
    discardFrames(2);
  }

  bool ok = false;
  if (fb) {
    Serial.printf("photo: %dx%d, %u bytes\n", fb->width, fb->height, (unsigned)fb->len);
    for (int attempt = 0; attempt < 3 && !ok; attempt++) {
      size_t rl = 0;
      int code = postRaw(links[0], "/api/device/photo", fb->buf, fb->len, "image/jpeg", fb->width, fb->height, true, 60000,
                         links[0].resp, sizeof links[0].resp, &rl);
      if (code == 200) { ok = true; handleReply(links[0].resp, false); }
      else { Serial.printf("photo upload failed: %d\n", code); delay(800); }
    }
    esp_camera_fb_return(fb);
  }
  applyLive(s);       // back to the live-stream size and quality
  delay(200);
  discardFrames(2);
  return ok;
}

static void runCommand(const Cmd& c) {
  JsonDocument d;
  if (deserializeJson(d, c.json)) return;
  String type = d["type"] | "";
  Serial.printf("command: %s\n", type.c_str());

  if (type == "reboot") {
    prefs.putULong64("seq", lastSeq);
    delay(300);
    ESP.restart();
  } else if (type == "photo") {
    // Stop the live pipeline: senders finish their current upload and stay off the link until we are done.
    { Lock g; photoBusy = true; }
    uint32_t t0 = millis();
    for (;;) {
      int busy; { Lock g; busy = inFlight; }
      if (busy == 0 || millis() - t0 > 10000) break;
      delay(5);
    }
    if (!takePhoto(d["res"] | "QSXGA", d["q"] | 10)) lastErr = "photo failed";
    else if (lastErr == "photo failed") lastErr = "";
    {
      Lock g;
      if (queuedSlot >= 0) { slots[queuedSlot].used = false; queuedSlot = -1; }  // drop the stale live frame
      photoBusy = false;
    }
  } else if (type == "config") {
    sensor_t* s = esp_camera_sensor_get();
    if (!s) return;
    for (JsonPair kv : d["set"].as<JsonObject>()) {
      String k = kv.key().c_str();
      if (k == "framesize") {
        cfg.res = kv.value().as<String>();
        applyLive(s);
      } else if (k == "live_interval") {
        cfg.iv = kv.value().as<int>();
      } else {
        long v = kv.value().as<long>();
        applyOne(s, k, v);
        if (k == "quality") cfg.q = v;
        else if (k == "brightness") cfg.brightness = v;
        else if (k == "contrast") cfg.contrast = v;
        else if (k == "saturation") cfg.saturation = v;
        else if (k == "sharpness") cfg.sharpness = v;
        else if (k == "hmirror") cfg.hmirror = v;
        else if (k == "vflip") cfg.vflip = v;
        else if (k == "awb") cfg.awb = v;
        else if (k == "wb_mode") cfg.wb_mode = v;
        else if (k == "aec") cfg.aec = v;
        else if (k == "aec_value") cfg.aecv = v;
        else if (k == "agc") cfg.agc = v;
        else if (k == "agc_gain") cfg.agc_gain = v;
        else if (k == "ae_level") cfg.ae_level = v;
      }
    }
    cfgDirty = true; cfgDirtyAt = millis();
  }
}

static void runPending() {
  for (;;) {
    Cmd c; bool have = false;
    {
      Lock g;
      while (!pending.empty() && !have) {
        c = pending.front();
        pending.erase(pending.begin());
        if (c.seq > lastSeq) { lastSeq = c.seq; have = true; }  // remember BEFORE running: a command that
      }                                                          // reboots the board must never run twice
    }
    if (!have) return;
    prefs.putULong64("seq", c.seq);
    runCommand(c);
    nextPoll = 0;  // report the result (ack) right away
  }
}

// ================================================================== main
void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.printf("\nESP-CAM %s\n", FW_VERSION);
  setCpuFrequencyMhz(240);

  mx = xSemaphoreCreateMutex();
  prefs.begin("cam", false);
  loadCfg();
  psram = psramFound();

  // Slot pool for JPEG frames: PSRAM when present, otherwise internal RAM.
  for (auto& s : slots) {
    s.buf = (uint8_t*)(psram ? ps_malloc(SLOT_CAP) : malloc(SLOT_CAP));
    if (!s.buf) Serial.println("out of memory for frame slots");
  }

  camOk = cameraInit();
  if (camOk) applyAll();

  for (auto& L : links) L.tls.setCACert(CA_ROOTS_PEM);  // verify the server certificate against the roots list
  for (int i = 0; i < NUM_LINKS; i++) {
    char name[12]; snprintf(name, sizeof name, "snd%d", i);
    xTaskCreatePinnedToCore(senderTask, name, 12288, (void*)(intptr_t)i, 3, nullptr, 0);  // network on core 0
  }
  statsAt = millis();
  lastServerOk = millis();
}

void loop() {
  wifiEnsure();
  if (!wifiUp()) return;

  if (!camOk && millis() - lastCamRetry > 30000) {  // sensor not found? retry now and then
    lastCamRetry = millis();
    esp_camera_deinit();
    camOk = cameraInit();
    if (camOk) applyAll();
  }

  runPending();
  saveCfgIfDue();
  statsTick();

  if (streaming && camOk && !photoBusy) captureOne();
  else delay(2);

  // Safety net: cannot reach the server for 3 minutes -> reboot and start clean.
  if (millis() - lastServerOk > 180000UL) {
    Serial.println("server unreachable for 3 min, restarting");
    ESP.restart();
  }
}
