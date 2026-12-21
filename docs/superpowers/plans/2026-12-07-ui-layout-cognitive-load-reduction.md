# Desktop UI Layout & Cognitive Load Reduction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce cognitive load in the AI Cleaner desktop UI by reorganizing sidebar navigation into 3 task groups, unifying the top toolbar refresh action across views, converging single-client project sessions into Project Space with client filtering, and simplifying `ItemListView` filtering with explicit tier affordances and Active Filter Chips.

**Architecture:** Frontend-only refactor in `apps/desktop/src/` (and E2E selector updates in `apps/desktop/e2e/`). Extract a pure `resolveToolbarRefresh` helper for context-aware top-bar refresh, extend frontend-only `SidebarSelection` so `projectSpace` accepts an optional `clientId`, add pure frontend client filtering to `ProjectSpaceView` using existing `clientIds` / `clientId` DTO fields, and streamline `ItemListView` controls without touching Swift Core, Rust Tauri, or JSON-RPC schemas.

**Tech Stack:** React 19, TypeScript, Vite, Vitest, Testing Library, Playwright, zero-dependency typed i18n (`src/i18n/`), semantic CSS tokens (`src/styles/tokens.css`).

**Spec:** `docs/superpowers/specs/2026-12-07-ui-layout-cognitive-load-reduction-design.md`

## Global Constraints

- **Frontend-only**: Zero changes to `protocol/rpc-v1.schema.json`, `Sources/`, or `apps/desktop/src-tauri/`. `QueryScope` in `apps/desktop/src/rpc/types.ts` must remain untouched.
- **No raw colors in CSS**: Every color in `apps/desktop/src/styles/app.css` must use semantic tokens (`var(--...)` / `color-mix(...)`); `apps/desktop/src/styles/no-raw-colors.test.ts` must pass.
- **No hardcoded UI strings**: All user-facing copy must live in `apps/desktop/src/i18n/messages/zh-CN.ts` and `apps/desktop/src/i18n/messages/en.ts`; `apps/desktop/src/i18n/bilingualViews.test.tsx` must pass with zero CJK leakage in English mode.
- **Responsive minimum window**: No clipping or horizontal overflow at `1020×660` (`apps/desktop/src/styles/layout.test.ts`).
- **Motion discipline**: Animate only `transform` and `opacity`; honor `prefers-reduced-motion`.
- **Verification**: Run `cd apps/desktop && npm run typecheck && npm test && npm run build` before finishing.

---

### Task 1: i18n Keys & Sidebar 3-Group Information Architecture

**Files:**
- Modify: `apps/desktop/src/i18n/messages/zh-CN.ts`
- Modify: `apps/desktop/src/i18n/messages/en.ts`
- Modify: `apps/desktop/src/components/Sidebar.tsx:91-310`
- Test: `apps/desktop/src/components/Sidebar.test.tsx` (create if absent or update existing)

**Interfaces:**
- Produces: New i18n keys in `zh-CN.ts` & `en.ts` consumed by Tasks 1–4:
  - `sidebar.section.cleanup`, `sidebar.section.toolsAndRecords`
  - `toolbar.refreshDevCache`, `toolbar.refreshInventory`, `toolbar.reloadPlugins`
  - `projectSpace.filter.allClients`, `projectSpace.filter.clientAria`, `projectSpace.filter.clientChip`
  - `items.tier.filterTitle`, `items.tier.clearFilterTitle`, `items.filter.moreCategories`
  - `items.activeFilters.aria`, `items.activeFilters.risk`, `items.activeFilters.category`, `items.activeFilters.age`, `items.activeFilters.search`, `items.activeFilters.sort`

- [ ] **Step 1: Add all new i18n keys to `zh-CN.ts` and `en.ts`**

