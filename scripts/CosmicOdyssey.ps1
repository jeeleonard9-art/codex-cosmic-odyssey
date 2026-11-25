param(
  [Parameter(Position = 0)]
  [string]$Action = "status",
  [Parameter(Position = 1)]
  [string]$Arg = ""
)

$Root = Split-Path -Parent $PSScriptRoot
$Manager = Join-Path $Root "runtime\cosmic-manager.mjs"
$SetupScript = Join-Path $PSScriptRoot "Setup-Shortcuts.ps1"

switch ($Action.ToLower()) {
  "autostart-on" {
    & $SetupScript -EnableWatcher
    break
  }
  "autostart-off" {
    & $SetupScript -DisableWatcher
    break
  }
  default {
    if ($Arg) {
      node $Manager $Action $Arg
    } else {
      node $Manager $Action
    }
  }
}
