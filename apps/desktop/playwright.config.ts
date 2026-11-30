import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './e2e',
  // Theme screenshots run only via `npm run screenshots:themes` (playwright.screenshots.config.ts).
  testIgnore: ['**/theme-screenshots.spec.ts'],
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    viewport: { width: 1200, height: 780 },
    headless: true,
    locale: 'zh-CN',
  },
});
