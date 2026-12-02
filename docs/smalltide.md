# SmallTide from Pond's installer

On Windows with a 16 GB+ NVIDIA RTX or AMD RDNA 4 card, Pond's setup offers to install
[SmallTide](https://github.com/raspy135/SmallTide) and run Inkling-2-Mini on that card, so one line gives a
working assistant with a local model. The code is `lib/smalltide.js` (and the SmallTide step in `scripts/setup.mjs`).

## What setup does

1. Looks for a supported card (display adapters in the registry, plus `nvidia-smi`): 15 GB+ of memory and an
   NVIDIA RTX / A100 or an AMD Radeon RX 9070 / 9060 / R9700. No card → no question.
2. Asks: *Install SmallTide and use it? (Y/n)* — skipped when something already answers on port 8000.
3. Runs SmallTide's one-line installer in the same console:
   `powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/raspy135/SmallTide/main/scripts/install.ps1 | iex"`
   with `SMALLTIDE_DIR=~\smalltide` and `SMALLTIDE_NO_SERVE=1` (so it returns after setup instead of serving).
4. Writes `SMALLTIDE_HOME` to `.env` and points Pond at `http://127.0.0.1:8000/v1`, model `inkling-2-mini`,
   128K context, text + images (in `.env` on a first install; as an active `smalltide` profile in
   `data/llm.json` when Pond was set up before).
5. Starts `smalltide.cmd serve` in the background and waits up to 10 minutes for `GET /v1/models`.

After that, Pond starts SmallTide whenever Pond starts, if the chat model is on `127.0.0.1:8000` and nothing
answers there (detached, no window, log in `data/smalltide.log`), so restarting Pond keeps the model loaded.

Non-interactive: `POND_SMALLTIDE=1` installs it without asking.

## What Pond relies on in SmallTide's `scripts/install.ps1`

| | |
|---|---|
| Run as | `irm …/scripts/install.ps1 \| iex` — re-runnable; on failure it throws or exits non-zero |
| `SMALLTIDE_DIR` | install folder (Pond passes `~\smalltide`; SmallTide's own default is `.\SmallTide` under the current folder) |
| `SMALLTIDE_NO_SERVE=1` | stop after setup instead of starting the server in the console |
| Asks nothing | it picks the backend from the card and writes `.env` with `auto-profile` |
| Leaves | `smalltide.cmd`, release binaries, `.env`, the model and `experts.stide` in that folder |
| Then | `smalltide.cmd serve` (no arguments) serves `http://127.0.0.1:8000/v1`, model `inkling-2-mini` |

To try a local copy instead of the published one: `$env:SMALLTIDE_INSTALLER = "C:\path\to\install.ps1"` before
running Pond's setup.
