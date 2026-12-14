import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Release builds supply the tag version. Local builds use the desktop package version.
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

export default defineConfig(({ mode }) => {
  const isE2E = mode === 'e2e';
  const isDemo = mode === 'demo';

  return {
    base: isDemo ? './' : '/',
    plugins: [
      react(),
      isE2E && {
        name: 'e2e-entry',
        transformIndexHtml: {
          order: 'pre',
          handler(html) {
            return html.replace('src="/src/main.tsx"', 'src="/e2e/main.tsx"');
          },
        },
      },
      isDemo && {
        name: 'demo-entry',
        transformIndexHtml: {
          order: 'pre',
          handler(html) {
            return html
              .replace('src="/src/main.tsx"', 'src="/demo/main.tsx"')
              .replace('href="/app-icon.png"', 'href="./app-icon.png"')
              .replace('src="/boot-platform.js"', 'src="./boot-platform.js"');
          },
        },
      },
    ],
    clearScreen: false,
    define: {
      __AI_CLEANER_UI_VERSION__: JSON.stringify(process.env.AI_CLEANER_UI_VERSION ?? pkg.version),
    },
    server: {
      port: 1420,
      strictPort: true,
      host: '127.0.0.1',
    },
    build: {
      outDir: isDemo ? '../../site/demo' : isE2E ? 'dist-e2e' : 'dist',
      emptyOutDir: true,
      target: ['es2022', 'chrome105', 'safari15'],
      sourcemap: false,
      rollupOptions: {
        output: {
          manualChunks: {
            'react-vendor': ['react', 'react-dom/client', 'react/jsx-runtime'],
            'tauri-api': ['@tauri-apps/api/core', '@tauri-apps/api/event'],
            'i18n-zh': ['./src/i18n/messages/zh-CN.ts'],
            'i18n-en': ['./src/i18n/messages/en.ts', './src/i18n/rules.en.generated.ts'],
            'i18n-ja': ['./src/i18n/messages/ja.ts', './src/i18n/rules.ja.generated.ts'],
          },
        },
      },
    },
  };
});
