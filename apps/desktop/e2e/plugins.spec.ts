import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startE2EBridge } from './sidecar-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopRoot, '../..');
const samplePluginSourceDir = path.join(repoRoot, 'community-plugins', 'examples', 'sample-ai-client');
const sampleExtensionSourceDir = path.join(repoRoot, 'community-plugins', 'examples', 'sample-codex-extension');

/**
 * Dismisses the seasonal Kiroween invitation (Oct 25 – Dec 15) if it appears on fresh settings.
 */
async function dismissSeasonalInvitation(page: Page) {
  await page.addLocatorHandler(page.getByTestId('seasonal-invitation-dialog'), async () => {
    await page.getByTestId('seasonal-invitation-dismiss').click();
  });
}

/**
 * Copies only regular files and subdirectories (no symlinks) from `srcDir` to `destDir`.
 */
function copyDirectoryStrict(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Unexpected symlink in plugin fixture: ${srcPath}`);
    }
    if (entry.isDirectory()) {
      copyDirectoryStrict(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Resolves the OS-specific cache directory declared in
 * `community-plugins/examples/sample-ai-client/manifest.json` under `AI_CLEANER_HOME`.
 */
function resolveSampleAICacheSpec(sandboxHome: string): {
  cacheDir: string;
  cacheFile: string;
  expectedDirName: string;
} {
  let cacheDir: string;
  let expectedDirName: string;
  if (process.platform === 'darwin') {
    cacheDir = path.join(sandboxHome, 'Library', 'Caches', 'SampleAI');
    expectedDirName = 'SampleAI';
  } else if (process.platform === 'win32') {
    cacheDir = path.join(sandboxHome, 'AppData', 'Local', 'SampleAI', 'Cache');
    expectedDirName = 'Cache';
  } else {
    cacheDir = path.join(sandboxHome, '.cache', 'sample-ai');
    expectedDirName = 'sample-ai';
  }
  return {
    cacheDir,
    cacheFile: path.join(cacheDir, 'cache.bin'),
    expectedDirName,
  };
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

test.describe('Client Plugins E2E (Real Swift aicleaner-core sidecar)', () => {
  test('loads sample-ai-client plugin, scans its cache, previews trash safely, and disables it cleanly', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1020, height: 660 });
    let cacheFile = '';
    let expectedDirName = '';
    let stateFilePath = '';

    const bridge = await startE2EBridge({
      repoRoot,
      setupSandbox(sandboxHome) {
        const pluginsRoot = path.join(sandboxHome, '.aicleaner-data', 'plugins');
        const installedPluginDir = path.join(pluginsRoot, 'installed', 'sample-ai-client');
        stateFilePath = path.join(pluginsRoot, 'plugins-state.json');

        // Stage both pack kinds into the isolated AI_CLEANER_HOME data directory.
        copyDirectoryStrict(samplePluginSourceDir, installedPluginDir);
        copyDirectoryStrict(sampleExtensionSourceDir, path.join(pluginsRoot, 'installed', 'sample-codex-extension'));

        // Seed a realistic dummy cache file in the OS-appropriate path matching manifest.json.
        const cacheSpec = resolveSampleAICacheSpec(sandboxHome);
        cacheFile = cacheSpec.cacheFile;
        expectedDirName = cacheSpec.expectedDirName;
        fs.mkdirSync(cacheSpec.cacheDir, { recursive: true });
        fs.writeFileSync(cacheFile, Buffer.alloc(8192, 0x5a));
      },
    });

    try {
      const appUrl = bridge.baseUrl;
      await page.goto(appUrl);
      await expect(page.getByTestId('scan-ready-hero')).toBeVisible();

      // 1. Open Plugins view from Sidebar and verify Sample AI appears as localUnverified + active.
      await page.getByTestId('nav-plugins').click();
      await expect(page.getByTestId('plugins-view')).toBeVisible();

      const pluginCard = page.getByTestId('plugin-card-sample-ai-client');
      const extensionCard = page.getByTestId('plugin-card-sample-codex-extension');
      const categoryFilter = page.getByRole('group', { name: '按类型筛选' });
      const all = categoryFilter.getByRole('button', { name: '全部' });
      await expect(all).toHaveAttribute('aria-pressed', 'true');
      await expect(pluginCard).toBeVisible();
      await expect(extensionCard).toBeVisible();
      await categoryFilter.getByRole('button', { name: '插件', exact: true }).click();
      await expect(pluginCard).toHaveCount(0);
      await expect(extensionCard).toBeVisible();
      await all.click();
      await expect(pluginCard).toBeVisible();
      await expect(extensionCard).toBeVisible();
      await categoryFilter.getByRole('button', { name: '客户端', exact: true }).click();
      await expect(pluginCard).toBeVisible();
      await expect(extensionCard).toHaveCount(0);
      await expect(pluginCard).toContainText('Sample AI');
      await expect(page.getByTestId('plugin-trust-sample-ai-client')).toHaveText('本地未验证');
      await expect(page.getByTestId('plugin-status-sample-ai-client')).toHaveText('已启用');
      await expect(page.getByTestId('plugin-toggle-sample-ai-client')).toHaveAttribute('aria-checked', 'true');

      // 2. Return to main view, run a real scan, verify Sample AI & its cache item, and preview Trash cleanup safely.
      await page.getByTestId('nav-all-clients').click();
      await page.getByTestId('start-scan-button').click();
      await openDetailsMode(page);

      const sampleNav = page.getByTestId('nav-client-sample-ai-client');
      await expect(sampleNav).toBeVisible();
      await expect(sampleNav).toContainText('Sample AI');
      await sampleNav.click();

      await expect(page.getByTestId('dashboard-title')).toHaveText('Sample AI');
      const rows = page.getByTestId('scan-item-row');
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText('应用缓存');
      await expect(rows.first()).toContainText(expectedDirName);

      // Select the scanned cache item and preview moving it to OS Trash / Recycle Bin.
      await page.getByTestId('item-checkbox').first().click();
      await expect(page.getByTestId('selection-dock')).toBeVisible();
      await page.getByTestId('open-trash-confirm-btn').click();

      const trashModal = page.getByTestId('trash-confirm-modal');
      await expect(trashModal).toBeVisible();
      await expect(trashModal).toContainText('Sample AI');
      await expect(trashModal).toContainText('应用缓存');
      const toggleDetailsBtn = trashModal.getByTestId('trash-modal-toggle-details');
      if (await toggleDetailsBtn.isVisible()) {
        await toggleDetailsBtn.click();
      }
      await expect(trashModal).toContainText(expectedDirName);
      await expect(page.getByTestId('confirm-trash-execute-btn')).toBeEnabled();

      // Cancel preview so the dummy cache file remains on disk for the disable + rescan check below.
      await trashModal.getByRole('button', { name: '取消' }).click();
      await expect(trashModal).toBeHidden();
      expect(fs.existsSync(cacheFile)).toBe(true);

      // 3. Open Plugins view, toggle Sample AI off (disabled), rescan, and verify it disappears from scan results.
      await page.getByTestId('nav-plugins').click();
      await expect(page.getByTestId('plugins-view')).toBeVisible();

      const toggleBtn = page.getByTestId('plugin-toggle-sample-ai-client');
      await toggleBtn.click();
      await expect(toggleBtn).toHaveAttribute('aria-checked', 'false');
      await expect(page.getByTestId('plugin-status-sample-ai-client')).toHaveText('已停用');

      // Verify state persistence in plugins-state.json.
      await expect
        .poll(() => {
          if (!fs.existsSync(stateFilePath)) return null;
          const parsed = JSON.parse(fs.readFileSync(stateFilePath, 'utf8')) as {
            plugins?: Record<string, { enabled?: boolean }>;
          };
          return parsed.plugins?.['sample-ai-client']?.enabled ?? null;
        })
        .toBe(false);

      // Trigger rescan from the rescan hint banner.
      await expect(page.getByTestId('plugins-rescan-hint')).toBeVisible();
      await page.getByTestId('plugins-rescan-btn').click();

      await openDetailsMode(page);
      await expect(page.getByTestId('toolbar-scan')).toBeEnabled();
      // Built-in Codex fixture is still scanned, proving the rescan completed normally.
      await expect(page.getByTestId('nav-client-codex')).toBeVisible();
      // Sample AI is disabled so it no longer appears in the scan results even though its cache file still exists.
      await expect(page.getByTestId('nav-client-sample-ai-client')).toHaveCount(0);
      expect(fs.existsSync(cacheFile)).toBe(true);
    } finally {
      await bridge.close();
    }
  });
});
