# Cosmic Odyssey · 星际漫游 — Codex Desktop Cosmic Theme

A deep-space nebula & interactive starfield theme skin for **OpenAI Codex Desktop (Windows 26.1120+)** that transforms the default bright interface into an immersive cosmic glass workspace — **without modifying any Codex core installation files (`WindowsApps` / `app.asar`) or altering native layout**.

## Features

- **4 Curated NASA Cosmic Backgrounds** *(2560×1440 WebP/JPG, locally pre-processed)*:
  - **Carina Nebula · Cosmic Cliffs** (JWST NIRCam — default)
  - **Lagoon Nebula · Cosmic Storm** (Hubble)
  - **Mystic Mountain · Infrared Pillars** (Hubble)
  - **Orion Nebula · Infrared Caverns** (Spitzer / WISE)
- **Interactive Canvas Starfield & Physics**:
  - 3-layer parallax stars with gentle twinkling & 4-point diffraction spikes
  - Drifting cosmic stardust motes & periodic shooting stars
  - Damped spatial parallax on mouse movement
  - Starlight proximity illumination halo & concentric gravitational water ripples on movement/clicks
  - Automatic pause on `document.hidden` and full `prefers-reduced-motion` support
- **Full Frosted Celestial Glass UI**:
  - Route-aware readability veils (`home`, `conversation`, `settings`, `system`)
  - Translucent frosted sidebar, navigation rail, `22px` native composer glass, code syntax highlighting, diff cards, popovers, settings, and `xterm.js` terminal
- **Non-Destructive & Auto-Compat Protection**:
  - Attaches via loopback Chrome DevTools Protocol (`9335` / `9229` / `9222`) using `Page.addScriptToEvaluateOnNewDocument` + runtime self-checks
  - Verifies Appx/`app.asar` version, pre-injection DOM contract, and post-injection WCAG contrast; auto-disables and cleanly restores the native Codex UI if a future update introduces breaking DOM changes

## Quick Start (Windows)

### Prerequisites
- **Windows 10/11** with **Codex Desktop (`OpenAI.Codex`)** installed
- **Node.js 20+** (for `fetch`, native `WebSocket`, and CLI management)

### 1. Clone & Create Desktop Launcher
```powershell
git clone https://github.com/jeeleonard9-art/codex-cosmic-odyssey.git
cd codex-cosmic-odyssey

# Create Desktop & Start Menu shortcuts ("Codex · Cosmic Odyssey.lnk")
powershell -ExecutionPolicy Bypass -File scripts\Setup-Shortcuts.ps1 -CreateDesktopShortcut

# Optional: enable background auto-watcher at Windows login
powershell -ExecutionPolicy Bypass -File scripts\CosmicOdyssey.ps1 autostart-on
```

### 2. Launch Codex with Cosmic Odyssey
Double-click **`Codex · Cosmic Odyssey`** on your Desktop, or run:
```powershell
node runtime/cosmic-manager.mjs launch
```

## Controls & Customization

### In-App Quick Control (`Alt + Shift + C`)
Press **`Alt + Shift + C`** inside Codex Desktop to toggle the floating control popover:
- Switch between the 4 NASA space backgrounds
- Toggle background scope (`全工作区星云` full workspace vs `仅主页展示` home-only)
- Switch starfield intensity (`静谧` quiet / `均衡` balanced / `璀璨` vivid)
- Temporarily restore the native Codex appearance

### CLI Commands
```powershell
# Launch or wake Codex and inject theme (use --relaunch to restart Codex cleanly)
node runtime/cosmic-manager.mjs launch
node runtime/cosmic-manager.mjs launch --relaunch

# Hot-enable or cleanly restore native white/light UI
node runtime/cosmic-manager.mjs enable
node runtime/cosmic-manager.mjs restore

# Switch NASA background / scope / starfield intensity
node runtime/cosmic-manager.mjs bg lagoon-storm        # carina-cliffs | lagoon-storm | mystic-mountain | orion-infrared
node runtime/cosmic-manager.mjs scope home             # workspace | home
node runtime/cosmic-manager.mjs intensity vivid        # quiet | balanced | vivid

# Status, compatibility check & baseline snapshot
node runtime/cosmic-manager.mjs status
node runtime/cosmic-manager.mjs compat
node runtime/cosmic-manager.mjs backup

# Disable Windows startup auto-watcher & restore native UI
powershell -ExecutionPolicy Bypass -File scripts\CosmicOdyssey.ps1 autostart-off
node runtime/cosmic-manager.mjs restore
```

## Project Structure

- `manifest.json` — Theme configuration, active background selection, target app compatibility metadata
- `theme/cosmic-odyssey.css` — Deep-space token overrides, route-specific veils, frosted glass surfaces, syntax & xterm styles
- `theme/cosmic-odyssey-runtime.js` — Canvas starfield/meteor/ripple engine, parallax, route observer, `Alt+Shift+C` popover, and self-watchdog
- `runtime/cosmic-manager.mjs` — CDP injector, launcher/relauncher, CLI controller, and watcher daemon
- `runtime/compat-check.mjs` — Static Appx/`app.asar` inspection, DOM contract verification, and contrast health probes
- `scripts/` — PowerShell wrappers & Windows shortcut setup
- `assets/backgrounds/` & `assets/sources.json` — Processed NASA photography and full source attribution

## NASA Imagery Credits

All space photography is sourced from the official [NASA Image and Video Library](https://images.nasa.gov/) (public domain / NASA media usage guidelines). Full NASA IDs and source URLs are documented in [`assets/sources.json`](assets/sources.json):

- `carina_nebula` — *Cosmic Cliffs in Carina Nebula* (STScI / JWST NIRCam)
- `GSFC_20171208_Archive_e000226` — *Hubble Peers into the Storm* (NASA GSFC / Hubble)
- `GSFC_20171208_Archive_e002058` — *Mystic Mountain in Infrared* (NASA GSFC / Hubble)
- `PIA25434` — *Orion Nebula in Infrared* (NASA JPL / Spitzer & WISE)

## License

[MIT](LICENSE)
