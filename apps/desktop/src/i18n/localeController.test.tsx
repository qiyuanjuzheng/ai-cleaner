import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider, useI18n } from './localeController';

function Probe() {
  const { preference, locale, systemLocale, t, setLanguage } = useI18n();
  return (
    <div>
      <span data-testid="pref">{preference}</span>
      <span data-testid="locale">{locale}</span>
      <span data-testid="sys">{systemLocale}</span>
      <span data-testid="label">{t('sidebar.nav.allClients')}</span>
      <button type="button" onClick={() => setLanguage('en')}>
        to-en
      </button>
      <button type="button" onClick={() => setLanguage('zh-CN')}>
        to-zh
      </button>
    </div>
  );
}

describe('LocaleProvider', () => {
  it('switches language optimistically, updates html lang, syncs menu, and persists', async () => {
    const user = userEvent.setup();
    const setSettings = vi.fn().mockResolvedValue({
      appearanceMode: 'system',
      themeId: 'default',
      seasonalPromptYear: null,
      language: 'en',
    });
    const syncAppLocale = vi.fn().mockResolvedValue(undefined);

    render(
      <LocaleProvider
        core={{ setSettings, syncAppLocale }}
        initialPreference="system"
        systemLanguages={() => ['zh-CN']}
      >
        <Probe />
      </LocaleProvider>
    );

    expect(screen.getByTestId('locale')).toHaveTextContent('zh-CN');
    expect(screen.getByTestId('label')).toHaveTextContent('空间总览');
    expect(document.documentElement.lang).toBe('zh-CN');

    await user.click(screen.getByText('to-en'));

    expect(screen.getByTestId('pref')).toHaveTextContent('en');
    expect(screen.getByTestId('locale')).toHaveTextContent('en');
    expect(screen.getByTestId('label')).toHaveTextContent('Space Overview');
    expect(document.documentElement.lang).toBe('en');
    expect(setSettings).toHaveBeenCalledWith({ language: 'en' });
    await waitFor(() => expect(syncAppLocale).toHaveBeenCalledWith('en'));
  });

  it('applies late boot language without writing back to settings', async () => {
    const setSettings = vi.fn();
    const syncAppLocale = vi.fn().mockResolvedValue(undefined);
    let resolveLate!: (value: 'en' | null) => void;
    const lateLanguage = new Promise<'en' | null>((resolve) => {
      resolveLate = resolve;
    });

    render(
      <LocaleProvider
        core={{ setSettings, syncAppLocale }}
        initialPreference="system"
        lateLanguage={lateLanguage}
        systemLanguages={() => ['zh-CN']}
      >
        <Probe />
      </LocaleProvider>
    );

    expect(screen.getByTestId('locale')).toHaveTextContent('zh-CN');
    await act(async () => {
      resolveLate('en');
    });

    await waitFor(() => expect(screen.getByTestId('locale')).toHaveTextContent('en'));
    expect(setSettings).not.toHaveBeenCalled();
  });
});
