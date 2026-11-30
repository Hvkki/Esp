# esp-pusher builder kernel (generated per build by the Worker).
# Installs PlatformIO, writes the project, runs `pio run`, uploads the binaries + log
# back to the Worker with a one-time upload token that only works for this build.
import base64, configparser, glob, hashlib, json, os, re, subprocess, sys, threading, time, traceback
import urllib.request, urllib.error

WORKER_URL = "__WORKER_URL__"
BUILD_ID = "__BUILD_ID__"
UPLOAD_TOKEN = "__UPLOAD_TOKEN__"
PIO_VERSION = "__PIO_VERSION__"
PAYLOAD = json.loads(base64.b64decode("__PAYLOAD_B64__").decode("utf-8"))

PROJECT = "/tmp/esp-pusher-project"
# Fixed PlatformIO core dir: the cache dataset was built with exactly these paths, so SCons can
# reuse the precompiled Arduino core objects.
CORE_DIR = "/tmp/pio-core"
os.environ["PLATFORMIO_CORE_DIR"] = CORE_DIR
CACHE_WORK = "/tmp/esp-pusher-cache"
OUT_DIR = "/kaggle/working" if os.path.isdir("/kaggle/working") else "/tmp/esp-pusher-out"
LOG_PATH = os.path.join(OUT_DIR, "build.log")
os.makedirs(OUT_DIR, exist_ok=True)
log_lines = []
CALLBACK_OK = True
log_lock = threading.Lock()

DEFAULT_INI = """[env:esp32s3]
platform = espressif32 @ 8.0.0
board = {board}
framework = arduino
monitor_speed = 115200
build_flags =
  -DARDUINO_USB_MODE=1
  -DARDUINO_USB_CDC_ON_BOOT=1
"""

# Bootloader flash offset per chip family.
BOOTLOADER_OFFSET = {"esp32": 0x1000, "esp32s2": 0x1000, "esp32p4": 0x2000, "esp32c5": 0x2000}


def log(msg):
    line = msg.rstrip("\n")
    with log_lock:
        log_lines.append(line)
    print(line, flush=True)


def tail(n=20):
    with log_lock:
        return "\n".join(log_lines[-n:])


def api(method, path, body=None, data=None, content_type="application/json", tries=4):
    url = WORKER_URL.rstrip("/") + path
    if body is not None:
        data = json.dumps(body).encode()
    last = None
    for i in range(tries):
        req = urllib.request.Request(url, data=data, method=method, headers={
            "Authorization": "Bearer " + UPLOAD_TOKEN,
            "Content-Type": content_type,
            "User-Agent": "esp-pusher-kernel/0.1",
        })
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read().decode() or "{}")
        except urllib.error.HTTPError as e:
            msg = e.read().decode(errors="replace")[:300]
            last = "HTTP %s %s" % (e.code, msg)
            if e.code in (400, 401, 403, 404, 409, 413):
                break  # not retryable
        except Exception as e:  # DNS failure = internet disabled on this kernel
            last = repr(e)
        time.sleep(2 * (i + 1))
    raise RuntimeError("Worker call %s %s failed: %s" % (method, path, last))


def phase(name, include_tail=False):
    if not CALLBACK_OK:
        return
    body = {"phase": name}
    if include_tail:
        body["tail"] = tail(25)
    try:
        api("POST", "/api/kernel/%s/phase" % BUILD_ID, body, tries=2)
    except Exception as e:
        print("phase update failed:", e, flush=True)


def run(cmd, cwd=None, env=None):
    log("$ " + " ".join(cmd))
    p = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
    for line in p.stdout:
        log(line)
    return p.wait()


def heartbeat(stop, name):
    while not stop.wait(30):
        phase(name, include_tail=True)


def safe_path(rel):
    rel = rel.replace("\\", "/").lstrip("/")
    full = os.path.normpath(os.path.join(PROJECT, rel))
    if not full.startswith(PROJECT + os.sep):
        raise ValueError("bad path: " + rel)
    return full


def choose_env(ini_path):
    cp = configparser.ConfigParser(strict=False, interpolation=None)
    cp.read(ini_path)
    envs = [s[4:] for s in cp.sections() if s.startswith("env:")]
    default = None
    if cp.has_option("platformio", "default_envs"):
        default = re.split(r"[,\s]+", cp.get("platformio", "default_envs").strip())[0] or None
    env = default or (envs[0] if envs else None)
    board = cp.get("env:" + env, "board", fallback=None) if env and cp.has_section("env:" + env) else None
    if board is None and cp.has_option("env", "board"):
        board = cp.get("env", "board")
    return env, board


def find_mcu(board):
    home = CORE_DIR
    for f in glob.glob(os.path.join(home, "platforms", "*", "boards", "%s.json" % board)):
        try:
            return json.load(open(f))["build"]["mcu"].lower()
        except Exception:
            pass
    return "esp32s3"


