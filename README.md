<p align="center">
  <img src="public/mascot/icosahedron.svg" width="160" alt="Pond — a slowly turning wireframe icosahedron">
</p>

<h1 align="center">Pond</h1>

<p align="center">
  A proactive personal AI assistant that lives on your own hardware.<br>
  It watches your inbox and calendar, messages you first, and actually gets things done.
</p>

<p align="center">
  <img src="docs/images/pond-features.png" width="820" alt="What Pond does: handles email and messages you first, watches prices, runs errands in your browser, builds dashboards, automates your home and works on ideas while idle — on your own computer, with a local AI, so your data stays home">
</p>

<p align="center">
  <b>Self-hosted</b> · <b>any OpenAI-compatible model (local or cloud)</b> · <b>zero npm dependencies</b> · <b>MIT</b>
</p>

---

Pond is an open-source take on always-on assistants like Meta Muse and OpenAI Dots — but it runs on your
machine, with your model. One Node.js process serves a web app you can install on your phone and desktop.

## Install

**Windows** (PowerShell):

```powershell
irm https://raw.githubusercontent.com/raspy135/pond/main/install.ps1 | iex
```

**macOS / Linux**:

```bash
curl -fsSL https://raw.githubusercontent.com/raspy135/pond/main/install.sh | bash
```

The installer:

