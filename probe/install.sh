#!/bin/sh
# Pond probe installer (Linux / macOS; Windows has install.ps1). Pond serves this script with its own address filled in:
#   curl -fsSL http://<pond>:8787/probe/install.sh | sh -s -- <code> [name]
# Installs Node.js if needed (nvm, no sudo), puts the probe in ~/.pond-probe, pairs it with the code from
# Agent Hub › Machines and starts it as a user service (systemd, or launchd on macOS) that comes back after a reboot.
set -e
POND_URL="__POND_URL__"
CODE="$1"
NAME="$2"
DIR="$HOME/.pond-probe"
say() { printf '\033[1;32m[pond-probe]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[pond-probe]\033[0m %s\n' "$*" >&2; exit 1; }
[ -n "$CODE" ] || fail "Missing pairing code. Copy the whole line from Agent Hub › Machines."

node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 18 ]; }
if ! node_ok; then
  export NVM_DIR="$HOME/.nvm"
  if [ -s "$NVM_DIR/nvm.sh" ]; then . "$NVM_DIR/nvm.sh"; nvm use --lts >/dev/null 2>&1 || true; fi
fi
if ! node_ok; then
  say "Installing Node.js LTS with nvm (no sudo needed)…"
  export NVM_DIR="$HOME/.nvm"
  [ -s "$NVM_DIR/nvm.sh" ] || curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
  . "$NVM_DIR/nvm.sh"; nvm install --lts >/dev/null; nvm use --lts >/dev/null
fi
node_ok || fail "Node.js 18+ is required — install it and run this again."
NODE="$(command -v node)"
command -v bash >/dev/null 2>&1 || fail "bash is required."
say "Using Node $(node -v)"

mkdir -p "$DIR"
curl -fsSL "$POND_URL/probe/probe.mjs" -o "$DIR/probe.mjs"
"$NODE" "$DIR/probe.mjs" pair "$POND_URL" "$CODE" "$NAME"

if [ "$(uname)" = "Darwin" ]; then
  # macOS: a launchd agent that starts at login and comes back if it stops.
  PLIST="$HOME/Library/LaunchAgents/net.pond.probe.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>net.pond.probe</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$DIR/probe.mjs</string><string>run</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$(dirname "$NODE"):/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>StandardOutPath</key><string>$DIR/probe.log</string>
  <key>StandardErrorPath</key><string>$DIR/probe.log</string>
</dict></plist>
EOF
  launchctl bootout "gui/$(id -u)/net.pond.probe" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  say "Running as a login agent. Stop it any time: launchctl bootout gui/$(id -u)/net.pond.probe"
elif command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/pond-probe.service" <<EOF
[Unit]
Description=Pond probe (lets Pond run commands on this machine)
After=network-online.target

[Service]
ExecStart=$NODE $DIR/probe.mjs run
Restart=always
RestartSec=5
Environment=PATH=$(dirname "$NODE"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now pond-probe >/dev/null 2>&1 || systemctl --user restart pond-probe
  systemctl --user restart pond-probe
  if ! loginctl show-user "$USER" 2>/dev/null | grep -q 'Linger=yes'; then
    loginctl enable-linger "$USER" 2>/dev/null || say "To keep the probe running when nobody is logged in, run: sudo loginctl enable-linger $USER"
  fi
  say "Running as a user service. Stop it any time: systemctl --user stop pond-probe"
else
  nohup "$NODE" "$DIR/probe.mjs" run >> "$DIR/probe.log" 2>&1 &
  say "Started in the background (no systemd user session here, so it won't come back after a reboot). Log: $DIR/probe.log"
fi
say "Done. This machine now shows in Agent Hub › Machines."
