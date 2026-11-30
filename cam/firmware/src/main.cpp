// ESP32-S3 + OV5640 -> Vercel dashboard.
//
// Idle: the board "checks in" every few seconds (heartbeat + pending commands).
// While somebody has the dashboard open the server says watch=true and the board pushes JPEG frames
// as fast as the link allows. A "photo" command switches the sensor to full resolution, lets the
// auto-exposure settle, uploads one high-quality JPEG and switches back.
//
// Everything goes OUT over HTTPS (nothing listens on the board), so it works behind any hotspot/NAT.

#include <Arduino.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <WebServer.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <vector>

#include "esp_camera.h"
#include "pins.h"
#include "secrets.h"

#define FW_VERSION "1.0.0"
#define PORTAL_SSID "ESPCAM-SETUP"
#define PORTAL_PASS "espcam-setup"

// Root CA list embedded from certs/x509_crt_bundle.bin (see platformio.ini).
extern const uint8_t ca_bundle_start[] asm("_binary_certs_x509_crt_bundle_bin_start");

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
  int iv = 120;        // min ms between live frames
  int brightness = 0, contrast = 0, saturation = 0, sharpness = 0;
  int hmirror = 0, vflip = 0, awb = 1, wb_mode = 0, aec = 1, aecv = 300, agc = 1, agc_gain = 0, ae_level = 0;
} cfg;

static Preferences prefs;
static uint64_t lastSeq = 0;     // last command executed (acked to the server on every request)
static bool cfgDirty = false;
static uint32_t cfgDirtyAt = 0;

static bool psram = false;
static bool camOk = false;
static const char* camName = "?";
static String lastErr = "";
static uint32_t lastCamRetry = 0;

// ------------------------------------------------------------------ server state
static WiFiClientSecure tls;
static HTTPClient http;
static bool streaming = false;
static uint32_t pollEvery = 12000;
static uint32_t nextPoll = 0, lastFrameAt = 0, lastStatusAt = 0, lastServerOk = 0;
static uint32_t frameCount = 0, fpsWindowStart = 0, fpsWindowFrames = 0;
static float fpsNow = 0;
static int failStreak = 0;
struct Cmd { uint64_t seq; String json; };
static std::vector<Cmd> pending;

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
  cfg.brightness = d["brightness"] | 0; cfg.contrast = d["contrast"] | 0;
  cfg.saturation = d["saturation"] | 0; cfg.sharpness = d["sharpness"] | 0;
  cfg.hmirror = d["hmirror"] | 0; cfg.vflip = d["vflip"] | 0;
  cfg.awb = d["awb"] | 1; cfg.wb_mode = d["wb_mode"] | 0;
  cfg.aec = d["aec"] | 1; cfg.aecv = d["aecv"] | 300;
  cfg.agc = d["agc"] | 1; cfg.agc_gain = d["agc_gain"] | 0; cfg.ae_level = d["ae_level"] | 0;
}

