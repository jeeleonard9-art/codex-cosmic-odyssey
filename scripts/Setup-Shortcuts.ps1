param(
  [switch]$EnableWatcher,
  [switch]$DisableWatcher,
  [switch]$CreateDesktopShortcut,
  [switch]$RemoveShortcuts
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Manager = Join-Path $Root "runtime\cosmic-manager.mjs"
$LauncherVbs = Join-Path $PSScriptRoot "launch-cosmic-codex.vbs"
$WatcherVbs = Join-Path $PSScriptRoot "watch-cosmic-codex.vbs"
$CompatLog = Join-Path $Root "logs\compat.log"
$DesktopLnk = Join-Path $env:USERPROFILE "Desktop\Codex · Cosmic Odyssey.lnk"
$StartDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Cosmic Odyssey"
$StartLnk = Join-Path $StartDir "Codex · Cosmic Odyssey.lnk"
$startupLnkPath = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Startup\CodexCosmicOdysseyWatcher.lnk"
$WatcherPidFile = Join-Path $Root "logs\watcher.pid"

function Get-NodeExe {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  throw "Node.js 20+ was not found on PATH. Install Node.js and re-run this script."
}

function Write-VbsFile([string]$Path, [string]$Content) {
  $utf16 = New-Object System.Text.UnicodeEncoding $false, $true
  [System.IO.File]::WriteAllText($Path, $Content, $utf16)
}

function Stop-CosmicWatcher {
  if (Test-Path $WatcherPidFile) {
    $watcherPid = (Get-Content -Path $WatcherPidFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim()
    if ($watcherPid -match '^\d+$') {
      Stop-Process -Id ([int]$watcherPid) -Force -ErrorAction SilentlyContinue
    }
    Remove-Item $WatcherPidFile -Force -ErrorAction SilentlyContinue
  }
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^(node|nodejs)\.exe$' -and $_.CommandLine -and $_.CommandLine -like '*cosmic-manager.mjs*watch*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if (-not (Test-Path $Manager)) {
  throw "Could not find runtime manager at $Manager"
}

if ($RemoveShortcuts) {
  foreach ($lnk in @($DesktopLnk, $StartLnk, $startupLnkPath)) {
    if (Test-Path $lnk) { Remove-Item $lnk -Force }
  }
  if (Test-Path $StartDir) {
    Remove-Item $StartDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  foreach ($vbs in @($LauncherVbs, $WatcherVbs)) {
    if (Test-Path $vbs) { Remove-Item $vbs -Force }
  }
  Stop-CosmicWatcher
  Write-Host "Removed Cosmic Odyssey shortcuts, generated launch scripts, and the startup watcher."
  return
}

$NodeExe = Get-NodeExe

$vbsLaunch = @"
Set shell = CreateObject("WScript.Shell")
cmd = """$NodeExe"" ""$Manager"" launch"
rc = shell.Run(cmd, 0, True)
If rc <> 0 Then
  MsgBox "Cosmic Odyssey failed to launch Codex (exit code " & rc & ")." & vbCrLf & "Check log: $CompatLog", 16, "Cosmic Odyssey Launcher"
End If
"@
Write-VbsFile -Path $LauncherVbs -Content $vbsLaunch

$vbsWatch = @"
Set shell = CreateObject("WScript.Shell")
shell.Run """$NodeExe"" ""$Manager"" watch", 0, False
"@
Write-VbsFile -Path $WatcherVbs -Content $vbsWatch

$ws = New-Object -ComObject WScript.Shell

if ($CreateDesktopShortcut -or (-not $EnableWatcher -and -not $DisableWatcher)) {
  $codexPkg = Get-AppxPackage OpenAI.Codex -ErrorAction SilentlyContinue | Select-Object -First 1
  $codexIcon = ""
  if ($codexPkg -and $codexPkg.InstallLocation) {
    $candidateIcon = Join-Path $codexPkg.InstallLocation "app\resources\chatgpt-app-dark.ico"
    if (Test-Path $candidateIcon) { $codexIcon = $candidateIcon }
  }

  $deskLnk = $ws.CreateShortcut($DesktopLnk)
  $deskLnk.TargetPath = "wscript.exe"
  $deskLnk.Arguments = """$LauncherVbs"""
  $deskLnk.WorkingDirectory = $Root
  if ($codexIcon) { $deskLnk.IconLocation = $codexIcon }
  $deskLnk.Description = "Launch Codex Desktop with Cosmic Odyssey theme"
  $deskLnk.Save()

  New-Item -ItemType Directory -Force -Path $StartDir | Out-Null
  $smLnk = $ws.CreateShortcut($StartLnk)
  $smLnk.TargetPath = "wscript.exe"
  $smLnk.Arguments = """$LauncherVbs"""
  $smLnk.WorkingDirectory = $Root
  if ($codexIcon) { $smLnk.IconLocation = $codexIcon }
  $smLnk.Description = "Launch Codex Desktop with Cosmic Odyssey theme"
  $smLnk.Save()
  Write-Host "Created Desktop & Start Menu Cosmic Odyssey launcher shortcuts."
}

if ($EnableWatcher) {
  $st = $ws.CreateShortcut($startupLnkPath)
  $st.TargetPath = "wscript.exe"
  $st.Arguments = """$WatcherVbs"""
  $st.WorkingDirectory = $Root
  $st.Description = "Cosmic Odyssey automatic watcher for Codex Desktop"
  $st.Save()
  Write-Host "Enabled Cosmic Odyssey startup auto-watcher: $startupLnkPath"
}

if ($DisableWatcher) {
  Stop-CosmicWatcher
  if (Test-Path $startupLnkPath) {
    Remove-Item $startupLnkPath -Force
    Write-Host "Disabled Cosmic Odyssey startup auto-watcher."
  } else {
    Write-Host "Startup auto-watcher was not enabled."
  }
}
