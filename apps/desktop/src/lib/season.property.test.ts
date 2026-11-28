// Feature: theme-system-and-motion-redesign, Property 5: 季节判定与每年最多一次邀请
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ThemeId } from '../rpc/types';
import { isHalloweenSeason, shouldOfferInvitation } from './season';

const NUM_RUNS = 300;

/** 独立的天数计算，不借助 Date，避免与被测代码共用同一实现。 */
function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** 独立 oracle：10 月 25 日至 12 月 15 日，两端都包含（需求 7.2）。 */
function oracleInSeason(month: number, day: number): boolean {
  if (month === 10) return day >= 25;
  if (month === 11) return true;
  if (month === 12) return day <= 15;
  return false;
}

interface LocalParts {
  year: number;
  month: number; // 1–12
  day: number;
  hour: number;
  minute: number;
}

/** 生成合法的本地日期分量；`monthArb` 可用来偏向季节月份。 */
function localPartsArb(
  yearArb: fc.Arbitrary<number>,
  monthArb: fc.Arbitrary<number> = fc.integer({ min: 1, max: 12 }),
): fc.Arbitrary<LocalParts> {
  return fc
    .record({ year: yearArb, month: monthArb })
    .chain(({ year, month }) =>
      fc.record({
        year: fc.constant(year),
        month: fc.constant(month),
        day: fc.integer({ min: 1, max: daysInMonth(year, month) }),
        hour: fc.integer({ min: 0, max: 23 }),
        minute: fc.integer({ min: 0, max: 59 }),
      }),
    );
}

/** 只用本地时间构造函数（月份从 0 开始）。 */
function toLocalDate({ year, month, day, hour, minute }: LocalParts): Date {
  return new Date(year, month - 1, day, hour, minute);
}

/** 一半概率落在 10–12 月，使季节内启动足够常见。 */
const seasonBiasedMonth = fc.oneof(fc.integer({ min: 1, max: 12 }), fc.constantFrom(10, 11, 12));

const themeIdArb: fc.Arbitrary<ThemeId> = fc.constantFrom<ThemeId>('default', 'kiroween');

describe('Property 5: 季节判定与每年最多一次邀请', () => {
  /** **Validates: Requirements 7.2, 7.7** */
  it('isHalloweenSeason is true iff the local (month, day) is within Oct 25..Dec 15 inclusive', () => {
    fc.assert(
      fc.property(localPartsArb(fc.integer({ min: 2000, max: 2100 }), seasonBiasedMonth), (parts) => {
        const date = toLocalDate(parts);
        // 前置条件：本地构造函数保留了生成的日（夏令时切换不会跨日）。
        expect(date.getMonth() + 1).toBe(parts.month);
        expect(date.getDate()).toBe(parts.day);
        expect(isHalloweenSeason(date)).toBe(oracleInSeason(parts.month, parts.day));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  /** **Validates: Requirements 7.1, 7.3, 7.7, 7.8** */
  it('a launch sequence across years shows the invitation at most once per year, never while Kiroween is active or out of season', () => {
    // 年份集中在 5 年内，让同一年出现多次启动，同时跨越多个年份。
    const scenarioArb = fc
      .integer({ min: 2000, max: 2096 })
      .chain((base) =>
        fc.record({
          // 已记录的年份来自过去的启动，因此不晚于序列中最早可能的启动年份。
          initialPromptYear: fc.option(fc.integer({ min: base - 2, max: base }), { nil: null }),
          launches: fc.array(
            fc.record({
              parts: localPartsArb(fc.integer({ min: base, max: base + 4 }), seasonBiasedMonth),
              themeId: themeIdArb,
              writeOk: fc.boolean(),
              // 同一次运行内重复评估邀请条件的次数（例如推迟后再次检查）。
              checksInRun: fc.integer({ min: 1, max: 3 }),
            }),
            { minLength: 1, maxLength: 40 },
          ),
        }),
      );

    fc.assert(
      fc.property(scenarioArb, ({ initialPromptYear, launches }) => {
        const sorted = launches
          .map((l) => ({ ...l, date: toLocalDate(l.parts) }))
          .sort((a, b) => a.date.getTime() - b.date.getTime());

        // 持久化状态（Settings_File 中的 seasonalPromptYear）跨启动保留。
        let seasonalPromptYear: number | null = initialPromptYear;
        const recordedShowsPerYear = new Map<number, number>();

        for (const launch of sorted) {
          const { date, themeId, writeOk, checksInRun, parts } = launch;
          const year = date.getFullYear();
          // 每次启动都是新的运行，suppressedThisRun 从 false 开始。
          let suppressedThisRun = false;
          let showsThisRun = 0;
          const alreadyRecordedThisYear = seasonalPromptYear === year;

          for (let check = 0; check < checksInRun; check += 1) {
            const offer = shouldOfferInvitation({ date, themeId, seasonalPromptYear, suppressedThisRun });

            // 首次检查的完整判定：季节内、非 Kiroween、本年尚未记录时必须显示（7.1、7.8）。
            if (check === 0) {
              const expected =
                oracleInSeason(parts.month, parts.day) && themeId !== 'kiroween' && !alreadyRecordedThisYear;
              expect(offer).toBe(expected);
            }

            if (!offer) continue;

            // 显示时：从不在季节外（7.7），从不在 Kiroween 激活时（7.3）。
            expect(oracleInSeason(parts.month, parts.day)).toBe(true);
            expect(themeId).not.toBe('kiroween');

            showsThisRun += 1;
            if (writeOk) {
              seasonalPromptYear = year;
              recordedShowsPerYear.set(year, (recordedShowsPerYear.get(year) ?? 0) + 1);
            } else {
              suppressedThisRun = true;
            }
          }

          // 一次运行内最多显示一次（含写入失败后的抑制，7.9）。
          expect(showsThisRun).toBeLessThanOrEqual(1);
          // 本年已记录过，则本次启动不得再显示（7.1）。
          if (alreadyRecordedThisYear) expect(showsThisRun).toBe(0);
        }

        // 成功记录的显示每个日历年最多一次（7.1、7.8）。
        for (const count of recordedShowsPerYear.values()) {
          expect(count).toBeLessThanOrEqual(1);
        }
        // 初始记录年份即为已显示年份，不应再记录一次。
        if (initialPromptYear !== null) {
          expect(recordedShowsPerYear.get(initialPromptYear) ?? 0).toBe(0);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  /** **Validates: Requirements 7.1, 7.8** */
  it('when every write succeeds, the invitation appears at most once per calendar year in total', () => {
    const scenarioArb = fc.integer({ min: 2000, max: 2096 }).chain((base) =>
      fc.array(
        fc.record({
          parts: localPartsArb(fc.integer({ min: base, max: base + 4 }), seasonBiasedMonth),
          themeId: themeIdArb,
        }),
        { minLength: 1, maxLength: 40 },
      ),
    );

    fc.assert(
      fc.property(scenarioArb, (launches) => {
        const sorted = launches
          .map((l) => ({ ...l, date: toLocalDate(l.parts) }))
          .sort((a, b) => a.date.getTime() - b.date.getTime());
        let seasonalPromptYear: number | null = null;
        const showsPerYear = new Map<number, number>();

        for (const { date, themeId } of sorted) {
          if (shouldOfferInvitation({ date, themeId, seasonalPromptYear, suppressedThisRun: false })) {
            const year = date.getFullYear();
            showsPerYear.set(year, (showsPerYear.get(year) ?? 0) + 1);
            seasonalPromptYear = year;
          }
        }

        for (const count of showsPerYear.values()) expect(count).toBeLessThanOrEqual(1);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
