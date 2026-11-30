import type { ThemeId } from '../rpc/types';
import { KIROWEEN_THEME, type MonthDay, type SeasonalSpec } from './themes';

/**
 * 季节判定（需求 7.1、7.2、7.3、7.7、7.8）。
 *
 * 纯函数模块：日期由调用方传入，一律按本地时间读取。季节窗口取自 Theme_Registry
 * 中 Kiroween 的 `seasonal`，不在此重复日期。
 */

/** 把月日编码为可比较的整数，例如 10 月 25 日为 1025。 */
function monthDayKey({ month, day }: MonthDay): number {
  return month * 100 + day;
}

/** 本地日期是否落在季节窗口内，两端都包含；起点晚于终点时视为跨年窗口。 */
function isWithinSeason(date: Date, season: SeasonalSpec): boolean {
  const key = monthDayKey({ month: date.getMonth() + 1, day: date.getDate() });
  const start = monthDayKey(season.start);
  const end = monthDayKey(season.end);
  return start <= end ? key >= start && key <= end : key >= start || key <= end;
}

/** 本地时间 10 月 25 日至 12 月 15 日（含两端）返回 true（需求 7.2）。 */
export function isHalloweenSeason(date: Date): boolean {
  const season = KIROWEEN_THEME.seasonal;
  return season !== undefined && isWithinSeason(date, season);
}

export interface InvitationInput {
  /** 启动日期，按本地时间判断。 */
  date: Date;
  /** 当前持久化的 Theme_Id。 */
  themeId: ThemeId;
  /** 最近一次显示邀请的年份；从未显示过时为 `null`。 */
  seasonalPromptYear: number | null;
  /** 本次运行内记录“已显示”失败后为 true（需求 7.9）。 */
  suppressedThisRun: boolean;
}

/**
 * 启动时是否应提供 Seasonal_Invitation：在季节内（7.1、7.7）、Kiroween 未激活（7.3）、
 * 本年度尚未显示过（7.1、7.8），且本次运行未被抑制。
 */
export function shouldOfferInvitation({
  date,
  themeId,
  seasonalPromptYear,
  suppressedThisRun,
}: InvitationInput): boolean {
  return (
    isHalloweenSeason(date) &&
    themeId !== 'kiroween' &&
    seasonalPromptYear !== date.getFullYear() &&
    !suppressedThisRun
  );
}
