# AGENTS.md

Guidance for AI coding agents working in the **AI Cleaner** repository.

## 1. Project Overview

**AI Cleaner** — the cleaner for the AI era — is a cross-platform desktop application (macOS, Windows, Linux) for unified 4-domain space checkup and safe cleanup across **built-in AI clients & Ed25519-verified community plugins**, **project space & Agent Git worktrees**, **developer toolchain caches (`DevCache`)**, and **Skills & MCP inventory**, accompanied by a static marketing website in `site/`.

### Architecture (Unified Single-Process Rust + React Stack)

1. **Rust Core & JSON-RPC Engine (`crates/`)**
   - `aicleaner-core`: Pure Rust domain engine — built-in rule loading (`generated/{built-in,install}-catalog.json`), filesystem scanning, `/tmp` tiered scanning, session metadata parsing, `SafetyGuard` & platform policies, snapshot-verified `TrashCleaner`, tiered uninstaller (`uninstall/`), developer cache scanner/cleaner (`dev_cache/`), Skills & MCP inventory (`inventory/`), bundled SQLite (`rusqlite` with `bundled`), Zstandard decoder (`zstd-safe`), additive `LocalizedMessage` structured payloads, and local JSON stores.
   - `aicleaner-rpc`: In-process & stdio NDJSON **JSON-RPC 2.0** server (`RpcServer`), wire serializers (`wire.rs`), `SettingsStore`, and shared `stdio::run_stdio_server`.
   - `aicleaner-sidecar` (`aicleaner-core` CLI binary): Thin 6-line stdio wrapper around `aicleaner-rpc` used by the Playwright E2E bridge, `verify_rules_ci.py`, and CLI workflows (not bundled in production desktop installers).
2. **Tauri 2 Rust Host (`apps/desktop/src-tauri/`)**
   - Embeds `aicleaner-rpc` **in-process** inside the unified Cargo workspace (no external sidecar binary in production installers; supports `--core-stdio` for headless packaged-binary smoke verification), enforces the strict RPC method whitelist (`ALLOWED_METHODS` in `src/sidecar.rs`), manages Ed25519-verified community plugin installation (`src/plugins/`), builds and live-rebuilds localized native OS menus (`src/menu.rs`, `set_app_locale`), reveals files in Finder/Explorer/File Manager (`src/reveal.rs`), returns structured `HostError` payloads, and handles signed auto-updates (`src/updater.rs`).
3. **React + TypeScript UI (`apps/desktop/src/`)**
   - React 19 + TypeScript + Vite, typed RPC client (`src/rpc/`), domain hooks (`src/hooks/`), virtualized list (`@tanstack/react-virtual`), semantic-token theme & motion system (`src/styles/tokens.css`, `src/styles/app/`, `src/lib/themeController.ts`), and zero-dependency typed trilingual i18n runtime (`src/i18n/`).

### Repository Map

```text
ai-cleaner/
├── Cargo.toml                     # Unified Cargo workspace (core, rpc, sidecar, desktop host)
├── rust-toolchain.toml            # Pinned Rust toolchain (1.91.1)
├── crates/
│   ├── aicleaner-core/            # Models, Platform, Rules, Scan, Clean, Uninstall, DevCache, Inventory, Plugins
│   ├── aicleaner-rpc/             # JSON-RPC 2.0 server (in-process + stdio), wire DTOs & SettingsStore
│   └── aicleaner-sidecar/         # Thin `aicleaner-core` stdio CLI wrapper (E2E / CI / CLI)
├── apps/desktop/
│   ├── src/                       # React + TypeScript UI, src/i18n/, and Vitest tests
│   ├── src-tauri/                 # Tauri 2 Rust host (embeds aicleaner-rpc in-process) & Cargo tests
│   └── e2e/                       # Playwright E2E tests against real aicleaner-core
├── clients/                       # Built-in client packs (<id>/{manifest.json,i18n/{en,ja}.json}, _templates.json, _order.json)
├── protocol/                      # JSON Schemas (rpc-v1, rules-v1, install-rules-v1, client-pack-v1, registry-v1) & fixtures
├── scripts/                       # Rule codegen, packaging, release PR, CI verification
├── docs/                          # ADRs (docs/adr/0001-cross-platform-architecture.md), checklists
├── .github/workflows/             # Cross-platform CI, packaging, Release PR automation
└── site/                          # Static website (GitHub Pages)
```