static void cfgToJson(JsonObject c) {
  c["res"] = cfg.res; c["q"] = cfg.q; c["iv"] = cfg.iv;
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
  WiFi.setSleep(false);  // lowest latency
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

static void wifiEnsure() {
  if (WiFi.status() == WL_CONNECTED) return;
  streaming = false;
  tls.stop();
  static int attempts = 0;
  if (wifiConnect()) { attempts = 0; return; }
  if (++attempts >= 3) { attempts = 0; portal(); }
  else delay(4000);
}

// ================================================================== server link
static String statusJson() {
  JsonDocument d;
  d["fw"] = FW_VERSION; d["cam"] = camName;
  d["up"] = millis() / 1000; d["rssi"] = WiFi.RSSI(); d["ssid"] = WiFi.SSID();
  d["ip"] = WiFi.localIP().toString();
  d["heap"] = ESP.getFreeHeap(); d["psram"] = ESP.getFreePsram();
  d["temp"] = temperatureRead(); d["fps"] = fpsNow;
  if (lastErr.length()) d["err"] = lastErr;
  cfgToJson(d["cfg"].to<JsonObject>());
  String j; serializeJson(d, j);
  for (size_t i = 0; i < j.length(); i++) if ((uint8_t)j[i] < 32 || (uint8_t)j[i] > 126) j.setCharAt(i, '?');  // header-safe
  return j;
}

static void handleReply(const String& resp, bool allowCmds) {
  JsonDocument d;
  if (deserializeJson(d, resp)) return;
  streaming = d["watch"] | false;
  pollEvery = constrain((uint32_t)(d["interval"] | 12000), 1500u, 60000u);
  if (!allowCmds) return;
  for (JsonObject c : d["cmds"].as<JsonArray>()) {
    uint64_t seq = (uint64_t)c["seq"].as<double>();
    bool queued = false;
    for (auto& p : pending) if (p.seq == seq) queued = true;
    if (seq <= lastSeq || queued) continue;
    Cmd cmd; cmd.seq = seq; serializeJson(c, cmd.json);
    pending.push_back(cmd);
  }
}

// POST to the server. Returns HTTP status (or <0 on transport error); body goes to `resp`.
static int serverPost(const char* path, const uint8_t* body, size_t len, const char* ctype, int w, int h, String& resp,
                      bool withStatus, uint32_t timeoutMs = 15000) {
  if (!http.begin(tls, SERVER_HOST, 443, path, true)) return -100;
  http.setReuse(true);
  http.setTimeout(timeoutMs);
  http.setConnectTimeout(10000);
  http.addHeader("Authorization", "Bearer " DEVICE_TOKEN);
  http.addHeader("Content-Type", ctype);
  char ack[24]; snprintf(ack, sizeof ack, "%llu", (unsigned long long)lastSeq);
  http.addHeader("X-Ack", ack);
  if (w) { http.addHeader("X-W", String(w)); http.addHeader("X-H", String(h)); }
  if (withStatus) http.addHeader("X-Status", statusJson());
  int code = http.POST((uint8_t*)(body ? body : (const uint8_t*)""), len);
  resp = code > 0 ? http.getString() : "";
  http.end();
  if (code == 200) { lastServerOk = millis(); failStreak = 0; }
  else { failStreak++; if (code <= 0) tls.stop(); }
  return code;
}

static void poll() {
  String resp;
  int code = serverPost("/api/device/poll", nullptr, 0, "application/json", 0, 0, resp, true);
  lastStatusAt = millis();
  if (code == 200) handleReply(resp, true);
  else Serial.printf("poll failed: %d\n", code);
  nextPoll = millis() + pollEvery;
}

static void sendFrame() {
  if (!camOk) return;
  camera_fb_t* fb = esp_camera_fb_get();
  if (!fb) { Serial.println("fb_get failed"); return; }
  if (!validJpeg(fb)) { esp_camera_fb_return(fb); return; }
  bool withStatus = millis() - lastStatusAt > 4000;
  String resp;
  int code = serverPost("/api/device/frame", fb->buf, fb->len, "image/jpeg", fb->width, fb->height, resp, withStatus);
  esp_camera_fb_return(fb);
  if (withStatus) lastStatusAt = millis();
  lastFrameAt = millis();
  if (code == 200) {
    handleReply(resp, true);
    frameCount++; fpsWindowFrames++;
    if (millis() - fpsWindowStart >= 4000) {
      fpsNow = fpsWindowFrames * 1000.0f / (millis() - fpsWindowStart);
      fpsWindowStart = millis(); fpsWindowFrames = 0;
    }
  } else {
    Serial.printf("frame post failed: %d\n", code);
    delay(300);
  }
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
      String resp;
      int code = serverPost("/api/device/photo", fb->buf, fb->len, "image/jpeg", fb->width, fb->height, resp, true, 45000);
      if (code == 200) { ok = true; handleReply(resp, false); }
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
    if (!takePhoto(d["res"] | "QSXGA", d["q"] | 10)) lastErr = "photo failed";
    else if (lastErr == "photo failed") lastErr = "";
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
  while (!pending.empty()) {
    Cmd c = pending.front();
    pending.erase(pending.begin());
    if (c.seq <= lastSeq) continue;
    lastSeq = c.seq;                       // remember BEFORE running: a command that crashes or
    prefs.putULong64("seq", lastSeq);      // reboots the board must never run twice
    runCommand(c);
    nextPoll = 0;                          // report the result (ack) right away
  }
}

// ================================================================== main
void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.printf("\nESP-CAM %s\n", FW_VERSION);

  prefs.begin("cam", false);
  loadCfg();
  psram = psramFound();

  camOk = cameraInit();
  if (camOk) applyAll();

  tls.setCACertBundle(ca_bundle_start);  // verify the server certificate
  fpsWindowStart = millis();
  lastServerOk = millis();
}

void loop() {
  wifiEnsure();
  if (WiFi.status() != WL_CONNECTED) return;

  if (!camOk && millis() - lastCamRetry > 30000) {  // sensor not found? retry now and then
    lastCamRetry = millis();
    esp_camera_deinit();
    camOk = cameraInit();
    if (camOk) applyAll();
  }

  runPending();
  saveCfgIfDue();

  uint32_t now = millis();
  if (streaming && camOk) {
    if (now - lastFrameAt >= (uint32_t)cfg.iv) sendFrame();
    else delay(2);
  } else if (now >= nextPoll) {
    poll();
  } else {
    delay(20);
  }

  // Safety nets: cannot reach the server for 3 minutes -> reboot and start clean.
  if (millis() - lastServerOk > 180000UL) {
    Serial.println("server unreachable for 3 min, restarting");
    ESP.restart();
  }
}