1. gets Node.js 18+ if needed (winget / Homebrew / nvm),
2. downloads Pond to `~/pond`,
3. finds a local model server (Ollama, LM Studio, vLLM, llama.cpp) or asks for an API endpoint and lets you pick a model —
   on Windows with a 16 GB+ NVIDIA RTX or AMD RX 9070 / 9060 card it offers to install
   [SmallTide](https://github.com/raspy135/SmallTide) and run Inkling-2-Mini right there ([how](docs/smalltide.md)),
4. optionally connects your email: Gmail (app password) or Microsoft 365 / Outlook (Microsoft sign-in),
   and sets up Tailscale so your phone can reach Pond from anywhere ([details](#use-it-on-your-phone)),
5. gets Python 3.9+ if needed and gives Pond its own Python environment (`.venv`) with pandas, matplotlib,
   openpyxl and pypdf — for data, spreadsheets, PDFs and scripts,
6. makes your **login password** and shows it once at the end — write it down,
7. starts Pond at **http://localhost:8787** (and adds a desktop shortcut on Windows).

On a Japanese system the installer, the app and Pond's own messages are in Japanese (`POND_LANG=ja`).

Sign in with that password. Change it in **Agent Hub (⚙️) → Sentinel → Login**. Forgot it? On the computer running
Pond: `node scripts/reset-password.mjs` (makes a new one and signs out every device).

### Connect your model

If the installer didn't find your model server, add it in the app: **Agent Hub (⚙️) → LLM Engine → + New Profile**.
Pick your server, and Pond connects and lists its models — local servers need no API key.

<p align="center"><img src="docs/images/setup-llm/03-new-profile.png" alt="Adding a model in Agent Hub → LLM Engine" width="720"></p>

Step-by-step guide with all screenshots, server settings and troubleshooting: **[docs/setup-llm.md](docs/setup-llm.md)**.


The installer takes the **latest release**. Pond tells you in the chat when a newer one is out.
**To update, run the same line again** — your `.env` and `data/` are never touched, and no questions are asked.
Options: `POND_HOME` (install folder), `POND_CHANNEL=main` (latest code instead of the latest release),
`POND_NO_START=1`, `POND_NONINTERACTIVE=1`, `POND_UPDATE_CHECK=0` (no update messages).

<details>
<summary>Manual install</summary>

```bash
git clone https://github.com/raspy135/pond && cd pond
node scripts/setup.mjs      # creates .env and picks a model
npm start                   # or start.bat / ./start.sh
```

</details>

## What it does

**Proactive by default**
- Watches your email (IMAP, Gmail, Outlook / Microsoft 365) and triages every new message by importance.
- Puts bookings and tickets it finds in email on your calendar, tells you, and lets you undo it. Invitations and
  deadlines it only keeps in mind.
- Searches your **whole mailbox history** (Gmail All Mail, every Microsoft 365 folder) — "list my bills / subscriptions".
- Tracks your calendar (`.ics` sync), reminders, to-dos and routines, and gives morning / midday / evening briefings.
- Sends **push notifications** to your phone and desktop — even when the app is closed.
- Has a hunch about what you are up to (on a trip, out, asleep) from your calendar, your last words and how long you have been gone. No location needed.
- Knows when to stay quiet: a do-not-disturb window means no "all clear" check-ins with nothing to act on.
- **Nightly dream**: while you sleep, Pond reads the day's chats, remembers what matters, joins related memories and settles
  contradictions. When it can't tell which of two facts is right, it marks them as unconfirmed. You can undo the last dream.
- **Side projects**: when nobody has used it for a while, Pond looks for genuinely worthwhile ideas it hasn't already answered, puts them through a strict critic, quietly builds the good ones behind the scenes — research and files only, nothing sent or bought, aborting the instant you start using Pond — and brings you the finished work during daytime idle with **Open the session** or **Discard** (removes everything). On by itself only with a local model.
- **Idle insights**: in spare time Pond quietly reflects across your memory, topic docs, recent chats, recent emails (including orders/receipts) and calendar using read-only tools — and stays completely silent unless a strict judge agrees it found something concrete, verified and genuinely thoughtful (e.g. a price drop on something you bought, or a timely connection to an old wish).

**Gets things done**
- Drives a real browser through Microsoft's Playwright MCP server — e.g. "unsubscribe me from these promos". With Chrome installed, setup points it at your own Chrome (via the Playwright MCP Bridge extension), so it is signed in where you are.
- Works in your open Blender scenes (Blender 5.1+) through the official Blender Lab MCP server — setup offers it when Blender is installed.
- Looks at images: image files, its own charts, and browser / Blender screenshots (with a vision-capable model).
- Reaches **your other computers** — a second PC, a Mac, a Linux box or GPU server — through a small probe you install
  with one line: commands, Python, long-running jobs and MCP servers there. [How →](#your-other-computers)
- Runs Python, reads and writes files, searches the web, schedules recurring routines and watches pages / feeds.
- Every side effect (sending email, running code, external tools…) goes through **Sentinel**, an out-of-band approval gate.

**Rich answers**
- Live **HTML** previews and interactive **3D scenes** (bundled three.js) right in the chat.
- A built-in **`/dashboard`** skill with a consistent, animated chart style in light and dark.
- **Image input** for vision models — paste, drop or pick photos.
- Everything the AI builds is auto-saved, so it can reuse and edit it later.
- **Big tool results go to a file** — a result over 4,000 characters is saved in `.pond-tool-results` in the file root
  (kept 14 days) and the model gets its path and a preview, then reads or searches just the part it needs.
- **Pond Share** — files the AI makes get a `/share/…` link that opens on your phone too, and a link on its own
  line is shown embedded in the message (pages live, images inline, other files as a card).
- **Pages as apps** — install any page Pond makes (a dashboard, a tide chart…) on your phone or desktop as an app with
  its own icon. [How →](#pages-as-apps)

**Yours to shape**
- **Skills** — save any workflow ("make my weekly dashboard") and re-run it by typing `/name` (Tab completes the name).
  Install Agent Skills from GitHub by pasting the `npx skills add owner/repo` line into the chat box.
- **Plugins** — extend Pond with a small JavaScript API (tools, events, routes, UI). Example: tokens/second.
  [Write your first plugin in 5 minutes →](docs/plugins.md#your-first-plugin-5-minutes)
- **Personality** — pond (curious little creature), default, casual, concise, playful, or write your own.
- **Appearance** — a cute ink-slime mascot with moods and color themes, or upload your own avatar.
- **Companion** — the icosahedron sits at the top of the newest reply. It is a toy: press a corner and it pops back
  with its own note, flick it to spin, hold it to squash it and let go. Poke it a few times and stop, and it answers
  in its speech bubble from what is going on (one short model call). In a reply it can show a feeling of its own. The
  word beside it opens the thinking. It unfolds arms and legs
  to answer you, raises a hand when it needs your OK, and plays a few struck notes. Sounds or all of it can be turned off in
  Agent Hub → Appearance.
- **English or Japanese (日本語)** — the installer picks your system language; switch any time in Agent Hub → Appearance.

**Built for local models**
- Prompts are kept byte-stable between turns *and across chats* (static system prompt + tools first, per-chat
  state after) so the model server's prefix cache hits; the `toks` plugin shows tok/s and cache-hit % under every reply.
- Big MCP tool sets (e.g. the browser, ~5k tokens) load on demand without changing the tool list, so opening the
  browser deep into a long chat never forces a full re-prefill. Email text sent to the model has tracking links shortened.
- Replies keep running on the server when you switch chats, close the tab or lose signal — reopen and it picks up live.
- Works with Ollama, LM Studio, vLLM, SGLang, llama.cpp — or OpenAI, OpenRouter, DeepSeek and any OpenAI-compatible API.

## Start, stop, restart

Pond runs as a normal program in a terminal window — while that window is open, Pond is running (checking email,
sending notifications), even if no browser has the app open.

| | Windows | macOS / Linux |
|---|---|---|
| **Start** | Desktop shortcut, or `start.bat` in `~\pond` | `~/pond/start.sh` |
| **Stop** | Close the Pond window (or `Ctrl+C` in it) | `Ctrl+C` in the terminal |
| **Restart** | Stop, then start | Stop, then start |

Restart after **updating** (stop Pond first, then run the install line) or after **editing `.env`**.
Settings changed in Agent Hub apply immediately — no restart needed. Your chats, settings and data are kept.

The computer must stay awake for Pond to work in the background — turn off sleep while plugged in.

<details>
<summary>Start Pond automatically</summary>

**Windows** — at sign-in: press `Win+R`, type `shell:startup`, and put a shortcut to `start.bat` in that folder.

**Linux** (systemd user service):

```bash
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/pond.service <<'EOF'
[Unit]
Description=Pond
After=network-online.target

[Service]
WorkingDirectory=%h/pond
ExecStart=/usr/bin/env node server.js
Restart=on-failure

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload && systemctl --user enable --now pond
loginctl enable-linger "$USER"   # keep running after you log out
```

Then: `systemctl --user restart pond` · `systemctl --user stop pond` · logs: `journalctl --user -u pond -f`.

</details>

> ⚠️ Pond has a login, but it can read your email and run code — keep it on `localhost` or a private network
> such as Tailscale anyway. Never forward its port to the internet.

## Use it on your phone

Pond is an installable web app (PWA). Installing it and push notifications need HTTPS, so the easiest way is [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve): it gives Pond a real
HTTPS address that only your own devices can open. No port forwarding, nothing exposed to the internet.

**The installer does this for you** when you say yes to Tailscale: it installs it, opens the sign-in page, runs
`tailscale serve` (on 8443 if something already uses 443) and prints the address for your phone. By hand:

1. Install [Tailscale](https://tailscale.com/download) on the computer that runs Pond and on your phone, and sign in
   with the same account on both.
2. On the computer, run:

   ```bash
   tailscale serve --bg --https=8443 8787
   ```

   The first time, it prints a link to turn on Serve and HTTPS certificates for your tailnet — open it, approve, and
   run the command again. `--bg` keeps it serving in the background; `tailscale serve status` shows the address.
3. On your phone open `https://<your-pc>.<tailnet>.ts.net:8443`, sign in, **Share → Add to Home Screen**, open Pond
   from the home-screen icon, tap 🔔 → **Allow** → **Test push**.

Chats, settings and notifications sync across all devices.

Pond listens on `127.0.0.1` only, so nothing else on your Wi-Fi can reach it; `tailscale serve` forwards to that
local address. To open it on your local network without Tailscale, set `POND_HOST=0.0.0.0` in `.env` (plain HTTP:
no install or push on the phone).

> HTTPS certificate names are published in public certificate logs, so don't put anything private in the computer's
> Tailscale machine name.

### Pages as apps

Any page Pond makes — a dashboard, a tide chart, a tracker — can be an app of its own. Tap **Open ↗** on the page in
the chat, then install it from the browser (**Share → Add to Home Screen** on iPhone, **Install** in Chrome / Android).
It gets its own icon and full-screen window, and when Pond updates the page (say, from a morning routine), the app
shows the new version.

## Your other computers

Pond can work on your other machines too — run commands and Python there, start a model server or a training run on
a GPU box and check on it later, or use an MCP server that runs there (its tools show up like any other).

1. **Agent Hub (⚙️) → Machines → Add a machine** shows a one-line installer with a pairing code (good for 15 minutes).
2. Run that line on the other machine (PowerShell on Windows, a terminal on macOS / Linux). It needs no admin rights:
   it brings its own Node.js if needed, pairs, and starts the probe at sign-in.
3. Ask Pond: "on spark-1, how much GPU memory is free?"

The probe calls Pond (it needs to reach Pond's address — Tailscale is easiest, or `POND_HOST=0.0.0.0` on your
network); nothing on the other machine listens for connections. It runs as that machine's user, every command goes
through Sentinel, it updates itself when Pond does, and **Remove** in Agent Hub uninstalls it.

## The sandbox (Windows)

On Windows, `run_python` and `run_powershell` run in a sandbox of Windows' own (an AppContainer — nothing to
install): they can read and write only Pond's own folder (`%USERPROFILE%\PondFiles`, the file root), and reach the
internet and your local network. The rest of your files, Pond's `.env` and `data\`, and other programs on this
computer are out of reach — except the model servers Pond is set up with, so a script can still call your local
model at `http://127.0.0.1:<port>`. Anything else on this computer goes through its probe (Agent Hub → Machines),
with Sentinel approvals, like any other machine.

- `POND_SANDBOX_FORWARD=8080,11434` in `.env` lets scripts reach more local servers.
- `POND_SANDBOX=off` runs them as your user instead, as before.
- The first run gives the sandbox access to the file root, which takes a moment for a big folder. Pond refuses a
  file root that is your whole home folder, a drive, or a folder with a Pond in it.
- **Updating from v0.6.0–v0.7.7:** the file root was `%USERPROFILE%\Pond`. If Pond itself is installed there (the
  installer's default), the file root becomes `%USERPROFILE%\PondFiles` and Pond Share moves along; your other files
  stay, and Pond lists them once in the chat. Otherwise nothing changes.
- The Microsoft Store's Python can't run in the sandbox. The installer uses python.org's Python instead.
- **Updating from a version without the sandbox:** if your file root was the default (Documents), it becomes
  `%USERPROFILE%\PondFiles` and Pond Share moves there with its pages and files — your other documents stay where they
  are, and Pond no longer reads them. A file root you chose yourself stays, and is what the sandbox can use. Pond
  says so once in the chat. Change the folder in Agent Hub → Sentinel.

## Configure

Most settings live in **Agent Hub** (⚙️ in the app). The basics are in `.env`:

| Variable | What |
|---|---|
| `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `MODEL` | Model endpoint (any OpenAI-compatible server). Local servers accept any key. |
| `PORT` | Web UI port (default 8787) |
| `POND_HOST` | Where Pond listens: `127.0.0.1` (default, this computer only) or `0.0.0.0` (your local network too) |
| `USER_LOCATION` | Your city, for local suggestions |
| `POND_LANG` | `en` · `ja` — app language and the language Pond writes in (the installer sets it from your system) |
| `PROACTIVE_AGGRESSIVENESS` | `low` · `medium` (default) · `high` · `aggressive` |
| `PROACTIVE_DND_HOURS` | Stay quiet unless something is actionable within N hours of the last check-in (default 4) |
| `MAX_TOOL_ROUNDS` | Max tool calls per reply (default 100) |
| `PERSONA`, `PERSONA_CUSTOM` | Personality preset or your own text |
| `MASCOT_PALETTE`, `MASCOT_COLOR` | Mascot color theme |
| `PUSH_CONTACT` | Contact e-mail sent to push services (recommended for iOS) |
| `TAVILY_API_KEY` | Better web search via [Tavily](https://tavily.com) — or paste the key in Agent Hub → MCP & API → Web search. Without a key, Pond searches DuckDuckGo, then Bing (Google News for news questions) |
| `SEARXNG_URL` | Your own [SearXNG](https://docs.searxng.org) instance (turn on its JSON output: `search.formats: [html, json]`) |

See [`.env.example`](.env.example) for everything (email, quiet hours, Sentinel, search…).

**Model profiles** — Agent Hub → LLM Engine (guide: [docs/setup-llm.md](docs/setup-llm.md)), stored in `data/llm.json`:
several endpoints, context length, reasoning effort, and `"inputTypes": ["text", "image"]` for vision models.

**Email:** Agent Hub → Email. Use an *app password* for Gmail / iCloud / Yahoo, or connect Microsoft 365.

## Everyday use

| Try | What happens |
|---|---|
| "What needs my attention today?" | Checks email, calendar, reminders and tasks |
| "Every weekday at 8, brief me on my inbox and agenda" | Creates a recurring routine |
| "Unsubscribe me from these promo emails" | Uses the browser to do it (with Sentinel approval) |
| `/dashboard make a weather chart for this week` | Fetches the forecast and builds an animated chart page in Pond's chart style |
| "Make a 3D model of a lighthouse" | Interactive three.js scene in the chat |
| "Save this as a skill" | Saves the workflow; run it later with `/its-name` |
| `npx skills add xikhar/papercraft` | Installs that skill from GitHub; then `/papercraft a reef city at dusk` |
| Paste a photo | Asks about it (vision models) |

## Extend

- **Skills** — `data/skills/<name>/SKILL.md` (+ files and folders). Same layout as Claude / Codex / Hermes / OpenClaw skills.
  Built-in skills ship in [`skills/`](skills).
  - Install from GitHub with the same sources as `npx skills add`: paste `npx skills add owner/repo` (or `/install owner/repo`,
    a GitHub link, `--skill name` for one skill of several) in the chat box, use Agent Hub → Skills, or just ask Pond.
    Pond downloads the repo once (no git or npm needed), copies the skill folder whole, and running it again updates it.
  - Skills you installed for other agents with `npx skills add -g` (in `~/.agents/skills` or `~/.config/agents/skills`)
    show up in Pond as they are. Set `POND_SKILL_DIRS` in `.env` to add folders, or `none` to turn this off.
- **Plugins** — `plugins/<id>/plugin.json` + `index.mjs`. Add tools, react to events (`llm_response`, `notification`…),
  expose webhooks, and fill UI slots. Faulty plugins are isolated and auto-disabled. See [docs/plugins.md](docs/plugins.md)
  and the example [`plugins/toks`](plugins/toks).
- **MCP** — connect any Model Context Protocol server (stdio or HTTP) from Agent Hub → MCP.
- **API** — OpenAI-compatible `POST /api/v1/chat/completions` and webhooks at `POST /api/webhooks/<source>`.
  Send `Authorization: Bearer <API token>` (Agent Hub → Sentinel → Login). Webhooks and `POST /api/emails/ingest`
  also accept `X-Webhook-Secret` when `WEBHOOK_SECRET` is set. Plugin routes (`/plugins/<id>/…`) are open — the
  plugin checks its own webhook secret.

## Security model

- **Login** — one owner, one password (scrypt hash in `data/auth.json`). Browsers get an HttpOnly, SameSite=Lax
  session cookie (180 days); every change also needs an `X-Pond-Client` header, which other sites can't send, so
  no web page can act through your cookie. Scripts and webhooks use the API token. Wrong passwords slow down after
  5 tries. Pages Pond makes (`/share/`, `/artifacts/`, `/html/`, `/apps/`) open without login only from the computer
  running Pond, straight to `localhost` — that's how its own screenshot and browser tools see them.
  Share pages run sandboxed, so they can't send the cookie: a signed-in browser opens them as `/share/~<key>/…`,
  a read-only key for the Share folder that changes daily and with every new password.
- **Sentinel** asks before side effects: sending email, running Python / shell, external MCP tools, saving or installing skills,
  changing the personality, plugin tools that declare side effects. Approvals appear outside the chat, so a prompt
  injection can't fake one.
- The AI can't loosen Sentinel rules (e.g. switch a check to "allow") without asking you.
- AI-generated HTML, 3D scenes and uploaded avatars render in **sandboxed iframes** with an opaque origin — they
  can't call Pond's API.
- Plugins run inside Pond: they're protected against *breaking* it, not against being malicious. Only install
  plugins you trust; use MCP servers (separate processes) for untrusted tools.
- Pond listens on `127.0.0.1` by default — reachable from this computer and, through `tailscale serve`, your own
  devices. `POND_HOST=0.0.0.0` opens it to your local network; the login still applies.
- Sentinel is an approval gate, not a sandbox: outside Windows' sandbox, approved Python / shell runs with your
  user's permissions.
- Keep Pond private (localhost or Tailscale) anyway: the login protects your data, but Pond can run code.
- **Probes** pair with a one-time code (or, on the computer Pond runs on, a local-only request) and get their own
  token; removing one revokes it. A probe runs only what Pond sends it, as that machine's user.
- **On Windows**, Pond's Python and PowerShell run in its sandbox (see above): only Pond's folder, the internet and
  your network; your computer is reached through its probe, with Sentinel approvals.

## Architecture

```
server.js            HTTP + SSE server, REST API, webhooks, OpenAI-compatible endpoint
lib/
  llm.js             agent loop, cache-friendly prompts, streaming, vision input
  turns.js           running replies owned by the server (attach / replay from any device)
  share.js           Pond Share folder served at /share/
  tools.js           tool registry (email, calendar, web, files, python, skills, artifacts, MCP, plugins)
  proactive.js       heartbeat, briefings, do-not-disturb, email / event / reminder alerts
  side-projects.js   idle-time projects: ideas from your chats, one offer a day, work while idle
  sentinel.js        out-of-band approval gate
  auth.js            login: password, sessions, API token
  email.js · ms365.js · calendar.js · watchers.js · scheduler.js · web.js · python.js · mcp.js
  push.js            Web Push (VAPID + aes128gcm, zero-dependency)
  skills.js          built-in, user and shared (~/.agents/skills) skills
  skill-install.js   install skills from GitHub (npx skills add sources)
  probes.js          other machines: pairing, long-poll work queue, shell / Python / jobs / MCP there
  sandbox.js         Windows sandbox for Python / PowerShell (appcontainer_sandbox.py, sandbox_forward.py)
  container.js       running in Docker: localhost means the host
  plugins.js         plugin runtime (API v1)
  htmlcache.js       auto-saved HTML / 3D from chat
  storage.js · config.js · llm-config.js · notifications.js
public/              PWA: app.js, markdown.js (HTML / 3D previews), mascot.js, service worker, vendor/three
skills/              built-in skills (e.g. dashboard)
plugins/             plugins (e.g. toks)
probe/               the probe (one file, no dependencies) and its installers
scripts/setup.mjs    first-run setup
install.sh · install.ps1
```

All data is plain JSON under `data/` (git-ignored).

## Development

```bash
npm start          # run
npm run check      # syntax-check every module
npm test           # unit + integration tests (uses a mock model, no API key needed)
```

No build step and no dependencies — edit and reload. On Windows, `rebuild.bat` restarts the server after a syntax check.

## License

[MIT](LICENSE)
