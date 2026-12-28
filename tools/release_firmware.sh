#!/usr/bin/env bash
# Build the firmware and publish a merged image + ESP Web Tools manifest into web/firmware/,
# so web/flash.html can flash it from the browser.
#
# Run from an ESP-IDF v5.5+ shell (idf.py on PATH):
#   ./tools/release_firmware.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
python "$ROOT/tools/build_pack.py"          # firmware embeds web/pack.json
cd "$ROOT/firmware"
idf.py set-target esp32s3 >/dev/null 2>&1 || true
idf.py build
idf.py merge-bin -o facet-merged.bin   # bootloader + partitions + app at offset 0
VERSION="$(git -C "$ROOT" describe --tags --always --dirty 2>/dev/null || echo dev)"
mkdir -p "$ROOT/web/firmware"
cp build/facet-merged.bin "$ROOT/web/firmware/facet.bin"
cat > "$ROOT/web/firmware/manifest.json" <<EOF
{
  "name": "Facet",
  "version": "$VERSION",
  "new_install_prompt_erase": true,
  "builds": [
    { "chipFamily": "ESP32-S3", "parts": [ { "path": "facet.bin", "offset": 0 } ] }
  ]
}
EOF
echo "Published web/firmware/facet.bin ($VERSION)"

# The same firmware for the round board (1.75C), built apart from the square one's.
export FACET_BOARD=round
idf.py -B build-round -D SDKCONFIG=build-round/sdkconfig build
idf.py -B build-round -D SDKCONFIG=build-round/sdkconfig merge-bin -o facet-round-merged.bin
unset FACET_BOARD
cp build-round/facet-round-merged.bin "$ROOT/web/firmware/facet-round.bin"
cat > "$ROOT/web/firmware/facet-round-manifest.json" <<EOF
{
  "name": "Facet (round)",
  "version": "$VERSION",
  "new_install_prompt_erase": true,
  "builds": [
    { "chipFamily": "ESP32-S3", "parts": [ { "path": "facet-round.bin", "offset": 0 } ] }
  ]
}
EOF
echo "Published web/firmware/facet-round.bin ($VERSION)"

# The EyeBot cameras (ESP32-CAM): their own image and manifest beside the face's.
cd "$ROOT/firmware-eyebot"
idf.py set-target esp32 >/dev/null 2>&1 || true
idf.py build
idf.py merge-bin -o eyebot-merged.bin
cp build/eyebot-merged.bin "$ROOT/web/firmware/eyebot.bin"
cat > "$ROOT/web/firmware/eyebot-manifest.json" <<EOF
{
  "name": "EyeBot",
  "version": "$VERSION",
  "new_install_prompt_erase": true,
  "builds": [
    { "chipFamily": "ESP32", "parts": [ { "path": "eyebot.bin", "offset": 0 } ] }
  ]
}
EOF
echo "Published web/firmware/eyebot.bin ($VERSION)"

# The EyeBot with a speaker and microphones (Waveshare ESP32-S3-CAM), built apart from the other's.
S3="-B build-s3 -D SDKCONFIG=build-s3/sdkconfig -D IDF_TARGET=esp32s3"
IDF_TARGET=esp32s3 idf.py $S3 build
IDF_TARGET=esp32s3 idf.py $S3 merge-bin -o eyebot-s3-merged.bin
cp build-s3/eyebot-s3-merged.bin "$ROOT/web/firmware/eyebot-s3.bin"
cat > "$ROOT/web/firmware/eyebot-s3-manifest.json" <<EOF
{
  "name": "EyeBot (with sound)",
  "version": "$VERSION",
  "new_install_prompt_erase": true,
  "builds": [
    { "chipFamily": "ESP32-S3", "parts": [ { "path": "eyebot-s3.bin", "offset": 0 } ] }
  ]
}
EOF
echo "Published web/firmware/eyebot-s3.bin ($VERSION)"
