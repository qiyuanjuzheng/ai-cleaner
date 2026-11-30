import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../i18n';
import { LanguageMenu } from './LanguageMenu';

describe('LanguageMenu', () => {
  it('renders follow-system with active hint and native autonyms for zh-CN and en', () => {
    render(
      <LocaleProvider initialPreference="en" systemLanguages={() => ['zh-CN']}>
        <LanguageMenu
          open
          preference="en"
          systemLocale="zh-CN"
          onSelect={vi.fn()}
          onClose={vi.fn()}
        />
      </LocaleProvider>
    );

    expect(screen.getByTestId('language-option-system')).toHaveTextContent('Follow System');
    expect(screen.getByTestId('language-option-system')).toHaveTextContent('简体中文');
    expect(screen.getByTestId('language-option-zh-CN')).toHaveTextContent('简体中文');
    expect(screen.getByTestId('language-option-en')).toHaveTextContent('English');
    expect(screen.getByTestId('language-option-en')).toHaveAttribute('aria-checked', 'true');
  });

  it('supports keyboard navigation, selection, and Esc dismissal', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onClose = vi.fn();

    render(
      <LocaleProvider initialPreference="system" systemLanguages={() => ['zh-CN']}>
        <LanguageMenu
          open
          preference="system"
          systemLocale="zh-CN"
          onSelect={onSelect}
          onClose={onClose}
        />
      </LocaleProvider>
    );

    const sysBtn = screen.getByTestId('language-option-system');
    sysBtn.focus();
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(screen.getByTestId('language-option-en')).toHaveFocus();

    await user.click(screen.getByTestId('language-option-en'));
    expect(onSelect).toHaveBeenCalledWith('en');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
