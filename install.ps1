# Pond installer for Windows (PowerShell 5.1+)
#   irm https://raw.githubusercontent.com/raspy135/pond/main/install.ps1 | iex
# Re-run any time to update — your .env and data\ are never touched.
# Options (env vars): POND_HOME (default ~\pond)  POND_REPO (raspy135/pond)
#                     POND_CHANNEL=main (latest code instead of the latest release)  POND_BRANCH=<name>
#                     POND_NO_START=1 (don't launch)  POND_SOURCE_DIR (install from a local folder)
& {
  $ErrorActionPreference = 'Stop'
  $Repo   = if ($env:POND_REPO)   { $env:POND_REPO }   else { 'raspy135/pond' }
  $Branch = if ($env:POND_BRANCH) { $env:POND_BRANCH } else { 'main' }
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  # Which version: the latest release, unless POND_CHANNEL=main or POND_BRANCH asks for a branch (or there is no release yet).
  $Tag = ''
  if (-not $env:POND_BRANCH -and $env:POND_CHANNEL -ne 'main') {
    try { $Tag = [string](Invoke-RestMethod "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ 'User-Agent' = 'pond-installer' }).tag_name } catch { $Tag = '' }
  }
  $Ref = if ($Tag) { $Tag } else { $Branch }
  $Dir    = if ($env:POND_HOME)   { $env:POND_HOME }   else { Join-Path $HOME 'pond' }
  # Language for these messages and for Pond itself: POND_LANG, else what an earlier install chose, else Windows' language.
  $Lang = $env:POND_LANG
  $envFile = Join-Path $Dir '.env'
  if (-not $Lang -and (Test-Path $envFile)) {
    $m = Select-String -Path $envFile -Pattern '^POND_LANG=(\w+)' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($m) { $Lang = $m.Matches[0].Groups[1].Value }
  }
  if (-not $Lang) { $Lang = if ((Get-UICulture).Name -like 'ja*' -or (Get-Culture).Name -like 'ja*') { 'ja' } else { 'en' } }
  $Ja = $Lang -like 'ja*'
  $env:POND_LANG = if ($Ja) { 'ja' } else { 'en' }  # setup.mjs saves it to .env
  # Japanese text is kept as \u escapes so this file stays ASCII (PowerShell 5.1 misreads BOM-less UTF-8 files).
  # Only \uXXXX is decoded, so paths like {0}\start.bat in the text stay as they are.
  $uEsc = [System.Text.RegularExpressions.MatchEvaluator] { param($m) [string][char][Convert]::ToInt32($m.Groups[1].Value, 16) }
  function T($en, $ja) { $s = if ($Ja) { [regex]::Replace($ja, '\\u([0-9A-Fa-f]{4})', $uEsc) } else { $en }; if ($args.Count) { $s -f $args } else { $s } }
  function Say($m)  { Write-Host "[pond] $m" -ForegroundColor Cyan }
  function Fail($m) { Write-Host "[pond] $m" -ForegroundColor Red; throw $m }  # throw (not exit) so `| iex` doesn't close the window
  function NodeOk { try { $v = & node -p "process.versions.node.split('.')[0]" 2>$null; return ([int]$v -ge 18) } catch { return $false } }
  # The Microsoft Store's Python doesn't count: it can't run in Pond's sandbox (lib/python-store.js).
  function PyOk([switch]$AllowStore) {
    $cands = @(@{ Bin = 'py'; Pre = @('-3') }, @{ Bin = 'python'; Pre = @() })
    foreach ($d in @("$env:LOCALAPPDATA\Programs\Python", $env:ProgramFiles)) {
      Get-ChildItem -Path "$d\Python3*\python.exe" -ErrorAction SilentlyContinue | ForEach-Object { $cands += @{ Bin = $_.FullName; Pre = @() } }
    }
    foreach ($c in $cands) {
      try { $v = & $c.Bin @($c.Pre) -c "import sys; print(sys.version_info[1]); print(sys.base_prefix)" 2>$null
            if ($LASTEXITCODE -eq 0 -and [int]$v[0] -ge 9 -and ($AllowStore -or $v[1] -notmatch '\\WindowsApps\\PythonSoftwareFoundation\.Python\.3')) { return $true } } catch { }
    }
    return $false
  }

  # 1) Node.js 18+
  if (-not (NodeOk)) {
    if (Get-Command winget -ErrorAction SilentlyContinue) {
      Say (T 'Installing Node.js LTS with winget...' 'winget \u3067 Node.js LTS \u3092\u30a4\u30f3\u30b9\u30c8\u30fc\u30eb\u4e2d...')
      winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements --silent | Out-Host
      $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    }
    if (-not (NodeOk)) { Fail (T 'Node.js 18+ is required - install it from https://nodejs.org and run this again.' 'Node.js 18 \u4ee5\u4e0a\u304c\u5fc5\u8981\u3067\u3059\u3002https://nodejs.org \u304b\u3089\u30a4\u30f3\u30b9\u30c8\u30fc\u30eb\u3057\u3066\u3001\u3082\u3046\u4e00\u5ea6\u5b9f\u884c\u3057\u3066\u304f\u3060\u3055\u3044\u3002') }
  }
  Say (T 'Using Node {0}' '\u4f7f\u7528\u3059\u308b Node: {0}' $(node -v))

  # 1b) Python 3.9+ (required: data, spreadsheets, PDFs, scripts)
  if (-not (PyOk)) {
    if (Get-Command winget -ErrorAction SilentlyContinue) {
      Say (T 'Installing Python 3.12 with winget...' 'winget \u3067 Python 3.12 \u3092\u30a4\u30f3\u30b9\u30c8\u30fc\u30eb\u4e2d...')
      winget install -e --id Python.Python.3.12 --accept-source-agreements --accept-package-agreements --silent | Out-Host
      $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    }
    # Only the Store's Python and no winget: go on; setup says what is missing.
    if (-not (PyOk -AllowStore)) { Fail (T 'Python 3.9+ is required - install it from https://www.python.org/downloads/ (tick "Add to PATH") and run this again.' 'Python 3.9 \u4ee5\u4e0a\u304c\u5fc5\u8981\u3067\u3059\u3002https://www.python.org/downloads/ \u304b\u3089\u30a4\u30f3\u30b9\u30c8\u30fc\u30eb\u3057\u3066\uff08\u300cAdd to PATH\u300d\u306b\u30c1\u30a7\u30c3\u30af\uff09\u3001\u3082\u3046\u4e00\u5ea6\u5b9f\u884c\u3057\u3066\u304f\u3060\u3055\u3044\u3002') }
  }

  # 2) Download or update Pond (keeps .env and data\)
  $Updating = Test-Path (Join-Path $Dir '.env')
  $git = Get-Command git -ErrorAction SilentlyContinue
  if ($env:POND_SOURCE_DIR) {
    Say (T 'Copying from {0}...' '\u30b3\u30d4\u30fc\u4e2d: {0}...' $env:POND_SOURCE_DIR)
    New-Item -ItemType Directory -Force -Path $Dir | Out-Null
    Get-ChildItem -LiteralPath $env:POND_SOURCE_DIR -Force |
      Where-Object { $_.Name -notin @('data', '.env', '.git', 'node_modules', '.venv') -and $_.Name -notlike '.backup*' } |
      Copy-Item -Destination $Dir -Recurse -Force
  } elseif ($git -and (Test-Path (Join-Path $Dir '.git'))) {
    Say (T 'Updating {0} to {1}...' '{0} \u3092 {1} \u306b\u66f4\u65b0\u4e2d...' $Dir $Ref)
    if ($Tag) {
      git -C $Dir fetch --depth 1 --force origin "refs/tags/${Tag}:refs/tags/${Tag}"
      if ($LASTEXITCODE -eq 0) { git -C $Dir checkout --quiet $Tag }
    } else {
      git -C $Dir fetch --depth 1 origin $Branch
      if ($LASTEXITCODE -eq 0) { git -C $Dir checkout --quiet -B $Branch FETCH_HEAD }
    }
    if ($LASTEXITCODE -ne 0) { Fail (T 'Updating with git failed (local changes?). Fix them or delete the folder and re-run.' 'git \u3067\u306e\u66f4\u65b0\u306b\u5931\u6557\u3057\u307e\u3057\u305f\uff08\u30ed\u30fc\u30ab\u30eb\u306e\u5909\u66f4\u304c\u3042\u308b\u304b\u3082\u3057\u308c\u307e\u305b\u3093\uff09\u3002\u76f4\u3059\u304b\u3001\u30d5\u30a9\u30eb\u30c0\u3092\u524a\u9664\u3057\u3066\u3082\u3046\u4e00\u5ea6\u5b9f\u884c\u3057\u3066\u304f\u3060\u3055\u3044\u3002') }
  } elseif ($git -and -not (Test-Path $Dir)) {
    Say (T 'Downloading Pond to {0}...' 'Pond \u3092\u30c0\u30a6\u30f3\u30ed\u30fc\u30c9\u4e2d: {0}...' $Dir)
    git clone --depth 1 -b $Ref "https://github.com/$Repo.git" $Dir
    if ($LASTEXITCODE -ne 0) { Fail (T 'git clone failed.' 'git clone \u306b\u5931\u6557\u3057\u307e\u3057\u305f\u3002') }
  } else {
    Say (T 'Downloading Pond to {0}...' 'Pond \u3092\u30c0\u30a6\u30f3\u30ed\u30fc\u30c9\u4e2d: {0}...' $Dir)
    $tmp = Join-Path $env:TEMP ("pond-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    $zip = Join-Path $tmp 'pond.zip'
    $kind = if ($Tag) { 'tags' } else { 'heads' }
    Invoke-WebRequest "https://codeload.github.com/$Repo/zip/refs/$kind/$Ref" -OutFile $zip -UseBasicParsing
    Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
    $src = Get-ChildItem -LiteralPath $tmp -Directory | Select-Object -First 1
    New-Item -ItemType Directory -Force -Path $Dir | Out-Null
    Get-ChildItem -LiteralPath $src.FullName -Force | Copy-Item -Destination $Dir -Recurse -Force
    Remove-Item -LiteralPath $tmp -Recurse -Force
    # Which version this is (a release tag, or the commit for a branch), so Pond can tell when a newer one is out
    if ($Tag) { Set-Content -LiteralPath (Join-Path $Dir '.pond-version') -Value $Tag -Encoding ascii }
    else { try { $sha = (Invoke-RestMethod "https://api.github.com/repos/$Repo/commits/$Branch" -Headers @{ 'User-Agent' = 'pond-installer' }).sha; if ($sha) { Set-Content -LiteralPath (Join-Path $Dir '.pond-version') -Value $sha -Encoding ascii } } catch { } }
  }
  Set-Location $Dir

  # 3) Configure
  # Setup makes the first login password and hands it over in this file; it's shown as the very last thing below.
  $pwFile = Join-Path ([IO.Path]::GetTempPath()) ('pond-pw-' + [guid]::NewGuid().ToString('N'))
  $env:POND_PASSWORD_FILE = $pwFile
  # An update keeps every setting: no questions, just new Python packages and the like.
  if ($Updating) { node scripts/setup.mjs --yes --update } elseif ($env:POND_NONINTERACTIVE) { node scripts/setup.mjs --yes } else { node scripts/setup.mjs }
  Remove-Item Env:POND_PASSWORD_FILE -ErrorAction SilentlyContinue

  # 4) Desktop shortcut
  try {
    $desk = [Environment]::GetFolderPath('Desktop')
    if ($desk) {
      $ws = New-Object -ComObject WScript.Shell
      $lnk = $ws.CreateShortcut((Join-Path $desk 'Pond.lnk'))
      $lnk.TargetPath = Join-Path $Dir 'start.bat'
      $lnk.WorkingDirectory = $Dir
      $ico = Join-Path $Dir 'public\icons\pond.ico'
      if (Test-Path $ico) { $lnk.IconLocation = $ico }
      $lnk.Save()
      Say (T 'Added a "Pond" shortcut to your desktop.' '\u30c7\u30b9\u30af\u30c8\u30c3\u30d7\u306b\u300cPond\u300d\u306e\u30b7\u30e7\u30fc\u30c8\u30ab\u30c3\u30c8\u3092\u4f5c\u308a\u307e\u3057\u305f\u3002')
    }
  } catch { }

  # 5) Start
  $port = 8787
  $line = Select-String -Path (Join-Path $Dir '.env') -Pattern '^PORT=(\d+)' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($line) { $port = [int]$line.Matches[0].Groups[1].Value }
  $running = $false
  try { $running = [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) } catch { }
  if ($running) {
    Say (T 'Pond is running on port {0} - close its window and start it again (desktop shortcut) to load this version.' 'Pond \u306f\u30dd\u30fc\u30c8 {0} \u3067\u8d77\u52d5\u4e2d\u3067\u3059\u3002\u3053\u306e\u7248\u3092\u8aad\u307f\u8fbc\u3080\u306b\u306f\u3001Pond \u306e\u7a93\u3092\u9589\u3058\u3066\u8d77\u52d5\u3057\u76f4\u3057\u3066\u304f\u3060\u3055\u3044\uff08\u30c7\u30b9\u30af\u30c8\u30c3\u30d7\u306e\u30b7\u30e7\u30fc\u30c8\u30ab\u30c3\u30c8\uff09\u3002' $port)
  } elseif ($env:POND_NO_START) {
    Say (T 'Installed. Start it with the desktop shortcut or {0}\start.bat' '\u30a4\u30f3\u30b9\u30c8\u30fc\u30eb\u5b8c\u4e86\u3002\u30c7\u30b9\u30af\u30c8\u30c3\u30d7\u306e\u30b7\u30e7\u30fc\u30c8\u30ab\u30c3\u30c8\u304b {0}\start.bat \u3067\u8d77\u52d5\u3057\u307e\u3059\u3002' $Dir)
  } else {
    Say (T 'Installed in {0} - starting Pond...' '{0} \u306b\u30a4\u30f3\u30b9\u30c8\u30fc\u30eb\u3057\u307e\u3057\u305f\u3002Pond \u3092\u8d77\u52d5\u3057\u307e\u3059...' $Dir)
    Start-Process -FilePath (Join-Path $Dir 'start.bat') -WorkingDirectory $Dir
  }

  # 6) The first login password, last, so nothing scrolls it away
  if (Test-Path -LiteralPath $pwFile) {
    $pw = (Get-Content -LiteralPath $pwFile -Raw).Trim()
    Remove-Item -LiteralPath $pwFile -Force -ErrorAction SilentlyContinue
    if ($pw) {
      Write-Host ''
      Write-Host ('  ' + (T 'Your Pond login password (shown once - write it down):' 'Pond \u306e\u30ed\u30b0\u30a4\u30f3\u30d1\u30b9\u30ef\u30fc\u30c9\uff08\u8868\u793a\u306f\u4eca\u56de\u3060\u3051\u3067\u3059\u3002\u63a7\u3048\u3066\u304a\u3044\u3066\u304f\u3060\u3055\u3044\uff09\uff1a')) -ForegroundColor Cyan
      Write-Host ''
      Write-Host ('      ' + $pw) -ForegroundColor Yellow
      Write-Host ''
      Write-Host ('  ' + (T 'Sign in at http://localhost:{0} - forgot it? Run node scripts/reset-password.mjs in {1}' 'http://localhost:{0} \u3067\u30b5\u30a4\u30f3\u30a4\u30f3 \u2014 \u5fd8\u308c\u305f\u3089 {1} \u3067 node scripts/reset-password.mjs \u3092\u5b9f\u884c' $port $Dir))
      Write-Host ''
    }
  }
  # 7) The phone steps, when setup made a Tailscale address
  $phoneFile = $pwFile + '.phone'
  if (Test-Path -LiteralPath $phoneFile) {
    $url = (Get-Content -LiteralPath $phoneFile -Raw).Trim()
    Remove-Item -LiteralPath $phoneFile -Force -ErrorAction SilentlyContinue
    if ($url) {
      Write-Host ('  ' + (T 'On your phone (anywhere):' '\u30b9\u30de\u30db\u304b\u3089\uff08\u5916\u51fa\u5148\u3067\u3082\uff09\uff1a')) -ForegroundColor Cyan
      Write-Host ('   1) ' + (T 'Install the Tailscale app and sign in with the same account' 'Tailscale \u30a2\u30d7\u30ea\u3092\u5165\u308c\u3066\u3001\u540c\u3058\u30a2\u30ab\u30a6\u30f3\u30c8\u3067\u30b5\u30a4\u30f3\u30a4\u30f3'))
      Write-Host ('   2) ' + (T 'Open {0}' '{0} \u3092\u958b\u304f' $url)) -ForegroundColor Yellow
      Write-Host ('   3) ' + (T 'Add it to your home screen (iPhone: Share > Add to Home Screen), open it from there, tap the bell' '\u30db\u30fc\u30e0\u753b\u9762\u306b\u8ffd\u52a0\u3057\u3066\uff08iPhone \u306f \u5171\u6709 >\u300c\u30db\u30fc\u30e0\u753b\u9762\u306b\u8ffd\u52a0\u300d\uff09\u3001\u305d\u3053\u304b\u3089\u958b\u3044\u3066\u30d9\u30eb\u3092\u30bf\u30c3\u30d7'))
      Write-Host ''
    }
  }
}
