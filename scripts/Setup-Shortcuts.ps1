param(
  [switch]$EnableWatcher,
  [switch]$DisableWatcher,
  [switch]$CreateDesktopShortcut
)

$Root = Split-Path -Parent $PSScriptRoot
$Manager = Join-Path $Root "runtime\cosmic-manager.mjs"
$LauncherVbs = Join-Path $PSScriptRoot "launch-cosmic-codex.vbs"
$WatcherVbs = Join-Path $PSScriptRoot "watch-cosmic-codex.vbs"
$NodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $NodeExe) { $NodeExe = "node" }
$CompatLog = Join-Path $Root "logs\compat.log"

$vbsLaunch = @"
Set shell = CreateObject("WScript.Shell")
cmd = """$NodeExe"" ""$Manager"" launch"
rc = shell.Run(cmd, 0, True)
If rc <> 0 Then
  MsgBox "Cosmic Odyssey failed to launch Codex (exit code " & rc & ")." & vbCrLf & "Check log: $CompatLog", 16, "Cosmic Odyssey Launcher"
End If
"@
Set-Content -Path $LauncherVbs -Value $vbsLaunch -Encoding ASCII

$vbsWatch = @"
Set shell = CreateObject("WScript.Shell")
shell.Run """$NodeExe"" ""$Manager"" watch", 0, False
"@
Set-Content -Path $WatcherVbs -Value $vbsWatch -Encoding ASCII

$ws = New-Object -ComObject WScript.Shell

if ($CreateDesktopShortcut -or (-not $EnableWatcher -and -not $DisableWatcher)) {
  $codexPkg = Get-AppxPackage OpenAI.Codex -ErrorAction SilentlyContinue | Select-Object -First 1
  $codexIcon = if ($codexPkg -and $codexPkg.InstallLocation) {
    Join-Path $codexPkg.InstallLocation "app\resources\chatgpt-app-dark.ico"
  } else {
    ""
  }
  $deskLnk = $ws.CreateShortcut("$env:USERPROFILE\Desktop\Codex · Cosmic Odyssey.lnk")
  $deskLnk.TargetPath = "wscript.exe"
  $deskLnk.Arguments = """$LauncherVbs"""
  $deskLnk.WorkingDirectory = $Root
  if (Test-Path $codexIcon) { $deskLnk.IconLocation = $codexIcon }
  $deskLnk.Description = "Launch Codex Desktop with Cosmic Odyssey theme"
  $deskLnk.Save()

  $startDir = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Cosmic Odyssey"
  New-Item -ItemType Directory -Force -Path $startDir | Out-Null
  $smLnk = $ws.CreateShortcut("$startDir\Codex · Cosmic Odyssey.lnk")
  $smLnk.TargetPath = "wscript.exe"
  $smLnk.Arguments = """$LauncherVbs"""
  $smLnk.WorkingDirectory = $Root
  if (Test-Path $codexIcon) { $smLnk.IconLocation = $codexIcon }
  $smLnk.Save()
  Write-Host "Created Desktop & Start Menu Cosmic Odyssey launcher shortcuts."
}

$startupLnkPath = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup\CodexCosmicOdysseyWatcher.lnk"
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
  if (Test-Path $startupLnkPath) {
    Remove-Item $startupLnkPath -Force
    Write-Host "Disabled Cosmic Odyssey startup auto-watcher."
  } else {
    Write-Host "Startup auto-watcher was not enabled."
  }
}
