param(
  [switch]$PurgeRuntimeData
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Manager = Join-Path $Root "runtime\cosmic-manager.mjs"
$SetupScript = Join-Path $PSScriptRoot "Setup-Shortcuts.ps1"

Write-Host "Uninstalling Cosmic Odyssey launchers. Codex installation files are left untouched."

if (Get-Command node -ErrorAction SilentlyContinue) {
  try {
    & node $Manager uninstall
  } catch {
    Write-Warning "Could not restore the live Codex UI automatically: $($_.Exception.Message)"
    Write-Warning "If Codex is open, run: node runtime/cosmic-manager.mjs restore"
  }
} else {
  Write-Warning "Node.js was not found; skipped live theme restore. Close Codex or run restore later if the theme is still visible."
}

& $SetupScript -RemoveShortcuts

if ($PurgeRuntimeData) {
  foreach ($dir in @((Join-Path $Root "logs"), (Join-Path $Root "backups"))) {
    if (Test-Path $dir) {
      Remove-Item $dir -Recurse -Force
    }
  }
  Write-Host "Removed local logs/ and backups/ runtime data."
} else {
  Write-Host "Left backups/ and logs/ in place. Re-run with -PurgeRuntimeData to delete them."
}

Write-Host "Cosmic Odyssey shortcuts and watcher have been removed. You can keep using the stock Codex Desktop app."
