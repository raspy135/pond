# SmallTide from Pond's installer

On Windows with a 16 GB+ NVIDIA RTX or AMD RDNA 4 card, Pond's setup offers to install
[SmallTide](https://github.com/raspy135/SmallTide) and run Inkling-2-Mini on that card, so one line gives a
working assistant with a local model. The code is `lib/smalltide.js` (and the SmallTide step in `scripts/setup.mjs`).

## What setup does

1. Looks for a supported card (display adapters in the registry, plus `nvidia-smi`): 15 GB+ of memory and an
   NVIDIA RTX / A100 or an AMD Radeon RX 9070 / 9060 / R9700. No card → no question.
2. Asks: *Install SmallTide and use it? (Y/n)* — skipped when something already answers on port 8000.
3. Runs SmallTide's installer in the same console (it may ask its own questions):
   `powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/raspy135/SmallTide/main/install.ps1 | iex"`
4. Writes `SMALLTIDE_HOME` to `.env` and points Pond at `http://127.0.0.1:8000/v1`, model `inkling-2-mini`,
   128K context, text + images (in `.env` on a first install; as an active `smalltide` profile in
   `data/llm.json` when Pond was set up before).
5. Starts `smalltide.cmd serve` in the background and waits up to 10 minutes for `GET /v1/models`.

After that, Pond starts SmallTide whenever Pond starts, if the chat model is on `127.0.0.1:8000` and nothing
answers there (detached, no window, log in `data/smalltide.log`), so restarting Pond keeps the model loaded.

Non-interactive: `POND_SMALLTIDE=1` installs it without asking (and passes `SMALLTIDE_YES=1`).

## What SmallTide's `install.ps1` needs to do

| | |
|---|---|
| Run as | `irm …/install.ps1 \| iex` — re-runnable; on failure `throw` (so the PowerShell process exits non-zero) |
| `SMALLTIDE_HOME` | install folder (default `~\smalltide`) |
| `SMALLTIDE_YES=1` | ask nothing: pick the safe profile (monitor on the card) |
| `POND_LANG` | `ja` / `en`, for its messages (optional) |
| Leaves | `%SMALLTIDE_HOME%\smalltide.cmd`, with `setup` done: release for the card, `.env`, model, `experts.stide` |
| Then | `smalltide.cmd serve` (no arguments) serves `http://127.0.0.1:8000/v1`, model `inkling-2-mini` |
| Doesn't need to | start the server — Pond does |

To try a local copy instead of the published one: `$env:SMALLTIDE_INSTALLER = "C:\path\to\install.ps1"` before
running Pond's setup.