def upload_file(path, name):
    data = open(path, "rb").read()
    out = os.path.join(OUT_DIR, name)
    if os.path.abspath(path) != os.path.abspath(out):
        with open(out, "wb") as f:
            f.write(data)  # kernel output copy: the Worker's fallback if the upload fails
    if CALLBACK_OK:
        log("uploading %s (%d bytes)" % (name, len(data)))
        api("PUT", "/api/kernel/%s/file/%s" % (BUILD_ID, name), data=data, content_type="application/octet-stream")
    return {"name": name, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def save_log():
    with open(LOG_PATH, "w") as f:
        f.write("\n".join(log_lines) + "\n")


def complete(result):
    result["build_id"] = BUILD_ID
    with open(os.path.join(OUT_DIR, "manifest.json"), "w") as f:
        json.dump(result, f, indent=1)
    save_log()
    try:
        upload_file(LOG_PATH, "build.log")
    except Exception as e:
        print("log upload failed:", e, flush=True)
    if not CALLBACK_OK:
        log("result saved to kernel outputs (manifest.json); the Worker will collect it")
        save_log()
        return
    api("POST", "/api/kernel/%s/complete" % BUILD_ID, result)
    log("reported result to worker: ok=%s" % result.get("ok"))


def find_cache():
    """The esp-pusher-cache dataset, mounted under /kaggle/input (as an archive or already extracted)."""
    # Stored as .blob so Kaggle doesn't unpack it server-side (thousands of small files on the network mount
    # are slow to copy); one big file extracts locally in ~15 s.
    for pat in ("/kaggle/input/**/pio-cache.blob", "/kaggle/input/**/pio-cache.tar.gz", "/kaggle/input/**/pio-cache.tar"):
        hits = glob.glob(pat, recursive=True)
        if hits:
            return hits[0], "archive"
    hits = [d for d in glob.glob("/kaggle/input/**/pio-core", recursive=True) if os.path.isdir(d)]
    if hits:
        return os.path.dirname(hits[0]), "dir"
    return None, None


def restore_cache():
    t = time.time()
    path, kind = find_cache()
    if not path:
        log("no toolchain cache dataset attached: cold build (downloads the toolchain, ~3-4 min)")
        return None
    if kind == "archive":
        os.makedirs(CACHE_WORK, exist_ok=True)
        rc = run(["tar", "-xf" if path.endswith(".tar") else "-xzf", path, "-C", CACHE_WORK])
        if rc != 0:
            log("cache extract failed, continuing cold")
            return None
        root = CACHE_WORK
    else:
        root = path
    if os.path.isdir(os.path.join(root, "pio-core")) and not os.path.exists(CORE_DIR):
        if kind == "archive":
            os.rename(os.path.join(root, "pio-core"), CORE_DIR)
        else:
            # Unpacked dataset on the read-only network mount: copy the small bits, symlink the big packages.
            src = os.path.join(root, "pio-core")
            os.makedirs(os.path.join(CORE_DIR, "packages"))
            for name in os.listdir(src):
                if name != "packages":
                    run(["cp", "-a", os.path.join(src, name), CORE_DIR])
            for name in os.listdir(os.path.join(src, "packages")):
                os.symlink(os.path.join(src, "packages", name), os.path.join(CORE_DIR, "packages", name))
    log("toolchain cache restored in %.0f s" % (time.time() - t))
    return root


def main():
    t0 = time.time()
    log("esp-pusher build %s, python %s" % (BUILD_ID, sys.version.split()[0]))
    # 1. Check we can reach the Worker. DNS failure = Kaggle internet is off (unverified account).
    global CALLBACK_OK
    try:
        api("POST", "/api/kernel/%s/phase" % BUILD_ID, {"phase": "kernel started, installing PlatformIO"}, tries=2)
    except Exception as e:
        err = str(e)
        log("CANNOT REACH THE WORKER: %s" % err)
        if re.search(r"Name or service not known|Temporary failure in name resolution|getaddrinfo|Network is unreachable|No address associated", err):
            log("Internet is OFF for this kernel. Kaggle allows internet only for phone-verified accounts:")
            log("verify your phone number at https://www.kaggle.com/settings and build again.")
            save_log()
            sys.exit(2)
        log("Internet works but the Worker is unreachable: building anyway. Results are saved as kernel")
        log("outputs (manifest.json + binaries) and the Worker will fetch them from Kaggle when the kernel ends.")
        CALLBACK_OK = False

    # 2. Write project files.
    os.makedirs(PROJECT, exist_ok=True)
    files = PAYLOAD.get("files") or {}
    for rel, content in files.items():
        p = safe_path(rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w") as f:
            f.write(content)
    ini = PAYLOAD.get("platformio_ini")
    ini_path = os.path.join(PROJECT, "platformio.ini")
    if ini:
        with open(ini_path, "w") as f:
            f.write(ini)
    elif not os.path.exists(ini_path):
        with open(ini_path, "w") as f:
            f.write(DEFAULT_INI.format(board=PAYLOAD.get("board") or "esp32-s3-devkitc-1"))
        log("no platformio.ini given: using the default ESP32-S3 Arduino config")
    log("project files: %s" % ", ".join(sorted(files.keys()) + ["platformio.ini"]))

    # 3. Restore the toolchain cache, then install PlatformIO (offline from cached wheels when possible).
    phase("restoring toolchain cache")
    stop_r = threading.Event()
    threading.Thread(target=heartbeat, args=(stop_r, "restoring toolchain cache"), daemon=True).start()
    cache_root = restore_cache()
    stop_r.set()
    rc = 1
    wheels = os.path.join(cache_root, "wheels") if cache_root else None
    if wheels and os.path.isdir(wheels):
        rc = run([sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", "--no-index",
                  "--find-links", wheels, "platformio==" + PIO_VERSION])
    if rc != 0:
        rc = run([sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", "platformio==" + PIO_VERSION])
    if rc != 0:
        complete({"ok": False, "exit_code": rc, "error_kind": "internal", "error": "pip install platformio failed"})
        return
    pio = [sys.executable, "-m", "platformio"]
    env_name, board = choose_env(ini_path)
    log("environment: %s, board: %s" % (env_name, board))
    # Restore the whole build/ folder, including project.checksum: without it PlatformIO assumes the config
    # changed and wipes the prebuilt objects. If the user's platformio.ini differs from the default, the
    # checksum won't match and PlatformIO correctly does a clean build (toolchain still cached).
    cached_build = os.path.join(cache_root, "project-pio", "build") if cache_root else ""
    if env_name and os.path.isdir(os.path.join(cached_build, env_name)) and not os.path.exists(os.path.join(PROJECT, ".pio")):
        os.makedirs(os.path.join(PROJECT, ".pio"), exist_ok=True)
        run(["cp", "-a", cached_build, os.path.join(PROJECT, ".pio", "build")])
        log("reusing prebuilt framework objects for env %s (only changed files compile)" % env_name)

    # 4. Compile (first run also downloads the toolchain + framework, a few minutes).
    phase("compiling" if cache_root else "compiling (first build downloads the ESP32 toolchain)")
    stop = threading.Event()
    hb = threading.Thread(target=heartbeat, args=(stop, "compiling"), daemon=True)
    hb.start()
    cmd = pio + ["run", "-d", PROJECT] + (["-e", env_name] if env_name else [])
    env = dict(os.environ, PLATFORMIO_NO_ANSI="true", PLATFORMIO_SETTING_ENABLE_TELEMETRY="No")
    rc = run(cmd, env=env)
    stop.set()
    log("pio run exit code %d after %.0f s" % (rc, time.time() - t0))
    if rc != 0:
        complete({"ok": False, "exit_code": rc, "error_kind": "compile", "error": "compile failed (pio run exit %d)" % rc,
                  "env": env_name, "board": board})
        return

    # 5. Collect binaries.
    phase("uploading binaries")
    build_dir = os.path.join(PROJECT, ".pio", "build", env_name or "")
    if not os.path.exists(os.path.join(build_dir, "firmware.bin")):
        hits = glob.glob(os.path.join(PROJECT, ".pio", "build", "*", "firmware.bin"))
        if not hits:
            complete({"ok": False, "exit_code": 0, "error_kind": "compile", "error": "build succeeded but firmware.bin was not produced"})
            return
        build_dir = os.path.dirname(hits[0])
    mcu = find_mcu(board) if board else "esp32s3"
    home = CORE_DIR
    boot_app0 = (glob.glob(os.path.join(home, "packages", "framework-arduinoespressif32*", "tools", "partitions", "boot_app0.bin"))
                 or glob.glob(os.path.join(home, "packages", "*", "tools", "partitions", "boot_app0.bin")))
    plan = [
        ("bootloader.bin", os.path.join(build_dir, "bootloader.bin"), BOOTLOADER_OFFSET.get(mcu, 0x0)),
        ("partitions.bin", os.path.join(build_dir, "partitions.bin"), 0x8000),
        ("boot_app0.bin", boot_app0[0] if boot_app0 else "", 0xE000),
        ("firmware.bin", os.path.join(build_dir, "firmware.bin"), 0x10000),
    ]
    artifacts = []
    for name, path, offset in plan:
        if path and os.path.exists(path):
            a = upload_file(path, name)
            a["offset"] = offset
            artifacts.append(a)
        else:
            log("note: %s not found, it will not be flashed" % name)
    complete({"ok": True, "exit_code": 0, "env": env_name, "board": board, "mcu": mcu, "artifacts": artifacts,
              "seconds": round(time.time() - t0)})


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:
        log("INTERNAL ERROR: " + "".join(traceback.format_exception(type(e), e, e.__traceback__)))
        try:
            complete({"ok": False, "exit_code": -1, "error_kind": "internal", "error": "kernel crashed: %r" % e})
        except Exception as e2:
            log("could not report failure: %r" % e2)
        save_log()
        sys.exit(1)
