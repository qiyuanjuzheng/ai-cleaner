import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startE2EBridge } from './sidecar-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopRoot, '../..');

/**
 * Build the Project Space row test id the same way the Swift side does
 * (`ProjectSpaceIndex` → `PlatformPath.normalize` → `git:<path>`): Windows
 * drive letters are upper-cased and separators become `/`, POSIX paths are
 * kept as-is. Node's `path.join` yields `C:\...` on Windows, which never
 * matches the rendered `projectId`.
 */
function projectSpaceRepoTestId(repoPath: string): string {
  const normalized = process.platform === 'win32'
    ? repoPath.replace(/\\/g, '/').replace(/^[a-z]:/, (d) => d.toUpperCase())
    : repoPath;
  return `project-space-row-git:${normalized}/.git`;
}
/**
 * The Kiroween seasonal invitation (Oct 25 – Dec 15) opens on fresh settings and would
 * block clicks. Whenever it shows up, dismiss it so the flow under test keeps going.
 */
async function dismissSeasonalInvitation(page: Page) {
  await page.addLocatorHandler(page.getByTestId('seasonal-invitation-dialog'), async () => {
    await page.getByTestId('seasonal-invitation-dismiss').click();
  });
}
/** Waits for finite (entrance) animations so layout measurements aren't taken mid-motion. */
async function waitForEntranceAnimations(page: Page) {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity))
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
  );
}
/** Switches from the post-scan Safe Clean overview to the full Details list when needed. */
async function openDetailsMode(page: Page, timeout = 30_000) {
  const safeView = page.getByTestId('safe-clean-view');
  const itemList = page.getByTestId('item-list-view');
  await expect(safeView.or(itemList)).toBeVisible({ timeout });
  if (await safeView.isVisible()) {
    await page.getByTestId('safe-clean-mode-details').click();
  }
  await expect(itemList).toBeVisible({ timeout });
}

test.beforeEach(async ({ page }) => {
  await dismissSeasonalInvitation(page);
});

