import { useEffect } from 'react';
import { useI18n } from '../src/i18n';
import { useThemeController } from '../src/lib/themeController';
import { mountApp } from '../src/mountApp';
import { CoreClient } from '../src/rpc/client';
import type { LanguagePreference } from '../src/rpc/types';
import { DemoTransport } from './DemoTransport';
import './demo.css';

document.documentElement.dataset.demo = 'true';

interface DemoSyncMessage {
  type: 'aicleaner-demo-sync';
  theme?: 'light' | 'dark';
  locale?: LanguagePreference;
  action?: 'reset' | 'scan';
}

function isDemoSyncMessage(value: unknown): value is DemoSyncMessage {
  return typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'aicleaner-demo-sync';
}

const transport = new DemoTransport();

function DemoBridge() {
  const { setLanguage } = useI18n();
  const { selectTheme } = useThemeController();

  useEffect(() => {
    function handleMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin) return;
      if (!isDemoSyncMessage(event.data)) return;

      if (event.data.theme === 'light' || event.data.theme === 'dark') {
        selectTheme(event.data.theme, { source: 'menu' });
      }
      if (
        event.data.locale === 'system' ||
        event.data.locale === 'en' ||
        event.data.locale === 'zh-CN' ||
        event.data.locale === 'ja'
      ) {
        setLanguage(event.data.locale);
      }
      if (event.data.action === 'reset') {
        transport.resetDemo();
        window.location.reload();
      } else if (event.data.action === 'scan') {
        transport.triggerMenuAction('scan.start');
      }
    }

    window.addEventListener('message', handleMessage);
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'aicleaner-demo-ready' }, window.location.origin);
    }
    return () => {
      window.removeEventListener('message', handleMessage);
    };
  }, [selectTheme, setLanguage]);

  return null;
}

mountApp({ updatesEnabled: false, ToolbarAction: DemoBridge }, new CoreClient(transport));
