# Desktop UI Layout & Cognitive Load Reduction Design

**Date**: 2026-12-07
- **Status**: Ready for Review
**Scope**: Frontend-only (`apps/desktop/src/` & `apps/desktop/e2e/`). Zero Swift Core / Sidecar / Rust Tauri / JSON-RPC protocol changes.

---

## 1. Problem Statement & Goals

As AI Cleaner expanded from an AI client cache/session cleaner into a multi-module workspace (Project Space, Worktrees, Skills & MCP Inventory, Dev Tool Caches, Client Plugins), the desktop UI accumulated five concrete sources of cognitive load:

1. **Overloaded Sidebar "Overview" group**: 7 heterogeneous items (core cleanup views, standalone tool modules, and low-frequency management/history views) sit in one flat list at the top of the sidebar, pushing detected AI clients below the fold.
2. **Split refresh semantics**: The top-right `Toolbar` rescan button always triggers the AI client scan even when viewing Dev Caches, Skills & MCP, or Plugins—each of which renders its own separate refresh button inside the view.
3. **Three overlapping "by project" entry points**: Sidebar `ProjectSpaceView`, single-client `ProjectSessionsView` (`clientProjects`), and in-list session grouping (`groupsSessionsByProject`) create conceptual duplication.
4. **High filter density and conceptual overlap in `ItemListView`**: Filtering is split across an implicit clickable 3-tier summary strip, a 7-button category segmented track (where `protectedData` overlaps conceptually with `notRecommended` above it), and a popover menu containing age/sort/group/bulk actions—with no unified summary of active filters.
5. **Visual weight inversion in `Toolbar`**: Low-frequency appearance controls (Language, Theme) carry the same visual weight as primary contextual actions.

### Goals
- Reorganize sidebar navigation around clear user tasks so primary cleanup actions and detected AI clients are immediately scannable.
- Establish a single, context-aware refresh button in the top toolbar and visually quiet down low-frequency appearance controls.
- Converge standalone project navigation onto `ProjectSpaceView` with frontend client filtering, removing `ProjectSessionsView`.
- Reduce `ItemListView` filtering friction with explicit tier-filter affordances, a streamlined 5-item primary category bar, and an Active Filter Chips strip.

### Non-Goals
- No changes to `protocol/rpc-v1.schema.json`, `Sources/`, or `apps/desktop/src-tauri/`.
- No unification of `DevCacheView` / `InventoryView` internal cleanup preview/execute workflows into `BottomActionBar`.
- No new Settings page or modal.

---

## 2. Detailed Design

### 2.1 Sidebar Information Architecture

**Files**: `apps/desktop/src/components/Sidebar.tsx`, `apps/desktop/src/i18n/messages/zh-CN.ts`, `apps/desktop/src/i18n/messages/en.ts`

Reorganize the `<nav className="sidebar-scroll">` into three task-oriented groups (plus the existing conditional temp-directory subgroup):

1. **Cleanup (`sidebar.section.cleanup` — `空间清理` / `Cleanup`)**
   - `allClients` — 空间总览 / Space Overview (`data-testid="nav-all-clients"`)
   - `projectSpace` — 项目空间 / Project Space (`data-testid="nav-project-space"`)
   - `devCache` — 开发工具缓存 / Dev Caches (`data-testid="nav-dev-cache"`)
2. **AI Clients (`sidebar.section.clients` — `AI 客户端` / `AI Clients`)**
   - Dynamic list of detected built-in clients (pre-scan hint / empty hint preserved).
   - Followed immediately by **System Temp (`sidebar.section.temp`)** when `tempClients.length > 0`.
3. **Tools & Records (`sidebar.section.toolsAndRecords` — `工具与记录` / `Tools & Records`)**
   - `inventory` — Skills & MCP (`data-testid="nav-inventory"`)
   - `plugins` — 客户端插件 / Client Plugins (`data-testid="nav-plugins"`)
   - `history` — 清理记录 / Cleanup History (`data-testid="nav-history"`)
   - `excluded` — 已排除 / Excluded (`data-testid="nav-excluded"`)
   - `extensionPages` (if any)

`DiskUsageFooter` remains pinned at the bottom of the sidebar unchanged.