test.describe('AI Cleaner Desktop E2E (Real Swift aicleaner-core sidecar)', () => {
  test('project group reflects actual selection and indents session rows at minimum width', async ({ page }, testInfo) => {
    const slug = 'project-with-a-long-name-to-check-title-truncation-at-the-minimum-window-width';
    const groupName = `2026-01-15 · ${slug}`;
    const manualSlug = 'manual-only-project';
    const archivedTitle = 'Archived session in the mixed project';
    const archiveID = randomUUID();
    const archiveFile = `rollout-2026-01-15T10-00-00-${archiveID}.jsonl`;
    const bridge = await startE2EBridge({
      repoRoot,
      setupSandbox(home) {
        // Codex linked worktrees are scanned on macOS, Linux, and Windows.
        const seed = path.join(home, 'worktree-seed');
        const bareOrigin = path.join(home, 'worktree-origin.git');
        execFileSync('git', ['init', '--quiet', '--template=', seed]);
        execFileSync('git', [
          '-C', seed, '-c', 'user.name=E2E fixture', '-c', 'user.email=e2e@example.invalid',
          '-c', 'commit.gpgSign=false', 'commit', '--quiet', '--allow-empty', '-m', 'Initial fixture',
        ]);
        execFileSync('git', ['clone', '--quiet', '--bare', seed, bareOrigin]);
        const bucket = path.join(home, '.codex', 'worktrees', '2026-01-15');
        fs.mkdirSync(bucket, { recursive: true });
        const workspace = path.join(bucket, slug);
        for (const dir of [workspace, path.join(bucket, manualSlug)]) {
          execFileSync('git', ['--git-dir', bareOrigin, 'worktree', 'add', '--quiet', '--detach', dir, 'HEAD']);
          fs.writeFileSync(path.join(dir, 'scratch.txt'), 'uncommitted work');
        }
        const archive = path.join(home, '.codex', 'archived_sessions');
        fs.mkdirSync(archive, { recursive: true });
        fs.writeFileSync(path.join(archive, archiveFile), [
          { type: 'session_meta', payload: { id: archiveID, cwd: workspace } },
          { type: 'event_msg', payload: { type: 'user_message', message: archivedTitle } },
        ].map((record) => JSON.stringify(record)).join('\n') + '\n');
      },
    });
    try {
      await page.setViewportSize({ width: 1020, height: 660 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(bridge.baseUrl);
      await page.getByTestId('start-scan-button').click();
      await page.getByTestId('nav-client-codex').click();
      await page.getByTestId('cat-filter-sessions').click();
      const mixed = page.getByTestId('project-group-header').filter({ hasText: groupName });
      const archived = page.getByTestId('scan-item-row').and(page.locator(`[data-item-id$="${archiveFile}"]`));
      const manual = page.getByTestId('scan-item-row').and(page.locator(`[data-item-id$="${slug}"]`));
      await expect(archived).toBeVisible();
      await expect(manual).toHaveCount(1);
      const select = mixed.getByTestId('project-group-toggle');
      await select.click();
      await expect(archived.getByRole('checkbox')).toHaveAttribute('aria-checked', 'true');
      await waitForEntranceAnimations(page);
      await page.screenshot({ path: testInfo.outputPath('project-group.png') });
      await expect.soft(select).toHaveAttribute('aria-checked', 'mixed', { timeout: 1500 });
      await expect(manual.getByRole('checkbox')).toHaveAttribute('aria-checked', 'false');
      await expect.soft(mixed).toContainText('批量跳过 1 项', { timeout: 1500 });

      const header = await mixed.boundingBox();
      const child = await archived.boundingBox();
      const groupControl = await select.boundingBox();
      const rowControl = await archived.getByRole('checkbox').boundingBox();
      expect.soft(child!.x).toBeGreaterThan(header!.x);
      expect.soft(rowControl!.x).toBeGreaterThan(groupControl!.x);
      // AICL-69：头部不再展示工作区路径；文件夹图标点击后经 host 打开目录
      await expect(mixed.locator('.project-header-path')).toHaveCount(0);
      await mixed.getByTestId('project-header-reveal-btn').click();
      const groupWorkspace = path.join(
        bridge.fixtureInfo.sandboxHome, '.codex', 'worktrees', '2026-01-15', slug,
      );
      // 核心在 Windows 上上报正斜杠路径：两侧统一按 / 比较（AICL-69）
      const toPosix = (p: string) => p.replace(/\\/g, '/');
      await expect.poll(() => bridge.revealedPaths.at(-1) ?? '').toBe(toPosix(groupWorkspace));

      const collapse = mixed.getByTestId('project-group-collapse-toggle');
      await collapse.click();
      await expect(archived).toHaveCount(0);
      await expect(mixed.getByTestId('project-group-collapse-toggle')).toHaveAttribute('aria-expanded', 'false');
      await collapse.click();
      await expect(archived.getByRole('checkbox')).toHaveAttribute('aria-checked', 'true');

      const manualGroup = page.getByTestId('project-group-header').filter({ hasText: manualSlug });
      const manualToggle = manualGroup.getByTestId('project-group-toggle');
      await expect.soft(manualToggle).toBeDisabled({ timeout: 1500 });
      await expect.soft(manualToggle).toHaveAttribute('aria-checked', 'false', { timeout: 1500 });
      await expect.soft(manualGroup).toContainText('批量跳过 1 项', { timeout: 1500 });

      const all = page.getByTestId('project-group-header').filter({ hasText: bridge.fixtureInfo.projectName });
      await all.getByTestId('project-group-toggle').click();
      await expect(all.getByTestId('project-group-toggle')).toHaveAttribute('aria-checked', 'true');
      await all.getByTestId('project-group-toggle').click();
      await expect(all.getByTestId('project-group-toggle')).toHaveAttribute('aria-checked', 'false');

      await page.getByTestId('items-search-input').fill(archiveFile);
      await expect(manual).toHaveCount(0);
      await expect(archived.getByRole('checkbox')).toHaveAttribute('aria-checked', 'true');
      await mixed.getByRole('button', { name: '排除整个项目会话' }).click({ timeout: 2000 });
      await expect(page.getByTestId('empty-items-state')).toBeVisible();
      await expect(page.getByTestId('selection-count')).toBeHidden();
      await page.getByTestId('nav-excluded').click();
      await expect(page.getByTestId('excluded-row')).toContainText(groupName);
      await page.getByTestId('restore-excluded-btn').click();
      await expect(page.getByTestId('excluded-empty-state')).toBeVisible();
      await page.getByTestId('nav-client-codex').click();
      await page.getByTestId('items-search-input').fill('');
      await page.getByTestId('cat-filter-sessions').click();
      await expect(mixed).toContainText('2 项');
      await expect(mixed.getByTestId('project-group-toggle')).toHaveAttribute('aria-checked', 'false');
      expect(await page.getByTestId('virtual-item-list').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);

      await page.getByTestId('open-project-sessions-btn').click();
      await expect(page.getByTestId('project-space-view')).toBeVisible();
      await expect(page.getByTestId('project-space-client-filter-chip')).toBeVisible();
      await page.locator('.project-space-row', { hasText: bridge.fixtureInfo.projectName }).first().click();
      await page.getByTestId('project-space-toggle-protection-btn').click();
      await expect(page.getByTestId('project-space-protection-banner')).toBeVisible();
      await page.getByTestId('nav-client-codex').click();
      await page.getByTestId('cat-filter-sessions').click();
      const groupLock = all.getByTestId('project-group-locked');
      const locked = page.getByTestId('scan-item-row').filter({ hasText: bridge.fixtureInfo.longTitle });
      await expect(groupLock).toBeVisible();
      await expect(all.getByTestId('project-group-toggle')).toHaveCount(0);
      await expect(locked.getByTestId('item-locked-badge')).toBeVisible();
      expect((await locked.boundingBox())!.x).toBeGreaterThan((await all.boundingBox())!.x);
      expect((await locked.getByTestId('item-locked-badge').boundingBox())!.x).toBeGreaterThan((await groupLock.boundingBox())!.x);
    } finally {
      await bridge.close();
    }
  });

  test('complete lifecycle: scan, filter, full title, exclude/restore, project protection, real recycle, history & theme', async ({
    page,
  }) => {
    const bridge = await startE2EBridge({ repoRoot });
    try {
      const appUrl = bridge.baseUrl;
      await page.goto(appUrl);

      // 1. Landing hero + real startup disk capacity footer
      await expect(page.getByTestId('scan-ready-hero')).toBeVisible();
      await expect(page.getByTestId('disk-usage-footer')).toContainText('可用');

      // 2. Start real scan via Hero CTA
      await page.getByTestId('start-scan-button').click();
      await openDetailsMode(page);
      await expect(page.getByTestId('dashboard-title')).toHaveText('空间总览');
      await expect(page.getByTestId('nav-client-codex')).toBeVisible();

      // 3. Search & Full Session Title inspection via real `items.get`
      const searchInput = page.getByTestId('items-search-input');
      await searchInput.fill('Cross-platform Tauri 2');
      await expect(page.getByTestId('scan-item-row')).toHaveCount(1);
      // AICL-69：长会话标题用满行宽（无人为 70% 上限），日期列完整落在行卡片内。
      const titleLayout = await page.getByTestId('scan-item-row').first().evaluate((row) => {
        const rect = (node: Element) => node.getBoundingClientRect();
        const main = row.querySelector('.item-row-main');
        const title = row.querySelector('.item-row-title');
        const date = row.querySelector(':scope > div:last-child > div:last-child');
        if (!main || !title || !date) throw new Error('row layout nodes missing');
        return {
          mainWidth: rect(main).width,
          titleWidth: rect(title).width,
          cardRight: rect(row).right,
          dateRight: rect(date).right,
        };
      });
      expect(titleLayout.titleWidth).toBeGreaterThan(titleLayout.mainWidth * 0.75);
      expect(titleLayout.dateRight).toBeLessThanOrEqual(titleLayout.cardRight);
      await page.getByTestId('item-full-title-btn').first().click();
      await expect(page.getByTestId('full-title-modal')).toBeVisible();
      await expect(page.getByTestId('full-title-content')).toContainText(bridge.fixtureInfo.longTitle);
      await page.getByRole('button', { name: '关闭' }).click();
      await expect(page.getByTestId('full-title-modal')).toBeHidden();

      // 4. Reveal path through Core-verified `items.resolvePath`
      await page.getByTestId('item-reveal-btn').first().click();
      await expect.poll(() => bridge.revealedPaths.length).toBeGreaterThan(0);

      // Reset search filter
      await page.getByTestId('reset-filters-btn').click();

      // 5. Project Space (bridged from single client) & Project Protection
      await page.getByTestId('nav-client-codex').click();
      await page.getByTestId('open-project-sessions-btn').click();
      await expect(page.getByTestId('project-space-view')).toBeVisible();
      await expect(page.getByTestId('project-space-client-select')).toContainText('Codex');
      const projectRow = page.locator('.project-space-row', { hasText: bridge.fixtureInfo.projectName }).first();
      await expect(projectRow).toBeVisible();
      await projectRow.click();

      await page.getByTestId('project-space-toggle-protection-btn').click();
      await expect(page.getByTestId('project-space-protection-banner')).toBeVisible();
      // Unlock again to verify round-trip persistence
      await page.getByTestId('project-space-toggle-protection-btn').click();
      await expect(page.getByTestId('project-space-protection-banner')).toBeHidden();

      await page.getByTestId('nav-client-codex').click();
      await expect(page.getByTestId('item-list-view')).toBeVisible();

      // 6. Exclude one log file & verify Excluded Items view + Restore
      await searchInput.fill('e2e-exclude-me.log');
      await expect(page.getByTestId('scan-item-row')).toHaveCount(1);
      await expect(page.getByTestId('scan-item-row').first()).toContainText('e2e-exclude-me.log');
      await page.getByTestId('item-more-btn').first().click();
      await page.getByTestId('ctx-exclude-item').click();
      await expect(page.getByTestId('empty-items-state')).toBeVisible();

      await page.getByTestId('nav-excluded').click();
      await expect(page.getByTestId('excluded-items-view')).toBeVisible();
      await expect(page.getByTestId('excluded-row')).toHaveCount(1);
      await page.getByTestId('restore-excluded-btn').first().click();
      await expect(page.getByTestId('excluded-empty-state')).toBeVisible();

      // 7. Select one recommended file -> Preview -> Execute real native recycle
      await page.getByTestId('nav-all-clients').click();
      await searchInput.fill('e2e-stale-cache.log');
      await expect(page.getByTestId('scan-item-row')).toHaveCount(1);
      await expect(page.getByTestId('scan-item-row').first()).toContainText('e2e-stale-cache.log');
      await page.getByTestId('item-checkbox').first().click();

      await expect(page.getByTestId('selection-dock')).toBeVisible();
      await page.getByTestId('open-trash-confirm-btn').click();
      await expect(page.getByTestId('trash-confirm-modal')).toBeVisible();
      await page.getByTestId('confirm-trash-execute-btn').click();

      // Celebration pill appears and original file is gone from sandbox
      await expect(page.getByTestId('cleanup-result-pill')).toBeVisible();
      expect(fs.existsSync(bridge.fixtureInfo.staleTmpPath)).toBe(false);

      // 9. Cleanup History view reflects the real recycled run
      await page.getByTestId('nav-history').click();
      await expect(page.getByTestId('cleanup-history-view')).toBeVisible();
      await expect(page.getByTestId('history-trend-chart')).toBeVisible();
      await expect(page.getByTestId('history-client-ranking')).toContainText('Codex');
      await page.getByTestId('history-metric-daily').click();
      await page.getByTestId('history-range-allTime').click();

      // 10. Theme selection from the ThemePanel persists through real sidecar settings.set.
      const html = page.locator('html');
      const appearance = page.getByTestId('toolbar-appearance');
      const themePanel = page.getByTestId('theme-panel');
      const pickTheme = async (choice: 'light' | 'dark' | 'system' | 'kiroween') => {
        await appearance.click();
        await expect(appearance).toHaveAttribute('aria-expanded', 'true');
        await expect(themePanel).toBeVisible();
        await page.getByTestId(`theme-option-${choice}`).click();
        // The panel closes immediately on selection.
        await expect(themePanel).toBeHidden();
        await expect(appearance).toHaveAttribute('aria-expanded', 'false');
      };
      await pickTheme('dark');
      await expect(appearance).toContainText('深色极光');
      await expect(html).toHaveAttribute('data-theme-key', 'dark');
      await expect(html).toHaveAttribute('data-theme', 'dark');
      await pickTheme('kiroween');
      await expect(appearance).toContainText('Kiroween');
      await expect(html).toHaveAttribute('data-theme-key', 'kiroween');
      await expect(html).toHaveAttribute('data-theme', 'dark');
      // Reloading keeps the same bridge and sidecar: Kiroween comes back from the persisted settings.
      await page.reload();
      await expect(page.getByTestId('scan-ready-hero')).toBeVisible();
      await expect(html).toHaveAttribute('data-theme-key', 'kiroween');
      await expect(html).toHaveAttribute('data-theme', 'dark');
      await expect(appearance).toContainText('Kiroween');
      // Back to 跟随系统 so the remaining steps run with the default theme.
      await pickTheme('system');
      await expect(appearance).toContainText('跟随系统');
      await expect(html).not.toHaveAttribute('data-theme-key', 'kiroween');

      // 11. Keyboard shortcut (Cmd+R on macOS / Ctrl+R on Windows & Linux) starts rescan
      const shortcut = process.platform === 'darwin' ? 'Meta+r' : 'Control+r';
      await page.keyboard.press(shortcut);
      await openDetailsMode(page);
      await expect(page.getByTestId('toolbar-scan')).toBeEnabled();
    } finally {
      await bridge.close();
    }
  });

  test('the AI client sidebar scrolls when its navigation exceeds the window', async ({ page }) => {
    const fixtureCount = 40;
    const bridge = await startE2EBridge({
      repoRoot,
      setupSandbox(home) {
        const pluginRoot = path.join(home, '.aicleaner-data', 'plugins', 'installed');
        for (let index = 1; index <= fixtureCount; index++) {
          const number = String(index).padStart(2, '0');
          const id = `sidebar-fixture-${number}`;
          const relativeCachePath = `sidebar-fixtures/${id}`;
          const cacheDir = path.join(home, relativeCachePath);
          fs.mkdirSync(cacheDir, { recursive: true });
          fs.writeFileSync(path.join(cacheDir, 'fixture.bin'), Buffer.alloc(4096));

          const platform = {
            rules: [{
              id: `${id}-cache`,
              displayName: 'Fixture cache',
              path: `{home}/${relativeCachePath}`,
              category: 'cache',
              mode: 'directory',
              recommendation: 'recommended',
              explanation: 'Rebuildable sidebar test cache.',
            }],
          };
          const manifest = {
            schemaVersion: '1.0',
            id,
            kind: 'client',
            version: '1.0.0',
            minCoreVersion: '2.0.0',
            name: `Sidebar fixture ${number}`,
            description: 'Local client pack for the sidebar scrolling test.',
            protectedSummary: 'Fixture contains only rebuildable cache data.',
            platforms: { macos: platform, windows: platform, linux: platform },
          };
          const packDir = path.join(pluginRoot, id);
          fs.mkdirSync(packDir, { recursive: true });
          fs.writeFileSync(path.join(packDir, 'manifest.json'), JSON.stringify(manifest));
        }
      },
    });
    try {
      await page.setViewportSize({ width: 1180, height: 660 });
      await page.goto(bridge.baseUrl);
      await page.getByTestId('start-scan-button').click();

      const sidebar = page.locator('aside[aria-label="主导航侧栏"]');
      const expandClientsBtn = sidebar.getByTestId('sidebar-clients-toggle');
      await expect(expandClientsBtn).toBeVisible();
      await expandClientsBtn.click();
      const fixtureClients = sidebar.getByTestId(/^nav-client-sidebar-fixture-/);
      const lastClient = fixtureClients.last();
      const footer = page.getByTestId('disk-usage-footer');
      await expect(fixtureClients).toHaveCount(fixtureCount);
      await expect(lastClient).not.toBeInViewport();
      const footerTop = await footer.evaluate((element) => element.getBoundingClientRect().top);

      await sidebar.getByText('AI 客户端', { exact: true }).hover();
      await page.mouse.wheel(0, 1800);
      await expect(lastClient).toBeInViewport();
      await expect(footer).toBeInViewport({ ratio: 1 });
      expect(await footer.evaluate((element) => element.getBoundingClientRect().top)).toBe(footerTop);
    } finally {
      await bridge.close();
    }
  });

  test('cleanup history scrolls from the fixed page heading', async ({ page }) => {
    const bridge = await startE2EBridge({ repoRoot });
    try {
      const records = Array.from({ length: 6 }, (_, index) => ({
        id: randomUUID(),
        timestamp: new Date(Date.now() - index * 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z'),
        freedBytes: 2048,
        trashedCount: 1,
        clientBreakdown: [],
        categoryBreakdown: [],
        sampleItemNames: [`history-scroll-${index}.log`],
      }));
      const dataDir = path.join(bridge.fixtureInfo.sandboxHome, '.aicleaner-data');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'cleanup-history.json'), JSON.stringify(records));

      await page.setViewportSize({ width: 1180, height: 660 });
      await page.goto(bridge.baseUrl);
      await page.getByTestId('nav-history').click();
      const heading = page.getByRole('heading', { name: '清理记录', exact: true });
      const lastRecord = page.getByTestId('history-recent-list').getByText('history-scroll-4.log');
      await expect(lastRecord).toBeAttached();
      await expect(lastRecord).not.toBeInViewport();
      await waitForEntranceAnimations(page);
      const top = await heading.evaluate((element) => element.getBoundingClientRect().top);

      await heading.hover();
      await page.mouse.wheel(0, 600);
      await expect(lastRecord).toBeInViewport();
      await expect(heading).toBeInViewport();
      expect(await heading.evaluate((element) => element.getBoundingClientRect().top)).toBe(top);
    } finally {
      await bridge.close();
    }
  });

  test('keeps deep scan rows visible while refreshing selection', async ({ page }) => {
    const bridge = await startE2EBridge({ repoRoot, stressFileCount: 2200 });
    let releaseRefresh!: () => void;
    let releasePrefetch!: () => void;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const prefetchGate = new Promise<void>((resolve) => { releasePrefetch = resolve; });
    let refreshPending = false;
    let failVisibleRefreshOnce = true;
    const refreshedQueries: Array<{ offset: number; limit: number }> = [];
    try {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(bridge.baseUrl);
      await page.getByTestId('start-scan-button').click();
      await openDetailsMode(page);
      const viewport = page.getByTestId('virtual-item-list');
      await expect(page.getByTestId('section-header-recommended')).toContainText('2202 项');
      await viewport.evaluate((el) => { el.scrollTop = 62 * 1050; });
      const row = page.getByTestId('scan-item-row').and(page.locator('[data-row-index="1054"]'));
      const checkbox = row.getByTestId('item-checkbox');
      await expect(checkbox).toBeInViewport();

      await page.route(`${bridge.baseUrl}/rpc`, async (route) => {
        const { method, params } = route.request().postDataJSON();
        if (refreshPending && method === 'items.query') {
          refreshedQueries.push({ offset: params.offset, limit: params.limit });
          if (params.offset === 1000) {
            await refreshGate;
            if (failVisibleRefreshOnce) {
              failVisibleRefreshOnce = false;
              await route.abort();
              return;
            }
          } else {
            await prefetchGate;
          }
        }
        await route.continue();
      });
      refreshPending = true;
      await checkbox.click();
      await expect.poll(() => refreshedQueries.some((q) => q.offset === 1000)).toBe(true);
      expect(await checkbox.count()).toBe(1);
      expect(refreshedQueries[0]).toEqual({ offset: 1000, limit: 1 });
      // The sidecar acknowledged the toggle, while group summary queries are still blocked.
      const adjacent = page.locator('[data-row-index="1055"]').getByTestId('item-checkbox');
      const third = page.locator('[data-row-index="1056"]').getByTestId('item-checkbox');
      await expect(adjacent).toBeEnabled({ timeout: 2000 });
      await expect(checkbox).toHaveAttribute('aria-checked', 'true', { timeout: 2000 });

      // A consecutive click on an adjacent row updates immediately without marking sibling rows pending
      // or refetching a 200-item page.
      await adjacent.click();
      await expect(adjacent).toHaveAttribute('aria-checked', 'true', { timeout: 2000 });
      await expect(third).toBeEnabled({ timeout: 2000 });
      expect(refreshedQueries.every((q) => q.limit === 1)).toBe(true);

      releaseRefresh();
      await expect.poll(() => refreshedQueries.filter((q) => q.offset === 1000).length, { timeout: 3000 }).toBeGreaterThanOrEqual(2);
      await expect(checkbox).toHaveAttribute('aria-checked', 'true');
      await expect(adjacent).toHaveAttribute('aria-checked', 'true');
      await expect(checkbox).toBeInViewport();
      await expect(page.getByTestId('error-banner')).toHaveCount(0, { timeout: 1000 });
      refreshPending = false;
      releasePrefetch();

      await page.getByTestId('items-search-input').fill('bulk-02199.log');
      const results = page.getByTestId('scan-item-row');
      await expect(results).toHaveCount(1);
      await expect(results).toContainText('bulk-02199.log');
      await expect(results).toBeInViewport();
    } finally {
      releaseRefresh();
      releasePrefetch();
      await page.unrouteAll({ behavior: 'wait' });
      await bridge.close();
    }
  });

  test('virtual scrolling stays smooth with 5,200+ real scanned items', async ({ page }) => {
    test.setTimeout(90_000);
    const bridge = await startE2EBridge({ repoRoot, stressFileCount: 5200 });
    try {
      const appUrl = bridge.baseUrl;
      await page.goto(appUrl);

      await page.getByTestId('start-scan-button').click();
      await openDetailsMode(page, 60_000);
      await expect(page.getByTestId('section-header-recommended')).toContainText('5202 项');

      // DOM virtualization check: 5,200+ items exist, but DOM renders only a tiny window (< 80 rows)
      const initialRenderedRows = await page.getByTestId('scan-item-row').count();
      expect(initialRenderedRows).toBeGreaterThan(5);
      expect(initialRenderedRows).toBeLessThan(80);

      const viewport = page.getByTestId('virtual-item-list');
      const heading = page.getByTestId('dashboard-title');
      for (const [navigation, title] of [['nav-all-clients', '空间总览'], ['nav-client-codex', 'Codex']]) {
        await page.getByTestId(navigation).click();
        await expect(heading).toHaveText(title);
        await waitForEntranceAnimations(page);
        const top = await heading.evaluate((element) => element.getBoundingClientRect().top);
        await heading.hover();
        await page.mouse.wheel(0, 480);
        await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        expect(await heading.evaluate((element) => element.getBoundingClientRect().top)).toBe(top);
      }

      // Scroll far down (to ~item #2,600) and verify lazy 200-item paging renders real rows cleanly
      await viewport.evaluate((el) => {
        el.scrollTop = el.scrollHeight * 0.5;
      });
      await expect
        .poll(async () => {
          const indices = await page
            .getByTestId('scan-item-row')
            .evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-row-index') ?? -1)));
          return indices.length > 5 && indices.some((idx) => idx >= 2000);
        })
        .toBe(true);

      const midRenderedRows = await page.getByTestId('scan-item-row').count();
      expect(midRenderedRows).toBeGreaterThan(5);
      expect(midRenderedRows).toBeLessThan(80);

      // 8.9 / 9.14: sample frame times with rAF while the list scrolls programmatically and a
      // circle-reveal theme switch (light → dark) plays mid-scroll.
      // The ≥ 50 fps average is only asserted when E2E_ASSERT_FPS=1, which marks a runner with
      // enough, stable GPU/CPU capacity (a dedicated CI machine). Elsewhere (laptops, shared or
      // slow runners) the numbers are only reported via annotations and the console.
      await viewport.evaluate((el) => {
        el.scrollTop = 0;
      });
      await expect
        .poll(() =>
          page
            .getByTestId('scan-item-row')
            .evaluateAll((els) => Math.max(...els.map((el) => Number(el.getAttribute('data-row-index') ?? -1)))),
        )
        .toBeLessThan(100);
      await waitForEntranceAnimations(page);
      const sampleMs = 4_000;
      const sampling = viewport.evaluate(
        (list, durationMs) =>
          new Promise<{ deltas: number[]; startRow: number; endRow: number; transitionSeen: boolean }>((resolve) => {
            const root = document.documentElement;
            const maxRow = () =>
              Math.max(
                -1,
                ...Array.from(list.querySelectorAll('[data-testid="scan-item-row"]')).map((row) =>
                  Number(row.getAttribute('data-row-index') ?? -1),
                ),
              );
            const deltas: number[] = [];
            const startRow = maxRow();
            let transitionSeen = false;
            let direction = 1;
            requestAnimationFrame((start) => {
              let last = start;
              const step = (now: number) => {
                deltas.push(now - last);
                last = now;
                if (root.dataset.themeTransition === 'circle') transitionSeen = true;
                // ~2 rows per frame; bounce at either end so scrolling never stalls.
                if (list.scrollTop + list.clientHeight >= list.scrollHeight - 1) direction = -1;
                else if (list.scrollTop <= 0) direction = 1;
                list.scrollTop += direction * 120;
                if (now - start < durationMs) requestAnimationFrame(step);
                else resolve({ deltas, startRow, endRow: maxRow(), transitionSeen });
              };
              requestAnimationFrame(step);
            });
          }),
        sampleMs,
      );
      // Switch theme mid-scroll from the ThemePanel (system light → dark plays the circle reveal).
      await page.waitForTimeout(1_000);
      await page.getByTestId('toolbar-appearance').click();
      await page.getByTestId('theme-option-dark').click();
      const frames = await sampling;
      await expect(page.locator('html')).toHaveAttribute('data-theme-key', 'dark');
      expect(frames.transitionSeen).toBe(true);
      expect(frames.endRow - frames.startRow).toBeGreaterThan(100);

      const total = frames.deltas.reduce((sum, delta) => sum + delta, 0);
      const averageFps = (frames.deltas.length * 1000) / total;
      const sorted = [...frames.deltas].sort((a, b) => a - b);
      const p95FrameMs = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
      const assertFps = process.env.E2E_ASSERT_FPS === '1';
      const summary = `${frames.deltas.length} frames, avg ${averageFps.toFixed(1)} fps, p95 ${p95FrameMs.toFixed(1)} ms, rows ${frames.startRow}→${frames.endRow}${assertFps ? '' : ' (reported only; set E2E_ASSERT_FPS=1 to assert ≥ 50 fps)'}`;
      test.info().annotations.push({ type: 'frame-time (5,200 rows, scroll + circle reveal)', description: summary });
      console.log(`[frame-time] ${summary}`);
      if (assertFps) expect(averageFps).toBeGreaterThanOrEqual(50);
    } finally {
      await bridge.close();
    }
  });

  test('minimum window 1020×660 keeps layout intact: no h-scroll, disk bar, ≥5 rows, dock clearance, single-line controls', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const bridge = await startE2EBridge({ repoRoot, stressFileCount: 5200 });
    try {
      await page.setViewportSize({ width: 1020, height: 660 });
      await page.goto(bridge.baseUrl);
      await page.getByTestId('start-scan-button').click();
      await openDetailsMode(page, 60_000);
      // Codex view also shows the “项目会话” button, so every Control_Bar control is present.
      await page.getByTestId('nav-client-codex').click();
      await expect(page.getByTestId('open-project-sessions-btn')).toBeVisible();
      await expect(page.getByTestId('virtual-item-list')).toBeVisible();
      await waitForEntranceAnimations(page);

      // 11.15: no horizontal scrolling at the document or main list level.
      const overflow = await page.evaluate(() => {
        const list = document.querySelector('[data-testid="virtual-item-list"]')!;
        return [document.documentElement, document.body, list].map((el) => el.scrollWidth - el.clientWidth);
      });
      for (const extra of overflow) expect(extra).toBeLessThanOrEqual(0);

      // Disk usage progress bar is rendered with a real height.
      const diskBar = page.getByTestId('disk-usage-footer').locator('.disk-bar-track');
      expect(await diskBar.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(0);

      // 11.12: the list viewport fully shows at least 5 item rows.
      const viewport = page.getByTestId('virtual-item-list');
      const fullyVisibleRows = () =>
        viewport.evaluate((list) => {
          const box = list.getBoundingClientRect();
          return Array.from(list.querySelectorAll('[data-testid="scan-item-row"]')).filter((row) => {
            const rect = row.getBoundingClientRect();
            return rect.height > 0 && rect.top >= box.top - 0.5 && rect.bottom <= box.bottom + 0.5;
          }).length;
        });
      expect(await fullyVisibleRows()).toBeGreaterThanOrEqual(5);

      // 11.1 / 11.2: every Control_Bar control text stays on one line.
      const { checked, wrappedControls } = await page.locator('.control-bar').evaluate((bar) => {
        const wrapped: string[] = [];
        const controls = Array.from(bar.querySelectorAll('button, [role="tab"], label, input'));
        for (const el of controls) {
          if (el instanceof HTMLInputElement) {
            const rect = el.getBoundingClientRect();
            const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.5;
            if (rect.height > lineHeight * 2) wrapped.push(`input:${el.placeholder}`);
            continue;
          }
          const range = document.createRange();
          range.selectNodeContents(el);
          const tops = new Set(
            Array.from(range.getClientRects())
              .filter((rect) => rect.width > 0 && rect.height > 0)
              .map((rect) => Math.round(rect.top + rect.height / 2)),
          );
          // Text pieces on one line share a vertical centre (± 2px for icon/text baseline differences).
          const centres = [...tops].sort((a, b) => a - b);
          if (centres.length > 1 && centres[centres.length - 1] - centres[0] > 4) {
            wrapped.push(el.textContent?.trim() || el.getAttribute('aria-label') || el.outerHTML.slice(0, 60));
          }
        }
        return { checked: controls.length, wrappedControls: wrapped };
      });
      // Category tabs, 项目会话, the options button and the search input are all measured.
      expect(checked).toBeGreaterThanOrEqual(8);
      expect(wrappedControls).toEqual([]);

      // 11.7: with the Bottom_Dock visible, the last row scrolled into view is not covered by it.
      await page.getByTestId('item-checkbox').first().click();
      const dock = page.getByTestId('selection-dock');
      await expect(dock).toBeVisible();
      await waitForEntranceAnimations(page);
      // Virtualized row heights and lazy 200-item pages may settle after the jump,
      // so keep scrolling until already pinned at the end, real bottom rows intersect
      // the viewport, and no skeleton placeholder cards remain.
      await expect
        .poll(
          () =>
            viewport.evaluate((el) => {
              const wasAtBottom = Math.ceil(el.scrollTop + el.clientHeight) >= el.scrollHeight;
              el.scrollTop = el.scrollHeight;
              const atBottom = Math.ceil(el.scrollTop + el.clientHeight) >= el.scrollHeight;
              const box = el.getBoundingClientRect();
              const visibleLoadedRows = Array.from(el.querySelectorAll('[data-testid="scan-item-row"]')).filter(
                (row) => {
                  const rect = row.getBoundingClientRect();
                  return rect.height > 0 && rect.bottom > box.top && rect.top < box.bottom;
                },
              );
              const hasSkeletons = el.querySelectorAll('.item-row-card:not([data-testid="scan-item-row"])').length > 0;
              return wasAtBottom && atBottom && visibleLoadedRows.length > 0 && !hasSkeletons;
            }),
          { timeout: 15_000 },
        )
        .toBe(true);
      await waitForEntranceAnimations(page);
      const clearance = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('[data-testid="scan-item-row"]'));
        if (rows.length === 0) {
          throw new Error('Expected at least one loaded scan-item-row at the bottom of the virtual list');
        }
        const last = rows.reduce((a, b) =>
          Number(b.getAttribute('data-row-index') ?? -1) > Number(a.getAttribute('data-row-index') ?? -1) ? b : a,
        );
        const pill = document.querySelector('[data-testid="selection-dock"]')!.getBoundingClientRect();
        return { rowBottom: last.getBoundingClientRect().bottom, dockTop: pill.top };
      });
      expect(clearance.rowBottom).toBeLessThanOrEqual(clearance.dockTop);
    } finally {
      await bridge.close();
    }
  });

  test('reduced motion switches themes instantly and theme + appearance survive reload via the real sidecar', async ({
    page,
  }) => {
    const bridge = await startE2EBridge({ repoRoot });
    try {
      await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
      await page.goto(bridge.baseUrl);
      await expect(page.getByTestId('scan-ready-hero')).toBeVisible();
      const html = page.locator('html');
      const appearance = page.getByTestId('toolbar-appearance');
      const themePanel = page.getByTestId('theme-panel');
      const savedTheme = () =>
        page.evaluate(async (baseUrl) => {
          const res = await fetch(`${baseUrl}/rpc`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method: 'settings.get', params: {} }),
          });
          const { result } = (await res.json()) as { result: { themeId: string; appearanceMode: string } };
          return { themeId: result.themeId, appearanceMode: result.appearanceMode };
        }, bridge.baseUrl);
      // Records every `data-theme-transition` ever set on <html>, and the theme key seen
      // in the first animation frame after each click (before that frame is painted).
      const installProbe = () =>
        page.evaluate(() => {
          const probe = { transitionSeen: false, firstFrameKeys: [] as (string | null)[] };
          (window as unknown as { __themeProbe: typeof probe }).__themeProbe = probe;
          const root = document.documentElement;
          if (root.hasAttribute('data-theme-transition')) probe.transitionSeen = true;
          new MutationObserver(() => {
            if (root.hasAttribute('data-theme-transition')) probe.transitionSeen = true;
          }).observe(root, { attributes: true, attributeFilter: ['data-theme-transition'] });
          window.addEventListener(
            'click',
            (event) => {
              if (!(event.target instanceof Element) || !event.target.closest('[data-testid^="theme-option-"]')) return;
              requestAnimationFrame(() => probe.firstFrameKeys.push(root.getAttribute('data-theme-key')));
            },
            true,
          );
        });
      const readProbe = () =>
        page.evaluate(
          () => (window as unknown as { __themeProbe: { transitionSeen: boolean; firstFrameKeys: (string | null)[] } }).__themeProbe,
        );
      const pickTheme = async (choice: 'light' | 'dark' | 'system' | 'kiroween') => {
        await appearance.click();
        await expect(themePanel).toBeVisible();
        await page.getByTestId(`theme-option-${choice}`).click();
        await expect(themePanel).toBeHidden();
      };
      await installProbe();
      await expect(html).toHaveAttribute('data-theme-key', 'light');
      // light → dark (circle), dark → kiroween (summon), kiroween → light (dawn): all instant.
      for (const [choice, key] of [
        ['dark', 'dark'],
        ['kiroween', 'kiroween'],
        ['light', 'light'],
      ] as const) {
        const before = (await readProbe()).firstFrameKeys.length;
        await pickTheme(choice);
        await expect.poll(async () => (await readProbe()).firstFrameKeys.length).toBe(before + 1);
        expect((await readProbe()).firstFrameKeys[before]).toBe(key);
        await expect(html).toHaveAttribute('data-theme-key', key);
      }
      expect((await readProbe()).transitionSeen).toBe(false);
      await expect(page.locator('.theme-fx')).toHaveCount(0);
      // Fixed dark appearance persists through the real sidecar and survives reload.
      await pickTheme('dark');
      await expect.poll(savedTheme).toEqual({ themeId: 'default', appearanceMode: 'dark' });
      await page.reload();
      await expect(page.getByTestId('scan-ready-hero')).toBeVisible();
      await expect(html).toHaveAttribute('data-theme-key', 'dark');
      await expect(html).toHaveAttribute('data-theme', 'dark');
      await expect(appearance).toContainText('深色极光');
      // Kiroween keeps the previously chosen light appearance; both survive reload.
      await installProbe();
      await pickTheme('light');
      await pickTheme('kiroween');
      expect((await readProbe()).transitionSeen).toBe(false);
      await expect.poll(savedTheme).toEqual({ themeId: 'kiroween', appearanceMode: 'light' });
      await page.reload();
      await expect(page.getByTestId('scan-ready-hero')).toBeVisible();
      await expect(html).toHaveAttribute('data-theme-key', 'kiroween');
      await expect(appearance).toContainText('Kiroween');
      expect(await savedTheme()).toEqual({ themeId: 'kiroween', appearanceMode: 'light' });
    } finally {
      await bridge.close();
    }
  });

  test('language switching updates UI live without rescan and persists via the real sidecar', async ({
    page,
  }) => {
    const bridge = await startE2EBridge({ repoRoot });
    try {
      await page.goto(bridge.baseUrl);
      await expect(page.getByTestId('scan-ready-hero')).toBeVisible();
      const html = page.locator('html');
      await expect(html).toHaveAttribute('lang', 'zh-CN');

      // Start a real scan so we can verify switching does not trigger a rescan.
      await page.getByTestId('start-scan-button').click();
      await openDetailsMode(page, 30_000);
      await expect(page.getByTestId('dashboard-title')).toHaveText('空间总览');

      // Switch to English via Toolbar LanguageMenu.
      await page.getByTestId('toolbar-language').click();
      await expect(page.getByTestId('language-menu')).toBeVisible();
      await page.getByTestId('language-option-en').click();
      await expect(page.getByTestId('language-menu')).toBeHidden();

      await expect(html).toHaveAttribute('lang', 'en');
      await expect(page.getByTestId('dashboard-title')).toHaveText('Space Overview');
      await expect(page.getByTestId('toolbar-language')).toContainText('EN');

      // Reload and confirm English persists through the real Swift sidecar settings.json.
      await page.reload();
      await expect(page.getByTestId('scan-ready-hero')).toBeVisible();
      await expect(html).toHaveAttribute('lang', 'en');
      await expect(page.getByTestId('toolbar-language')).toContainText('EN');
      await expect(page.getByTestId('start-scan-button')).toContainText('Start Scan');

      // Switch to Japanese — the third-locale leg — from the post-reload hero.
      await page.getByTestId('toolbar-language').click();
      await expect(page.getByTestId('language-menu')).toBeVisible();
      await page.getByTestId('language-option-ja').click();
      await expect(page.getByTestId('language-menu')).toBeHidden();

      await expect(html).toHaveAttribute('lang', 'ja');
      await expect(page.getByTestId('toolbar-language')).toContainText('JA');
      await expect(page.getByTestId('start-scan-button')).toContainText('スキャン開始');

      // A scan started under Japanese renders the localized dashboard without restart.
      await page.getByTestId('start-scan-button').click();
      await openDetailsMode(page, 30_000);
      await expect(page.getByTestId('dashboard-title')).toHaveText('スペース概要');

      // Built-in pack copy now resolves from the generated ja table (no en fallback):
      // the locked auth.json row carries its ja rule displayName, and the seeded
      // ~/.codex/log row shows the ja rule explanation.
      await expect(
        page.getByTestId('scan-item-row').filter({ hasText: 'サインイン認証情報 (auth.json)' }).first()
      ).toBeVisible();
      await expect(
        page
          .getByTestId('scan-item-row')
          .filter({ hasText: 'e2e-stale-cache.log' })
          .filter({ hasText: 'クリーンアップ推奨。' })
          .first()
      ).toBeVisible();

      // Reload and confirm Japanese persists through the same sidecar settings.json.
      await page.reload();
      await expect(page.getByTestId('scan-ready-hero')).toBeVisible();
      await expect(html).toHaveAttribute('lang', 'ja');
      await expect(page.getByTestId('toolbar-language')).toContainText('JA');
      await expect(page.getByTestId('start-scan-button')).toContainText('スキャン開始');
    } finally {
      await bridge.close();
    }
  });

  test('Project Space merges clients, separates independent clones, syncs All Worktrees selection, and preserves legacy protection', async ({
    page,
  }) => {
    let mainRepoPath = '';
    let cloneRepoPath = '';
    let subDirPath = '';
    const bridge = await startE2EBridge({
      repoRoot,
      setupSandbox(home) {
        const realHome = fs.realpathSync(home);
        const makeRepo = (rel: string) => {
          const dir = path.join(realHome, rel);
          fs.mkdirSync(dir, { recursive: true });
          execFileSync('git', ['init', '--quiet', '--template=', dir]);
          execFileSync('git', [
            '-C', dir, '-c', 'user.name=E2E', '-c', 'user.email=e2e@example.invalid',
            '-c', 'commit.gpgSign=false', 'commit', '--quiet', '--allow-empty', '-m', 'init',
          ]);
          execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://example.invalid/shared/app.git']);
          return dir;
        };

        mainRepoPath = makeRepo('code/app');
        subDirPath = path.join(mainRepoPath, 'apps', 'desktop');
        fs.mkdirSync(subDirPath, { recursive: true });
        cloneRepoPath = makeRepo('clone/app');

        // External linked worktree under Cursor's centralized worktrees directory
        const cursorWt = path.join(realHome, '.cursor', 'worktrees', 'task-wt');
        fs.mkdirSync(path.dirname(cursorWt), { recursive: true });
        execFileSync('git', ['-C', mainRepoPath, 'worktree', 'add', '--quiet', '--detach', cursorWt, 'HEAD']);
        fs.writeFileSync(path.join(cursorWt, 'notes.txt'), 'worktree-file-content');

        // Codex session at repo root
        const codexID = randomUUID();
        const codexDir = path.join(realHome, '.codex', 'sessions', '2026', '02');
        fs.mkdirSync(codexDir, { recursive: true });
        fs.writeFileSync(
          path.join(codexDir, `rollout-2026-02-01T10-00-00-${codexID}.jsonl`),
          [
            { type: 'session_meta', payload: { id: codexID, cwd: mainRepoPath } },
            { type: 'event_msg', payload: { type: 'user_message', message: 'Codex root session' } },
          ].map((r) => JSON.stringify(r)).join('\n') + '\n',
        );

        // Claude Code session in subdirectory apps/desktop
        const claudeSubID = randomUUID();
        const claudeDir = path.join(realHome, '.claude', 'projects', '-code-app-desktop');
        fs.mkdirSync(claudeDir, { recursive: true });
        fs.writeFileSync(
          path.join(claudeDir, `${claudeSubID}.jsonl`),
          JSON.stringify({
            type: 'user',
            sessionId: claudeSubID,
            cwd: subDirPath,
            message: { role: 'user', content: 'Claude subdir session' },
          }) + '\n',
        );

        // Claude Code session in independent clone (same remote, same folder name "app")
        const cloneID = randomUUID();
        const cloneClaudeDir = path.join(realHome, '.claude', 'projects', '-clone-app');
        fs.mkdirSync(cloneClaudeDir, { recursive: true });
        fs.writeFileSync(
          path.join(cloneClaudeDir, `${cloneID}.jsonl`),
          JSON.stringify({
            type: 'user',
            sessionId: cloneID,
            cwd: cloneRepoPath,
            message: { role: 'user', content: 'Independent clone session' },
          }) + '\n',
        );
      },
    });
    try {
      await page.setViewportSize({ width: 1020, height: 660 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(bridge.baseUrl);

      // Start scan from Space Overview and capture active scanId for legacy RPC protection seeding
      const scanStartPromise = page.waitForResponse(
        (res) => res.url().endsWith('/rpc') && res.request().postData()?.includes('"scan.start"') === true,
      );
      await page.getByTestId('start-scan-button').click();
      await openDetailsMode(page, 30_000);
      const scanStartPayload = (await (await scanStartPromise).json()) as { result: { scanId: string } };
      const scanId = scanStartPayload.result.scanId;

      // Seed legacy subdirectory workspace protection via RPC to verify partial protection badge in Project Space
      await page.evaluate(async (activeScanId) => {
        const rpc = async <T,>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
          const res = await fetch('/rpc', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method, params }),
          });
          const payload = (await res.json()) as { result?: T; error?: { code: number; message: string } };
          if (!res.ok || payload.error || payload.result === undefined) {
            throw new Error(`${method} failed: ${res.status} ${JSON.stringify(payload)}`);
          }
          return payload.result;
        };
        const list = await rpc<{ projects: Array<{ projectId: string; name: string }> }>('projects.list', {
          scanId: activeScanId,
          clientId: 'claude-code',
        });
        const target = list.projects.find((p) => p.name === 'desktop');
        if (!target) {
          throw new Error(`projects.list missing desktop project: ${JSON.stringify(list)}`);
        }
        const prot = await rpc<{ isProtected: boolean }>('projects.setProtection', {
          projectId: target.projectId,
          enabled: true,
        });
        if (!prot.isProtected) {
          throw new Error(`projects.setProtection returned false: ${JSON.stringify(prot)}`);
        }
      }, scanId);

      // Open Project Space via sidebar (fresh projectSpace.list reads the updated session)
      await page.getByTestId('nav-project-space').click();
      await expect(page.getByTestId('project-space-view')).toBeVisible();

      // Main repo and independent clone appear as two distinct rows
      const mainRow = page.getByTestId(projectSpaceRepoTestId(mainRepoPath));
      const cloneRow = page.getByTestId(projectSpaceRepoTestId(cloneRepoPath));
      await expect(mainRow).toBeVisible();
      await expect(cloneRow).toBeVisible();
      await expect(mainRow.getByTestId('project-space-partial-badge')).toBeVisible();

      // Inspect main repo detail: Codex + Claude Code + Cursor merged into one project
      await mainRow.click();
      const detail = page.getByTestId('project-space-detail');
      await expect(detail).toContainText('Codex');
      await expect(detail).toContainText('Claude Code');
      await expect(detail).toContainText('Cursor');
      await expect(detail.getByTestId('project-space-section-session')).toBeVisible();
      await expect(detail.getByTestId('project-space-section-worktree')).toBeVisible();

      // Legacy protected Claude Code session checkbox is disabled; Cursor worktree can be checked
      const claudeItem = detail.locator('[data-testid^="project-space-item-claude-code::"]');
      await expect(claudeItem.locator('input[type="checkbox"]')).toBeDisabled();
      const wtItem = detail.locator('[data-testid^="project-space-item-cursor::"]');
      const wtCheckbox = wtItem.locator('input[type="checkbox"]');
      await expect(wtCheckbox).toBeEnabled();
      await wtCheckbox.click();
      await expect(page.getByTestId('selection-count')).toHaveText('1');

      // Switch to All Worktrees -> same Worktree stays checked; scan folders popover opens; preview lists it once
      await page.getByTestId('project-space-all-worktrees-btn').click();
      await expect(page.getByTestId('worktrees-view')).toBeVisible();
      const wtCheckBtn = page.locator('[data-testid^="worktree-check-cursor::"]');
      await expect(wtCheckBtn).toHaveAttribute('aria-pressed', 'true');
      await page.getByTestId('worktrees-scan-folders-btn').click();
      await expect(page.getByTestId('worktrees-scan-folders-popover')).toBeVisible();
      await page.keyboard.press('Escape');

      await page.getByTestId('open-trash-confirm-btn').click();
      const modal = page.getByTestId('trash-confirm-modal');
      await expect(modal).toBeVisible();
      await expect(modal).toContainText('task-wt');
      await modal.getByRole('button', { name: '取消' }).click();

      // Return to Project Space -> expand mainRow -> enable project protection -> locks all items & clears selection
      await page.getByTestId('worktrees-back-to-project-space-btn').click();
      await mainRow.click();
      await page.getByTestId('project-space-toggle-protection-btn').click();
      await expect(mainRow.getByTestId('project-space-full-badge')).toBeVisible();
      await expect(page.getByTestId('selection-dock')).toBeHidden();
      await expect(wtCheckbox).toBeDisabled();

      // Disable project protection -> returns to partial protection; legacy Claude Code session stays locked
      await page.getByTestId('project-space-toggle-protection-btn').click();
      await expect(mainRow.getByTestId('project-space-partial-badge')).toBeVisible();
      await expect(claudeItem.locator('input[type="checkbox"]')).toBeDisabled();
      await expect(wtCheckbox).toBeEnabled();

      // Clicking the expanded row header collapses its detail drawer
      await mainRow.click();
      await expect(detail).toBeHidden();
    } finally {
      await bridge.close();
    }
  });

  test('Skills & MCP Inventory lists duplicate copies and dangling symlinks, reveals path, switches to English with zero CJK, and fits 1020×660', async ({
    page,
  }) => {
    const bridge = await startE2EBridge({ repoRoot });
    try {
      await page.setViewportSize({ width: 1020, height: 660 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(bridge.baseUrl);

      // Navigate to Skills & MCP Inventory directly from sidebar
      await page.getByTestId('nav-inventory').click();
      const inventoryView = page.getByTestId('inventory-view');
      await expect(inventoryView).toBeVisible();
      await expect(page.getByTestId('inventory-summary-bar')).toBeVisible();

      const listViewport = page.getByTestId('inventory-list-viewport');
      await expect(listViewport).toContainText('demo-skill');
      await expect(listViewport).toContainText('broken-link');

      // Filter by duplicate copies and dangling symlinks
      await page.getByTestId('inventory-filter-duplicates').click();
      await expect(listViewport).toContainText('demo-skill');
      await expect(listViewport).not.toContainText('broken-link');

      await page.getByTestId('inventory-filter-dangling').click();
      const brokenLinkRow = listViewport.locator('.inventory-row-btn', { hasText: 'broken-link' });
      await expect(brokenLinkRow).toBeVisible();
      await expect(brokenLinkRow).toContainText('悬空链接');
      await expect(brokenLinkRow).not.toContainText('外部目标');
      await expect(brokenLinkRow).not.toContainText('无法解析');
      await expect(listViewport).not.toContainText('demo-skill');

      await page.getByTestId('inventory-filter-all').click();
      await expect(listViewport).toContainText('demo-skill');
      await expect(listViewport).toContainText('broken-link');

      // Select shared demo-skill and verify detail panel + live 1-hop Cursor symlink mount + group breakdown + Reveal action
      const sharedDemoRow = listViewport.locator('.inventory-row-btn', { hasText: 'demo-skill' }).filter({ hasText: /cursor/i }).first();
      await expect(sharedDemoRow).toBeVisible();
      await sharedDemoRow.click();
      const detailPanel = page.getByTestId('inventory-detail-panel');
      await expect(detailPanel).toContainText('demo-skill');
      await expect(detailPanel).toContainText('符号链接挂载 (1)');
      await expect(detailPanel).toContainText(/cursor/i);
      await expect(detailPanel).toContainText('.cursor/skills/demo-skill');
      await expect(page.getByTestId('inventory-group-breakdown')).toBeVisible();

      await page.getByTestId('inventory-detail-reveal').click();
      await expect.poll(() => bridge.revealedPaths.length).toBeGreaterThan(0);
      expect(bridge.revealedPaths[0]).toContain('demo-skill');

      // M2: dependency-missing badge on demo-skill rows (requires.bins declares a command that does not exist)
      const demoSkillRow = listViewport.locator('.inventory-row-btn', { hasText: 'demo-skill' }).first();
      await expect(demoSkillRow).toContainText('依赖缺失');
      await expect(demoSkillRow).toContainText('definitely-missing-e2e-tool-zz');
      await expect(page.getByTestId('inventory-summary-bar')).toContainText('依赖缺失');

      // M2: MCP tab renders the remote server with unknown status, redacted URL, and no cleanup bar
      await page.getByTestId('inventory-tab-mcp').click();
      const mcpListViewport = page.getByTestId('inventory-list-viewport');
      await expect(mcpListViewport).toContainText('e2e-remote');
      await expect(mcpListViewport).toContainText('未检测');
      await expect(mcpListViewport).toContainText('远程服务器');
      await expect(mcpListViewport).not.toContainText('secret-value');
      await expect(page.getByTestId('inventory-cleanup-bar')).toHaveCount(0);
      const mcpRow = mcpListViewport.locator('.inventory-row-btn', { hasText: 'e2e-remote' });
      await mcpRow.click();
      const mcpDetail = page.getByTestId('inventory-mcp-detail');
      await expect(mcpDetail).toContainText('https://e2e.example.com/mcp?token=<redacted>');
      await expect(mcpDetail).toContainText('mcp-config.json');
      await expect(mcpDetail).not.toContainText('secret-value');
      await expect(page.getByTestId('inventory-filter-mcp-suspect')).toHaveCount(1);
      await page.getByTestId('inventory-filter-mcp-unknown').click();
      await expect(mcpListViewport).toContainText('e2e-remote');
      await page.getByTestId('inventory-filter-mcp-suspect').click();
      await expect(mcpListViewport).not.toContainText('e2e-remote');
      await page.getByTestId('inventory-filter-mcp-all').click();
      await expect(mcpListViewport).toContainText('e2e-remote');

      // Verify zero horizontal overflow at 1020×660 on MCP tab in zh-CN locale
      await waitForEntranceAnimations(page);
      const zhMcpOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(zhMcpOverflow).toBeLessThanOrEqual(0);

      // Back to skills tab for zh-CN skills overflow check and English assertions below
      await page.getByTestId('inventory-tab-skills').click();

      // Verify zero horizontal overflow at 1020×660 in default zh-CN locale
      await waitForEntranceAnimations(page);
      const zhScrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(zhScrollWidth).toBeLessThanOrEqual(1020);

      // Switch to English and verify dangling badge text & zero CJK characters in Inventory view
      await page.getByTestId('toolbar-language').click();
      await expect(page.getByTestId('language-menu')).toBeVisible();
      await page.getByTestId('language-option-en').click();
      await expect(page.getByTestId('language-menu')).toBeHidden();
      await expect(page.locator('html')).toHaveAttribute('lang', 'en');

      const enBrokenLinkRow = listViewport.locator('.inventory-row-btn', { hasText: 'broken-link' });
      await expect(enBrokenLinkRow).toContainText('Dangling Symlink');
      await expect(enBrokenLinkRow).not.toContainText('Unresolved');

      await expect.poll(async () => inventoryView.innerText()).not.toMatch(/[\u4e00-\u9fff]/);

      await page.getByTestId('inventory-tab-mcp').click();
      await expect(page.getByTestId('inventory-list-viewport')).toContainText('Remote server');
      await expect.poll(async () => inventoryView.innerText()).not.toMatch(/[\u4e00-\u9fff]/);
      const enMcpOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(enMcpOverflow).toBeLessThanOrEqual(0);
      await page.getByTestId('inventory-tab-skills').click();

      // Verify zero horizontal overflow at 1020×660 in English locale as well
      const enScrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(enScrollWidth).toBeLessThanOrEqual(1020);
    } finally {
      await bridge.close();
    }
  });

  test('inventory cleanup: select, preview, confirm, and trash a duplicate copy', async ({ page }) => {
    const bridge = await startE2EBridge({ repoRoot });
    try {
      await page.setViewportSize({ width: 1020, height: 660 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(bridge.baseUrl);

      await page.getByTestId('nav-inventory').click();
      await expect(page.getByTestId('inventory-cleanup-bar')).toBeVisible();
      await page.getByTestId('inventory-select-all').click();
      const submit = page.getByTestId('inventory-cleanup-submit');
      await expect(submit).toBeEnabled();
      await submit.click();
      const modal = page.getByTestId('inventory-cleanup-modal');
      await expect(modal).toBeVisible();
      await expect(modal).toContainText('demo-skill');
      await page.getByTestId('inventory-cleanup-confirm').click();
      await expect(page.getByTestId('inventory-cleanup-modal')).toHaveCount(0);
      await expect(page.getByText('demo-skill').first()).toBeVisible(); // kept copy still listed
      expect(fs.existsSync(bridge.fixtureInfo.sharedDemoSkillDir)).toBe(true);
      expect(fs.existsSync(bridge.fixtureInfo.claudeDemoSkillDir)).toBe(false);
      if (process.platform === 'win32') {
        expect(fs.lstatSync(bridge.fixtureInfo.brokenLinkPath).isSymbolicLink()).toBe(true);
      } else {
        expect(() => fs.lstatSync(bridge.fixtureInfo.brokenLinkPath)).toThrow();
      }
      await waitForEntranceAnimations(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1020);
    } finally {
      await bridge.close();
    }
  });

  test('safe one-click clean flow: lands on SafeCleanView, toggles bucket, confirms collapsed modal, and executes real cleanup', async ({
    page,
  }) => {
    const bridge = await startE2EBridge({ repoRoot });
    try {
      await page.setViewportSize({ width: 1020, height: 660 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(bridge.baseUrl);

      // 1. Post-scan lands on SafeCleanView with recommended buckets pre-selected
      await page.getByTestId('start-scan-button').click();
      await expect(page.getByTestId('safe-clean-view')).toBeVisible();
      await expect(page.getByTestId('safe-promise-strip')).toBeVisible();

      const primaryBtn = page.getByTestId('safe-clean-primary-btn');
      await expect(primaryBtn).toBeEnabled();
      const initialCtaText = await primaryBtn.textContent();
      expect(initialCtaText).toContain('安全清理');

      // 2. Toggling the logs bucket off updates the CTA and disables it; toggling back re-enables it
      const logsCheckbox = page.getByTestId('safe-bucket-checkbox-logs');
      await expect(logsCheckbox).toHaveAttribute('aria-checked', 'true');
      await logsCheckbox.click();
      await expect(logsCheckbox).toHaveAttribute('aria-checked', 'false');
      await expect(primaryBtn).toBeDisabled();
      expect(await primaryBtn.textContent()).not.toBe(initialCtaText);

      await logsCheckbox.click();
      await expect(logsCheckbox).toHaveAttribute('aria-checked', 'true');
      await expect(primaryBtn).toBeEnabled();
      await expect(primaryBtn).toHaveText(initialCtaText ?? '');

      // 3. Clicking primary CTA opens pure-safe TrashConfirmationModal with collapsed file paths
      await primaryBtn.click();
      const modal = page.getByTestId('trash-confirm-modal');
      await expect(modal).toBeVisible();
      await expect(modal).toContainText('确认安全清理');
      await expect(modal.getByTestId('risk-ack-checkbox')).toHaveCount(0);
      const toggleDetailsBtn = modal.getByTestId('trash-modal-toggle-details');
      await expect(toggleDetailsBtn).toHaveAttribute('aria-expanded', 'false');
      await expect(modal).not.toContainText('e2e-stale-cache.log');

      // Expanding details reveals concrete paths; collapsing hides them again
      await toggleDetailsBtn.click();
      await expect(toggleDetailsBtn).toHaveAttribute('aria-expanded', 'true');
      await expect(modal).toContainText('e2e-stale-cache.log');
      await toggleDetailsBtn.click();
      await expect(toggleDetailsBtn).toHaveAttribute('aria-expanded', 'false');

      // 4. Confirming executes real selectSafeBuckets trash cleanup and shows the result pill
      await page.getByTestId('confirm-trash-execute-btn').click();
      await expect(modal).toBeHidden();
      await expect(page.getByTestId('cleanup-result-pill')).toBeVisible();
      expect(fs.existsSync(bridge.fixtureInfo.staleTmpPath)).toBe(false);
      expect(fs.existsSync(bridge.fixtureInfo.excludeTargetPath)).toBe(false);

      // 5. Mode switch lets user inspect full details and return to SafeCleanView
      await page.getByTestId('safe-clean-mode-details').click();
      await expect(page.getByTestId('item-list-view')).toBeVisible();
      await page.getByTestId('safe-clean-mode-overview').click();
      await expect(page.getByTestId('safe-clean-view')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1020);
    } finally {
      await bridge.close();
    }
  });
});