---

## 2. Environment, Build & Test Commands

### Toolchain Requirements
- **Rust**: Install rustup. The unified workspace and CI use `rust-toolchain.toml` to select Rust 1.91.1.
- **Node.js**: 22 (`apps/desktop/`)
- **Python 3**: with `jsonschema==4.23.0` for rule schema validation & codegen
- **OS-specific Tauri prerequisites**: Xcode Command Line Tools on macOS 14+, GTK/WebKit2GTK dev packages on Linux, MSVC Build Tools on Windows.

### Common Verification Commands

```bash
# 1. Validate built-in rules & generated Rust JSON / TS files (CI gate)
python3 scripts/generate-built-in-rules.py --check

# 2. Rust Core & RPC unit/integration tests
cargo test --locked

# 3. Build standalone CLI binary (needed for Playwright E2E bridge)
cargo build --locked --bin aicleaner-core

# 4. Tauri Rust host unit/integration tests (exercises in-process core & external transport)
cargo test -p ai-cleaner-desktop --locked

# 5. Desktop frontend typecheck, unit/property tests (Vitest), and production build
cd apps/desktop
npm run typecheck
npm test
npm run build

# 6. Desktop E2E tests (Playwright against real aicleaner-core)
cd apps/desktop
npm run test:e2e
```

### Local Desktop Launch & Sandboxed Testing

```bash
# Launch Tauri dev window (embeds Rust core in-process; no separate sidecar build needed)
cd apps/desktop && npm run tauri dev
```

- In debug/test builds, optionally override with an external binary via `AI_CLEANER_SIDECAR_PATH=/path/to/aicleaner-core`.
- Run packaged desktop binary headlessly over JSON-RPC stdio: `ai-cleaner-desktop --core-stdio`.
- For isolated filesystem testing without touching real user data, set `AI_CLEANER_HOME` and `AI_CLEANER_SYSTEM_TMP` to empty temporary directories.
- Build local macOS universal DMG/ZIP: `./scripts/build-tauri-macos-assets.sh --tag vX.Y.Z --local`.
- Preview static website: `python3 -m http.server --directory site`.

---

## 3. Non-Negotiable Safety & Security Invariants

AI Cleaner operates on users' local files and AI client data. **Never weaken these guarantees:**

1. **Trash-only, never permanent delete**
   - All file/directory cleanup and file-based uninstall targets MUST move to the OS Trash / Recycle Bin (`TrashCleaner` and platform adapters). Never permanently delete (`removeItem` / `unlink`) user targets.
2. **Defense-in-depth `SafetyGuard`**
   - Always protect credentials, tokens, keychains, login state (`auth.json`, `Cookies`, etc.), main client SQLite databases plus `-wal`/`-shm`/`-journal` sidecars, system/privacy/OneDrive/sync directories, user home root, client roots, and session container roots.
   - Never traverse symlinks or Windows reparse points/junctions outside the scan root.
   - Skip sockets (`S_IFSOCK`), FIFOs, device nodes, other users' `/tmp` entries (`uid != getuid()`), and directories with active lock files.
   - Keep `~/Library/Caches/` rebuildable URLCache (`Cache.db`) behavior intact per existing tests.
   - `.skillMount` and `.skillCopy` are reserved for the Skills & MCP inventory cleaner. Both require the target to be a direct child of a `skillsRoot` the `InventorySourceCatalog` accepted in the current snapshot (`SafetyGuard.skillMountRoots`, injected only by `SidecarServer`, never a `validateTarget` parameter). `.skillMount` only allows a **dangling** symlink on macOS/Linux (never relaxes Windows reparse-point protection, never for real directories); `.skillCopy` only allows a real directory and skips soft-protection config filenames (`config.yml`, `memory.md`) while keeping all hard protections (credentials, `.env`, SQLite databases, locks, Windows reparse/hidden files) intact.