---

### 2.2 Context-Aware Toolbar Refresh & Quiet Appearance Controls

**Files**: `apps/desktop/src/components/Toolbar.tsx`, `apps/desktop/src/App.tsx`, `apps/desktop/src/views/DevCacheView.tsx`, `apps/desktop/src/views/InventoryView.tsx`, `apps/desktop/src/views/PluginsView.tsx`, `apps/desktop/src/styles/app.css`

#### Context-Aware Refresh Resolver
Introduce a pure helper `resolveToolbarRefresh(params)` (exported for unit testing) that maps the active `AppSelection` and loading states into a `ToolbarRefreshAction | null`:

```ts
export interface ToolbarRefreshAction {
  label: string;       // aria-label
  title: string;       // tooltip (includes shortcut when applicable)
  isRefreshing: boolean;
  disabled: boolean;
  onRefresh: () => void;
}
```

Mapping rules:
| Active Selection | Visible When | Action | Busy / Disabled |
| --- | --- | --- | --- |
| `allClients`, `client`, `projectSpace`, `worktrees` | `reportSummary !== null` | `handleStartScan()` (with `⌘R` / `Ctrl+R` hint) | `isRefreshing = isScanning`; disabled if `isScanning \|\| isCleaning \|\| isUpdating` |
| `devCache` | Always | `loadDevCaches(true)` | `isRefreshing = loadingDevCache`; disabled if `loadingDevCache \|\| isUpdating` |
| `inventory` | Always | `refreshInventory()` | `isRefreshing = loadingInventory`; disabled if `loadingInventory \|\| isUpdating` |
| `plugins` | Always | `handleReloadPlugins()` | `isRefreshing = loadingPlugins`; disabled if `loadingPlugins \|\| isUpdating` |
| `history`, `excluded`, `extension` | Never (`null`) | Hidden | N/A |

- Keep `data-testid="toolbar-scan"` on the Toolbar refresh button for backward compatibility with existing selectors, and reflect `refreshAction.label`, `refreshAction.title`, `refreshAction.isRefreshing`, and `refreshAction.disabled`.
- Update the unified `Cmd/Ctrl+R` keyboard/menu dispatch in `App.tsx` to invoke the active `refreshAction.onRefresh()` when `refreshAction` is non-null and not disabled, keeping keyboard and toolbar button behavior identical.

#### Removing Duplicate In-View Routine Refresh Buttons
- **`DevCacheView`**: Remove the routine header rescan button (`data-testid="devcache-rescan"`). Keep the error-state Retry button (`onRescan`).
- **`InventoryView`**: Remove the routine header refresh button. Keep the stale-snapshot / error recovery refresh trigger if present.
- **`PluginsView`**: Remove the routine header reload button (`onReloadPlugins`). Keep registry refresh (`onRefreshRegistry`) inside the registry/marketplace tab since it fetches the remote catalog rather than reloading local plugins.

#### Quiet Appearance Controls
- Add a subtle modifier class `.toolbar-btn-quiet` to the Language and Theme buttons in `Toolbar.tsx`:
  - Transparent background and border at rest, muted text/icon contrast (`var(--text-secondary)`), transitioning to normal `.toolbar-btn` surface and border on `:hover`, `:focus-visible`, or `.is-open`.
  - Uses only `tokens.css` semantic variables (zero raw colors).

---

### 2.3 Converging "By Project" into Project Space

**Files**: `apps/desktop/src/rpc/types.ts`, `apps/desktop/src/App.tsx`, `apps/desktop/src/components/Sidebar.tsx`, `apps/desktop/src/views/ProjectSpaceView.tsx`, `apps/desktop/src/views/ItemListView.tsx`, remove `apps/desktop/src/views/ProjectSessionsView.tsx`

#### Navigation State Update (Frontend-Only)
In `apps/desktop/src/rpc/types.ts`:
- Keep `QueryScope` untouched (`protocol/rpc-v1.schema.json` remains 100% unchanged).
- Update `SidebarSelection`:
  - Change `{ kind: 'projectSpace' }` to `{ kind: 'projectSpace'; clientId?: string }`.
  - Remove `{ kind: 'clientProjects'; clientId: string }`.

