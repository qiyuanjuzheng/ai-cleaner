import { describe, expect, it } from 'vitest';
import { isHalloweenSeason, shouldOfferInvitation, type InvitationInput } from './season';

// 一律使用本地时间构造函数（月份从 0 开始），与需求 7.2 的“本地时间”一致。
describe('isHalloweenSeason (Requirement 7.2)', () => {
  it.each<[string, Date, boolean]>([
    ['Oct 24 23:59', new Date(2025, 9, 24, 23, 59, 59), false],
    ['Oct 25 00:00', new Date(2025, 9, 25, 0, 0, 0), true],
    ['Oct 31 noon', new Date(2025, 9, 31, 12, 0), true],
    ['Nov 15', new Date(2025, 10, 15), true],
    ['Dec 15 23:59', new Date(2025, 11, 15, 23, 59, 59), true],
    ['Dec 16 00:00', new Date(2025, 11, 16, 0, 0, 0), false],
    ['Jan 1', new Date(2026, 0, 1), false],
    ['Jul 4', new Date(2026, 6, 4), false],
  ])('%s → %s', (_label, date, expected) => {
    expect(isHalloweenSeason(date)).toBe(expected);
  });
});

describe('shouldOfferInvitation (Requirements 7.1, 7.3, 7.7, 7.8)', () => {
  const inSeason: InvitationInput = {
    date: new Date(2025, 9, 30, 10, 0),
    themeId: 'default',
    seasonalPromptYear: null,
    suppressedThisRun: false,
  };

  it('offers when in season, Kiroween inactive, never shown and not suppressed', () => {
    expect(shouldOfferInvitation(inSeason)).toBe(true);
  });

  it('offers on both inclusive boundary days', () => {
    expect(shouldOfferInvitation({ ...inSeason, date: new Date(2025, 9, 25, 0, 0) })).toBe(true);
    expect(shouldOfferInvitation({ ...inSeason, date: new Date(2025, 11, 15, 23, 59) })).toBe(true);
  });

  it('does not offer just outside the season', () => {
    expect(shouldOfferInvitation({ ...inSeason, date: new Date(2025, 9, 24, 23, 59) })).toBe(false);
    expect(shouldOfferInvitation({ ...inSeason, date: new Date(2025, 11, 16, 0, 0) })).toBe(false);
  });

  it('does not offer while Kiroween is active', () => {
    expect(shouldOfferInvitation({ ...inSeason, themeId: 'kiroween' })).toBe(false);
  });

  it('does not offer when already shown this year', () => {
    expect(shouldOfferInvitation({ ...inSeason, seasonalPromptYear: 2025 })).toBe(false);
  });

  it('offers again when the invitation was last shown in a previous year', () => {
    expect(shouldOfferInvitation({ ...inSeason, seasonalPromptYear: 2024 })).toBe(true);
  });

  it('does not offer when suppressed for this run', () => {
    expect(shouldOfferInvitation({ ...inSeason, suppressedThisRun: true })).toBe(false);
  });

  it('offers once per year across a year rollover', () => {
    // 2025 季节内首次启动：显示并记录 2025。
    expect(shouldOfferInvitation({ ...inSeason, date: new Date(2025, 10, 1) })).toBe(true);
    const shownIn2025 = { ...inSeason, seasonalPromptYear: 2025 };
    // 同一季节内再次启动：不再显示。
    expect(shouldOfferInvitation({ ...shownIn2025, date: new Date(2025, 11, 1) })).toBe(false);
    // 跨年后、季节外启动：不显示。
    expect(shouldOfferInvitation({ ...shownIn2025, date: new Date(2026, 0, 1, 0, 0) })).toBe(false);
    // 新一年的季节内启动：再次显示。
    expect(shouldOfferInvitation({ ...shownIn2025, date: new Date(2026, 9, 25, 9, 0) })).toBe(true);
  });
});