Add to `apps/desktop/src/i18n/messages/zh-CN.ts`:
```ts
  // Toolbar contextual refresh
  'toolbar.refreshDevCache': '重新扫描开发工具缓存',
  'toolbar.refreshInventory': '刷新 Skills & MCP',
  'toolbar.reloadPlugins': '重新加载插件',

  // Sidebar sections
  'sidebar.section.cleanup': '空间清理',
  'sidebar.section.toolsAndRecords': '工具与记录',

  // Project Space client filter
  'projectSpace.filter.allClients': '全部客户端',
  'projectSpace.filter.clientAria': '按客户端筛选项目',
  'projectSpace.filter.clientChip': '客户端：{client}',

  // ItemListView tier filter & active filter chips
  'items.tier.filterTitle': '点击按「{tier}」筛选',
  'items.tier.clearFilterTitle': '点击取消「{tier}」筛选',
  'items.filter.moreCategories': '更多分类',
  'items.activeFilters.aria': '当前生效的筛选条件',
  'items.activeFilters.risk': '风险：{value}',
  'items.activeFilters.category': '分类：{value}',
  'items.activeFilters.age': '时间：{value}',
  'items.activeFilters.search': '搜索：{value}',
  'items.activeFilters.sort': '排序：{value}',
```

Add matching English entries to `apps/desktop/src/i18n/messages/en.ts`:
```ts
  // Toolbar contextual refresh
  'toolbar.refreshDevCache': 'Rescan dev caches',
  'toolbar.refreshInventory': 'Refresh Skills & MCP',
  'toolbar.reloadPlugins': 'Reload plugins',

  // Sidebar sections
  'sidebar.section.cleanup': 'Cleanup',
  'sidebar.section.toolsAndRecords': 'Tools & Records',

  // Project Space client filter
  'projectSpace.filter.allClients': 'All Clients',
  'projectSpace.filter.clientAria': 'Filter projects by client',
  'projectSpace.filter.clientChip': 'Client: {client}',

  // ItemListView tier filter & active filter chips
  'items.tier.filterTitle': 'Filter by {tier}',
  'items.tier.clearFilterTitle': 'Clear {tier} filter',
  'items.filter.moreCategories': 'More categories',
  'items.activeFilters.aria': 'Active filters',
  'items.activeFilters.risk': 'Risk: {value}',
  'items.activeFilters.category': 'Category: {value}',
  'items.activeFilters.age': 'Age: {value}',
  'items.activeFilters.search': 'Search: {value}',
  'items.activeFilters.sort': 'Sort: {value}',
```

- [ ] **Step 2: Write failing test for 3-group Sidebar order**

Create `apps/desktop/src/components/Sidebar.test.tsx`:
```tsx
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../i18n';
import { Sidebar } from './Sidebar';

describe('Sidebar task grouping', () => {
  it('renders Cleanup, AI Clients, and Tools & Records sections in order', () => {
    const { container } = render(
      <LocaleProvider initialPreference="zh-CN">
        <Sidebar
          selection={{ kind: 'allClients' }}
          onSelect={vi.fn()}
          isScanning={false}
          reportSummary={null}
          clients={[]}
          historicalFreedBytes={0}
          excludedCount={0}
          diskCapacity={null}
          diskUnavailable={false}
          lastScanTime=""
          platform="macos"
          effectiveTheme="light"
        />
      </LocaleProvider>,
    );

    const headers = Array.from(container.querySelectorAll('.sidebar-section-header')).map(
      (el) => el.textContent?.trim() ?? '',
    );
    expect(headers).toEqual(['空间清理', 'AI 客户端', '工具与记录']);

    const navButtons = Array.from(container.querySelectorAll('nav button[data-testid]')).map((el) =>
      el.getAttribute('data-testid'),
    );
    expect(navButtons).toEqual([
      'nav-all-clients',
      'nav-project-space',
      'nav-dev-cache',
      'nav-inventory',
      'nav-plugins',
      'nav-history',
      'nav-excluded',
    ]);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `cd apps/desktop && npx vitest run src/components/Sidebar.test.tsx`
Expected: FAIL (`headers` currently `['总览', 'AI 客户端']`, and `nav-dev-cache` is after `nav-inventory`).

- [ ] **Step 4: Reorganize `Sidebar.tsx` into 3 task-oriented sections**

In `apps/desktop/src/components/Sidebar.tsx`:
1. Section 1 (`sidebar.section.cleanup`): `nav-all-clients`, `nav-project-space`, `nav-dev-cache`.
2. Section 2 (`sidebar.section.clients`): detected `builtInClients` (or pre-scan / none-detected hint), followed by conditional `sidebar.section.temp` (`tempClients`).
3. Section 3 (`sidebar.section.toolsAndRecords`): `nav-inventory`, `nav-plugins`, `nav-history`, `nav-excluded`, followed by `extensionPages`.

- [ ] **Step 5: Run tests and typecheck**

Run: `cd apps/desktop && npm run typecheck && npx vitest run src/components/Sidebar.test.tsx`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/desktop/src/i18n/messages/zh-CN.ts apps/desktop/src/i18n/messages/en.ts apps/desktop/src/components/Sidebar.tsx apps/desktop/src/components/Sidebar.test.tsx
git commit -m "feat(desktop): reorganize sidebar into 3 task-oriented sections"
```

