# Desktop Multi-Language Switching (i18n) Design Spec

- **Date:** 2026-11-30
- **Branch:** `feature/desktop-i18n` (branched from `main` at `6611b88`)
- **Scope:** Desktop application end-to-end — React frontend (`apps/desktop/src/`), Tauri native shell (`apps/desktop/src-tauri/`), Swift Core & Sidecar (`Sources/AICleanerCore/`, `Sources/AICleanerSidecar/`), and built-in scan/install rule packs (`rules/`, `rules/install/`).
- **Out of Scope:** Static website (`site/`) and repository documentation (`README.md`).

---

## 1. Goals & User Experience

1. **Initial Languages & Extensibility:** Ship with **简体中文 (`zh-CN`)** and **English (`en`)** plus **Follow System (`system`)**, using a registry-driven design that lets future locales (e.g., `zh-TW`, `ja`, `ko`) be added without touching component or Swift domain logic.
2. **Default & System Resolution:** First launch defaults to `system`. If the OS preferred language list contains any Chinese language tag (`zh*`), resolve to `zh-CN`; otherwise resolve to `en`.
3. **Instant, Zero-Rescan Switching:** Switching language from the top toolbar updates every visible surface in `< 16 ms` — UI chrome, active scan results, project sessions, excluded items, cleanup history labels/charts, uninstall preview/dialog, and the native OS application menu — with **no app restart and no rescan**.
4. **Zero-Flash Startup:** Piggyback saved `language` on the existing boot `handshake + settings.get` race so the very first painted frame uses the user's preferred locale and sets `<html lang="...">`.
5. **Backward Compatibility:** All RPC, DTO, and `settings.json` changes are strictly additive and leniently decoded; `protocolVersion` remains `"1.0"` and `rules-v1.schema.json` / `install-rules-v1.schema.json` remain unchanged.

---

## 2. Architecture Overview

We adopt a **Frontend-Owned Presentation i18n + Generated Rule Catalogs + Backend Structured Messages** architecture:

```
┌─────────────────────────────────────────────────────────────────────────┐
│                          React Frontend (apps/desktop)                  │
│  ┌────────────────┐  ┌─────────────────────┐  ┌──────────────────────┐ │
│  │ LocaleProvider │  │ messages/{zh-CN,en} │  │ rules.en.generated.ts│ │
│  │  & useI18n()   │  │ (strictly typed TS) │  │ (from rules/i18n/*)  │ │
│  └───────┬────────┘  └──────────┬──────────┘  └──────────┬───────────┘ │
│          └──────────────────────┴────────────────────────┘             │
│                                 │                                       │
│   Instant localization of UI chrome, formatting, rules, & DTO messages  │
└───────────────────┬─────────────────────────────────┬───────────────────┘
                    │ Tauri IPC                       │ JSON-RPC 2.0
                    ▼                                 ▼
┌─────────────────────────────────────┐ ┌─────────────────────────────────┐
│    Tauri Native Shell (Rust)        │ │  Swift Sidecar & Core           │
│  • menu.rs: set_app_locale()        │ │  • SettingsStore: language pref │
│    rebuilds native menu live        │ │  • LocalizedMessage {key,params}│
│  • updater/reveal/sidecar:          │ │    on dynamic errors/notes      │
│    structured error payloads        │ │  • ScanItemFilter: localized    │
└─────────────────────────────────────┘ │    match hints in FilterDTO     │
                                        └─────────────────────────────────┘
```

### Why This Architecture
- **Single localization engine for runtime UI & scan data:** Avoids maintaining 3 parallel translation runtimes (TypeScript + Swift + Rust) for scan items, and avoids forcing a rescan when changing languages while a report is open.
- **Lean Swift binary:** `EmbeddedBuiltInRules.swift` stays single-language (Chinese canonical fallback); adding locales never bloats Swift compilation or sidecar binary size.
- **CI-enforced completeness:** `tsc --noEmit` enforces 100% UI key parity, and `scripts/generate-built-in-rules.py --check` enforces 100% rule/profile/install translation parity across macOS, Windows, and Linux.

