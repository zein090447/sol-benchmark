# sol — benchmark utility

A small desktop-style app for the **actiVIty bench kit**: pick builds, run the bench,
watch live progress, and read per-run reports. The bench kit is bundled in this repo
under `kit/`, so a fresh clone is ready to go.

![sol](app/screenshot.png)

## What it does

- **Home** — start a benchmark with your run code, watch live progress, see the latest
  stats (avg FPS, 1% lows, frame time), a frametime graph of the last run, and a table
  of recent runs. Click any run to open its report.
- **Kit settings** — point sol at the kit folder (bundled by default), browse to another
  kit, and edit the benchmark queue (one build per line) with validation and reload guards.
- **Builds** — the build library is synced from [activity.wtf](https://activity.wtf)
  (repos, scores and benchmark info) and falls back to the kit's `builds\catalog.txt` when
  offline. Install builds with the kit's own Setup window, add/remove queue entries, import
  another git repo, and keep local builds by folder reference.
- **Settings** — light/dark/system theme, accent colors (presets or any hex), UI language
  (English, Spanish, German, French), results folder, notification and auto-open-report
  toggles. Everything is saved to `data/config.json` and restored on launch.

sol talks to the kit exactly the way the kit expects: it launches `Start-Bench.ps1`,
tracks `results\done.txt` and the kit's log for live progress, honors the kit's `STOP`
file for graceful stops, and archives finished results to `old-results\` when you start
a new bench — the same conventions the kit uses on its own.

## Requirements

- **Windows** with [Node.js](https://nodejs.org) 18 or newer (PowerShell and .NET are
  used by the kit itself)
- A copy of the game you want to benchmark — the kit does not include any game files

## Run it

Double-click **`start.cmd`**, or from a terminal:

```
npm start
```

The app starts a local server (default `http://127.0.0.1:4173`) and opens itself in its
own app-style window (Chrome/Edge `--app`). No install step, no build step, no other
dependencies.

The first thing to do inside sol is on **Kit settings**: if the bundled kit hasn't been
set up yet, click **Open kit Setup** and follow the kit's own setup to point it at your
game and pick the builds you want to bench.

## How a bench works

1. **Queue** — Kit settings (or the kit's Setup) writes `kit\queue.txt`; each line is
   one build, benched on Series S and Series X.
2. **Start** — Home → *Start benchmark*, optionally with your run code
   (`AV-XXXX-XXXX`).
3. **While it runs** — Home shows progress and a stop button (the bench finishes the
   run it's on, then stops). *Live log* shows the kit's output and per-run progress.
4. **After** — sol opens/exports an HTML report for the last run to your results folder
   (default `C:\sol\Results`), and Home shows the latest run's stats and frametime graph.

Until the kit records its first result, Home shows an empty state explaining what to do next.

## Repo layout

```
server.js       zero-dependency local server + API (kit inspection, job monitor, reports)
start.cmd       double-click launcher
app/            the interface (vanilla JS + CSS, no framework)
app/i18n/        English, Spanish, German, French
kit/            the actiVIty bench kit (bundled)
data/           your settings (created on first run, gitignored)
```

## Notes

- Settings live in `data/config.json` (gitignored). Delete that file to reset sol.
- The build library pulls repos from `https://activity.wtf/api/builds` and caches the last
  payload in `data\activity-builds.json` (refreshed every 10 minutes, manual refresh on the
  Builds page, failed fetches retried at most once a minute). Offline, sol shows the kit
  catalog instead.
- The kit writes results under `kit\results\`, zips under `kit\zips\`, and archived
  benches under `kit\old-results\`.
- `node server.js --no-open` starts without opening a window; the port bumps up
  automatically if 4173 is taken.