---

### Task 2: Context-Aware Toolbar Refresh & Quiet Appearance Controls

**Files:**
- Create: `apps/desktop/src/lib/toolbarRefresh.ts`
- Create: `apps/desktop/src/lib/toolbarRefresh.test.ts`
- Modify: `apps/desktop/src/components/Toolbar.tsx`
- Modify: `apps/desktop/src/components/Toolbar.test.tsx`
- Modify: `apps/desktop/src/App.tsx`
- Modify: `apps/desktop/src/views/DevCacheView.tsx`
- Modify: `apps/desktop/src/views/InventoryView.tsx`
- Modify: `apps/desktop/src/views/PluginsView.tsx`
- Modify: `apps/desktop/src/styles/app.css`
- Test: `apps/desktop/src/views/DevCacheView.test.tsx`, `apps/desktop/src/views/InventoryView.test.tsx`, `apps/desktop/src/views/PluginsView.test.tsx`, `apps/desktop/src/App.test.tsx`

**Interfaces:**
- Produces in `apps/desktop/src/lib/toolbarRefresh.ts`:
```ts
export interface ToolbarRefreshAction {
  label: string;
  title: string;
  isRefreshing: boolean;
  disabled: boolean;
  onRefresh: () => void;
}

export interface ResolveToolbarRefreshParams {
  selection: AppSelection;
  hasScanResults: boolean;
  isScanning: boolean;
  isCleaning: boolean;
  isUpdating: boolean;
  loadingDevCache: boolean;
  loadingInventory: boolean;
  loadingPlugins: boolean;
  platform: PlatformKind;
  t: Translator['t'];
  onStartScan: () => void;
  onRefreshDevCache: () => void;
  onRefreshInventory: () => void;
  onReloadPlugins: () => void;
}

export function resolveToolbarRefresh(
  params: ResolveToolbarRefreshParams,
): ToolbarRefreshAction | null;
```
- Consumes in `Toolbar.tsx`: `refreshAction?: ToolbarRefreshAction | null` (replacing `onStartScan`, `hasScanResults`, `isScanning`, `isCleaning`, `isUpdating`).

- [ ] **Step 1: Write failing unit tests for `resolveToolbarRefresh`**

