# Pond probe installer (Windows). Pond serves this script with its address and a one-time code filled in:
#   irm "http://<pond>:8787/probe/install.ps1?code=<code>" | iex
# No admin rights needed. Puts Node.js (if missing) and the probe in %LOCALAPPDATA%\PondProbe, pairs it with Pond
# and starts it hidden; a shortcut in your Startup folder starts it again when you sign in.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$PondUrl = '__POND_URL__'
$Code = '__CODE__'
$Name = '__NAME__'
$Dir = Join-Path $env:LOCALAPPDATA 'PondProbe'
function Say($m) { Write-Host "[pond-probe] $m" -ForegroundColor Green }
function Fail($m) { Write-Host "[pond-probe] $m" -ForegroundColor Red; throw $m }
New-Item -ItemType Directory -Force -Path $Dir | Out-Null

# 1) Node.js 18+: the one on PATH, else a private copy in the probe folder.
$Node = $null
$cmd = Get-Command node -ErrorAction SilentlyContinue
if ($cmd) {
  $major = 0
  try { $major = [int](& $cmd.Source -p "process.versions.node.split('.')[0]") } catch {}
  if ($major -ge 18) { $Node = $cmd.Source }
}
$Private = Join-Path $Dir 'node\node.exe'
if (-not $Node -and (Test-Path $Private)) { $Node = $Private }
if (-not $Node) {
  Say 'Downloading Node.js LTS (no admin needed)...'
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
  $lts = (Invoke-RestMethod 'https://nodejs.org/dist/index.json' | Where-Object { $_.lts } | Select-Object -First 1).version
  $zip = Join-Path $env:TEMP "node-$lts-win-$arch.zip"
  Invoke-WebRequest "https://nodejs.org/dist/$lts/node-$lts-win-$arch.zip" -OutFile $zip
  $tmp = Join-Path $Dir 'node-tmp'
  Remove-Item -Recurse -Force $tmp, (Join-Path $Dir 'node') -ErrorAction SilentlyContinue
  Expand-Archive $zip -DestinationPath $tmp
  Move-Item (Get-ChildItem $tmp | Select-Object -First 1).FullName (Join-Path $Dir 'node')
  Remove-Item -Recurse -Force $tmp, $zip -ErrorAction SilentlyContinue
  $Node = $Private
}
Say "Using Node $(& $Node -v)"

# 2) Stop a probe that is already running here (installing again re-pairs it).
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*PondProbe*probe.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

# 3) The probe itself, and pairing.
Invoke-WebRequest "$PondUrl/probe/probe.mjs" -OutFile (Join-Path $Dir 'probe.mjs')
$pairArgs = @((Join-Path $Dir 'probe.mjs'), 'pair', $PondUrl, $Code)
if ($Name) { $pairArgs += $Name }
& $Node @pairArgs
if ($LASTEXITCODE -ne 0) { Fail 'Pairing failed (see above). Make a new code in Agent Hub > Machines and run the new line.' }

# 4) Start hidden now, and at every sign-in (a launcher in the Startup folder; no admin, no window).
$vbs = Join-Path ([Environment]::GetFolderPath('Startup')) 'Pond probe.vbs'
$line = 'CreateObject("WScript.Shell").Run """' + $Node + '"" ""' + (Join-Path $Dir 'probe.mjs') + '"" supervise", 0, False'
Set-Content -Path $vbs -Value $line -Encoding Unicode
Start-Process wscript.exe -ArgumentList "`"$vbs`""
Say 'Running in the background, and it starts again when you sign in.'
Say "To stop it: end the node.exe whose command line has PondProbe, and delete '$vbs'."
Say 'Done. This machine now shows in Agent Hub > Machines.'