---

## 3. Section 1: Locale Model, Persistence & Boot Flow

### 3.1 Types & Resolution Rules
- `LanguagePreference`: `'system' | 'zh-CN' | 'en'`
- `ResolvedLocale`: `'zh-CN' | 'en'`
- `resolveLocale(preference: LanguagePreference, systemLanguages: readonly string[]): ResolvedLocale`
  1. If `preference !== 'system'`, return `preference`.
  2. Iterate `systemLanguages` (from `navigator.languages`, falling back to `[navigator.language]`):
     - Normalized lowercase tag equals `'zh'` or starts with `'zh-'` (e.g., `zh-CN`, `zh-Hans`, `zh-Hans-CN`, `zh-SG`, `zh-TW`, `zh-HK`) → `'zh-CN'`.
     - Normalized lowercase tag equals `'en'` or starts with `'en-'` → `'en'`.
  3. If no tag matches or the list is empty → `'en'`.

### 3.2 Sidecar Settings Persistence
In `Sources/AICleanerSidecar/SettingsStore.swift`:
```swift
enum LanguagePreference: String, Codable, Sendable {
    case system
    case zhCN = "zh-CN"
    case en
}
```
- Extend `SidecarSettings` with `var language: LanguagePreference` (default `.system`).
- **Lenient decoding:** A missing or unrecognized `language` value in `settings.json` decodes to `.system` without throwing.
- **Partial updates:** `SettingsStore.update(...)` accepts optional `language: LanguagePreference?`, and `settings.set` in `SidecarServer.swift` accepts optional `"language"` in `SettingsPatch` alongside `appearanceMode`, `themeId`, and `seasonalPromptYear`.
- **Frontend normalization:** `CoreClient.getSettings()` / `setSettings()` normalize a missing or unknown `language` (e.g., from an older sidecar) to `'system'` inside `NormalizedSettingsDTO`.

### 3.3 Zero-Flash Boot Sequence
Extend `apps/desktop/src/lib/bootTheme.ts` (keeping existing theme boot guarantees intact):
- The existing `handshake + core.getSettings()` call raced against `BOOT_SETTINGS_TIMEOUT_MS` (1000 ms) now returns `language` in the same payload — **no extra RPC round-trip**.
- `BootThemeResult` adds `initialLanguage: LanguagePreference` and `resolvedLocale: ResolvedLocale`, and `SavedThemeSettings` (or renamed `SavedBootSettings`) includes `language: LanguagePreference` for `lateSettings`.
- **On-time response:** Compute `initialLanguage` and `resolvedLocale` before React mounts, apply `document.documentElement.lang = resolvedLocale`, and fire-and-forget `transport.setAppLocale?.(resolvedLocale)`.
- **Timeout or failure fallback:** Use `language: 'system'` resolved against browser `navigator.languages`, apply `document.documentElement.lang`, and resolve `lateSettings` when settings arrive later.
- **Late settings arrival:** `LocaleProvider` subscribes to `boot.lateSettings` and applies the saved `language` with `{ source: 'boot' }` (updates UI + `<html lang>` + native menu without writing back to `settings.set`).
- **System language change listener:** Listen to `window` `'languagechange'` event; when `preference === 'system'`, recompute `resolvedLocale` and update DOM + native menu without persisting.

---

## 4. Section 2: Frontend i18n Runtime, Formatting & Language Switcher UI

### 4.1 Module Structure (`apps/desktop/src/i18n/`)
Zero new npm runtime dependencies:
- `locales.ts`:
  - `SUPPORTED_LOCALES`: metadata table (`id`, `bcp47`, `nativeLabel`, `shortLabel`: `'中文'` / `'EN'`).
  - `normalizeLanguagePreference(raw: unknown): LanguagePreference`
  - `resolveLocale(preference, systemLanguages): ResolvedLocale`