Create `apps/desktop/src/lib/toolbarRefresh.test.ts` testing:
1. `allClients` / `client` / `projectSpace` / `worktrees`: returns `null` when `hasScanResults === false`; returns scan action with `⌘R` / `Ctrl+R` shortcut when `hasScanResults === true`; sets `disabled = true` while scanning/cleaning/updating.
2. `devCache`: always returns action calling `onRefreshDevCache`; `isRefreshing = loadingDevCache`.
3. `inventory`: always returns action calling `onRefreshInventory`; `isRefreshing = loadingInventory`.
4. `plugins`: always returns action calling `onReloadPlugins`; `isRefreshing = loadingPlugins`.
5. `history`, `excluded`, `extension`: returns `null`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd apps/desktop && npx vitest run src/lib/toolbarRefresh.test.ts`
Expected: FAIL (`Cannot find module './toolbarRefresh'`).

- [ ] **Step 3: Implement `apps/desktop/src/lib/toolbarRefresh.ts`**

Implement `resolveToolbarRefresh` with exhaustive `switch (selection.kind)` handling (include `case 'clientProjects':` in the main-scan group in Task 2; Task 3 removes `clientProjects` from both `SidebarSelection` and `resolveToolbarRefresh`).

- [ ] **Step 4: Run `toolbarRefresh.test.ts` to verify it passes**

Run: `cd apps/desktop && npx vitest run src/lib/toolbarRefresh.test.ts`
Expected: PASS.

- [ ] **Step 5: Update `Toolbar.tsx`, `app.css`, and `Toolbar.test.tsx`**

1. Update `ToolbarProps` in `apps/desktop/src/components/Toolbar.tsx` to accept `refreshAction: ToolbarRefreshAction | null` (and remove `onStartScan`, `hasScanResults`, `isScanning`, `isCleaning`, `isUpdating`, `platform` if unused).
2. Add `.toolbar-btn-quiet` class to the Language and Theme buttons in `Toolbar.tsx`.
3. In `apps/desktop/src/styles/app.css`, add `.toolbar-btn-quiet` rules using only semantic tokens (`border-color: transparent`, `background: transparent`, `box-shadow: none`, `color: var(--text-secondary)`; restoring surface/border/primary color on `:hover:not(:disabled)`, `:focus-visible`, and `.is-open`).
4. Update `apps/desktop/src/components/Toolbar.test.tsx` to pass `refreshAction` and assert hidden/visible/spinning/disabled states plus `.toolbar-btn-quiet` presence.

- [ ] **Step 6: Wire `resolveToolbarRefresh` in `App.tsx` and remove duplicate in-view routine refresh buttons**

1. In `apps/desktop/src/App.tsx`:
   - Compute `toolbarRefreshAction = useMemo(() => resolveToolbarRefresh(...), [...])`.
   - Pass `refreshAction={toolbarRefreshAction}` to `<Toolbar />`.
   - In `handleMenuAction` (`case 'scan.start':`), if `toolbarRefreshAction && !toolbarRefreshAction.disabled`, call `toolbarRefreshAction.onRefresh()`; otherwise if `sidebarSelection.kind === 'allClients'` (pre-scan), call `void handleStartScan()`.
2. In `apps/desktop/src/views/DevCacheView.tsx`: remove the routine header `data-testid="devcache-rescan"` button; keep the error-state retry button (`onRescan`).
3. In `apps/desktop/src/views/InventoryView.tsx`: remove the routine header `onRefresh` button; keep stale/cleanup recovery refresh triggers.
4. In `apps/desktop/src/views/PluginsView.tsx`: remove the routine `data-testid="plugins-reload-btn"` button; keep `onRefreshRegistry` in the registry tab.
5. Update affected assertions in `DevCacheView.test.tsx`, `InventoryView.test.tsx`, `PluginsView.test.tsx`, and `App.test.tsx`.

- [ ] **Step 7: Run tests and typecheck**

Run: `cd apps/desktop && npm run typecheck && npx vitest run src/lib/toolbarRefresh.test.ts src/components/Toolbar.test.tsx src/views/DevCacheView.test.tsx src/views/InventoryView.test.tsx src/views/PluginsView.test.tsx src/App.test.tsx src/styles/no-raw-colors.test.ts`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add apps/desktop/src/lib/toolbarRefresh.ts apps/desktop/src/lib/toolbarRefresh.test.ts apps/desktop/src/components/Toolbar.tsx apps/desktop/src/components/Toolbar.test.tsx apps/desktop/src/App.tsx apps/desktop/src/App.test.tsx apps/desktop/src/views/DevCacheView.tsx apps/desktop/src/views/DevCacheView.test.tsx apps/desktop/src/views/InventoryView.tsx apps/desktop/src/views/InventoryView.test.tsx apps/desktop/src/views/PluginsView.tsx apps/desktop/src/views/PluginsView.test.tsx apps/desktop/src/styles/app.css
git commit -m "feat(desktop): unify context-aware toolbar refresh and quiet appearance controls"
```

