/**
 * Theme screenshot script (task 14.4, Requirements 11.15 / 13.1).
 *
 * Captures 3 themes × 2 window sizes × 5 pages = 30 PNGs against the real Swift
 * `aicleaner-core` sidecar (isolated sandbox home + scan fixture via the e2e bridge):
 *
 *   themes: light, dark, kiroween
 *   sizes:  1020x660 (Minimum_Window), 1200x780 (default window)
 *   pages:  ready, overview, client (Codex), history, excluded
 *
 * Output: apps/desktop/screenshots/themes/<theme>/<size>/<page>.png (gitignored, never commit).
 *
 * Not part of `npm run test:e2e`: the default Playwright config ignores this file. Run it with
 *
 *   npm run screenshots:themes
 *
 * The bridge serves `dist-e2e/`. Motion is emulated as reduced, entrance animations are awaited
 * and screenshots use `animations: 'disabled'`, so decorations are frozen and output is stable.
 */
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startE2EBridge } from './sidecar-bridge.mjs';
import type { E2EBridgeHandle } from './sidecar-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopRoot, '../..');
const screenshotDir = path.join(desktopRoot, 'screenshots', 'themes');

const THEMES = ['light', 'dark', 'kiroween'] as const;
const SIZES = [
  { width: 1020, height: 660 },
  { width: 1200, height: 780 },
] as const;

/** Same handler as desktop.e2e.spec.ts: the seasonal invitation would block clicks. */
async function dismissSeasonalInvitation(page: Page) {
  await page.addLocatorHandler(page.getByTestId('seasonal-invitation-dialog'), async () => {
    await page.getByTestId('seasonal-invitation-dismiss').click();
  });
}

/** Waits for finite (entrance) animations, as in desktop.e2e.spec.ts. */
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

test.describe.configure({ mode: 'serial' });

let bridge: E2EBridgeHandle;
let appUrl: string;

test.beforeAll(async ({ browser }) => {
  bridge = await startE2EBridge({ repoRoot });
  appUrl = bridge.baseUrl;
  fs.rmSync(screenshotDir, { recursive: true, force: true });

  // Seed a few cleanup history records so the history page has a trend chart and ranking.
  const records = Array.from({ length: 6 }, (_, index) => ({
    id: randomUUID(),
    timestamp: new Date(Date.now() - index * 86_400_000).toISOString().replace(/\.\d+Z$/, 'Z'),
    freedBytes: (index + 1) * 3_145_728,
    trashedCount: index + 1,
    clientBreakdown: [],
    categoryBreakdown: [],
    sampleItemNames: [`history-sample-${index}.log`],
  }));
  const dataDir = path.join(bridge.fixtureInfo.sandboxHome, '.aicleaner-data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'cleanup-history.json'), JSON.stringify(records));

  // Exclude one fixture item once so the excluded page is populated for every capture.
  const page = await browser.newPage();
  await dismissSeasonalInvitation(page);
  await page.goto(appUrl);
  await page.getByTestId('start-scan-button').click();
  await openDetailsMode(page);
  await page.getByTestId('items-search-input').fill('e2e-exclude-me.log');
  await expect(page.getByTestId('scan-item-row')).toHaveCount(1);
  await page.getByTestId('item-more-btn').first().click();
  await page.getByTestId('ctx-exclude-item').click();
  await expect(page.getByTestId('empty-items-state')).toBeVisible();
  await page.close();
});

test.afterAll(async () => {
  await bridge?.close();
});

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  await dismissSeasonalInvitation(page);
});

for (const theme of THEMES) {
  for (const size of SIZES) {
    const sizeKey = `${size.width}x${size.height}`;
    test(`${theme} @ ${sizeKey}`, async ({ page }) => {
      const outDir = path.join(screenshotDir, theme, sizeKey);
      const capture = async (name: string) => {
        await waitForEntranceAnimations(page);
        await page.screenshot({ path: path.join(outDir, `${name}.png`), animations: 'disabled', caret: 'hide' });
      };

      await page.setViewportSize(size);
      await page.goto(appUrl);
      await expect(page.getByTestId('scan-ready-hero')).toBeVisible();

      const html = page.locator('html');
      if ((await html.getAttribute('data-theme-key')) !== theme) {
        await page.getByTestId('toolbar-appearance').click();
        await expect(page.getByTestId('theme-panel')).toBeVisible();
        await page.getByTestId(`theme-option-${theme}`).click();
        await expect(page.getByTestId('theme-panel')).toBeHidden();
      }
      await expect(html).toHaveAttribute('data-theme-key', theme);
      await page.mouse.move(0, 0);
      await capture('ready');

      await page.getByTestId('start-scan-button').click();
      await openDetailsMode(page);
      await expect(page.getByTestId('dashboard-title')).toHaveText('空间总览');
      await page.mouse.move(0, 0);
      await capture('overview');

      await page.getByTestId('nav-client-codex').click();
      await expect(page.getByTestId('dashboard-title')).toHaveText('Codex');
      await page.mouse.move(0, 0);
      await capture('client');

      await page.getByTestId('nav-history').click();
      await expect(page.getByTestId('history-trend-chart')).toBeVisible();
      await page.mouse.move(0, 0);
      await capture('history');

      await page.getByTestId('nav-excluded').click();
      await expect(page.getByTestId('excluded-row')).toHaveCount(1);
      await page.mouse.move(0, 0);
      await capture('excluded');
    });
  }
}