- `messages/zh-CN.ts`: Canonical UI + backend-message dictionary (`as const`). Exports `MessageKey = keyof typeof zhCN`.
- `messages/en.ts`: English dictionary typed as `satisfies Record<MessageKey, MessageValue>`. TypeScript compilation fails on any missing or extra key.
- `translator.ts`:
  - `MessageValue = string | (Partial<Record<Intl.LDMLPluralRule, string>> & { other: string })`.
  - Pure `createTranslator(locale)` with `t(key, params?)`:
    - Selects plural variant via `Intl.PluralRules(locale).select(Number(params.count))` when entry is a plural object.
    - Interpolates `{paramName}` tokens cleanly.
    - Supports nested `LocalizedMessageDTO` parameters via `resolveLocalizedMessage(msg, fallback)`.
- `rules.en.generated.ts`: Auto-generated rule/profile/install translation lookup table (see Section 5.1).
- `dtoLocalizers.ts`: Pure helpers to localize DTOs at render time:
  - `localizeClientName(clientId, fallbackName, locale)`
  - `localizeItem(item, locale, t)` → `{ displayName, preferredTitle, safetyNote, hardProtectionReason, sourceBadge }`
  - `localizeUninstallPlan(plan, locale, t)` → localized entries, blockers, warnings, skipped reasons
  - `localizeError(error, locale, t)` → handles `CoreRpcError`, structured Tauri errors, and generic `Error`
- `localeController.tsx`:
  - `LocaleProvider` + `useI18n()` hook exposing `{ preference, locale, systemLocale, setLanguage, t, ...localizers }`.
  - `setLanguage(next)` optimistically updates React state, updates `document.documentElement.lang`, calls `transport.setAppLocale?.(resolved)` (fire-and-forget), and calls `core.setSettings({ language: next })` (logging warning on failure without rolling back the active session).

### 4.2 Locale-Aware Formatting & Domain Terminology (`apps/desktop/src/lib/format.ts`)
- Update `formatDateTime`, `formatTimeShort`, `formatShortMonthDay`, `formatFullDate` to accept `locale: ResolvedLocale` (defaulting to `'zh-CN'` for backward compatibility in isolated unit tests) and pass it to `Intl.DateTimeFormat(locale, ...)`.
- Keep `formatBytes` (`B / KB / MB / GB / TB / PB`) and `abbreviatePath` locale-neutral.
- Platform-specific terms resolve by `(platform, locale)`:
  | Concept | macOS (`zh-CN` / `en`) | Windows (`zh-CN` / `en`) | Linux (`zh-CN` / `en`) |
  | --- | --- | --- | --- |
  | Trash | `废纸篓` / `Trash` | `回收站` / `Recycle Bin` | `回收站` / `Trash` |
  | Reveal | `在 Finder 中显示` / `Reveal in Finder` | `在文件资源管理器中显示` / `Show in File Explorer` | `在文件管理器中显示` / `Show in File Manager` |
  | Disk | `启动磁盘` / `Startup Disk` | `系统磁盘` / `System Drive` | `系统磁盘` / `System Disk` |
- **Untranslated Proper Nouns:** Product name `AI Cleaner`, all 42 client brand names (`Claude Code`, `Cursor`, `ChatGPT Desktop`, `Kiro`, etc.), and theme title `Kiroween` stay in their original branding; theme descriptions and seasonal invitation copy are translated.

### 4.3 Top Toolbar Language Switcher (`Toolbar.tsx` + `LanguageMenu.tsx`)
- **Placement:** Next to the Theme trigger button in `Toolbar.tsx`, keeping appearance & language preferences grouped while the scan action stays separate.
- **Trigger Button:** `Globe` icon (`lucide-react`) + active short label (`中文` / `EN`) + `ChevronDown`, `aria-haspopup="menu"`, `aria-expanded`, `aria-controls`, `data-testid="toolbar-language"`, with descriptive localized `title` (e.g., `切换语言（当前：跟随系统 · 简体中文）` / `Switch language (Current: Follow System · English)`).
- **Dropdown Menu (`LanguageMenu.tsx`):**
  - Rendered into `document.body` via `createPortal` + `Presence`, aligned below the trigger button (mirroring `ThemePanel` dismissal semantics: outside click, `Esc` with focus return, and `ArrowUp`/`ArrowDown`/`Home`/`End` keyboard navigation).
  - Three menu items:
    1. `跟随系统` / `Follow System` — shows a live badge of the currently resolved system locale (e.g., `简体中文` or `English`).
    2. `简体中文` — always shown in its native autonym so users can always find their way back.
    3. `English` — always shown in its native autonym.
