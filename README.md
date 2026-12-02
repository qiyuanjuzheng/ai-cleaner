**[English](README.md) | [简体中文](README.zh-CN.md)**

# AI Cleaner

The Tauri desktop edition of AI Cleaner targets macOS, Windows, and Linux, and can scan session, cache, log, and temporary files for 41 built-in AI clients (plus community plugins).

## Download & Install

Download the installer for your system from GitHub Releases. macOS 14.0 or later uses a Universal DMG — drag **AI Cleaner.app** into Applications. Windows x64 uses an NSIS installer (`.exe`) or MSI. Linux x64 can use a DEB, RPM, or AppImage depending on distribution. Each release page provides a `SHA256SUMS.txt` for its attachments. [Download the latest release](https://github.com/qiyuanjuzheng/ai-cleaner/releases/latest)

The Tauri build offers "Check for Updates" in the toolbar. macOS, Windows, and Linux AppImage users will have the update downloaded and signature-verified after confirming. Linux DEB and RPM users are redirected to GitHub Releases to download the new installer.

## Screenshots

### Scan Results

![Space overview and on-demand cleanup sessions](docs/screenshots/scan-results.png)

### Move to Trash Confirmation

![Items to be trashed and recovery notice](docs/screenshots/trash-confirmation.png)

### Cleanup History

![Cleanup history and client ranking](docs/screenshots/cleanup-trends.png)

## Usage

1. Open the app and click the centered icon on the home page (or use the toolbar scan button / `⌘R`) to start a scan. When the scan finishes, review scanned items and their size in "Space Overview," or switch to a single client. Click "Rescan" to refresh results.
2. Narrow down by category, time, or cleanup tier, or search by item name, session title, summary, project, or path. Session rows prefer the title saved by the client; click "View full session title" to see truncated text. To check other files, choose "Add Custom Directory" to add folders containing caches, exports, or logs.
3. Use one-click selection for recommended cleanup items, use "Select All / Deselect All" in the "On-Demand Cleanup" group header to batch-select historical sessions and archives, or check individual items one by one. After clicking "Move to Trash," review the items, paths, and the size to be trashed, then confirm. To restore files, choose "Put Back" from the macOS Trash.
4. View cumulative, daily, and per-client rankings in "Cleanup History." Statistics only count items successfully trashed. When viewing the full history beyond 180 days, non-cumulative charts are aggregated weekly.
5. After switching to an installed built-in AI client, click "Uninstall…" in the detail header to open the tiered uninstall wizard: by default, only the app itself (including controlled package-manager CLI uninstall) plus caches/logs/system leftovers are removed, while sessions and credentials are kept; optionally check user data or fully clear credentials (requires checking a confirmation box and typing the client name).

## Uninstalling an AI Client

- **Rule-driven allowlist**: Install locations and package-manager package names are declared in `clients/<id>/manifest.json` (`platforms.<os>.uninstall`) or official-registry verified client packs, with Core generating the uninstall plan uniformly; the frontend never passes arbitrary paths or commands.
- **User data kept by default**: By default, only "the app itself + caches, logs, and system leftovers" are processed; "chat sessions and user data" and "configuration, login state, and primary databases" are unchecked by default, with the credentials tier requiring a checkbox confirmation and typing the client name.
- **Safety guardrails**: Uninstall is blocked while the client is still running (no force-killing processes); items involving sessions and user data are automatically skipped when protected items have been set; all file targets are uniformly moved to the system Trash — never permanently deleted.
- **Controlled package-manager execution**: For CLI tools installed via npm / pnpm / yarn / bun / brew / pipx / uv, it first verifies the tool was actually installed by that manager, then executes directly via a fixed argument template (no shell, no sudo), with the UI clearly noting that package-manager uninstalls cannot be recovered from the Trash.

## Appearance & Layout

- **Themes**: Light Frost, Dark Aurora, and Follow System appearances, plus the time-limited Kiroween theme (automatically available every year from October 25 to December 15). The theme panel offers preview cards for intuitive switching, and the native "Appearance" menu supports the same single-select switching; macOS window appearance (vibrancy material) syncs automatically with the theme, and the choice persists via local settings.
- **Transitions & motion**: Switching themes plays a circular reveal transition (Kiroween uses dedicated summon / dawn transitions), automatically degrading to a cross-fade when unsupported; enabling the system's "Reduce Motion" switches instantly, skipping animation. Unified motion tokens cover enter/exit presence, view switching, list row animations, count-up number stats, and scan/cleanup animations; animations pause automatically while the app window is hidden.
- **Kiroween decorations**: The scan and cleanup screens overlay the official Kiro ghost mark and scan-track decorations; successful cleanups replace the default particle burst with a ghost burst effect. At most one seasonal theme invitation pops up within the seasonal window, and it can be dismissed at any time while keeping the current theme.
- **Layout**: The disk space status bar stays docked at the bottom, the control bar adapts responsively to window width, long paths are center-truncated, row actions appear on hover, the dashboard header is more compact, and list padding adapts to the system Dock; nothing overflows at the 1020×660 minimum window size.

## Cleanup Tiers

| Tier | Common Items | How to Choose |
| --- | --- | --- |
| Recommended | Caches, logs, AI temp files unmodified for over 24 hours, update packages | "Select Recommended Items" applies to the current client or directory. The button in Space Overview covers all clients, system temp directories, and custom directories. |
| On-Demand | Chat sessions (including sessions and archives older than 14 days), task outputs, snapshots, rebuildable indexes, temp items modified within 24 hours, unattributed `/tmp` temp items | Supports one-click "Select All / Deselect All" in the group header (linked with search and time filters), or batch select-all/invert via the batch menu; temp items recently modified within 24 hours and unattributed `/tmp` items still require manual per-item selection — all batch-select operations automatically skip them. |
| Not Recommended | Credentials, primary databases, plugins, model weights | Check the protection reason next to each item. Credentials and primary databases are locked. Overridable items like plugins and model weights require two risk confirmations. |

## Scanning & Protection

- Scanning only reads files. For uncompressed JSONL sessions, up to 64 KB is read from the head and tail each to extract the title, project name, and first question summary. Codex sessions and compressed archives can also read titles from the local session index.
- **Tiered `/tmp` scanning with manual-only boundaries**:
  - **Tier 1 (precise AI-signature attribution)**: Scans normalized `/private/tmp` (automatically resolving the `/tmp` symlink) and the macOS user temp directory (`DARWIN_USER_TEMP_DIR` / `NSTemporaryDirectory()`) for top-level entries with clear AI client or agent naming signatures (such as `claude-*`, `claude-desktop*`, `codex-*`, `.com.openai.codex.*`, `com.openai.sky.CUAService`, `opencode*`, `cursor-*`, `windsurf-*`, `com.lbjlaq.antigravity-tools`, `workbuddy-*`, `multica-task-*`, `pi-bash-*.log`, `t3code*`, `magpie-*`, etc.), preferentially grouping them under an existing client group, with others going into "Other AI Temp Files (/tmp)" tagged with a source label. Items unmodified for over 24 hours with no active usage are marked "Recommended"; items modified within 24 hours are downgraded to "On-Demand (manual-only)" with a "recently modified" indicator.
  - **Tier 2 (unattributed `/tmp` temp items)**: Only scans top-level, non-empty regular files/directories under `/private/tmp` owned by the current user that weren't matched by Tier 1 (excluding unrelated caches under `/var/folders/.../T/`, and automatically ignoring hidden caches like `.sboxcache_*` and zero-byte placeholders), shown in the sidebar as a separate "Unattributed /tmp Temp Items" group, all forcibly categorized as "On-Demand (manual-only)." One-click select recommended, select-all-in-group, and select-all/invert all skip these items — they can only be checked individually after reviewing their paths.
- **Active process & general safety protections**:
  - `/tmp` scanning is strictly limited to entries owned by the current user (`uid == getuid()`), absolutely skipping `root` and other users' entries;
  - Unix domain sockets (`*.sock`, `S_IFSOCK`), FIFOs, device nodes, and special symlinks are absolutely skipped — never shown, and double-blocked before moving to trash;
  - Automatically skips the app itself, directories matching or containing the current runtime's `TMPDIR`, and directories containing `.task_lock`, recent lock files within 24 hours, or an active OS file lock;
  - Both normal and forced cleanup protect known credentials, keys, login-state directories, client primary databases and their `-wal`, `-shm`, `-journal` sidecar files, e.g. `auth.json`, `Cookies`, `opencode.db`, `thread_history_1.sqlite`, and `state.vscdb`. Targets and their descendants are rechecked before moving. Rebuildable URLCache `Cache.db` files and sidecars under `~/Library/Caches/` can be cleaned per cache rules.
  - System and sensitive directories, the `/tmp` and `/private/tmp` roots, the user's home directory, client root directories, and the overall session directory are protected. Symlinks are never traversed when scanning directories. All cleanup uniformly calls macOS's system Trash API (`FileManager.trashItem`) — never permanent deletion.

## Supported Clients

Currently **41** built-in AI clients (macOS 41 / Windows 40 / Linux 34), plus official community plugins (including WorkDaddy, Cline, Roo Code, and more via `qiyuanjuzheng/ai-cleaner-plugins`).

> Note: **Supported (uninstall included)** means both space scan/cleanup and app/CLI uninstall are supported; **Supported (scan only)** means IDE plugins, Windows/Linux system-level packages, or pure data-directory forms, which only offer scan/cleanup and data clearing; **—** means no official client exists for that platform yet, or rules haven't been added yet. Windows uninstall only handles user-level install directories such as `%LOCALAPPDATA%\Programs`; Linux uninstall only handles user-level AppImage / `~/.local` and user-level package-manager installs.

### China-Market Clients (11)

| Client | Type | macOS | Windows | Linux |
| --- | --- | :---: | :---: | :---: |
| WorkBuddy (Tencent WorkBuddy / CodeBuddy) | Desktop Agent | Supported (uninstall included) | Supported (uninstall included) | Supported (scan only) |
| Doubao Work Companion / Doubao (DoubaoWork) | Desktop Agent | Supported (uninstall included) | Supported (uninstall included) | — |
| DeepSeek Harness | Desktop / CLI | Supported (uninstall included) | Supported (uninstall included) | Supported (scan only) |
| Trae / Trae CN | AI IDE | Supported (uninstall included) | Supported (uninstall included) | — |
| Qoder | AI IDE | Supported (uninstall included) | Supported (uninstall included) | — |
| Tongyi Lingma | IDE Plugin | Supported (scan only) | Supported (scan only) | Supported (scan only) |
| Qwen Code | CLI Agent | Supported (uninstall included) | Supported (scan only) | Supported (uninstall included) |
| ZCode / Zhipu Qingyan (ChatGLM) | AI IDE / Desktop | Supported (uninstall included) | Supported (uninstall included) | Supported (scan only) |
| StepFun | Desktop | Supported (uninstall included) | Supported (uninstall included) | — |
| Kimi | Desktop | Supported (uninstall included) | Supported (uninstall included) | — |
| Tencent Yuanbao | Desktop | Supported (uninstall included) | Supported (uninstall included) | — |

### International & Open-Source Clients (30)

| Client | Type | macOS | Windows | Linux |
| --- | --- | :---: | :---: | :---: |
| Claude Code | CLI Agent | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| Codex | Desktop / CLI | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| Cursor | AI IDE | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| Windsurf | AI IDE | Supported (uninstall included) | Supported (uninstall included) | Supported (scan only) |
| Claude Desktop | Desktop | Supported (uninstall included) | Supported (uninstall included) | Supported (scan only) |
| ChatGPT Desktop | Desktop | Supported (uninstall included) | — | — |
| OpenCode | Desktop / CLI | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| Pi | CLI Agent | Supported (uninstall included) | Supported (scan only) | Supported (uninstall included) |
| Gemini / Antigravity | Desktop / CLI | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| Kiro | AI IDE | Supported (uninstall included) | Supported (uninstall included) | Supported (scan only) |
| KiroCrew | Desktop Agent | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| Goose | Desktop / CLI | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| OpenClaw | Local Agent Gateway | Supported (uninstall included) | Supported (scan only) | Supported (uninstall included) |
| Aider | CLI Agent | Supported (uninstall included) | Supported (scan only) | Supported (uninstall included) |
| Warp | AI Terminal | Supported (uninstall included) | Supported (uninstall included) | Supported (scan only) |
| Msty Studio | Local Model Desktop | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| GPT4All | Local Model Desktop | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| LobeHub | Desktop | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| Continue | IDE Plugin | Supported (scan only) | Supported (scan only) | Supported (scan only) |
| Amp | CLI Agent | Supported (uninstall included) | Supported (scan only) | Supported (uninstall included) |
| GitHub Copilot | CLI Agent | Supported (uninstall included) | Supported (scan only) | Supported (uninstall included) |
| Multica | Desktop Agent | Supported (uninstall included) | Supported (uninstall included) | Supported (scan only) |
| Cherry Studio | Desktop | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| AnythingLLM | Local Model Desktop | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| T3 Code | AI IDE | Supported (uninstall included) | Supported (uninstall included) | Supported (scan only) |
| Ollama | Local Model Engine | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| LM Studio | Local Model Desktop | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| Chatbox | Desktop | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |
| Jan | Local Model Desktop | Supported (uninstall included) | Supported (uninstall included) | Supported (scan only) |
| Zed | AI Editor | Supported (uninstall included) | Supported (uninstall included) | Supported (uninstall included) |

## Client Plugins (Authoring & Extensions)

In addition to the 41 built-in clients, AI Cleaner supports declarative JSON **Client Pack v1** plugins to add standalone clients (`kind: "client"`) or append scan rules and `/tmp` attribution signatures to existing clients (`kind: "extension"`) without waiting for an app release:

- **In-app management**: Open **Client Plugins** in the sidebar to browse/install from the community registry or import a local plugin directory / `manifest.json`, toggle packs on/off, and inspect rule diagnostics.
- **Safety boundaries**: Packs contain no executable code and remain bounded by `SafetyGuard` and Trash-only invariants; locally imported (`localUnverified`) packs automatically disable uninstall rules, while official registry packs are SHA-256 verified on install and tamper-checked on every load.
- **Authoring guide & runnable examples**:
  - Full authoring guide & field reference: [`community-plugins/README.md`](community-plugins/README.md)
  - Standalone client example: [`community-plugins/examples/sample-ai-client/`](community-plugins/examples/sample-ai-client/)
  - Extension pack example: [`community-plugins/examples/sample-codex-extension/`](community-plugins/examples/sample-codex-extension/)
  - Static validation: `python3 scripts/validate-client-pack.py <your-plugin-dir>`

## macOS Build Environment

- macOS 14.0 (Sonoma) or later, Xcode 16 or later (Swift 6+)
- Node.js 22, Rust 1.90 or later, plus the `aarch64-apple-darwin` and `x86_64-apple-darwin` Rust targets

---

## Build, Test & Run

```bash
# Test the Swift Core and sidecar
swift test

# Build and open a local macOS universal installer
(cd apps/desktop && npm ci)
./scripts/build-tauri-macos-assets.sh --tag v1.0.0 --local
open "dist/tauri-local/v1.0.0/AI-Cleaner-v1.0.0-macOS.dmg"
```

To run in an isolated directory, unzip the same-version ZIP and point `AI_CLEANER_HOME` and `AI_CLEANER_SYSTEM_TMP` at empty directories via `open --env`.

```bash
sandbox="$(mktemp -d)"
mkdir "$sandbox/home" "$sandbox/tmp"
ditto -x -k "dist/tauri-local/v1.0.0/AI-Cleaner-v1.0.0-macOS.zip" "$sandbox"
open -n "$sandbox/AI Cleaner.app" --env "AI_CLEANER_HOME=$sandbox/home" \
  --env "AI_CLEANER_SYSTEM_TMP=$sandbox/tmp"
```

Built-in client packs are defined per client in `clients/<id>/` (`manifest.json`, `i18n/en.json`, plus shared `clients/_templates.json` and `clients/_order.json`). After editing packs, run `python3 scripts/generate-built-in-rules.py` with a Python environment that has `jsonschema==4.23.0` installed, and commit the generated Swift and TypeScript files. CI validates the pack schemas and generated output.

Adding a new built-in AI client only requires changing data, not code (for community plugins, see [`community-plugins/README.md`](community-plugins/README.md)):

1. Create `clients/<id>/manifest.json` (declaring per-platform `rules`, optional `uninstall`, optional `/tmp` `tempSignatures`, and `accentToken`) and `clients/<id>/i18n/en.json`, then register `<id>` in `clients/_order.json`;
2. Add the `--client-accent-<token>` color variable to each theme block in `apps/desktop/src/styles/tokens.css` (automatically switching with light/dark theme);
3. Optionally, place `<id>.png` (or `<id>-light.png` + `<id>-dark.png` for dual themes) under `apps/desktop/public/client-logos/`, and register the source and license in `SOURCES.md`;
4. Run `python3 scripts/generate-built-in-rules.py` and commit the generated output.

The Swift side looks things up on demand via `BuiltInClientRules.profile(forID:)`; the frontend's accent token set, client mapping, and logo table are generated by the script from the rule packs, `tokens.css`, and the logo directory — missing configuration is flagged as an error in CI's `--check`.

## Release Process

The repository uses **automated Release PR** releases. Changes merged into `main` accumulate in the changelog. After a member reviews and merges the Release PR, GitHub Actions creates the version tag, builds the three-platform installers, and publishes the GitHub Release.

### Required Repository Permissions (First-Time Setup)

Confirm these options are enabled in the GitHub repository, or the workflow won't be able to auto-create the Release PR:

- **Settings → Actions → General → Workflow permissions → check `Allow GitHub Actions to create and approve pull requests`**

### Routine Release Flow (Release PR)

1. **Merge feature or fix PRs into `main` normally**: The `Release PR automation` workflow (`.github/workflows/release-pr.yml`) automatically scans unreleased changes since the last `vX.Y.Z` tag, creates or updates the single Release PR in place on the fixed branch `release-pr/main` (titled like `chore(release): release v0.2.0`), and accumulates `CHANGELOG.md`. This stage does **not** run the time-consuming macOS build/packaging job.
2. **Review and optional tweaks**: Before merging, you can edit `CHANGELOG.md` directly in the Release PR to polish the notes or adjust the target version. If new PRs continue merging into `main` meanwhile, the workflow preserves your manual edits to `CHANGELOG.md` and only appends new commits incrementally.
3. **Merging the Release PR triggers the release.** The workflow reads `CHANGELOG.md` to confirm the version, tags the merge commit, then invokes `.github/workflows/release.yml` to build the three-platform installers, update packages, `latest.json`, and checksums. Once all assets are uploaded to the draft, the workflow publishes the GitHub Release and comments back with the link. The website reads the latest version from the GitHub Releases API.

### Version Bump Rules, Manual Overrides & Skipping

- **Automatic inference rules** (compatible with Conventional Commits and Chinese / `AICL-XX` titles, to avoid silently missing non-standard commits):
  - **Major (`vX+1.0.0`)**: Commit contains `feat!:` / `fix!:`, `BREAKING CHANGE:`, or an explicit `[release:major]` tag.
  - **Minor (`vX.Y+1.0`)**: Commit contains `feat:`, or (after stripping an `AICL-XX` task prefix) starts with `add`, `support`, `introduce`, `implement`, `enable`, or their Chinese equivalents, or an explicit `[release:minor]` tag.
  - **Patch (`vX.Y.Z+1`)**: `fix:` / fix-type commits, plus all other app/build script changes default to being included and bump at least the patch version (can also be explicitly set via `[release:patch]`).
- **Manually overriding the version**:
  - Option one (recommended): Edit the version heading at the top of `CHANGELOG.md` directly in the Release PR (e.g. change `## [v0.2.0] - YYYY-MM-DD` to `## [v0.1.1] - YYYY-MM-DD` or `## [v1.0.0] - YYYY-MM-DD`); after merging, it will be tagged and released under that final version.
  - Option two: Add `[release:major]`, `[release:minor]`, or `[release:patch]` in the commit or PR title/body.
- **Skipping automated releases (noise filtering)**:
  - Commits that only modify `site/`, `docs/`, `.github/`, root-level `*.md` files, `LICENSE*`, `.gitignore`, or the Release PR's own helper scripts are automatically skipped and won't trigger an empty client release.
  - To also skip or include a code commit, add `[skip release]` in the commit or PR title/body.

### Manual Fallback Release & Local Packaging

- **Manually tagging a release**: On a `main` commit that already includes the corresponding `CHANGELOG.md` section, run `git tag -a vX.Y.Z -m "AI Cleaner vX.Y.Z"` and `git push origin vX.Y.Z`, which directly triggers `Build and publish AI Cleaner` (`.github/workflows/release.yml`) to test, package, and publish.
- **Retrying a release**: In the `Build and publish AI Cleaner` workflow in GitHub Actions, click **Run workflow** (`workflow_dispatch`) and enter the `vX.Y.Z` tag to retry the build and publish. To fix an already-published installer, cut a new version instead.
- **Dry-running a local Tauri macOS installer**. See [Build, Test & Run](#build-test--run). Local packaging uses a temporary Tauri update key and ad-hoc signing, producing a Universal DMG, ZIP, signed update package, and checksums.
- **Downloading three-platform Tauri preview builds**. Download build artifacts from the `Tauri installer preview` run in GitHub Actions. The workflow extracts the Swift sidecar from each installer type and verifies the JSON-RPC handshake.

### Configuring Release Signing

Run `npm run tauri -- signer generate --write-keys /secure-dir/ai-cleaner-updater.key` from `apps/desktop`. Save the private key file's contents to the Actions Secret `TAURI_SIGNING_PRIVATE_KEY`, the key password to `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, and the `.pub` file's contents to the repository variable `TAURI_UPDATER_PUBLIC_KEY`. Back up the private key — subsequent releases continue using the same key.

macOS installers all use ad-hoc signing; on first launch, confirmation may be required under System Settings → Privacy & Security. Windows installers skip Authenticode and may show an "unknown publisher" warning; devices with Smart App Control enabled may block the installer.

Official builds embed the update public key into the client. The release workflow generates `latest.json` from the signed update package, and the app checks for updates via `releases/latest/download/latest.json`, verifying the signature and announced version match.

---

## Website

- [AI Cleaner Website](https://qiyuanjuzheng.github.io/ai-cleaner/)
- Site source lives in `site/`. From the repository root, run `python3 -m http.server --directory site` and open `http://localhost:8000/` to preview.
- GitHub Pages is published via GitHub Actions. It deploys automatically when changes land on `main` affecting the site or release workflow, or can be run manually from Actions via `Deploy AI Cleaner website`.
- The site icon comes from `scripts/generate-icon.swift`. To update the icon, generate a PNG with that script, resize it to 256×256, and save it to `site/assets/app-icon.png`.

---

## Project Structure

```text
ai-cleaner/
├── Package.swift                 # Swift Core and sidecar build targets
├── Sources/
│   ├── AICleanerCore/            # Scanning, rules, safety checks, and user data storage
│   ├── AICleanerSidecar/         # JSON-RPC service for aicleaner-core
│   ├── CPlatformSupport/        # Platform system calls
│   └── CSQLite/                 # SQLite built as part of the package
├── Tests/                        # Isolated tests for the Swift Core and sidecar
├── apps/desktop/
│   ├── src/                     # React + TypeScript desktop UI
│   ├── src-tauri/               # Rust host and in-app updates
│   └── e2e/                     # End-to-end tests for the desktop app with the real sidecar
├── clients/                      # 41 built-in Client Pack manifests & i18n
├── community-plugins/            # Plugin authoring guide, examples, and registry CI template
├── protocol/                     # Client Pack, rules, JSON-RPC schemas, and test fixtures
├── scripts/                      # Build, packaging, and release scripts
├── .github/workflows/            # Three-platform testing, packaging, and automated release
└── site/                         # Website
```

---

## License

AI Cleaner is dual-licensed under the **[GNU Affero General Public License v3.0 (AGPL-3.0-only)](LICENSE)** and a **[Commercial License](LICENSE-COMMERCIAL.md)**:

- **Open Source (AGPLv3)**: Free for personal, academic, and open-source use under the terms of [LICENSE](LICENSE). Any distributed derivative work or modified network service must release its complete corresponding source code under AGPLv3.
- **Commercial License**: Required if you want to embed, bundle, modify, white-label, or integrate AI Cleaner into closed-source/proprietary products or commercial services without AGPLv3 copyleft obligations. See [LICENSE-COMMERCIAL.md](LICENSE-COMMERCIAL.md) for details.
- **Historical Versions**: Releases up to and including `v1.8.0` remain under the MIT License as originally published.