3. **TOCTOU & Protected-Project Re-verification**
   - Always re-verify file identity/mtime (`FileCleanupSnapshot`) and protected-project status immediately before trashing; abort and ask to rescan if modified or replaced.
4. **Whitelist-only Tiered Uninstaller**
   - All uninstallable paths and package names MUST be declared in `clients/<id>/manifest.json` (`platforms.<os>.uninstall`) or official-registry verified client packs. The frontend must NEVER send arbitrary file paths or shell commands.
   - Package manager uninstalls (`npm`, `pnpm`, `yarn`, `bun`, `brew`, `pipx`, `uv`) must verify installation first and execute fixed `argv` templates without shell interpolation or `sudo`.
   - Block uninstall when the target client is running — never force-kill user processes.
   - Default scope is app binary + cache/log/system residue only; user data and credentials are opt-in (credentials require explicit checkbox + typing the client name).
5. **Strict RPC Method Whitelist & Schema Sync**
   - Keep `protocolVersion: "1.0"` backward compatible.
   - Adding or modifying any JSON-RPC method or parameter requires updating **all four layers** in sync:
     1. `protocol/rpc-v1.schema.json` (note `additionalProperties: false` on request param schemas)
     2. `crates/aicleaner-rpc/src/lib.rs` (and `crates/aicleaner-rpc/src/wire.rs`)
     3. `apps/desktop/src-tauri/src/sidecar.rs` (`ALLOWED_METHODS`)
     4. `apps/desktop/src/rpc/types.ts` & `apps/desktop/src/rpc/client.ts`
   - Always run `apps/desktop/src/rpc/protocol.test.ts` and `cargo test -p aicleaner-rpc --locked` after protocol changes.

---

## 4. Data-Driven Rules & Codegen Workflow

Built-in AI clients and rules are **data-driven**. Never hand-edit generated files (`crates/aicleaner-core/generated/{built-in,install}-catalog.json`, `client-branding.generated.ts`, or generated i18n rule catalogs).

To add or update an AI client:
1. Create or edit `clients/<id>/manifest.json` (conforming to `protocol/client-pack-v1.schema.json`, declaring per-platform `rules`, optional `uninstall`, optional `/tmp` `tempSignatures`, and optional per-platform `inventory` declarations for `skillsRoot` / `mcpConfig`) and `clients/<id>/i18n/en.json`. For a new client, also register its `<id>` in `clients/_order.json`.
2. Add `--client-accent-<token>` to **every** theme block in `apps/desktop/src/styles/tokens.css`.
3. Optionally add `<id>.png` (or `<id>-light.png` + `<id>-dark.png`) to `apps/desktop/public/client-logos/` and document provenance/license in `apps/desktop/public/client-logos/SOURCES.md`.
4. Run `python3 scripts/generate-built-in-rules.py` and verify with `--check`. Commit both the `clients/` JSON sources and generated artifacts.

### Handling Rules-Bot Findings

A daily bot in `qiyuanjuzheng/ai-cleaner-plugins` opens a single tracker issue (**「[rules-bot] AI Client Rule Changes — Pending Review」**) in **this repository's Issues** with rule changes it detected. When working from that issue:

- **Route by section, never by convenience.** Items under *需要在本仓库修改内置规则* (`core-change`: renamed/moved paths, uninstall residue changes, protected-path changes, deprecated or mislabelled `uninstall.packages` entries) MUST be fixed in `clients/<id>/manifest.json` here. Items under *在 `ai-cleaner-plugins` 修改 community pack* are about a package a shipped pack declares and MUST be fixed in `plugins/<id>/manifest.json` there. Items under *extension* / *new-plugin* MUST be done as Client Packs in `ai-cleaner-plugins`. Extension packs cannot edit existing rules, carry `uninstall`, or add protected paths — do not try to force a `core-change` for a built-in client through the plugin repo.
- **Verify before editing.** Open the evidence link (release notes, npm/Homebrew/PyPI page) and confirm the path/package change is real. A version bump alone is not a rule change. The bot's one-line description can be imprecise — trust the evidence over the summary (e.g. it reported a formula/cask swap when the real issue was a renamed, duplicated cask token). Ticking the checkbox — which declines the item for good — is the correct outcome for a false positive.
- **Never ship LLM-guessed paths.** The Client Pack skeleton the issue links to for a `new-plugin` item (`skeletons.md` in the run's artifacts) has `TODO` placeholders for every path. Fill them only from source code, official docs, or a real install, then run `python3 scripts/validate-client-pack.py <dir>` and the §11 checklist.
- **Package renames: keep a legacy entry.** When an npm/PyPI package is renamed, update the primary `uninstall.packages` entry to the new name but keep a second entry for the old one (same `processNames`) so users who installed before the rename can still uninstall.
- **Let the merge close the loop.** There is nothing to tick once a fix lands. The bot retires the item on its own: a merged pack that declares the queued package name or cask token removes it right after the registry is published, and a registry finding clears on the next patrol once the fix reaches `main` (the bot reads built-in rules from `main`, not `dev`). Reserve ticking (`- [ ]` → `- [x]`) for declining an item or for the findings no merge can answer — an LLM-judged path change, an extension — once that fix has shipped.

---

## 5. Frontend UI, Theme, Motion & Cross-Platform Rules

- **No raw colors in CSS**: `apps/desktop/src/styles/no-raw-colors.test.ts` fails CI if raw hex/rgb/rgba/hsl literals appear in CSS files. Always use semantic tokens from `apps/desktop/src/styles/tokens.css` (`var(--...)` and `color-mix(...)`).
- **Theme & motion**: Support `light`, `dark`, `system`, and seasonal `kiroween` themes via `data-theme-key` and `lib/themes.ts`. Animate only `transform` and `opacity`, honor `prefers-reduced-motion`, and pause ambient animations when the document is hidden.
- **Responsive minimum window**: All views and toolbars must remain functional without clipping or horizontal overflow at `1020×660` (`apps/desktop/src/styles/layout.test.ts`).
- **Lenient settings persistence**: `crates/aicleaner-rpc/src/settings.rs` (`SettingsStore`) must tolerate missing or unknown fields when decoding `settings.json` so upgrades/downgrades never break startup.
- **Minimal dependencies**: Prefer zero-dependency local utilities over adding new npm or Cargo packages.
- **Cross-platform parity**: Keep macOS (`废纸篓` / `Trash` / `Finder`), Windows (`回收站` / `Recycle Bin` / `File Explorer`), and Linux (`回收站` / `Trash` / `File Manager`) paths, copy, and tests aligned (`docs/adr/0001-cross-platform-architecture.md`).

---

## 6. Internationalization (i18n) Conventions

The desktop app supports **`system` (default)**, **`zh-CN`**, **`en`**, and **`ja`** with live switching (no restart, no rescan). OS language tags starting with `zh` resolve to `zh-CN`, `ja` resolve to `ja`, and all others resolve to `en`.

1. **No hardcoded UI strings in React components or views**
   - Store all UI copy in `apps/desktop/src/i18n/messages/zh-CN.ts`, `apps/desktop/src/i18n/messages/en.ts`, and `apps/desktop/src/i18n/messages/ja.ts` (type-checked via `MessageKey`). Never add raw UI literals in `App.tsx`, `components/`, `views/`, or `hooks/`.
   - Pass the active `locale` from `useI18n()` into formatting and platform-term helpers in `apps/desktop/src/lib/format.ts` (`formatDateTime`, `formatShortDateTime`, `formatShortMonthDay`, `formatFullDate`, `trashName`, `trashRestoreHint`, `revealActionTitle`, `diskLabel`, `categoryDisplayName`, `recommendationDisplayName`, etc.).
   - Always render backend DTO text through `apps/desktop/src/i18n/dtoLocalizers.ts` (`localizeItem`, `localizeClientName`, `localizeUninstallEntryName`, `localizeUninstallBlocker`, `localizeUninstallWarnings`, `localizeFailureReason`, `localizePackageOutcome`, `localizeError`).
2. **External rule & install translations (codegen-enforced)**
   - Keep built-in English and Japanese rule and uninstall labels in `clients/<id>/i18n/en.json` and `clients/<id>/i18n/ja.json` (shared template copy in `clients/_templates.json`; never duplicate non-Chinese copy inside `manifest.json`).
   - Run `python3 scripts/generate-built-in-rules.py` to compile `apps/desktop/src/i18n/rules.en.generated.ts` and `apps/desktop/src/i18n/rules.ja.generated.ts`; `--check` fails if any profile, rule, or install entry is missing or orphaned.
3. **Structured backend messages & live native menus**
   - Rust Core (`crates/aicleaner-core/src/models.rs`, `LocalizedMessage`) and `aicleaner-rpc` keep existing Chinese strings as fallback and emit additive `LocalizedMessage { key, params }` payloads for dynamic notes, safety blocks, failures, and uninstall warnings.
   - Tauri Rust host returns structured `HostError { code, params, message }` payloads and rebuilds native menus live via `set_app_locale` (`apps/desktop/src-tauri/src/menu.rs`) without restarting the app.
   - Non-`zh-CN` searches must forward localized matching hints (`apps/desktop/src/i18n/searchHints.ts`) into `items.query` and `selection.apply` so searching English labels matches underlying rules/categories.
   - Inventory MCP `statusReason` is a **machine-readable stable key** (`commandNotFound`, `packageNotCached`, `remoteTransport`, …; full list in `docs/superpowers/specs/2026-12-04-skills-mcp-inventory-design.md` §6), never display copy. The frontend maps it to `inventory.reason.<key>` via `localizeMCPStatusReason`; `statusReasonMessage` is only the fallback. Adding a new key requires `zh-CN.ts`, `en.ts`, and `ja.ts` entries plus a `MCPHealthEvaluator` reason string.
4. **Testing & persistence**
   - `SettingsStore` (`crates/aicleaner-rpc/src/settings.rs`) persists `language` (`system` / `zh-CN` / `en` / `ja`) and leniently defaults missing or unknown values to `system`.
   - `apps/desktop/src/test/setup.ts` pins default jsdom `navigator.languages` to `['zh-CN']` so legacy tests stay deterministic; cover new views/modals in `apps/desktop/src/i18n/bilingualViews.test.tsx` to verify zero residual CJK characters in English mode.

---

## 7. Git, CI & Release Conventions

- **Branch & PR workflow**: Never commit or push directly to `dev` (or `main`). Always branch off `dev` (e.g., `feat/...`, `fix/...`, `docs/...`), push the topic branch, and open a Pull Request into `dev` so CI and review run before merging.
- **Release PR Automation** (`.github/workflows/release-pr.yml`) determines the next SemVer version from commits merged into `main`:
  - `feat!:` / `fix!:` / `BREAKING CHANGE:` / `[release:major]` → Major
  - `feat:` / `[release:minor]` → Minor
  - `fix:` / other code changes → Patch
  - Changes restricted to `site/`, `docs/`, `.github/`, root `*.md`, `LICENSE*`, `.gitignore` do not trigger a release; append `[skip release]` to opt a commit out explicitly.
- **Before finishing any task**: Run the relevant verification commands (`generate-built-in-rules.py --check`, `cargo test --locked`, `cargo test -p ai-cleaner-desktop --locked`, `npm run typecheck && npm test && npm run build`) and confirm actual passing output.