---

### Task 3: Project Space Client Filter & Converging `ProjectSessionsView`

**Files:**
- Modify: `apps/desktop/src/rpc/types.ts:878-895` (`SidebarSelection` only — do NOT modify `QueryScope`)
- Modify: `apps/desktop/src/views/ProjectSpaceView.tsx`
- Modify: `apps/desktop/src/views/ProjectSpaceView.test.tsx`
- Modify: `apps/desktop/src/App.tsx`
- Modify: `apps/desktop/src/components/Sidebar.tsx`
- Modify: `apps/desktop/src/styles/app.css`
- Delete: `apps/desktop/src/views/ProjectSessionsView.tsx`
- Delete: `apps/desktop/src/views/ProjectSessionsView.test.tsx`
- Test: `apps/desktop/src/App.test.tsx`, `apps/desktop/src/i18n/bilingualViews.test.tsx`

**Interfaces:**
- Produces in `apps/desktop/src/rpc/types.ts`:
```ts
export type SidebarSelection =
  | { kind: 'allClients' }
  | { kind: 'projectSpace'; clientId?: string }
  | { kind: 'worktrees' }
  | { kind: 'history' }
  | { kind: 'excluded' }
  | { kind: 'inventory' }
  | { kind: 'devCache' }
  | { kind: 'plugins' }
  | { kind: 'client'; clientId: string };
```
- Produces in `ProjectSpaceViewProps`:
```ts
  initialClientId?: string | null;
  clientDisplayNames?: Readonly<Record<string, string>>;
  onClientFilterChange?: (clientId: string) => void;
```

- [ ] **Step 1: Write failing tests in `ProjectSpaceView.test.tsx` for client filtering**

Add tests verifying:
1. Rendering with `initialClientId="claude-code"` pre-filters the project list to projects whose `clientIds` include `"claude-code"` and displays `data-testid="project-space-client-filter-chip"`.
2. Expanding a project with `clientFilter` active filters detail items to only those matching `item.clientId === clientFilter`.
3. Clicking the client filter chip clear button resets `clientFilter` to `""`, restores all projects/items, and invokes `onClientFilterChange?.('')`.
4. Selecting a client from `data-testid="project-space-client-select"` filters the list interactively.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd apps/desktop && npx vitest run src/views/ProjectSpaceView.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement client filter in `ProjectSpaceView.tsx` and styles in `app.css`**

In `apps/desktop/src/views/ProjectSpaceView.tsx`:
1. Add `clientFilter?: string` to `ProjectSpaceCache`.
2. Add `initialClientId`, `clientDisplayNames`, `onClientFilterChange` props.
3. Initialize `clientFilter` state from `initialClientId ?? cachedForCurrentScan?.clientFilter ?? ''` and sync via `useEffect` whenever `initialClientId` changes.
4. Compute `availableClients` from unique `project.clientIds` across `projects`, sorted by localized display name.
5. In `filteredProjects`, filter by `!clientFilter || (project.clientIds ?? []).includes(clientFilter)`.
6. In `groupedItems`, filter `items` by `!clientFilter || item.clientId === clientFilter` before grouping.
7. Render `<select data-testid="project-space-client-select">` in `.project-space-toolbar` (when `availableClients.length > 0`) and render removable chip `data-testid="project-space-client-filter-chip"` when `clientFilter` is non-empty.
8. Add semantic-token styles for `.project-space-client-select` and `.project-space-client-chip` in `apps/desktop/src/styles/app.css`.

- [ ] **Step 4: Remove `ProjectSessionsView` and bridge single-client "By Project" to `projectSpace`**