- **English Layout Resilience:** Audit fixed widths, filter pills, sidebar nav items, bottom action bar, and uninstall tier toggles so 30%–60% longer English labels never clip, wrap awkwardly, or overflow at the minimum window width (using flex sizing, `min-width: 0`, `white-space: nowrap` where appropriate, and `title` tooltips on truncated labels).

---

## 5. Section 3: Rule Packs Pipeline, Swift Core Structured Messages & Tauri Shell

### 5.1 External Rule Translation Files & Codegen
Keep `rules/{macos,windows,linux}.json` and `rules/install/{macos,windows,linux}.json` unchanged in structure. Add external English catalogs:
- `rules/i18n/en.json`:
  ```json
  {
    "schemaVersion": 1,
    "locale": "en",
    "templates": {
      "electronCache": {
        "-cache": {
          "displayName": "App Network Cache (Cache)",
          "explanation": "Static assets and network cache; rebuilt on demand without affecting sign-in."
        }
      }
    },
    "profiles": {
      "claude-code": {
        "description": "Anthropic Claude Code CLI local chat sessions, snapshots, and debug logs.",
        "protectedSummary": "Protects credentials, settings, project memory, MCP configs, and custom commands."
      }
    },
    "rules": {
      "claude-code-projects": {
        "displayName": "Project Chat Sessions",
        "explanation": "Local JSONL chat transcripts per workspace; removing them does not affect credentials or project memory."
      }
    }
  }
  ```
- `rules/install/i18n/en.json`:
  ```json
  {
    "schemaVersion": 1,
    "locale": "en",
    "entries": {
      "codex-app": "Codex Desktop",
      "claude-code-native": "Claude Code (Native Install)"
    }
  }
  ```
- **Codegen & CI Gate (`scripts/generate-built-in-rules.py`):**
  - Reuse the existing template expansion pass across `macos`, `windows`, and `linux` packs to expand `templates` + `rules` overrides + `profiles` + install `entries` into `apps/desktop/src/i18n/rules.en.generated.ts`.
  - Under `--check` (run in CI):
    - Fail if any expanded `profileId`, `ruleId`, or `installEntryId` on any platform lacks an English translation.
    - Fail if `en.json` contains orphaned keys that match no profile/template/rule/install entry.
    - Fail if `rules.en.generated.ts` is out of date.

### 5.2 Swift Core Universal Structured Message (`LocalizedMessage`)
Define a single reusable value type in `Sources/AICleanerCore/Models/LocalizedMessage.swift`:
```swift
public indirect enum LocalizedParam: Codable, Equatable, Sendable {
    case string(String)
    case int(Int)
    case message(LocalizedMessage)
}

public struct LocalizedMessage: Codable, Equatable, Sendable {
    public let key: String
    public let params: [String: LocalizedParam]?
}
```
- **Recursive composition:** Nested safety reasons (e.g., `safety.dirContainsProtected` wrapping an inner `LocalizedMessage`) serialize cleanly and render naturally in any target language's word order.
- **Additive optional DTO fields** (existing Chinese text fields stay populated as canonical fallback):
  - `CleanableItemDTO`:
    - `displayNameMessage?: LocalizedMessageDTO` (used by `SessionMetadataReader` for generated labels like `"Copilot 会话 (abc)"`, `"临时会话 · ..."`, `"3 张图片"`, `"5 个文件"`, `"… 等 N 条会话"`).
    - `safetyNoteMessage?: LocalizedMessageDTO` (used by `ScanEngine` for archived/stale sessions, `TempDirectoryScanner` for cooldown/temp notes, `SessionMetadataReader` for orphan artifact overrides).
    - `hardProtectionMessage?: LocalizedMessageDTO` (used by `SafetyGuard` & `PlatformSafetyPolicy`).
    - `sourceBadgeKey?: 'tmpSystem' | 'tmpUser'` (replacing display-only parsing of `"临时文件（/tmp）"` / `"临时文件（系统临时目录）"`).
  - Pseudo-clients (`other-ai-temp`, `system-tmp-unattributed`): Localized directly in frontend by `clientId`.
  - `UninstallPlanDTO` & `UninstallResultDTO`:
    - `blockers[]`: Already structured via `kind` + `process`; frontend renders directly from those fields.
    - `warningMessages?: LocalizedMessageDTO[]` (parallel to `warnings: string[]`).
    - `skipped[].reasonMessage?: LocalizedMessageDTO`.
    - `failed[].reasonMessage?: LocalizedMessageDTO`.
    - `packageOutcomes[].messageDetail?: LocalizedMessageDTO`.
  - `CleanupFailureDTO`, `CustomDirValidateResponse`, `RpcErrorData`:
    - Add optional `localizedMessage?: LocalizedMessageDTO`.
