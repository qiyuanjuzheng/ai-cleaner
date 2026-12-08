import { describe, expect, it } from 'vitest';
import { en } from './messages/en';
import { ja } from './messages/ja';
import { zhCN } from './messages/zh-CN';
import { createTranslator, type MessageCatalog } from './translator';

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

  it('falls back current catalog → en catalog → raw fallback for third locales', () => {
    // A partial catalog for ja (pack content lands separately) still resolves
    // through the generic current → en → raw fallback chain.
    const tJa = createTranslator('ja', { 'common.cancel': 'キャンセル' } as MessageCatalog<string>, en);
    expect(tJa.t('common.cancel')).toBe('キャンセル');
    expect(tJa.t('common.unknownError')).toBe('An unknown error occurred');
    expect(tJa.hasKey('app.scanExpired')).toBe(true);
    expect(tJa.hasKey('nonexistent.future.key')).toBe(false);
    expect(
      tJa.resolveLocalizedMessage(
        { key: 'safety.lockedCredentialFile', params: { name: '.env' } },
        '原始中文'
      )
    ).toBe('Locked login credentials or key file: .env');
    expect(
      tJa.resolveLocalizedMessage({ key: 'nonexistent.future.key' }, '原始中文说明')
    ).toBe('原始中文说明');
  });

  it('resolves the real ja catalog and still guards with the en fallback layer', () => {
    const tJa = createTranslator('ja', ja, en);
    expect(tJa.t('common.cancel')).toBe('キャンセル');
    expect(tJa.t('common.itemsCount', { count: 3 })).toBe('3 件');
    expect(tJa.hasKey('nonexistent.future.key')).toBe(false);
    expect(
      tJa.resolveLocalizedMessage({ key: 'nonexistent.future.key' }, 'フォールバック')
    ).toBe('フォールバック');
  });

  it('zh-CN translators ignore the en fallback layer (zh-CN is the key authority)', () => {
    const tZh = createTranslator('zh-CN', zhCN, en);
    expect(tZh.t('common.cancel')).toBe('取消');
    expect(tZh.resolveLocalizedMessage({ key: 'nonexistent.future.key' }, '原始中文说明')).toBe(
      '原始中文说明'
    );
  });
});