#### Single-Client Bridge
- In `ItemListView.tsx`, clicking the single-client「按项目」button (`data-testid="open-project-sessions-btn"`) calls `onOpenClientProjects(selection.clientId)`, which in `App.tsx` sets:
  `setSidebarSelection({ kind: 'projectSpace', clientId })`.
- Remove `ProjectSessionsView` lazy import, render branch, and `clientProjects`-only selection/protection handlers in `App.tsx`. Remove `apps/desktop/src/views/ProjectSessionsView.tsx`.
- Preserve `groupsSessionsByProject` inside `ItemListView` when `filter.category === 'sessions'` (lightweight in-list grouping, not a separate page).

#### Client Filter inside `ProjectSpaceView`
- Add optional props to `ProjectSpaceView`:
  - `initialClientId?: string | null`
  - `clientDisplayNames?: Readonly<Record<string, string>>`
  - `onClientFilterChange?: (clientId: string) => void`
- Sync `clientFilter` when `initialClientId` changes: navigating from a single client sets `{ kind: 'projectSpace', clientId }` which initializes `clientFilter = clientId`; clicking "Project Space" in the sidebar sets `{ kind: 'projectSpace' }` (`clientId: undefined`), clearing any prior client filter or preserving cached selection only when staying on the view. Clearing the filter chip resets `clientFilter` to `''` and clears `clientId` on the active selection.
- Derive available clients from `projects` (`Array.from(new Set(projects.flatMap((p) => p.clientIds ?? [])))`) sorted by localized display name.
- **Left project list filtering**: When `clientFilter` is active, filter `projects` by `p.clientIds?.includes(clientFilter)` (in addition to existing `spaceFilter` and `searchQuery`).
- **Right detail item filtering**: When `clientFilter` is active, filter loaded project `items` by `item.clientId === clientFilter` before grouping by `session` / `taskWorkspace` / `worktree`, and update visible counts accordingly.
- **Filter UI**:
  - Add a compact client selector (`<select>` or styled pill menu matching `ProjectSpaceView`'s existing filter bar) next to the space-kind filters.
  - When `clientFilter` is active, render a clear removable filter pill (e.g., `客户端：Claude Code ×` / `Client: Claude Code ×`, `data-testid="project-space-client-filter-chip"`) that resets `clientFilter` to `''` (all clients) in one click.
- **Cache sync**: Persist `clientFilter` alongside `filter` and `search` in `ProjectSpaceCache` when not overridden by a fresh `initialClientId` navigation.

---

### 2.4 `ItemListView` Filtering Reduction

**Files**: `apps/desktop/src/views/ItemListView.tsx`, `apps/desktop/src/styles/app.css`, `apps/desktop/src/i18n/messages/zh-CN.ts`, `apps/desktop/src/i18n/messages/en.ts`

#### 1. Explicit Tier-Strip Filter Affordance
- Add `aria-pressed={isSelected}` and a localized `title` (e.g., `点击按「推荐清理」筛选` / `再次点击取消筛选`) to each `.tier-segment` button.
- When `isSelected` is true, display a subtle trailing `×` clear indicator inside the active tier segment and a clear tinted border/background ring using semantic tokens so users immediately recognize it as an active toggle filter.

#### 2. Streamlined 5-Item Primary Category Segmented Bar
- Define `PRIMARY_CATEGORIES: ScanCategory[] = ['sessions', 'cache', 'temporary', 'logs']` for the visible `.segmented-track` (together with `全部` / `All` = 5 buttons total).
- Keep `ALL_CATEGORIES` (`sessions`, `cache`, `temporary`, `logs`, `custom`, `protectedData`) inside the `SlidersHorizontal` options popover:
  - On wide viewports (`>= 640px`), show a compact "More categories" section (`custom`, `protectedData`) inside the popover so power users never lose access.
  - On narrow viewports (`< 640px`), the existing `.control-menu-category` block continues to show all categories (`All` + `ALL_CATEGORIES`).
- Users wanting to inspect protected/not-recommended items primarily click「不建议清理」on the tier strip above, eliminating the side-by-side mental clash between `不建议清理` and `受保护数据`.

#### 3. Active Filter Chips Strip
- Render a compact `.active-filters-bar` directly below `.control-bar` **only when** at least one filter or non-default option is active (`recommendation`, `category`, `age !== 'all'`, `searchInput.trim()`, or `sortOrder !== 'sizeDesc'`):
  - Each active condition renders as a removable chip (`<button className="active-filter-chip"><span>{label}</span><X size={11} /></button>`) that clears only that condition:
    - Risk tier chip → `onChangeFilter({ recommendation: null })`
    - Category chip → `onChangeFilter({ category: null })`
    - Age chip → `onChangeFilter({ age: 'all' })`
    - Search chip → `onChangeSearchInput('')`
    - Sort chip (when `sortOrder !== 'sizeDesc'`) → `onChangeSortOrder('sizeDesc')`
  - Trailing「重置全部」(`data-testid="reset-filters-btn"`) button sits at the end of the chip bar (removed from the middle of `.control-bar` to free horizontal space at `1020×660`).
- When no filters are active, `.active-filters-bar` is not rendered (0px vertical overhead).

---

## 3. Internationalization, Styling & Accessibility

- **i18n (`zh-CN.ts` & `en.ts`)**:
  - Add sidebar section keys: `sidebar.section.cleanup`, `sidebar.section.toolsAndRecords`.
  - Add contextual toolbar refresh keys: `toolbar.refreshDevCache`, `toolbar.refreshInventory`, `toolbar.reloadPlugins`.
  - Add Project Space client filter keys: `projectSpace.filter.allClients`, `projectSpace.filter.clientAria`, `projectSpace.filter.clientChip`.
  - Add ItemListView tier filter tooltip & active filter chip keys: `items.tier.filterTitle`, `items.tier.clearFilterTitle`, `items.filter.moreCategories`, `items.activeFilters.aria`, `items.activeFilters.risk`, `items.activeFilters.category`, `items.activeFilters.age`, `items.activeFilters.search`, `items.activeFilters.sort`.
  - Remove orphaned `ProjectSessionsView`-only keys if unused anywhere else, or verify zero unused/missing keys via TypeScript `MessageKey` check and `bilingualViews.test.tsx`.
- **Styling**:
  - Strict compliance with `no-raw-colors.test.ts` (all colors via `var(--...)` / `color-mix(...)`).
  - Verify `1020×660` minimum window and `<640px` narrow container behavior (`layout.test.ts`).
  - Only `transform` and `opacity` animations; respect `prefers-reduced-motion`.

---

## 4. Verification & Testing Plan

1. **Unit & Component Tests (`cd apps/desktop && npm test`)**:
   - `Sidebar` grouping and testids intact.
   - `Toolbar.test.tsx`: context-aware refresh rendering/hiding, busy/disabled states, quiet appearance buttons.
   - `ProjectSpaceView.test.tsx`: client filter dropdown, left-list filtering, right-detail filtering, `initialClientId` preselection, and one-click clear chip.
   - `ItemListView.test.tsx`: 5-item primary category bar, `custom`/`protectedData` accessible in options menu, tier-strip `aria-pressed` & clear affordance, Active Filter Chips individual clear & reset-all.
   - `App.test.tsx`: `resolveToolbarRefresh` per view, single-client "按项目" navigating to `projectSpace` with `clientId` pre-applied, removing `ProjectSessionsView` route assertions.
   - `DevCacheView.test.tsx`, `InventoryView.test.tsx`, `PluginsView.test.tsx`: update assertions where routine header refresh buttons moved to `Toolbar`.
   - `bilingualViews.test.tsx`: zero CJK characters in English mode across all updated views.
   - `no-raw-colors.test.ts` & `layout.test.ts`.
   - Remove `apps/desktop/src/views/ProjectSessionsView.test.tsx`.
2. **Typecheck & Production Build**:
   - `cd apps/desktop && npm run typecheck && npm run build`
3. **E2E Tests**:
   - Update `apps/desktop/e2e/desktop.e2e.spec.ts` and `apps/desktop/e2e/plugins.spec.ts` for any changed refresh/category selectors, and run `npm run test:e2e` (with built `aicleaner-core` sidecar).