- **Frontend Render Resolution Order (when `locale !== 'zh-CN'`):**
  1. If structured `*Message` is present and its `key` exists in the catalog → render via `resolveLocalizedMessage`.
  2. Else for rule/install items, look up `ruleId` / `installEntryId` in `rules.<locale>.generated.ts` (or `category` default safety description for custom directories).
  3. Else fall back to the raw string from the DTO (e.g., user-chosen custom directory name, user chat session title, or older sidecar response).

### 5.3 Tauri Native Shell (`apps/desktop/src-tauri/`)
- **Live Native Menu (`menu.rs` + `lib.rs`):**
  - Introduce `AppLocale` (`ZhCn`, `En`) parsed from `"zh-CN"` / `"en"` (plus system locale detection helper at startup before frontend boots).
  - Update `build_app_menu(app, locale)` to populate localized labels for `"检查更新…"` / `"Check for Updates…"`, `"编辑"` / `"Edit"`, `"窗口"` / `"Window"`, `"帮助"` / `"Help"`, `"关于 AI Cleaner"` / `"About AI Cleaner"`, and `"退出 AI Cleaner"` / `"Quit AI Cleaner"`.
  - Add Tauri command `set_app_locale(app, locale: String) -> Result<(), String>` calling `app.set_menu(build_app_menu(&app, parsed)?)`. Expose `setAppLocale?(locale: ResolvedLocale): Promise<void>` on `CoreTransport` (no-op in browser/mock transport).
- **Structured Host Errors (`updater.rs`, `reveal.rs`, `sidecar.rs`, `lib.rs`):**
  - `sidecar.rs` already returns `RpcErrorPayload`; add `localizedMessage` into `RpcErrorPayload.data` for sidecar launch/exit/timeout/pipe errors.
  - `updater.rs`, `reveal.rs`, and `lib.rs` commands return a serialized `HostError { code: String, params?: Record<string, string | number>, message: String }` (compatible with Tauri `Result<_, HostError>`), which `localizeError()` maps via `t(code, params)` with fallback to `message`.
  - External GitHub Release Notes (`changelog[].notes`) remain untranslated verbatim text.

---

## 6. Section 4: Edge Cases, Extensibility & Testing Strategy

### 6.1 Cross-Layer Edge Cases & Fallbacks
1. **Localized Search in `items.query` (`ScanItemFilter`):**
   - `ScanItemFilter.searchableText(for:)` in Swift indexes Chinese fields (`displayName`, `category.displayName`, `safetyNote`, `"近期修改"`).
   - Extend `FilterDTO` with additive optional match hints computed by the frontend from the active locale catalog before issuing `items.query`:
     ```ts
     export interface FilterDTO {
       search?: string | null;
       category?: ScanCategory | null;
       recommendation?: CleanupRecommendation | null;
       age?: ItemAgeFilter | null;
       matchingRuleIds?: string[];
       matchingClientIds?: string[];
       matchingCategories?: ScanCategory[];
       matchingRecommendations?: CleanupRecommendation[];
       matchRecentlyModified?: boolean;
     }
     ```
   - In `ScanItemFilter.applying(...)`, when `search` is non-empty, an item matches if `searchableText(item).contains(search)` **OR** any supplied hint matches (`ruleId`, `clientId`, `category`, `recommendation`, or `isRecentlyModified`).
   - This keeps Swift locale-agnostic while making English (and any future language) search work instantaneously and accurately.
