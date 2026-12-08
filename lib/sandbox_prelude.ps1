# Pond's sandbox, PowerShell side: dot-sourced by the first line of every run_powershell script that runs in
# the sandbox (lib/powershell.js copies it next to the script).
#
# Windows PowerShell 5.1 looks at every folder from the drive's root down when it sets or compares locations,
# and the sandbox may not even look at C:\ or C:\Users. So in the sandbox Set-Location to the file root is
# denied ($PWD stays empty and relative paths land in C:\), and with a location set, Move-Item, Rename-Item and
# Remove-Item are denied for relative paths. Here:
#   - the file root becomes the PowerShell drive Pond:\ (PowerShell then looks no higher than the file root) and
#     the script starts there, in its working folder;
#   - Set-Location / Push-Location turn C:\...\<file root>\sub into Pond:\sub (a folder outside the file root
#     gets a drive of its own: Pond2:\, ...);
#   - Move-Item / Rename-Item / Remove-Item get the real path (C:\...) of relative and Pond:\ paths.
# A PowerShell that copes by itself (the check below) is left alone.

& {
  $cwd = [Environment]::CurrentDirectory.TrimEnd('\')
  try {
    Microsoft.PowerShell.Management\Set-Location -LiteralPath $cwd -ErrorAction Stop
    $null = $ExecutionContext.SessionState.Path.NormalizeRelativePath($cwd, '')
    return
  } catch { }

  # The FileSystem drive (not C:, D:, ...) with the longest root that holds $full, or nothing.
  function global:__PondDrive([string]$full) {
    $best = $null
    foreach ($d in Get-PSDrive -PSProvider FileSystem) {
      $r = $d.Root.TrimEnd('\')
      if ($d.Name.Length -gt 1 -and ($full.TrimEnd('\') + '\').StartsWith($r + '\', [StringComparison]::OrdinalIgnoreCase) -and
          (-not $best -or $r.Length -gt $best.Root.TrimEnd('\').Length)) { $best = $d }
    }
    $best
  }

  # mode 'drive': C:\...\<a Pond drive's root>\sub -> Pond:\sub, for Set-Location.
  # mode 'real':  sub\x.txt, Pond:\sub\x.txt -> C:\...\sub\x.txt, for the cmdlets that compare with the location.
  function global:__PondPath([string]$p, [string]$mode, [bool]$literal) {
    if (-not $p) { return $p }
    if ($mode -eq 'drive') {
      if ($p -notmatch '^[A-Za-z]:([\\/]|$)') { return $p }
      try { $full = [IO.Path]::GetFullPath($p) } catch { return $p }
      $d = __PondDrive $full
      if (-not $d) {
        try { $null = $ExecutionContext.SessionState.Path.NormalizeRelativePath($full, [IO.Path]::GetPathRoot($full)); return $p } catch { }
        if (-not [IO.Directory]::Exists($full)) { return $p }
        $n = 'Pond' + (@(Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Name -like 'Pond*' }).Count + 1)
        $d = New-PSDrive -Name $n -PSProvider FileSystem -Root $full -Scope Global
      }
      return $d.Name + ':\' + $full.TrimEnd('\').Substring($d.Root.TrimEnd('\').Length).TrimStart('\')
    }
    if ($p -match '^(?<n>[^\\/:]{2,}):(?<r>[\\/].*)?$') {
      $d = Get-PSDrive -Name $Matches.n -ErrorAction SilentlyContinue
      if (-not $d -or $d.Provider.Name -ne 'FileSystem') { return $p }
      $base = $d.Root
      $rel = ([string]$Matches.r).TrimStart('\', '/')
    } elseif ($p -match '^([\\/~]|[^\\/]+:)') {
      return $p
    } else {
      if ($PWD.Provider.Name -ne 'FileSystem') { return $p }
      $base = $PWD.ProviderPath
      $rel = $p
    }
    $raw = if ($rel) { $base.TrimEnd('\') + '\' + $rel } else { $base }
    if ($literal -or -not [System.Management.Automation.WildcardPattern]::ContainsWildcardCharacters($base)) {
      try { return [IO.Path]::GetFullPath($raw) } catch { return $raw }
    }
    $escaped = [System.Management.Automation.WildcardPattern]::Escape($base.TrimEnd('\'))
    if ($rel) { $escaped + '\' + $rel } else { $escaped }
  }

  # A proxy's bound parameters (changed in place), or one value from the pipeline (returned).
  function global:__PondFix($x, [string]$mode) {
    if ($x -is [System.Collections.IDictionary]) {
      foreach ($k in 'Path', 'LiteralPath') {
        if (-not $x.ContainsKey($k)) { continue }
        $v = $x[$k]
        if ($v -is [array]) { $x[$k] = @($v | ForEach-Object { __PondPath ([string]$_) $mode ($k -eq 'LiteralPath') }) }
        elseif ($null -ne $v) { $x[$k] = __PondPath ([string]$v) $mode ($k -eq 'LiteralPath') }
      }
      return
    }
    if ($x -is [string]) { return (__PondPath $x $mode $false) }
    $x
  }

  # The cmdlet under its own name, as a proxy function that fixes the paths first.
  foreach ($c in @(('Set-Location', 'drive'), ('Push-Location', 'drive'), ('Move-Item', 'real'), ('Rename-Item', 'real'), ('Remove-Item', 'real'))) {
    $meta = New-Object System.Management.Automation.CommandMetadata (Get-Command $c[0] -CommandType Cmdlet)
    $src = [System.Management.Automation.ProxyCommand]::Create($meta)
    $src = $src.Replace('$scriptCmd = {', "__PondFix `$PSBoundParameters '$($c[1])'; `$scriptCmd = {")
    $src = $src.Replace('.Process($_)', ".Process((__PondFix `$_ '$($c[1])'))")
    Set-Item -Path "function:global:$($c[0])" -Value ([scriptblock]::Create($src))
  }

  $root = ([string]$env:POND_FS_ROOT).TrimEnd('\')
  if (-not $root -or -not ($cwd + '\').StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { $root = $cwd }
  $null = New-PSDrive -Name Pond -PSProvider FileSystem -Root $root -Scope Global -ErrorAction Stop
  Microsoft.PowerShell.Management\Set-Location -LiteralPath ('Pond:\' + $cwd.Substring($root.Length).TrimStart('\')) -ErrorAction Stop
}
