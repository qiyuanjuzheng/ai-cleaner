import { defineConfig } from '@playwright/test';
import baseConfig from './playwright.config';
/** Theme screenshot run: `npm run screenshots:themes` → screenshots/themes/<theme>/<size>/<page>.png */
export default defineConfig({
  ...baseConfig,
  testIgnore: [],
  testMatch: ['theme-screenshots.spec.ts'],
  timeout: 120_000,
});
