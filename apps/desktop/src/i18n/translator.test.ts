import { describe, expect, it } from 'vitest';
import { en } from './messages/en';
import { zhCN } from './messages/zh-CN';
import { createTranslator } from './translator';

describe('translator', () => {
  it('interpolates parameters and handles English singular/plural via Intl.PluralRules', () => {
    const tEn = createTranslator('en', en);
    expect(tEn.t('common.itemsCount', { count: 1 })).toBe('1 item');
    expect(tEn.t('common.itemsCount', { count: 5 })).toBe('5 items');
    expect(tEn.t('common.itemsCount', { count: 0 })).toBe('0 items');

    const tZh = createTranslator('zh-CN', zhCN);
    expect(tZh.t('common.itemsCount', { count: 1 })).toBe('1 项');
  });

  it('recursively resolves nested LocalizedMessageDTO payloads', () => {
    const tEn = createTranslator('en', en);
    const rendered = tEn.resolveLocalizedMessage(
      {
        key: 'safety.dirContainsProtected',
        params: {
          reason: {
            key: 'safety.lockedCredentialFile',
            params: { name: '.env' },
          },
        },
      },
      'fallback'
    );
    expect(rendered).toBe('Directory contains protected content: Locked login credentials or key file: .env');
  });

  it('degrades to fallback string for unknown keys and never exposes raw keys', () => {
    const tEn = createTranslator('en', en);
    expect(
      tEn.resolveLocalizedMessage({ key: 'nonexistent.future.key' }, '原始中文说明')
    ).toBe('原始中文说明');
  });
});