1. Update `SidebarSelection` in `apps/desktop/src/rpc/types.ts` (remove `clientProjects`, add `clientId?: string` to `projectSpace`) and remove the `case 'clientProjects':` branch from `apps/desktop/src/lib/toolbarRefresh.ts`.
2. In `apps/desktop/src/components/Sidebar.tsx`, simplify client active check from `selection.kind === 'client' || selection.kind === 'clientProjects'` to `selection.kind === 'client'`.
3. In `apps/desktop/src/App.tsx`:
   - Remove `ProjectSessionsView` lazy import, JSX branch, and `clientProjects`-only handlers (`handleToggleProjectSession`, `handleSelectAllProjectSessions`, `handleToggleProjectProtection` if unused elsewhere).
   - Update `onOpenClientProjects={(clientId) => setSidebarSelection({ kind: 'projectSpace', clientId })}`.
   - Pass `initialClientId={sidebarSelection.kind === 'projectSpace' ? (sidebarSelection.clientId ?? null) : null}`, `clientDisplayNames={inventoryClientDisplayNames}`, and `onClientFilterChange` (clearing `clientId` on `sidebarSelection` when reset to `''`) to `<ProjectSpaceView />`.
4. Delete `apps/desktop/src/views/ProjectSessionsView.tsx` and `apps/desktop/src/views/ProjectSessionsView.test.tsx`.
5. Update `apps/desktop/src/App.test.tsx` and `apps/desktop/src/i18n/bilingualViews.test.tsx` to verify single-client「按项目」navigates to `project-space-view` with the client filter chip active.

- [ ] **Step 5: Run tests and typecheck**

Run: `cd apps/desktop && npm run typecheck && npx vitest run src/views/ProjectSpaceView.test.tsx src/App.test.tsx src/i18n/bilingualViews.test.tsx src/styles/no-raw-colors.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add -A apps/desktop/src/
git commit -m "feat(desktop): add client filter to Project Space and converge ProjectSessionsView"
```

---

### Task 4: `ItemListView` Filtering Reduction (Tier Affordance, 5-Item Category Bar, Active Filter Chips)

**Files:**
- Modify: `apps/desktop/src/views/ItemListView.tsx`
- Modify: `apps/desktop/src/styles/app.css`
- Test: `apps/desktop/src/views/ItemListView.test.tsx` (create or extend), `apps/desktop/src/styles/layout.test.ts`, `apps/desktop/src/styles/no-raw-colors.test.ts`, `apps/desktop/src/i18n/bilingualViews.test.tsx`

**Interfaces:**
- Consumes: i18n keys added in Task 1 (`items.tier.*`, `items.filter.moreCategories`, `items.activeFilters.*`).
- Preserves existing `data-testid`s: `tier-filter-<tier>`, `cat-filter-all`, `cat-filter-sessions`, `cat-filter-cache`, `cat-filter-temporary`, `cat-filter-logs`, `menu-cat-filter-<category|all>`, `reset-filters-btn`, `control-options-btn`, `control-options-menu`.
- Adds `data-testid="active-filters-bar"` and `data-testid="active-filter-chip-<key>"` (`risk`, `category`, `age`, `search`, `sort`).

- [ ] **Step 1: Write failing tests for `ItemListView` filtering enhancements**

Add tests in `apps/desktop/src/views/ItemListView.test.tsx` verifying:
1. Primary segmented track renders 5 buttons (`cat-filter-all`, `cat-filter-sessions`, `cat-filter-cache`, `cat-filter-temporary`, `cat-filter-logs`) and does NOT render `cat-filter-custom` or `cat-filter-protectedData` in the main bar.
2. Opening `control-options-btn` exposes `menu-cat-filter-custom` and `menu-cat-filter-protectedData` inside the popover menu.
3. Tier segments set `aria-pressed="true"` when active and render a clear indicator (`×`).
4. When no filter/custom sort is active, `active-filters-bar` is not rendered.
5. When `recommendation`, `category`, `age`, `searchInput`, or non-default `sortOrder` is active, `active-filters-bar` renders individual chips and clicking a chip clears only that criterion, while clicking `reset-filters-btn` invokes `onResetFilters`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd apps/desktop && npx vitest run src/views/ItemListView.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `ItemListView.tsx` filtering reduction and CSS in `app.css`**