2. **Historical Cleanup Records:**
   - Already-persisted `CleanupHistoryRecord.sampleItemNames` remain untouched on disk as historical snapshots; all chrome, operation badges, pseudo-client labels, category names, date labels, and chart tooltips update live.
3. **Unknown Keys & Persistence Failures:**
   - Unknown `LocalizedMessage.key` always degrades to the DTO's fallback string (never renders raw keys to users).
   - Failed `settings.set({ language })` keeps the optimistic in-session language active and logs a non-blocking warning.
4. **Menu Synchronization Race:**
   - Startup menu initializes from OS locale; once boot completes, `set_app_locale(resolved)` reconciles it; errors from `set_app_locale` never block UI rendering.

### 6.2 Adding a New Language in the Future
1. Register the locale in `apps/desktop/src/i18n/locales.ts`, `SettingsStore.swift`, and `menu.rs`.
2. Add `apps/desktop/src/i18n/messages/<locale>.ts` (`tsc` enforces complete key coverage).
3. Add `rules/i18n/<locale>.json` and `rules/install/i18n/<locale>.json`.
4. Run `scripts/generate-built-in-rules.py` to generate `rules.<locale>.generated.ts` and include it in `--check`.

### 6.3 Testing & Verification Plan
1. **CI Rule & Key Parity:**
   - `python3 scripts/generate-built-in-rules.py --check` validates 100% English coverage across all 3 platforms with zero orphan keys.
   - `npm run typecheck` (`tsc --noEmit`) validates 100% UI + core message key parity between `zh-CN.ts` and `en.ts`.
2. **Swift Unit Tests (`swift test`):**
   - `SettingsStoreTests`: `language` persistence, default `.system`, and lenient decoding of missing/unknown values.
   - `SidecarServerTests`: `settings.get` / `settings.set` partial updates for `language`; `items.query` filtering with `matchingRuleIds` / `matchingCategories` / `matchingRecommendations` / `matchRecentlyModified`.
   - `LocalizedMessageTests` & `SafetyGuard` / `TempDirectoryScanner` / `UninstallPlanner` tests verifying structured `LocalizedMessage` emission and nested encoding/decoding.
3. **Rust Unit Tests (`cargo test`):**
   - `menu.rs` tests verifying localized labels and preserved menu action IDs for `zh-CN` and `en`.
   - `updater.rs` / `reveal.rs` / `sidecar.rs` structured error serialization tests.
4. **Frontend Unit & Component Tests (`npm test`):**
   - `locales.test.ts`: `resolveLocale` edge cases (`zh-Hans-CN`, `zh-TW`, `en-US`, `ja-JP`, empty list) and `normalizeLanguagePreference`.
   - `translator.test.ts`: interpolation, `Intl.PluralRules` singular/plural, recursive `LocalizedMessage` resolution, unknown-key fallback.
   - `bootTheme.test.ts` & `localeController.test.tsx`: zero-flash boot, timeout fallback, late settings without write-back, `languagechange` listener, optimistic persistence.
   - `LanguageMenu.test.tsx` & `Toolbar.test.tsx`: popover open/close, keyboard navigation, native autonyms, live system-locale badge.
   - Existing test suite remains green (default test locale `'zh-CN'`), plus new bilingual render tests asserting core views (`Sidebar`, `ItemListView`, `UninstallDialog`, `CleanupHistoryView`, `ExcludedItemsView`, `ProjectSessionsView`, `ThemePanel`) render cleanly in `'en'` without leftover Chinese literals.
5. **Playwright E2E Verification (`npm run test:e2e`):**
   - Switch `zh-CN` ↔ `en` on populated scan results without triggering a rescan; reload to verify persistence; check layout bounds in English mode.
