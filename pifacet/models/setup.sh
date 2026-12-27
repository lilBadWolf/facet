#!/bin/bash
# piFacet's own models: chat, listening, voice, memory search and the wake word, so it goes on working
# with no other server, plus its tool server (facet-mcp). Run on the Pi, after deploy.sh:
#
#   bash ~/models/setup.sh             everything (about 4.5 GB to download; the first time takes an hour or more)
#   bash ~/models/setup.sh --no-tools  without the tool server
#
# For a Raspberry Pi 5 with 8 GB. As your normal user: it asks for sudo for the system parts. Safe to run
# again: what's here already is kept, so it also carries on after a broken download.
#
# With a bigger model server or tool server in the house, name them in ~/.config/pifacet/servers.json and
# the Pi's own sleep until those are away (modelgate.py):
#   {"models": ["http://models.local:1234"], "tools": ["http://tools.local:8282"]}
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

LLAMA_COMMIT=07fd344e190e8ff149f62648f70cabeefe08a1c7        # the llama.cpp these models were tried with
TOOLS=yes
case "${1:-}" in
  "") ;;
  --no-tools) TOOLS=no ;;
  *) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac

say() { printf '\n== %s\n' "$*"; }
die() { printf '\n%s\n' "$*" >&2; exit 1; }
# With SUDO_ASKPASS set (no terminal), sudo asks that program for the password.
sudo() { command sudo ${SUDO_ASKPASS:+-A} "$@"; }

[ "$(id -u)" -ne 0 ] || die "Run this as your normal user, not with sudo."
[ "$PWD" = "$HOME/models" ] || die "Run the copy in ~/models (pifacet/deploy.sh puts it there)."
[ "$(getconf LONG_BIT)" = 64 ] || die "This needs the 64-bit Raspberry Pi OS."
[ "$(awk '/MemTotal/ {print int($2 / 1e6)}' /proc/meminfo)" -ge 7 ] || die "The models need a Pi with 8 GB of memory."
[ -x ~/llama.cpp/build/bin/llama-server ] || [ "$(df --output=avail -BG ~ | tail -1 | tr -dc 0-9)" -ge 12 ] || die "This needs 12 GB free."
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

say "Packages"
need=()
for p in build-essential cmake git curl ffmpeg libssl-dev python3-venv; do
  dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep -q 'ok installed' || need+=("$p")
done
if ((${#need[@]})); then
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${need[@]}"
fi

# Compressed memory as swap, and none on the SD card, which it would wear out.
if [ -d /etc/rpi ] && [ ! -f /etc/rpi/swap.conf.d/50-zram-only.conf ]; then
  say "Swap: compressed memory only"
  sudo mkdir -p /etc/rpi/swap.conf.d
  printf '[Main]\nMechanism=zram\n\n[Zram]\nRamMultiplier=0.5\nMaxSizeMiB=4096\n' | sudo tee /etc/rpi/swap.conf.d/50-zram-only.conf >/dev/null
  printf 'vm.swappiness = 150\nvm.page-cluster = 0\nvm.watermark_boost_factor = 0\nvm.watermark_scale_factor = 125\n' |
    sudo tee /etc/sysctl.d/90-zram.conf >/dev/null
  echo "It starts at the next restart of the Pi."
fi

if [ ! -x ~/llama.cpp/build/bin/llama-server ]; then
  say "Building llama.cpp (about 15 minutes)"
  mkdir -p ~/llama.cpp
  [ -d ~/llama.cpp/.git ] || git -C ~/llama.cpp init -q
  git -C ~/llama.cpp fetch -q --depth 1 https://github.com/ggml-org/llama.cpp "$LLAMA_COMMIT"
  git -C ~/llama.cpp checkout -q --detach FETCH_HEAD
  cmake -S ~/llama.cpp -B ~/llama.cpp/build -DCMAKE_BUILD_TYPE=Release -DLLAMA_BUILD_TESTS=OFF \
    -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_UI=OFF >/dev/null
  # Three of the four cores: a weak supply browns out with all of them busy.
  nice cmake --build ~/llama.cpp/build --target llama-server -j3 >/dev/null
fi

say "Python for the speech models"
[ -x .venv/bin/python ] || python3 -m venv .venv
.venv/bin/pip install -q torch torchaudio --index-url https://download.pytorch.org/whl/cpu
.venv/bin/pip install -q -r requirements-models.txt

say "The models"
missing=no
.venv/bin/python models.py || missing=yes

if [ "$TOOLS" = yes ] && [ ! -f ~/.config/systemd/user/facet-mcp.service ] && [ ! -f ~/.config/systemd/user/mcp-server.service ]; then
  say "The tool server (facet-mcp)"
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  url=$(curl -fsSL https://api.github.com/repos/lilBadWolf/facet-mcp/releases/latest | grep -o 'https://[^"]*facet-mcp-[^"]*\.tar\.gz' | head -1)
  [ -n "$url" ] || die "Couldn't find facet-mcp's latest release. Run this again later, or with --no-tools."
  (cd "$tmp" && curl -fsSLO "$url" && curl -fsSLO "$url.sha256" && sha256sum -c --quiet ./*.sha256 && tar -xzf ./*.tar.gz)
  # Its memory finds things by meaning with the Pi's own model.
  mkdir -p ~/.config/facet-mcp
  chmod 700 ~/.config/facet-mcp
  [ -f ~/.config/facet-mcp/application.yml ] || cat > ~/.config/facet-mcp/application.yml <<'Y'
# This Pi's own settings for facet-mcp (config/application.example.yml in its download has the rest).
mcp:
  memory:
    embed-url: "http://127.0.0.1:1234/v1"
    embed-model: "qwen3-embed"
Y
  bash "$tmp"/facet-mcp-*/install.sh --voices
fi

say "Services"
mkdir -p ~/.config/systemd/user ~/.config/pifacet
cp modelgate.service modelhub.service llama-chat.service llama-embed.service wakeword.service pistats.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable -q modelgate wakeword pistats        # modelgate starts the others when they're needed
systemctl --user restart modelgate wakeword pistats
systemctl --user is-active modelgate wakeword pistats

[ "$missing" = no ] || die "Some models didn't download. Run this again, or fetch them on the dashboard's Models tab."
cat <<DONE

Done. In Facet, Settings, add this Pi as a server:   http://$(hostname).local:1234/v1
The dashboard, http://$(hostname).local/, has the models on its Models tab and the wake word on its Face tab.
DONE