In `apps/desktop/src/views/ItemListView.tsx`:
1. Split category constants:
   ```ts
   const PRIMARY_CATEGORIES: ScanCategory[] = ['sessions', 'cache', 'temporary', 'logs'];
   const SECONDARY_CATEGORIES: ScanCategory[] = ['custom', 'protectedData'];
   const ALL_CATEGORIES: ScanCategory[] = [...PRIMARY_CATEGORIES, ...SECONDARY_CATEGORIES];
   ```
2. On `.tier-segment` buttons: add `aria-pressed={isSelected}`, `title={t(isSelected ? 'items.tier.clearFilterTitle' : 'items.tier.filterTitle', { tier: recommendationDisplayName(tier, locale) })}`, and render a small `<X size={11} className="tier-clear-icon" aria-hidden="true" />` when `isSelected`.
3. Render only `PRIMARY_CATEGORIES` in `.segmented-track`.
4. Inside `control-options-menu`, add a `.control-menu-more-categories` group (hidden on `<640px` where `.control-menu-category` already shows all categories) listing `SECONDARY_CATEGORIES` (`custom`, `protectedData`) with `data-testid="menu-cat-filter-<cat>"`.
5. Remove the inline `reset-filters-btn` from `.control-bar`.
6. Compute `activeChips` array from `filter.recommendation`, `filter.category`, `filter.age !== 'all'`, `searchInput.trim()`, and `sortOrder !== 'sizeDesc'`. When `activeChips.length > 0`, render `.active-filters-bar` (`data-testid="active-filters-bar"`) with each chip button and the trailing `reset-filters-btn`.
7. Add semantic-token CSS for `.tier-clear-icon`, `.control-menu-more-categories`, `.active-filters-bar`, and `.active-filter-chip` in `apps/desktop/src/styles/app.css`.

- [ ] **Step 4: Run tests**

Run: `cd apps/desktop && npm run typecheck && npx vitest run src/views/ItemListView.test.tsx src/styles/layout.test.ts src/styles/no-raw-colors.test.ts src/i18n/bilingualViews.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src/views/ItemListView.tsx apps/desktop/src/views/ItemListView.test.tsx apps/desktop/src/styles/app.css
git commit -m "feat(desktop): streamline ItemListView filters with active filter chips"
```

---

### Task 5: E2E Sync & Full Verification Gate

**Files:**
- Modify: `apps/desktop/e2e/desktop.e2e.spec.ts` (if any removed selector is referenced)
- Modify: `apps/desktop/e2e/plugins.spec.ts` (update `plugins-reload-btn` → `toolbar-scan` if referenced)

- [ ] **Step 1: Audit and update E2E specs for updated selectors**

Check `apps/desktop/e2e/desktop.e2e.spec.ts` and `apps/desktop/e2e/plugins.spec.ts` for any references to `plugins-reload-btn`, `devcache-rescan`, `cat-filter-protectedData`, `cat-filter-custom`, or `ProjectSessionsView`, and update them to the new unified toolbar / Project Space / options-menu flows.

- [ ] **Step 2: Run full desktop verification suite**

Run:
```bash
cd apps/desktop && npm run typecheck && npm test && npm run build
```
Expected: All typechecks, Vitest suites (including `no-raw-colors.test.ts`, `layout.test.ts`, `bilingualViews.test.tsx`, `protocol.test.ts`), and Vite production build pass with 0 errors.

- [ ] **Step 3: Verify built-in rules check (sanity)**

Run:
```bash
python3 scripts/generate-built-in-rules.py --check
```
Expected: Exit code 0.

- [ ] **Step 4: Commit any E2E updates**

```bash
git add apps/desktop/e2e/
git commit -m "test(desktop): align E2E selectors with updated toolbar and navigation"
```
