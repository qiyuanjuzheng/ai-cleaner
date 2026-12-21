**[English](README.md) | [简体中文](README.zh-CN.md)**

# AI Cleaner

**The Cleaner for the AI Era** — a cross-platform desktop space checkup, safe cleaner, and uninstaller for **macOS, Windows, and Linux**, built with Tauri 2, Rust, and React 19.

One parallel read-only checkup across the four storage hotspots of the AI era: **AI clients & community plugins**, **project sessions & Agent Git worktrees**, **developer toolchain caches (Dev Caches)**, and **Skills & MCP inventory**. Every file cleanup and file-based uninstall moves targets to the OS Trash / Recycle Bin — never permanent deletion.

[Download Latest Release](https://github.com/qiyuanjuzheng/ai-cleaner/releases/latest) · [Website](https://qiyuanjuzheng.github.io/ai-cleaner/) · [Supported Clients](#supported-clients) · [Client Plugins](#5-client-plugins--extensions) · [Development & Build](#development--build)

---

## Highlights

- **Unified 4-Domain Space Checkup & Safe One-Click Clean**: Scans **AI Clients**, **Project Space / Git Worktrees**, **Dev Caches**, and **Skills & MCP Inventory** in parallel on a single scan, surfacing a cross-domain reclaimable bill with one-click safe bucket cleanup and instant drill-down into details.
- **Built-in AI Clients + Growing Signed Plugin Ecosystem**: Covers mainstream international, China-market, and open-source AI clients out of the box across macOS, Windows, and Linux, plus dozens more installable in one click via the **Ed25519-verified** Community Registry (`qiyuanjuzheng/ai-cleaner-plugins`) and zero-code JSON **Client Pack v1** extensions.
- **Three-Tier Safety & Trash-Only Recovery**: Classifies items into **Recommended**, **Review Suggested**, and **Not Recommended**. Credentials, login state, and primary databases are hard-locked; every file removal goes through the system Trash / Recycle Bin with TOCTOU re-verification.
- **Project Space, Agent Worktrees & Dev Caches**: Groups sessions by workspace project with **Protect Project** locks, safely scans dynamic agent workspaces and Git worktrees (Cursor, Codex, Windsurf, OpenCode, Multica, T3 Code), and reclaims Python / JS / Rust / Homebrew developer caches and Cargo `target/` directories.
- **Skills & MCP Inventory + Allowlist Uninstaller**: Audits Skills and MCP configurations across AI clients to dedupe redundant copies, clear dangling symlinks, and diagnose broken MCP commands; tiered uninstaller removes app binaries / CLI packages and leftovers safely without shell interpolation or `sudo`.
- **Live Trilingual UI & Adaptive Themes**: Instant switching between **Follow System**, **English**, **简体中文**, and **日本語** (including live native menus) without restart or rescan, paired with **Frosted Light**, **Aurora Dark**, **Follow System**, and seasonal **Kiroween** themes.

---

## Interface Showcase

### Space Overview (Frosted Light)

Three-tier storage ring gauge, detected clients sidebar, category/age/sort filters, real-time search, and a docked Startup Disk status bar.

![Space Overview in Frosted Light](docs/screenshots/scan-results.png)

### Move to Trash Confirmation (Aurora Dark)

Review every item grouped by client, full paths, total size, and OS-specific recovery instructions before moving files to Trash / Recycle Bin.

![Move to Trash Confirmation in Aurora Dark](docs/screenshots/trash-confirmation.png)

### Cleanup History & Trends (Aurora Dark)

Track cumulative and daily reclaimed space (weekly aggregation beyond 180 days), per-client rankings, and paginated cleanup logs.

![Cleanup History and Client Ranking](docs/screenshots/cleanup-trends.png)

### Client Plugins & Extensions

Manage installed packs, toggle any built-in client pack on or off, browse the Community Registry, or import local plugin folders and `manifest.json` files.

![Client Plugins Management View](docs/screenshots/plugins.png)

### Seasonal Theme — Kiroween

Automatically available every year from October 25 to December 15 with midnight plum, pumpkin amber, spectral mint, and Kiro ghost decorations.

![Kiroween Seasonal Theme](docs/screenshots/kiroween-theme.png)

---

## Download & Install

Download the installer for your OS from [GitHub Releases](https://github.com/qiyuanjuzheng/ai-cleaner/releases/latest) (each release includes `SHA256SUMS.txt` checksums):

| Platform | Package Format | Notes |
| --- | --- | --- |
| **macOS 14.0+** | Universal DMG (`.dmg`) | Apple Silicon + Intel; drag **AI Cleaner.app** into Applications. |
| **Windows x64** | NSIS Installer (`.exe`) / MSI (`.msi`) | Standard user-level installation. |
| **Linux x64** | `.deb` / `.rpm` / `.AppImage` | Pick the format matching your distribution. |

### In-App Updates

- **Silent startup check**: AI Cleaner checks for updates automatically shortly after launch and only opens the update dialog when a newer version is available, displaying version-range release notes.
- **Manual check**: Trigger anytime from the native OS menu (**AI Cleaner → Check for Updates…** on macOS; **Help → Check for Updates…** on Windows and Linux).
- **Signature verification**: macOS, Windows, and Linux AppImage downloads are signature-verified before applying. Linux DEB and RPM users are directed to GitHub Releases to download the new package.

> **First-launch signing notice**: macOS builds use ad-hoc signing and may require confirmation under **System Settings → Privacy & Security** on first launch. Windows installers do not include Authenticode signing and may display an "unknown publisher" prompt (devices with Smart App Control enabled may block execution).

---

## Interface Tour & Workflow

### Navigation & Controls

- **Top Toolbar**: Live language switcher (`EN` / `中文` / `日本語` / Follow System), Theme panel with preview cards, and **Rescan** (`⌘R` / `Ctrl+R`).
- **Sidebar**:
  - **Overview**: **Space Overview** (Unified 4-Domain Checkup & Safe Clean), **Project Space**, **Worktrees**, **Dev Caches**, **Skills & MCP**, **Cleanup History** (`⌘2` / `Ctrl+2`), **Excluded** (`⌘3` / `Ctrl+3`), and **Client Plugins**.
  - **AI Clients**: Detected built-in and plugin clients with live reclaimable sizes and themed brand logos.
  - **System Temp**: *Other AI Temp Files (`/tmp`)* and *Unattributed `/tmp` Temp Items* (shown when entries are found).
  - **Bottom Status Bar**: Docked Startup Disk / System Drive free space gauge and last scan timestamp.

### Typical Workflow

1. **Scan**: Click **Start Scan** on the home screen (or press `⌘R` / `Ctrl+R`). The orbital scanner plays detected clients live as Core measures them.
2. **Filter & Inspect**: Browse **Space Overview** or select a single client. Filter by category (`Sessions`, `Cache`, `Temp`, `Logs`, `Protected`), age (`7d / 30d / 90d+`), cleanup tier, sort order, or search by name, session title, summary, project, or path (localized search hints work in both English and Chinese). Click truncated session rows to inspect the full title, reveal items in Finder / File Explorer / File Manager, copy paths, or exclude items you want skipped permanently.
3. **Select & Move to Trash**: Click **Select Recommended** for one-click safe selection, use group-level **Select All / Deselect All** in **Review Suggested** (linked with active filters), or check items individually. Click **Move to Trash / Recycle Bin** to review the confirmation modal. After trashing, totals and lists update in place without forcing a full rescan.
4. **Track History or Uninstall**: Inspect reclaimed space trends in **Cleanup History**, or click **Uninstall…** in a client's detail header to launch the tiered uninstall wizard.

### Keyboard Shortcuts

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Start / Rescan | `⌘R` | `Ctrl+R` |
| Select All Visible (eligible items) | `⌥⌘A` | `Ctrl+Alt+A` |
| Open Cleanup History | `⌘2` | `Ctrl+2` |
| Open Excluded Items | `⌘3` | `Ctrl+3` |

---

## Core Capabilities

### 1. Three-Tier Cleanup Classification

| Tier | Typical Items | Selection Rules |
| --- | --- | --- |
| **Recommended** | Caches, logs, AI temp files unmodified for over 24 hours, updater caches | One-click **Select Recommended** applies to the current client or system temp view. Space Overview covers all clients and system temp. |
| **Review Suggested** | Chat sessions (including sessions & archives older than 14 days), task outputs, snapshots, rebuildable indexes, dynamic task workspaces & Git worktrees, temp items modified within 24 hours, unattributed `/tmp` items | Supports group-level **Select All / Deselect All** and batch select/invert (linked with search and age filters). Recently modified temp items (<24h), unattributed `/tmp` items, and dynamic task workspaces / Git worktrees are **manual-only** — all batch operations skip them automatically. |
| **Not Recommended** | Credentials, login state, primary databases, extensions/plugins, model weights | Shows the exact protection reason inline. Credentials and primary databases are hard-locked; overridable items (e.g., extensions, model weights) require two explicit risk confirmations. |

### 2. Project Sessions, Task Workspaces & Exclusions

- **Project-Grouped Sessions & Project Locks**: In the `Sessions` category, chat sessions default to grouping by workspace project (with expand/collapse per project and group selection). Click **Projects** in a client view to open the dedicated split-pane **Project Sessions** manager, inspect sessions for the current client or across all clients, and toggle **Protect Project** locks — locked projects are re-verified before trashing and skipped during client uninstall.
- **Dynamic Task Workspaces & Git Worktree Safety**: Built-in support (`mode: "taskWorkspaces"`) for **Cursor**, **Codex**, **Windsurf**, **OpenCode**, **Multica**, and **T3 Code** automatically inspects Git worktrees for uncommitted changes and active lock states, requires manual per-item selection, and deregisters worktree metadata from the main repository after moving to Trash. Codex also scans `Documents/Codex` chat workspaces and associates them with their sessions.
- **Excluded Items**: Exclude any item from row actions to skip it on future scans. Visit **Excluded** in the sidebar to search, verify whether excluded paths still exist on disk, and restore single items or restore all.

### 3. Scanning, `/tmp` Isolation & Safety Guardrails

- **Read-Only Scanning**: Never modifies files during scans. Uncompressed JSONL sessions sample up to 64 KB from head and tail to extract title, project name, and first prompt summary; Codex sessions and Zstandard-compressed archives also resolve titles from local session indexes.
- **Two-Tier `/tmp` Scanning**:
  - **Tier 1 (AI-Signature Attribution)**: Scans normalized `/private/tmp` (resolving `/tmp` symlinks) and OS user temp directories against data-driven `tempSignatures` declared in client packs (both built-in and plugins). Matched entries group under their corresponding client (or *Other AI Temp Files (`/tmp`)* with a source badge). Entries untouched for >24h with no active locks are **Recommended**; entries modified within 24h downgrade to **Review Suggested (manual-only)**.
  - **Tier 2 (Unattributed `/tmp` Items)**: Scans only top-level, non-empty regular files/directories under `/private/tmp` owned by the current user that Tier 1 did not claim (ignoring hidden caches like `.sboxcache_*`, zero-byte placeholders, and unrelated `/var/folders/.../T/` caches). Shown separately as *Unattributed `/tmp` Temp Items* and forced to **Review Suggested (manual-only)**.
- **Defense-in-Depth `SafetyGuard`**:
  - **Trash-only invariant**: Every cleanup and file-based uninstall moves targets to the OS Trash / Recycle Bin (macOS `FileManager.trashItem`, Windows Shell Recycle Bin, Linux FreeDesktop Trash) — never permanent deletion.
  - **Ownership & special-file boundaries**: `/tmp` scanning is restricted to `uid == getuid()`; Unix domain sockets (`S_IFSOCK`), FIFOs, device nodes, symlinks, and Windows junctions/reparse points are never traversed or deleted. Active lock files (`.task_lock`, recent locks within 24h, active OS locks) and runtime `TMPDIR` are automatically skipped.
  - **Protected data & TOCTOU re-check**: Hard-protects credentials, tokens, keychains, `auth.json`, `Cookies`, primary SQLite databases (`opencode.db`, `thread_history_1.sqlite`, `state.vscdb`, etc.) plus their `-wal`/`-shm`/`-journal` sidecars, system/sync directories, home roots, client roots, and session container roots (while keeping rebuildable `~/Library/Caches/` URLCache `Cache.db` cleanable). Immediately before trashing, `FileCleanupSnapshot` re-verifies file identity/mtime and protected-project status; if changed, it aborts and asks to rescan.

### 4. Safe Tiered Uninstaller

Available for installed built-in AI clients and official-registry verified client packs via **Uninstall…** in the client detail header:

- **Allowlist-only plans**: Install locations, residues, data roots, and CLI packages are declared in `clients/<id>/manifest.json` (`platforms.<os>.uninstall`) or official-registry verified packs. Core generates the uninstall plan; the frontend never sends arbitrary paths or shell commands.
- **Four explicit tiers**:
  1. **App / CLI Binary** *(checked by default)*
  2. **Caches, Logs & System Leftovers** *(checked by default)*
  3. **Chat Sessions & User Data** *(unchecked by default)*
  4. **Config, Login State & Primary Databases** *(unchecked by default; requires confirmation checkbox + typing the client name)*
- **Runtime & package-manager guardrails**: Blocks uninstall if the target client is currently running (never force-kills processes), skips user data belonging to protected projects, moves all file targets to OS Trash / Recycle Bin, and executes package manager uninstalls (`npm`, `pnpm`, `yarn`, `bun`, `brew`, `pipx`, `uv`) only after verifying installation via fixed `argv` templates (no shell, no `sudo`), with clear notice that package-manager removals cannot be undone via Trash.

### 5. Client Plugins & Extensions

In addition to the built-in clients, AI Cleaner supports declarative JSON **Client Pack v1** bundles to add standalone clients (`kind: "client"`) or append scan rules and `/tmp` attribution signatures to existing clients (`kind: "extension"`) without waiting for an app release:

- **In-app management**: Open **Client Plugins** in the sidebar to switch across **Installed**, **Built-in** (toggle any built-in client pack on or off), and **Community Registry** (`qiyuanjuzheng/ai-cleaner-plugins`, featuring WorkDaddy, Cline, Roo Code, and more). You can install/update community packs in one click, import a local plugin folder or `manifest.json`, reload packs, and inspect diagnostics.
- **Two-tier trust & safety**: Packs contain **no executable code** and remain strictly bounded by `SafetyGuard` and Trash-only invariants. Locally imported (`localUnverified`) packs automatically disable uninstall rules; the official Community Registry index is verified with a pinned **Ed25519** signature (`registry.json.sig`), and every pack is SHA-256 verified file-by-file on install and tamper-checked on every load.
- **Authoring guide & examples**:
  - Full authoring guide & field reference: [`community-plugins/README.md`](community-plugins/README.md)
  - Standalone client example: [`community-plugins/examples/sample-ai-client/`](community-plugins/examples/sample-ai-client/)
  - Rule extension example: [`community-plugins/examples/sample-codex-extension/`](community-plugins/examples/sample-codex-extension/)
  - Static validator: `python3 scripts/validate-client-pack.py <your-plugin-dir>`
- **Automated rule watch**: A daily GitHub Actions bot in `qiyuanjuzheng/ai-cleaner-plugins` polls npm / Homebrew / PyPI / GitHub Releases for every package declared in `clients/<id>/manifest.json` and in shipped community packs, flags deprecated or mislabelled packages, and surfaces new AI-client candidates. Actionable findings roll into a single tracker issue (**「[rules-bot] AI Client Rule Changes — Pending Review」**) with evidence and a Client Pack skeleton; merging the fix retires the item. See [`community-plugins/README.md` §12](community-plugins/README.md#12-规则巡检机器人-rules-bot).

### 6. Developer Caches & Skills / MCP Inventory

- **Developer Tool Caches (`Dev Caches`)**: Scans 8 built-in global developer caches across Python (`uv`, `pip`), JavaScript (`npm`, `pnpm`, `yarn`, `bun`), Rust, and system package managers (`Homebrew`), plus bounded Cargo `target/` discovery under configured repo roots. Supports Trash-only file cleanup and allowlist CLI prune templates without shell interpolation.
- **Skills & MCP Inventory**: Scans Skills roots and MCP config files across built-in and plugin AI clients to surface duplicate Skill copies, dangling symlinks, dependency issues, and unhealthy MCP server commands (`commandNotFound`, `packageNotCached`, `remoteTransport`, etc.), with preview-confirmed dedupe and Trash-only cleanup.

### 7. Themes, Motion & Internationalization

- **Trilingual i18n**: Supports **Follow System** (default), **English**, **简体中文**, and **日本語**. Language changes apply immediately without restarting or rescanning, rebuild native OS menus live, format platform-native terms (`Trash` / `Recycle Bin`, `Finder` / `File Explorer` / `File Manager`), and keep search matching across localized rule/category labels.
- **Themes**: **Frosted Light**, **Aurora Dark**, **Follow System**, and seasonal **Kiroween** (automatically open Oct 25 – Dec 15, with at most one dismissible seasonal invitation per year). The toolbar theme panel renders live preview cards; macOS window vibrancy syncs automatically and persists locally.
- **Motion & Responsive Layout**: Theme changes play circular reveal transitions (or dedicated Kiroween summon / dawn transitions), gracefully degrading to cross-fade when unsupported and switching instantly under OS **Reduce Motion**. Ambient animations pause automatically while the window is hidden. Virtualized lists keep 5,000+ items smooth, and all views fit cleanly without overflow down to the `1020×660` minimum window size.

---

## Supported Clients

Dozens of built-in AI clients across macOS, Windows, and Linux, plus official community plugins (including WorkDaddy, Cline, Roo Code, and more via `qiyuanjuzheng/ai-cleaner-plugins`).

> **Legend**: **Full** supports both storage scanning/cleanup and app or CLI uninstall; **Scan Only** covers IDE plugins, system-managed packages, or data-directory-only installations; **—** means no official client exists on that OS yet or rules are not added yet. Windows uninstall targets user-level install directories (e.g. `%LOCALAPPDATA%\Programs`); Linux uninstall targets user-level AppImage / `~/.local` and user-level package-manager installs.

### International & Open-Source Clients (30)

| Client | Type | macOS | Windows | Linux |
| --- | --- | :---: | :---: | :---: |
| Claude Code | CLI Agent | Full | Full | Full |
| Codex | Desktop / CLI | Full | Full | Full |
| Cursor | AI IDE | Full | Full | Full |
| Windsurf | AI IDE | Full | Full | Scan Only |
| Claude Desktop | Desktop | Full | Full | Scan Only |
| ChatGPT Desktop | Desktop | Full | — | — |
| OpenCode | Desktop / CLI | Full | Full | Full |
| Pi | CLI Agent | Full | Scan Only | Full |
| Gemini / Antigravity | Desktop / CLI | Full | Full | Full |
| Kiro | AI IDE | Full | Full | Scan Only |
| KiroCrew | Desktop Agent | Full | Full | Full |
| Goose | Desktop / CLI | Full | Full | Full |
| OpenClaw | Local Agent Gateway | Full | Scan Only | Full |
| Aider | CLI Agent | Full | Scan Only | Full |
| Warp | AI Terminal | Full | Full | Scan Only |
| Msty Studio | Local Model Desktop | Full | Full | Full |
| GPT4All | Local Model Desktop | Full | Full | Full |
| LobeHub | Desktop | Full | Full | Full |
| Continue | IDE Plugin | Scan Only | Scan Only | Scan Only |
| Amp | CLI Agent | Full | Scan Only | Full |
| GitHub Copilot | CLI Agent | Full | Scan Only | Full |
| Multica | Desktop Agent | Full | Full | Scan Only |
| Cherry Studio | Desktop | Full | Full | Full |
| AnythingLLM | Local Model Desktop | Full | Full | Full |
| T3 Code | AI IDE | Full | Full | Scan Only |
| Ollama | Local Model Engine | Full | Full | Full |
| LM Studio | Local Model Desktop | Full | Full | Full |
| Chatbox | Desktop | Full | Full | Full |
| Jan | Local Model Desktop | Full | Full | Scan Only |
| Zed | AI Editor | Full | Full | Full |

### China-Market Clients (11)

| Client | Type | macOS | Windows | Linux |
| --- | --- | :---: | :---: | :---: |
| WorkBuddy (Tencent WorkBuddy / CodeBuddy) | Desktop Agent | Full | Full | Scan Only |
| Doubao Work Companion / Doubao (DoubaoWork) | Desktop Agent | Full | Full | — |
| DeepSeek Harness | Desktop / CLI | Full | Full | Scan Only |
| Trae / Trae CN | AI IDE | Full | Full | — |
| Qoder | AI IDE | Full | Full | — |
| Tongyi Lingma | IDE Plugin | Scan Only | Scan Only | Scan Only |
| Qwen Code | CLI Agent | Full | Scan Only | Full |
| ZCode / Zhipu Qingyan (ChatGLM) | AI IDE / Desktop | Full | Full | Scan Only |
| StepFun | Desktop | Full | Full | — |
| Kimi | Desktop | Full | Full | — |
| Tencent Yuanbao | Desktop | Full | Full | — |

---

## Architecture & Project Structure

AI Cleaner uses a unified single-process Rust + React desktop stack (see [`docs/adr/0001-cross-platform-architecture.md`](docs/adr/0001-cross-platform-architecture.md)):

1. **Rust Core & JSON-RPC Engine (`crates/`)**: Pure Rust domain engine (`aicleaner-core`) + **JSON-RPC 2.0** server (`aicleaner-rpc`) with bundled SQLite (`rusqlite`), Zstandard decoder (`zstd-safe`), and a thin CLI wrapper (`aicleaner-core`) for E2E & CI verification.
2. **Tauri 2 Rust Host (`apps/desktop/src-tauri/`)**: Embeds `aicleaner-rpc` in-process (zero separate sidecar binary in production installers), enforces the strict RPC whitelist, manages localized live-rebuilding native menus, Ed25519-verified plugin registry fetching & SHA-256 installation (`src/plugins/`), Finder/Explorer reveal, and signed auto-updates.
3. **React 19 + TypeScript UI (`apps/desktop/src/`)**: Typed RPC client, `@tanstack/react-virtual` list virtualization, semantic-token theme & motion engine, modular domain stylesheets (`src/styles/app/`), and zero-dependency typed i18n runtime.

```text
ai-cleaner/
├── Cargo.toml                    # Unified Cargo workspace (core, rpc, sidecar, desktop host)
├── rust-toolchain.toml           # Pinned Rust toolchain (1.91.1)
├── crates/
│   ├── aicleaner-core/           # Scanning, rules, SafetyGuard, TrashCleaner, Uninstall, DevCache, Inventory
│   ├── aicleaner-rpc/            # In-process & stdio JSON-RPC 2.0 server, wire DTOs & SettingsStore
│   └── aicleaner-sidecar/        # Thin `aicleaner-core` CLI wrapper for Playwright E2E & CI
├── apps/desktop/
│   ├── src/                      # React 19 + TypeScript UI, hooks, i18n, themes, Vitest tests
│   ├── src-tauri/                # Tauri 2 Rust host (embeds aicleaner-rpc in-process), menus, plugins, updater
│   └── e2e/                      # Playwright E2E tests against real aicleaner-core
├── clients/                      # Built-in Client Pack manifests, i18n, templates & order
├── community-plugins/            # Plugin authoring guide, runnable examples & registry CI template
├── protocol/                     # JSON Schemas (rpc-v1, rules-v1, install-rules-v1, client-pack-v1, registry-v1)
├── scripts/                      # Rule codegen, validation, packaging & release helpers
├── docs/                         # Architecture ADRs, checklists & UI screenshots
├── .github/workflows/            # Three-platform CI, packaging & automated Release PR
└── site/                         # Static marketing website (GitHub Pages)
```

---

## Development & Build

### Prerequisites

- **Rust**: Install [rustup](https://rustup.rs/). The unified workspace and CI use the toolchain pinned in [`rust-toolchain.toml`](rust-toolchain.toml).
- **Node.js**: 22 (`apps/desktop/`)
- **Python 3**: with `jsonschema==4.23.0` for rule validation and codegen
- **Platform build tools**: macOS 14+ Xcode CLT / Linux GTK & WebKit2GTK dev libraries / Windows MSVC Build Tools.

### Common Commands

```bash
# 1. Validate built-in client packs and generated Rust JSON / TS artifacts
python3 scripts/generate-built-in-rules.py --check

# 2. Run Rust Core & RPC tests, then build the CLI binary (for E2E)
cargo test --locked
cargo build --locked --bin aicleaner-core

# 3. Tauri Rust host tests (in-process core + external transport)
cargo test -p ai-cleaner-desktop --locked

# 4. Frontend typecheck, unit tests (Vitest), and production build
cd apps/desktop
npm ci
npm run typecheck
npm test
npm run build

# 5. Playwright E2E tests against real aicleaner-core (from apps/desktop)
npm run test:e2e

# 6. Launch Tauri desktop dev window (from apps/desktop)
npm run tauri dev
```

### Local macOS Packaging & Isolated Sandbox Run

```bash
# Install both macOS targets for the pinned toolchain, then build universal packages
rustc --version && rustup target add aarch64-apple-darwin x86_64-apple-darwin
tag="v$(node -p 'require("./apps/desktop/src-tauri/tauri.conf.json").version')"
./scripts/build-tauri-macos-assets.sh --tag "$tag" --local
open "dist/tauri-local/$tag/AI-Cleaner-$tag-macOS.dmg"
```

To test without touching real user data, point `AI_CLEANER_HOME` and `AI_CLEANER_SYSTEM_TMP` at empty temporary directories:

```bash
sandbox="$(mktemp -d)"
mkdir "$sandbox/home" "$sandbox/tmp"
tag="v$(node -p 'require("./apps/desktop/src-tauri/tauri.conf.json").version')"
ditto -x -k "dist/tauri-local/$tag/AI-Cleaner-$tag-macOS.zip" "$sandbox"
open -n "$sandbox/AI Cleaner.app" \
  --env "AI_CLEANER_HOME=$sandbox/home" \
  --env "AI_CLEANER_SYSTEM_TMP=$sandbox/tmp"
```

### Adding a Built-in Client (Data-Driven)

Built-in client packs live in `clients/<id>/`. For community distribution without waiting for a release, see [`community-plugins/README.md`](community-plugins/README.md). To add a built-in client:

1. Create `clients/<id>/manifest.json` (per-platform `rules`, optional `uninstall`, optional `/tmp` `tempSignatures`, and `accentToken`) and `clients/<id>/i18n/en.json`, then register `<id>` in `clients/_order.json`.
2. Add `--client-accent-<token>` to every theme block in `apps/desktop/src/styles/tokens.css`.
3. Optionally place `<id>.png` (or `<id>-light.png` + `<id>-dark.png`) in `apps/desktop/public/client-logos/` and document provenance/license in `apps/desktop/public/client-logos/SOURCES.md`.
4. Run `python3 scripts/generate-built-in-rules.py` (verify with `--check`) and commit both source JSONs and generated files.

---

## Release Process & Website

AI Cleaner uses an **automated Release PR** workflow (`.github/workflows/release-pr.yml`). Merging PRs into `main` accumulates `CHANGELOG.md` on `release-pr/main`; merging that Release PR tags the version and invokes `.github/workflows/release.yml` to build, sign, checksum, and publish installers for macOS, Windows, and Linux.

<details>
<summary><strong>Release workflow details, version bump rules, signing & fallback</strong></summary>

### First-Time Repository Permission

Enable **Settings → Actions → General → Workflow permissions → `Allow GitHub Actions to create and approve pull requests`** so the workflow can open and update Release PRs.

### Version Bump Rules & Overrides

- **Major (`vX+1.0.0`)**: `feat!:` / `fix!:`, `BREAKING CHANGE:`, or `[release:major]`.
- **Minor (`vX.Y+1.0`)**: `feat:`, feature-style prefixes (`add`, `support`, `introduce`, `implement`, `enable`, or Chinese equivalents), or `[release:minor]`.
- **Patch (`vX.Y.Z+1`)**: `fix:` and other code/script changes (or `[release:patch]`).
- **Manual override**: Edit the top version heading of `CHANGELOG.md` directly in the Release PR before merging, or add `[release:major|minor|patch]` in the commit/PR title or body.
- **Noise filtering / skipping**: Commits restricted to `site/`, `docs/`, `.github/`, root `*.md`, `LICENSE*`, `.gitignore`, or Release PR helper scripts are skipped automatically. Add `[skip release]` to skip any other commit explicitly.

### Manual Fallback & Preview Builds

- **Manual tag**: On a `main` commit containing the matching `CHANGELOG.md` entry, run `git tag -a vX.Y.Z -m "AI Cleaner vX.Y.Z" && git push origin vX.Y.Z`.
- **Retry a release**: Trigger `Build and publish AI Cleaner` (`workflow_dispatch`) in GitHub Actions with the `vX.Y.Z` tag.
- **Three-platform preview builds**: Download artifacts from `Tauri installer preview` in GitHub Actions (extracts the sidecar from each installer and verifies the JSON-RPC handshake).

### Release Updater Signing

Run `npm run tauri -- signer generate --write-keys /secure-dir/ai-cleaner-updater.key` in `apps/desktop`. Store the private key in Actions Secret `TAURI_SIGNING_PRIVATE_KEY`, its password in `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, and the `.pub` contents in repository variable `TAURI_UPDATER_PUBLIC_KEY`. Official builds embed the public key and verify updates against `releases/latest/download/latest.json`.

### macOS Signing & Notarization

Optional for tagged releases. Configure the Actions Secrets `APPLE_CERTIFICATE` (base64 of a **Developer ID Application** certificate `.p12`) and `APPLE_CERTIFICATE_PASSWORD`, optionally the repository variable `APPLE_SIGNING_IDENTITY` (e.g. `Developer ID Application: Your Name (TEAMID)`), and notarization credentials — either `APPLE_ID` + `APPLE_PASSWORD` (an app-specific password) + `APPLE_TEAM_ID`, or `APPLE_API_KEY` + `APPLE_API_ISSUER`. Tagged builds then Developer ID sign and notarize the app and DMG (the bundled sidecar is signed along with them) and CI verifies the stapled ticket; without these credentials builds stay ad-hoc signed. Release notes switch automatically based on whether `APPLE_CERTIFICATE` is configured.

</details>

### Website

- Live site: [https://qiyuanjuzheng.github.io/ai-cleaner/](https://qiyuanjuzheng.github.io/ai-cleaner/)
- Local preview: `python3 -m http.server --directory site` → open `http://localhost:8000/`.
- Deployed automatically to GitHub Pages via GitHub Actions (`Deploy AI Cleaner website`) when `site/` or release workflows change on `main`.
- Site icon is generated via `scripts/generate-icon.swift` (resize PNG to 256×256 and save to `site/assets/app-icon.png`).

---

## License

AI Cleaner is dual-licensed under the **[GNU General Public License v3.0 (GPL-3.0-only)](LICENSE)** and a **[Commercial License](LICENSE-COMMERCIAL.md)**:

- **Open Source (GPLv3)**: Free for personal, academic, and open-source use under the terms of [LICENSE](LICENSE). Any distributed derivative work must release its complete corresponding source code under GPLv3.
- **Commercial License**: Required if you want to embed, bundle, modify, white-label, or integrate AI Cleaner into closed-source/proprietary products without GPLv3 copyleft obligations. See [LICENSE-COMMERCIAL.md](LICENSE-COMMERCIAL.md) for details.
- **Historical Versions**: Releases up to and including `v1.8.0` remain under the MIT License; releases between `v1.8.0` and `v2.4.0` were published under AGPL-3.0-only / Commercial dual licensing.
