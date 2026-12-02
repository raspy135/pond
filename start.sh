#!/usr/bin/env bash
# Pond — start the server; it opens the app in your browser once it is ready (macOS / Linux)
cd "$(dirname "$0")"
PORT="$(grep -E '^PORT=' .env 2>/dev/null | head -1 | cut -d= -f2 | sed 's/#.*//; s/[[:space:]]//g')"
URL="http://localhost:${PORT:-8787}"
echo "[pond] Starting on $URL (Ctrl+C to stop)"
exec node server.js --open
