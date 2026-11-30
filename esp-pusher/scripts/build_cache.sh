#!/usr/bin/env bash
# Build the Kaggle toolchain cache dataset (<KAGGLE_USERNAME>/esp-pusher-cache) that makes builds fast.
# Run on any Linux x86_64 shell with Python 3.13 (Kaggle's version), ~8 GB free disk:
#   export KAGGLE_USERNAME=... KAGGLE_API_TOKEN=KGAT_...     (or KAGGLE_KEY for a legacy key)
#   bash scripts/build_cache.sh
# Re-run it after changing PLATFORMIO_VERSION or the platform pin in DEFAULT_INI (src/kernel_template.py).
#
# The cache holds: PlatformIO wheels, the PlatformIO core dir (platform + toolchain + Arduino framework) and
# the default project's .pio build folder. It is built at the exact paths the kernel uses (/tmp/pio-core,
# /tmp/esp-pusher-project), so SCons reuses the precompiled Arduino core and only your sources compile.
set -euo pipefail
cd "$(dirname "$0")/.."
PIO_VERSION=$(grep -m1 '^PLATFORMIO_VERSION' wrangler.toml | cut -d'"' -f2)
: "${KAGGLE_USERNAME:?set KAGGLE_USERNAME}"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
[[ -e /tmp/pio-core || -e /tmp/esp-pusher-project ]] && { echo "/tmp/pio-core or /tmp/esp-pusher-project exists; remove them first"; exit 1; }

python3 -m venv "$WORK/venv"
"$WORK/venv/bin/pip" install -q "platformio==$PIO_VERSION" kaggle six
mkdir -p "$WORK/cache/wheels" /tmp/esp-pusher-project/src
"$WORK/venv/bin/pip" download -q "platformio==$PIO_VERSION" -d "$WORK/cache/wheels" --python-version 3.13 \
  --only-binary=:all: --platform manylinux2014_x86_64 --platform manylinux_2_17_x86_64 --platform any

# Default project = what the kernel writes when no platformio.ini is given.
python3 - <<'EOF'
import re
src = open("src/kernel_template.py").read()
ini = re.search(r'DEFAULT_INI = """(.*?)"""', src, re.S).group(1).format(board="esp32-s3-devkitc-1")
open("/tmp/esp-pusher-project/platformio.ini", "w").write(ini)
EOF
cp examples/blink/src/main.cpp /tmp/esp-pusher-project/src/
(cd /tmp/esp-pusher-project && PLATFORMIO_CORE_DIR=/tmp/pio-core "$WORK/venv/bin/pio" run -e esp32s3)

# Copy the core dir. Packages never used to build Arduino sketches (RISC-V ULP toolchain, debuggers) are kept as
# metadata-only stubs so PlatformIO treats them as installed without the 2.6 GB of binaries.
C="$WORK/cache"
mkdir -p "$C/pio-core/packages"
cp -a /tmp/pio-core/platforms /tmp/pio-core/*.json "$C/pio-core/" 2>/dev/null || true
for p in /tmp/pio-core/packages/*; do
  n=$(basename "$p")
  case $n in
    toolchain-riscv32-esp|tool-riscv32-esp-elf-gdb|tool-xtensa-esp-elf-gdb)
      mkdir -p "$C/pio-core/packages/$n"; cp -a "$p/package.json" "$p/.piopm" "$C/pio-core/packages/$n/" 2>/dev/null || true ;;
    *) cp -a "$p" "$C/pio-core/packages/" ;;
  esac
done
# The S3 needs only the esp32s3 multilib of the Xtensa toolchain, and Arduino links newlib, not picolibc.
T="$C/pio-core/packages/toolchain-xtensa-esp-elf"
rm -rf "$T/xtensa-esp-elf/lib/esp32" "$T/xtensa-esp-elf/lib/esp32s2" "$T"/lib/gcc/xtensa-esp-elf/*/esp32 \
       "$T"/lib/gcc/xtensa-esp-elf/*/esp32s2 "$T/picolibc"
# Rebuild the default project against the pruned core (same paths) so the cached objects match it and the link
# step is proven to work without the removed files.
rm -rf /tmp/pio-core /tmp/esp-pusher-project/.pio
cp -a "$C/pio-core" /tmp/pio-core
(cd /tmp/esp-pusher-project && PLATFORMIO_CORE_DIR=/tmp/pio-core "$WORK/venv/bin/pio" run -e esp32s3)
cp -a /tmp/esp-pusher-project/.pio "$C/project-pio"

mkdir -p "$WORK/dataset"
(cd "$C" && tar -cf - wheels pio-core project-pio | gzip -1 > "$WORK/dataset/pio-cache.blob")  # .blob: stops Kaggle unpacking it
ls -la "$WORK/dataset"
cat > "$WORK/dataset/dataset-metadata.json" <<EOF
{"title": "esp-pusher-cache", "id": "$KAGGLE_USERNAME/esp-pusher-cache", "licenses": [{"name": "CC0-1.0"}]}
EOF
export KAGGLE_API_TOKEN="${KAGGLE_API_TOKEN:-${KAGGLE_KEY:-}}"
if "$WORK/venv/bin/kaggle" datasets status "$KAGGLE_USERNAME/esp-pusher-cache" >/dev/null 2>&1; then
  "$WORK/venv/bin/kaggle" datasets version -p "$WORK/dataset" -m "rebuild for platformio $PIO_VERSION" --delete-old-versions
else
  "$WORK/venv/bin/kaggle" datasets create -p "$WORK/dataset"   # private by default
fi
rm -rf /tmp/pio-core /tmp/esp-pusher-project
echo "Done. Kaggle takes a few minutes to process the dataset before kernels can mount it."
