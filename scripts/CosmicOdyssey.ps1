param(
  [Parameter(Position = 0)]
  [string]$Action = "status",
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$Rest
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Manager = Join-Path $Root "runtime\cosmic-manager.mjs"
$SetupScript = Join-Path $PSScriptRoot "Setup-Shortcuts.ps1"
$UninstallScript = Join-Path $PSScriptRoot "Uninstall.ps1"

function Assert-Node {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw "Node.js 20+ was not found on PATH. Install Node.js and re-run this script."
  }
}

switch ($Action.ToLower()) {
  "autostart-on" {
    & $SetupScript -EnableWatcher
    exit $LASTEXITCODE
  }
  "autostart-off" {
    & $SetupScript -DisableWatcher
    exit $LASTEXITCODE
  }
  "shortcuts" {
    & $SetupScript -CreateDesktopShortcut
    exit $LASTEXITCODE
  }
  "uninstall" {
    & $UninstallScript @Rest
    exit $LASTEXITCODE
  }
  "help" {
    Assert-Node
    & node $Manager help
    exit $LASTEXITCODE
  }
  default {
    Assert-Node
    if (-not (Test-Path $Manager)) {
      throw "Could not find runtime manager at $Manager"
    }
    $nodeArgs = @($Manager, $Action)
    if ($Rest) { $nodeArgs += $Rest }
    & node @nodeArgs
    exit $LASTEXITCODE
  }
}
