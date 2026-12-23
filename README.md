# 🌙 Moondrive

A modern, sandboxed **drive organiser** built with Electron. Scan your disks,
watch your files bloom into a navigable **node graph** sized by weight and
coloured by type, then declutter with confidence — with an **AI assistant**
(your **ChatGPT subscription** or **Google Gemini**) advising you on what to keep,
archive, or delete.

Black-and-blue dashboard, smooth animations, and safety-first deletions (every
removal goes to your system Trash, never a hard delete).

![Electron](https://img.shields.io/badge/Electron-2B2E3A?logo=electron&logoColor=9FEAF9)
![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?logo=javascript&logoColor=black)
![Gemini](https://img.shields.io/badge/Google%20Gemini-8E75B2?logo=googlegemini&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-green.svg)

![Moondrive graph view](docs/graph.png)

---

## Features

- **📊 Node-graph visualiser** — a live, force-directed galaxy of your files.
  Nodes are sized by byte-weight and coloured by category (video, image, audio,
  documents, code, archives, executables…). Pan, zoom, drag nodes, and
  **double-click a folder to drill into it**; breadcrumbs let you jump back out.
- **▦ Treemap view** — a squarified space-filling map of the current folder, the
  classic "where did my disk go" view. Shares the same drill-in navigation as
  the graph; click a tile to inspect, double-click a folder to descend.
- **✏️ Rename & move** — rename any file or folder in place, or move it into
  another granted folder, straight from the details panel (sandbox-enforced).
- **↻ Scan history** — every scan is recorded, so you can watch a folder's size
  trend over time. Each entry shows a sparkline, the size delta since the last
  scan of that path, and a one-click rescan.
- **Δ What changed** — compares the current scan with the previous scan of the
  same folder: net change, new / removed / grown / shrunk items, and a
  folder-by-folder drill-down to find where the space went.
- **🔍 Deep, fast, correct scanner** — engineered for large drives:
  - **Native fast scan on Windows** — a tiny `FindFirstFileEx` enumerator
    (compiled once, cached) reads sizes and timestamps straight from directory
    listings instead of opening every file. ~**10× faster**: 440k files /
    70k folders in ~6 s vs ~72 s with per-file `stat`. Falls back to the
    portable scanner automatically if it can't start.
  - **Bounded-concurrency I/O** (a semaphore keeps many `readdir`/`stat` calls
    in flight without exhausting file descriptors) — dramatically faster on real
    drives where per-file latency dominates.
  - **Optional worker-thread parallelism** — splits top-level subtrees across
    CPU cores for even more throughput on many-core machines.
  - **Saved scans** — every finished scan is stored on disk (compact, gzipped:
    ~5 MB for 440k files, reloads in ~0.5 s). The app reopens your last scan on
    launch, and clicking a folder opens its saved scan instead of rescanning;
    a banner shows how old it is with a one-click **Rescan**.
  - **Scan queue** — start scans of several folders or drives at once; they run
    one after another (shown in the sidebar card, removable) and each is saved.
  - **Background scanning** — scans never block the UI. A status card in the
    sidebar shows live progress on every page, so you can keep using the rest
    of the app (or cancel) while a drive is indexed.
  - **Progressive rendering** — the graph and treemap fill in *live* as
    subtrees complete, instead of waiting for the whole scan.
  - **Lazy tree over IPC** — the full tree stays in the main process; the UI
    receives only the level it's showing and fetches deeper levels on demand, so
    memory and IPC stay bounded even at millions of files.
  - **Incremental "fast rescan"** — reuses folders whose timestamp is unchanged,
    making repeat scans of a mostly-static drive near-instant.
  - **Correct accounting** — a bounded min-heap for top-largest tracking,
    hardlink/inode dedup (a hardlinked file's bytes count once), on-disk
    *allocated* size alongside logical size, and access/modify times.
  - **Boundary guarding** — skips recycle bins and pseudo filesystems
    (`/proc`, `/sys`, `System Volume Information`…), with an optional
    stay-on-one-drive mode so it won't wander into network mounts.
  - Streams live progress, tolerates permission errors, and skips symlinks by
    default. An optional **drive watcher** nudges you to rescan when the folder
    changes.
- **🗂 Largest files & duplicate finder** — instantly surface the biggest space
  hogs, and detect duplicate files (grouped by size + content fingerprint) with
  a one-click "reclaimable space" estimate.
- **🤖 AI assistant (ChatGPT or Gemini)** — **sign in with your ChatGPT
  Plus/Pro/Team account** (no API key, no extra billing; replies stream in
  live), import an existing Codex CLI login, or use a Gemini API key. Chat
  about how to organise your drive from the floating **Ask AI** pill at the
  bottom of the window (**Ctrl+J** — drag it anywhere, double-click to reset,
  hide it in Settings). The model list loads from your ChatGPT plan. It sees only *aggregate* stats and the *names* of your largest
  items — **never file contents**.
- **✨ Organize a folder (AI, questions first)** — select any folder (or use
  *Organize this folder…* in the details panel). The AI looks at what's inside
  and asks 2–4 questions — group similar files? what is this folder for? keep
  that project intact? — then shows the **current and proposed layouts side by
  side**, with a checkbox per move. Moves never overwrite anything, system and
  program folders are off limits, and **Undo** puts everything back.
- **⏰ Scheduled scans** — on *Scan history*, schedule rescans per folder (every
  few hours, daily or on chosen weekdays). Missed runs catch up after launch.
- **⛁ Versioned backups** — the *Backups* page keeps dated snapshot folders of a
  folder on another drive, on a schedule. Unchanged files are hard-linked to the
  previous snapshot, so each backup only takes the space of what changed; keep the
  last *N*. Every snapshot is a plain folder you can open in Explorer.
- **Runs in the tray** — closing the window keeps Moondrive (and its schedules)
  running in the tray; optionally start with Windows. Both are in Settings.
- **🔌 MCP server** — Claude Desktop, Codex, Cursor and other MCP apps can ask
  about your drives using Moondrive's saved scans (sizes, largest files, search,
  junk, duplicates, history). Read-only. *Settings → MCP server* adds it to Claude
  Desktop in one click or copies the config.
- **🧹 Junk & cache scanner** — instantly flags reclaimable clutter over the
  scanned tree (no extra disk I/O): dependency caches (`node_modules`), build
  artifacts (`build`/`dist`/`target`/`.next`…), temp files, logs, backups,
  incomplete downloads, and system clutter (`.DS_Store`, `Thumbs.db`). Grouped by
  type with a reclaimable-space total; select and trash.
- **⭳ App updates (Windows / winget)** — check for available package upgrades
  via `winget`, pick exactly which apps to update, and upgrade them silently
  with live console output. Or upgrade everything in one click.
- **⏻ Startup-app manager (Windows)** — see everything that launches at boot
  (registry Run keys + startup folders, per-user and machine-wide) and flip each
  on/off with a toggle. Uses the same non-destructive StartupApproved mechanism
  as Task Manager — it never deletes your Run entries or shortcuts.
- **🗑 App uninstaller (Windows)** — lists everything in "Add/Remove Programs"
  (read from the registry Uninstall keys, not just winget packages), sorted by
  size with a filter box, and uninstalls via each app's own uninstaller
  (silent/MSI-aware where possible). For safety the main process caches the list
  and uninstalls **by id** — the renderer never handles a raw command line.
- **🛡 Sandboxed by design** — Moondrive can only read or modify folders you
  explicitly grant. There's an optional, clearly-warned "grant root access" for
  power users. Every filesystem mutation passes through a single allow-list gate
  in the main process.
- **🗑 Safe deletions** — files are moved to the system Trash (restorable), with
  a confirmation step and multi-select trashing from the lists.
- **🎨 Modern UI** — black/blue glassy dashboard, glowing nodes, fluid
  transitions, toasts, and a keyboard-friendly modal system.

See [ROADMAP.md](ROADMAP.md) for planned features (storage alerts, drive health,
similar photos, folder rules and more).

## Architecture

```
src/
├── main/                 Electron main process (Node — full filesystem access)
│   ├── main.js           App lifecycle + all IPC handlers (sandbox-gated)
│   ├── scanner.js        Recursive, cancellable scan + duplicate detection
│   ├── gemini.js         Minimal Gemini REST client + privacy-safe summariser
│   ├── chatgpt.js        "Sign in with ChatGPT" (OAuth PKCE) + streaming Responses client
│   ├── win-fast-scan.js  Windows native fast scanner (drop-in for ScanSession)
│   ├── scan-cache.js     Saved scans: compact gzipped tree snapshots on disk
│   ├── win-fast-scan.ps1 FindFirstFileEx enumerator, compiled once to a cached DLL
│   ├── system-tools.js   winget upgrades + Windows startup/uninstall management
│   ├── parallel-scan.js  Worker-pool scanner (splits subtrees across threads)
│   ├── scanner-worker.js Worker entry point for a single subtree scan
│   └── store.js          Local JSON settings + the sandbox allow-list gate
├── preload/
│   └── preload.js        contextBridge — the only surface the UI can touch
└── renderer/             Sandboxed UI (no Node access)
    ├── index.html        Dashboard layout
    ├── styles.css        Black & blue theme + animations
    ├── motion.js         GSAP animation layer (respects reduce-motion)
    ├── graph.js          Canvas force-directed node graph (MoonGraph)
    ├── treemap.js        Squarified treemap on canvas (MoonTreemap)
    └── renderer.js        App logic, views, navigation, AI chat
```

### Security model

- `contextIsolation: true`, `nodeIntegration: false` — the renderer has **no**
  direct access to `fs`, `path`, or Node. It talks to the main process only
  through the narrow `window.moondrive` API defined in the preload.
- Every filesystem-mutating IPC handler re-validates its target against the
  sandbox allow-list (`Store.isPathAllowed`), which correctly rejects
  sibling-prefix tricks (e.g. `/data-evil` is **not** inside `/data`).
- Deletions use Electron's `shell.trashItem` — items go to the OS Trash and can
  be restored.
- A strict Content-Security-Policy is set on the renderer document.

## Getting started

```bash
npm install     # installs Electron
npm start       # launch the app
npm run dev     # launch with DevTools open
```

> **Note:** `npm install` downloads the Electron binary from GitHub releases.
> In network-restricted environments that download may be blocked; run it on a
> machine with normal outbound access.

### Using the AI assistant

Open **Settings → AI provider** and pick one:

- **ChatGPT** — click **Sign in with ChatGPT**, finish the sign-in in your
  browser, and you're done. Requests count against your ChatGPT plan's usage
  (the same sign-in the open-source Codex CLI uses; if you're already signed in
  to Codex you can import that login instead). Tokens are stored locally and
  refreshed automatically; **Disconnect** forgets them.
- **Gemini** — get a free API key from
  [Google AI Studio](https://aistudio.google.com/apikey), paste it, pick a
  model, and save.

Then press **Ctrl+J** (or click the **Ask AI** pill) and ask away. With
ChatGPT, pick a model from the list your plan offers, or leave it on **Auto**.

### Animations

UI motion is powered by [GSAP](https://gsap.com) (bundled locally, works
offline): an intro reveal, view transitions, staggered list rows, count-up
stats, and spring-in dialogs and chat bubbles. By default it follows your
system's reduce-motion setting (Windows: *Settings → Accessibility → Visual
effects → Animation effects*). Override it under **Settings → Appearance →
Animations**.

### Keyboard shortcuts

| Keys | Action |
| --- | --- |
| `Ctrl` + `1`…`9` | Switch view (Graph, Treemap, Largest, History, Duplicates, Junk, AI, Updates, Startup) |
| `Ctrl` + `,` | Settings |
| `Ctrl` + `R` | Rescan the current folder |
| `Backspace` / `Alt` + `↑` | Go up a folder |
| `Esc` | Close dialog / cancel a running scan |

### Packaging

```bash
npm run pack    # unpacked build in release/
npm run dist    # installable build (AppImage / NSIS / dmg) via electron-builder
```

## How the graph works

Each scanned folder becomes a central **hub**; its children orbit it as glowing
nodes. Node radius scales with `√(size)` so both huge and tiny items stay
visible, and colour encodes the file category. A lightweight physics loop
(gravity + pairwise repulsion + collision separation) keeps the layout tidy and
alive. When a folder has hundreds of children, the long tail is bundled into a
single "+N smaller items" node you can expand.

## Privacy

Moondrive runs entirely on your machine. The only network calls it makes are to
the AI provider you chose (OpenAI/ChatGPT or Google Gemini) — and only when you
use the assistant or auto-organize, sending only aggregate statistics and
file/folder **names and locations**, never contents. The full
[privacy policy](https://ahsan.live/moondrive/privacy/) lists every connection. Your API key, ChatGPT sign-in tokens and
granted-folder list are stored in a local JSON settings file; the tokens never
leave the main process.

## License

[MIT](LICENSE)

## Author

Built by **Ahsan Nawazish** — AI / ML Engineer. A systems-focused desktop project: concurrency-tuned scanning, IPC architecture, security sandboxing, and hand-rolled Canvas visualizations.
[Portfolio](https://ahsan.live) · [LinkedIn](https://linkedin.com/in/anawazish) · [GitHub](https://github.com/innoce9t)

## Moondrive for Windows (Rust)

`src-tauri/` holds the Rust (Tauri) version of the app. It uses the same interface and data files as the Electron one.

Install on Windows:

```powershell
irm https://raw.githubusercontent.com/innoce9t/Moondrive/main/install.ps1 | iex
```

The same code also makes the Microsoft Store version; see [store/README.md](store/README.md).

`node scripts/smoke-test.mjs <moondrive.exe>` runs the app on a throwaway folder and checks its features.

Build it with `npm run tauri:build` (needs Rust and `TAURI_SIGNING_PRIVATE_KEY`). Pushing a tag such as `v2.0.0` publishes a release that installed copies update from. The web page at [ahsan.live/moondrive](https://ahsan.live/moondrive/) is built from `site/`.
