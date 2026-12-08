# Pond in a container

Pond can run in a Docker container on your computer. Everything it does today keeps working, because your
computer itself is reached through its **probe** (Agent Hub › Machines), like any other machine:

| | Where it runs |
|---|---|
| Chat, memory, email, calendar, artifacts, skills, Python, shell, file tools | in the container |
| `run_powershell`, Blender, the browser and your other MCP servers | on your computer, through its probe |
| Your devices and local network from Python (`run_python` with `machine`) | on your computer, through its probe |
| A model server on `localhost` (SmallTide, LM Studio, Ollama) | on your computer: `localhost` means your computer |

Your data is **copied** into the container's volume the first time (artifacts, skills, sessions, memory, settings,
and `~/.agents/skills`); the originals in `data\` stay as they are. Your files are **mounted**, not copied.

## Set up

1. Install Docker Desktop, and pair your computer in Agent Hub › Machines (the installer does this).
2. Add to `.env`:

   ```
   POND_HOST_MACHINE=ryzen                 # your computer's name in Agent Hub › Machines
   POND_FILES_DIR=C:\Users\you             # Pond's file folder on your computer (mounted at /files)
   POND_SHARE_SUBDIR=Documents/Pond Share  # Pond Share inside it
   POND_PUBLIC_URL=https://pc.tailnet.ts.net   # the address you open Pond at (tailscale serve), if any
   POND_BIND=0.0.0.0                       # only if probes on other machines reach Pond over your network
   ```

   `POND_HOST_MACHINE` does nothing outside a container, so these can stay in `.env` either way.
3. Stop the Pond that `start.bat` started, then run **`container-start.bat`** (macOS / Linux:
   `docker compose build && docker compose run --rm import && docker compose up -d`).

`container-stop.bat` stops the container; its data stays in the `pond` volume.

**Back to running on this computer.** On Windows, Pond running directly (`start.bat`) keeps `run_python` and
`run_powershell` in a sandbox of its own, much like the container: they can use only Pond's own folder
(`%USERPROFILE%\Pond`), the internet and your local network, plus the model servers Pond is set up with; the rest
of the computer is reached through its probe. **`container-export.bat`** stops the container, copies its data
into `data\` (the previous `data\` is kept as `data.before-container\`), makes `%USERPROFILE%\Pond` the file root
and moves Pond Share there. Then start Pond with `start.bat`.

## A Pond for each family member (experimental)

`family-add.bat` (or `node scripts/family.mjs add <name>`) starts another Pond next to yours, for one person:

- its own container and volume (`pond-<name>`), port (8788, 8789…) and files folder (`~/Pond Family/<name>`),
- the model and search settings from your `.env`; email, calendar and machines are theirs to set up,
- an HTTPS address through Tailscale Serve on port 8443 or 10000 (Tailscale allows those two besides 443),
- a login password, shown once,
- **no probe on your computer** (`POND_LOCAL_PROBE=off`): their Pond reaches only machines they pair themselves.

Their settings are in `family\<name>\.env`. `family-list.bat` lists them; `family-remove.bat <name>` stops one and
keeps its data (`family-add.bat <name>` starts it again); `family-remove.bat <name> --delete-data` deletes its data
too (the files folder stays). Their devices need to be on your tailnet, or share this computer with them in the
Tailscale admin console.

## Notes

- Paths: in the container your files are under `/files`; Pond knows that is `POND_FILES_DIR` on your computer.
- Updating Pond: `git pull`, then `docker compose up -d --build`.
- Copy again from `data\`, replacing the volume: `docker compose run --rm import node scripts/container-import.mjs --force`.
- Local broadcast (UDP discovery of lights and other devices) works from your computer, not from the container:
  ask for it on your computer (`run_python` with `machine`, or `run_powershell`).
