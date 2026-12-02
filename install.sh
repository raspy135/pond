#!/usr/bin/env bash
# Pond installer for macOS / Linux
#   curl -fsSL https://raw.githubusercontent.com/raspy135/pond/main/install.sh | bash
# Re-run any time to update — your .env and data/ are never touched.
# Options (env vars): POND_HOME (default ~/pond)  POND_REPO (raspy135/pond)
#                     POND_CHANNEL=main (latest code instead of the latest release)  POND_BRANCH=<name>
#                     POND_NO_START=1 (don't launch)  POND_SOURCE_DIR (install from a local folder)
set -euo pipefail

main() {
  local REPO="${POND_REPO:-raspy135/pond}" BRANCH="${POND_BRANCH:-main}" DIR="${POND_HOME:-$HOME/pond}"
  say()  { printf '\033[1;36m[pond]\033[0m %s\n' "$*"; }
  fail() { printf '\033[1;31m[pond]\033[0m %s\n' "$*" >&2; exit 1; }
  node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 18 ]; }
  py_ok() { command -v python3 >/dev/null 2>&1 && python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' 2>/dev/null; }
  venv_ok() { python3 -m venv --help >/dev/null 2>&1 && python3 -c 'import ensurepip' >/dev/null 2>&1; }

  # Language for these messages and for Pond itself: POND_LANG, else what an earlier install chose, else the OS.
  local pick="${POND_LANG:-}"
  [ -z "$pick" ] && [ -f "$DIR/.env" ] && pick="$(grep -E '^POND_LANG=' "$DIR/.env" 2>/dev/null | head -1 | cut -d= -f2)"
  if [ -z "$pick" ]; then
    pick="${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}"
    if [ "$(uname)" = "Darwin" ]; then
      local mac; mac="$(defaults read -g AppleLanguages 2>/dev/null | sed -n '2p' | tr -d ' ",')"
      [ -n "$mac" ] && pick="$mac"
    fi
  fi
  case "$pick" in ja*) export POND_LANG=ja ;; *) export POND_LANG=en ;; esac
  t() { if [ "$POND_LANG" = ja ]; then printf '%s' "$2"; else printf '%s' "$1"; fi; }

  # 1) Node.js 18+
  if ! node_ok; then
    if [ "$(uname)" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
      say "$(t "Installing Node.js with Homebrew…" "Homebrew で Node.js をインストール中…")"; brew install node
    else
      say "$(t "Installing Node.js LTS with nvm (no sudo needed)…" "nvm で Node.js LTS をインストール中（sudo は不要）…")"
      export NVM_DIR="$HOME/.nvm"
      [ -s "$NVM_DIR/nvm.sh" ] || curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
      # shellcheck disable=SC1091
      . "$NVM_DIR/nvm.sh"; nvm install --lts >/dev/null; nvm use --lts >/dev/null
    fi
    node_ok || fail "$(t "Node.js 18+ is required — install it from https://nodejs.org and run this again." "Node.js 18 以上が必要です。https://nodejs.org からインストールして、もう一度実行してください。")"
  fi
  say "$(t "Using Node" "使用する Node:") $(node -v)"

  # 1b) Python 3.9+ with venv (required: data, spreadsheets, PDFs, scripts)
  if ! py_ok || { [ "$(uname)" != "Darwin" ] && ! venv_ok; }; then
    if [ "$(uname)" = "Darwin" ]; then
      command -v brew >/dev/null 2>&1 && { say "$(t "Installing Python with Homebrew…" "Homebrew で Python をインストール中…")"; brew install python; }
    elif command -v apt-get >/dev/null 2>&1; then
      say "$(t "Installing Python (asks for your password)…" "Python をインストール中（パスワードを聞かれます）…")"; sudo apt-get update -qq && sudo apt-get install -y python3 python3-venv python3-pip
    elif command -v dnf >/dev/null 2>&1; then
      say "$(t "Installing Python (asks for your password)…" "Python をインストール中（パスワードを聞かれます）…")"; sudo dnf install -y python3 python3-pip
    elif command -v pacman >/dev/null 2>&1; then
      say "$(t "Installing Python (asks for your password)…" "Python をインストール中（パスワードを聞かれます）…")"; sudo pacman -S --needed --noconfirm python python-pip
    fi
    py_ok || fail "$(t "Python 3.9+ is required — install it (https://www.python.org/downloads/) and run this again." "Python 3.9 以上が必要です。https://www.python.org/downloads/ からインストールして、もう一度実行してください。")"
  fi
  say "$(t "Using" "使用する Python:") $(python3 --version)"

  # Which version: the latest release, unless POND_CHANNEL=main or POND_BRANCH asks for a branch (or there is no release yet).
  local TAG=
  if [ -z "${POND_BRANCH:-}" ] && [ "${POND_CHANNEL:-}" != main ]; then
    TAG="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null | grep -m1 '"tag_name"' | cut -d'"' -f4 || true)"
  fi
  local REF="${TAG:-$BRANCH}"

  # 2) Download or update Pond (keeps .env and data/)
  local UPDATING=; [ -f "$DIR/.env" ] && UPDATING=1
  if [ -n "${POND_SOURCE_DIR:-}" ]; then
    say "$(t "Copying from" "コピー元:") $POND_SOURCE_DIR…"; mkdir -p "$DIR"
    (cd "$POND_SOURCE_DIR" && tar --exclude=./data --exclude=./.env --exclude=./.git --exclude=./node_modules --exclude=./.venv --exclude='./.backup*' -cf - .) | (cd "$DIR" && tar -xf -)
  elif command -v git >/dev/null 2>&1 && [ -d "$DIR/.git" ]; then
    say "$(t "Updating $DIR to $REF…" "$DIR を $REF に更新中…")"
    if [ -n "$TAG" ]; then
      git -C "$DIR" fetch --depth 1 --force origin "refs/tags/$TAG:refs/tags/$TAG" && git -C "$DIR" checkout --quiet "$TAG"
    else
      git -C "$DIR" fetch --depth 1 origin "$BRANCH" && git -C "$DIR" checkout --quiet -B "$BRANCH" FETCH_HEAD
    fi || fail "$(t "Updating with git failed (local changes?). Fix them or delete the folder and re-run." "git での更新に失敗しました（ローカルの変更があるかもしれません）。直すか、フォルダを削除してもう一度実行してください。")"
  elif command -v git >/dev/null 2>&1 && [ ! -e "$DIR" ]; then
    say "$(t "Downloading Pond to" "Pond をダウンロード中:") $DIR…"; git clone --depth 1 -b "$REF" "https://github.com/$REPO.git" "$DIR"
  else
    say "$(t "Downloading Pond to" "Pond をダウンロード中:") $DIR…"; mkdir -p "$DIR"
    curl -fsSL "https://codeload.github.com/$REPO/tar.gz/refs/$([ -n "$TAG" ] && echo tags || echo heads)/$REF" | tar -xz --strip-components=1 -C "$DIR"
    # Which version this is (a release tag, or the commit for a branch), so Pond can tell when a newer one is out
    if [ -n "$TAG" ]; then echo "$TAG" > "$DIR/.pond-version"
    else curl -fsSL "https://api.github.com/repos/$REPO/commits/$BRANCH" 2>/dev/null | grep -m1 '"sha"' | cut -d'"' -f4 > "$DIR/.pond-version" || true; fi
  fi
  cd "$DIR"

  # Setup makes the first login password and hands it over in this file; show_password prints it last.
  local PWFILE; PWFILE="$(mktemp 2>/dev/null || echo "/tmp/pond-pw-$$")"; export POND_PASSWORD_FILE="$PWFILE"
  # 3) Configure (interactive when a terminal is available, even under `curl | bash`). An update keeps every setting.
  if [ -n "$UPDATING" ]; then
    node scripts/setup.mjs --yes --update
  elif [ -z "${POND_NONINTERACTIVE:-}" ] && { exec 3</dev/tty; } 2>/dev/null; then
    exec 3<&-
    node scripts/setup.mjs < /dev/tty
  else
    node scripts/setup.mjs --yes
  fi

  unset POND_PASSWORD_FILE
  show_password() {
    if [ -s "$PWFILE" ]; then
      printf '\n  \033[36m%s\033[0m\n\n      \033[1;33m%s\033[0m\n\n  %s\n\n' \
        "$(t "Your Pond login password (shown once — write it down):" "Pond のログインパスワード（表示は今回だけです。控えておいてください）：")" \
        "$(cat "$PWFILE")" \
        "$(t "Sign in at http://localhost:$PORT — forgot it? Run node scripts/reset-password.mjs in $DIR" "http://localhost:$PORT でサインイン — 忘れたら $DIR で node scripts/reset-password.mjs を実行")"
    fi
    rm -f "$PWFILE"
    if [ -s "$PWFILE.phone" ]; then
      printf '  \033[36m%s\033[0m\n   1) %s\n   2) \033[1;33m%s\033[0m\n   3) %s\n\n' \
        "$(t "On your phone (anywhere):" "スマホから（外出先でも）：")" \
        "$(t "Install the Tailscale app and sign in with the same account" "Tailscale アプリを入れて、同じアカウントでサインイン")" \
        "$(t "Open $(cat "$PWFILE.phone")" "$(cat "$PWFILE.phone") を開く")" \
        "$(t "Add it to your home screen (iPhone: Share > Add to Home Screen), open it from there, tap the bell" "ホーム画面に追加して（iPhone は 共有 >「ホーム画面に追加」）、そこから開いてベルをタップ")"
    fi
    rm -f "$PWFILE.phone"
  }

  # 4) Start
  local PORT; PORT="$(grep -E '^PORT=' .env 2>/dev/null | head -1 | cut -d= -f2 | sed 's/#.*//; s/[[:space:]]//g')"; PORT="${PORT:-8787}"
  if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
    say "$(t "Pond is running on port $PORT — stop it (Ctrl+C in its window) and run $DIR/start.sh again to load this version." "Pond はポート $PORT で起動中です。この版を読み込むには、Pond を止めて（その窓で Ctrl+C）$DIR/start.sh をもう一度実行してください。")"
    show_password
  elif [ -n "${POND_NO_START:-}" ]; then
    say "$(t "Installed. Start it with:" "インストール完了。起動するには:") $DIR/start.sh"
    show_password
  else
    say "$(t "Installed in $DIR — next time just run:" "$DIR にインストールしました。次回からはこれだけで起動します:") $DIR/start.sh"
    show_password
    exec bash ./start.sh
  fi
}

main "$@"
