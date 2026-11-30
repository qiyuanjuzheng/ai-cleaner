import {
  DEFAULT_LANGUAGE_PREFERENCE,
  normalizeLanguagePreference,
  readSystemLanguages,
  resolveLocale,
} from '../i18n/locales';
import type { CoreClient } from '../rpc/client';
import type { LanguagePreference, PlatformKind, ResolvedLocale } from '../rpc/types';
import type { SavedThemeSettings } from './themeController';
import { applyThemeToRoot } from './themeRoot';
import { DEFAULT_THEME_ID, resolveTheme, type ThemeState } from './themeState';

/**
 * 启动序列（需求 5.6–5.8、5.14–5.16）。
 *
 * `index.html` 先隐藏 `#root` 并显示跟随系统明暗的中性背景。`bootTheme` 在渲染应用树之前运行：
 * 让「握手 + `core.getSettings()`」整体与 1000 ms 计时器竞速，计时器在握手之前启动。
 * 截止时刻含 1000 ms 本身：计时器到期后再让出一个宏任务才判定超时，恰在 1000 ms 完成的读取因此按时；
 * 此后才完成的读取（按 `now()` 计时）一律按超时处理。
 *
 * - 按时到达：直接把已保存主题写到根元素（无过渡）。
 * - 超时（握手或读取挂起）或读取失败：应用 `default` 主题与 `system` 外观，标记 `bootFallback`。
 *   超时之后才到达的设置（包括握手迟到后再读取的设置）经 `lateSettings` 交给 ThemeController，
 *   走与用户选择相同的切换路径且不回写。
 * - 握手失败：同样回退；App 的启动加载复用同一个握手结果，照常显示握手失败横幅。
 *
 * `bootTheme` 从不 reject。渲染后调用 `revealBootRoot()` 取消隐藏。
 */

export const BOOT_SETTINGS_TIMEOUT_MS = 1000;

/** 启动样式（中性背景与 `#root` 隐藏）所在 `<style>` 的 id，见 `index.html`。 */
export const BOOT_STYLE_ID = 'boot-style';

export interface BootThemeResult {
  /** ThemeProvider 的初始状态，已写到根元素。 */
  initialState: ThemeState;
  /** LocaleProvider 的初始语言偏好。 */
  initialLanguage: LanguagePreference;
  /** 首帧已应用到 `<html lang>` 的解析后语言。 */
  resolvedLocale: ResolvedLocale;
  /** 是否因超时、读取失败或握手失败而使用了默认主题与 `system`。 */
  bootFallback: boolean;
  /**
   * 握手返回的平台。握手未按时完成或失败时，退回 `public/boot-platform.js` 按 UA 写到根元素的
   * 预判平台，App 首帧因此不会在 Windows / Linux 上先套用 macOS 样式；预判也读不到时为 `null`。
   */
  platform: PlatformKind | null;
  /**
   * 回退之后才到达的已保存设置。未回退、读取失败或握手失败时 resolve 为 `null`；
   * 设置永不返回时保持挂起。从不 reject。
   */
  lateSettings: Promise<SavedThemeSettings | null>;
  /**
   * 回退之后才到达的已保存语言偏好。未回退、读取失败或握手失败时 resolve 为 `null`。
   */
  lateLanguage: Promise<LanguagePreference | null>;
  /**
   * 已保存的 `seasonalPromptYear`（未显示过为 `null`），供季节邀请状态机使用（需求 7.1、7.8）。
   * 与超时无关：读取成功即 resolve；握手或读取失败时 resolve 为 `undefined`（未知，不邀请）；
   * 设置永不返回时保持挂起。从不 reject。
   */
  seasonalPromptYear: Promise<number | null | undefined>;
}

export interface BootThemeDeps {
  timeoutMs?: number;
  /** 可注入的计时器，默认使用调用时的全局 `setTimeout`（兼容 vitest 假计时器）。 */
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** 毫秒时钟，用于判断设置是否在截止时刻（含）之前到达；默认 `performance.now()`（兼容 vitest 假计时器）。 */
  now?: () => number;
  /** 当前系统是否为深色；默认读取 `prefers-color-scheme: dark`，不支持时视为浅色。 */
  systemDark?: () => boolean;
  /** 当前系统语言列表；默认读取 `navigator.languages`。 */
  systemLanguages?: () => readonly string[];
  root?: HTMLElement;
}

type BootClient = Pick<CoreClient, 'handshake' | 'getSettings'> &
  Partial<Pick<CoreClient, 'syncAppLocale'>>;

function readSystemDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

const PLATFORMS: readonly PlatformKind[] = ['macos', 'windows', 'linux'];

/** `public/boot-platform.js` 在首帧前写入的 `data-platform` 预判；缺失或非法时为 `null`。 */
function readGuessedPlatform(root: HTMLElement): PlatformKind | null {
  const value = root.dataset.platform;
  return PLATFORMS.find((platform) => platform === value) ?? null;
}

const TIMED_OUT = Symbol('boot-timeout');

export async function bootTheme(core: BootClient, deps: BootThemeDeps = {}): Promise<BootThemeResult> {
  const root = deps.root ?? document.documentElement;
  const systemDark = (deps.systemDark ?? readSystemDark)();
  const systemLangs = (deps.systemLanguages ?? readSystemLanguages)();
  const fallbackState: ThemeState = { themeId: DEFAULT_THEME_ID, appearanceMode: 'system', systemDark };
  const fallbackLocale = resolveLocale(DEFAULT_LANGUAGE_PREFERENCE, systemLangs);
  const fallback = (
    platform: PlatformKind | null,
    lateSettings: Promise<SavedThemeSettings | null>,
    lateLanguage: Promise<LanguagePreference | null>
  ) => {
    applyThemeToRoot(resolveTheme(fallbackState.themeId, fallbackState.appearanceMode, systemDark), root);
    root.lang = fallbackLocale;
    void core.syncAppLocale?.(fallbackLocale);
    return {
      initialState: fallbackState,
      initialLanguage: DEFAULT_LANGUAGE_PREFERENCE,
      resolvedLocale: fallbackLocale,
      bootFallback: true,
      platform: platform ?? readGuessedPlatform(root),
      lateSettings,
      lateLanguage,
      seasonalPromptYear,
    };
  };

  // 计时器在握手之前启动：1000 ms 预算同时覆盖握手与设置读取，握手挂起也不会让窗口一直隐藏。
  const setTimer = deps.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const now = deps.now ?? (() => performance.now());
  const timeoutMs = deps.timeoutMs ?? BOOT_SETTINGS_TIMEOUT_MS;
  const startedAt = now();
  // 截止时刻到达后再让出一个宏任务才判定超时：同一时刻到期、但注册得更晚的回调（例如恰在 1000 ms
  // 返回的设置读取）先运行，「1 秒内」因此包含 1000 ms 本身（5.15）。
  let timer: unknown;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimer(() => {
      timer = setTimer(() => resolve(TIMED_OUT), 0);
    }, timeoutMs);
  });

  // 握手 → 设置读取串成一条链；握手失败与读取失败都折叠为 null，任何分支都不会出现未处理的 rejection。
  // 超时之后握手才成功时，这条链照常读取设置，结果经 `lateSettings` / `lateLanguage` 交给控制器。
  const boot: { platform: PlatformKind | null; settled: boolean } = { platform: null, settled: false };
  let resolvePromptYear: (year: number | null | undefined) => void = () => {};
  const seasonalPromptYear = new Promise<number | null | undefined>((resolve) => {
    resolvePromptYear = resolve;
  });
  type BootSaved = SavedThemeSettings & { language: LanguagePreference };
  const settings: Promise<BootSaved | null> = core.handshake().then(
    (hello) => {
      boot.platform = hello.platform;
      // 在取消隐藏之前写入真实平台，首帧即使用正确的平台样式（macOS 透明窗口）。
      // 回退渲染之后平台由 App 的握手处理接管。
      if (!boot.settled) root.dataset.platform = hello.platform;
      return core.getSettings().then(
        (dto) => {
          resolvePromptYear(dto.seasonalPromptYear);
          return {
            themeId: dto.themeId,
            appearanceMode: dto.appearanceMode,
            language: normalizeLanguagePreference(dto.language),
          };
        },
        () => {
          resolvePromptYear(undefined);
          return null;
        },
      );
    },
    () => {
      resolvePromptYear(undefined);
      return null;
    },
  );
  const themeOnlyLate = settings.then((s) => (s ? { themeId: s.themeId, appearanceMode: s.appearanceMode } : null));
  const languageOnlyLate = settings.then((s) => (s ? s.language : null));
  // 记录这条链完成的时刻：让出的那个宏任务内也可能有晚于截止时刻的结果先到，它们同样按超时处理。
  let settledAt = Number.POSITIVE_INFINITY;
  const timedSettings = settings.then((value) => {
    settledAt = now();
    return value;
  });
  const winner = await Promise.race([timedSettings, timeout]);
  boot.settled = true;
  clearTimer(timer);

  if (winner === TIMED_OUT) return fallback(boot.platform, themeOnlyLate, languageOnlyLate);
  if (winner === null) return fallback(boot.platform, Promise.resolve(null), Promise.resolve(null));
  // 已读到设置但晚于截止时刻：照常回退，设置作为迟到设置交给控制器。
  if (settledAt - startedAt > timeoutMs) return fallback(boot.platform, themeOnlyLate, languageOnlyLate);

  const initialState: ThemeState = { themeId: winner.themeId, appearanceMode: winner.appearanceMode, systemDark };
  const resolvedLocale = resolveLocale(winner.language, systemLangs);
  applyThemeToRoot(resolveTheme(initialState.themeId, initialState.appearanceMode, systemDark), root);
  root.lang = resolvedLocale;
  void core.syncAppLocale?.(resolvedLocale);
  return {
    initialState,
    initialLanguage: winner.language,
    resolvedLocale,
    bootFallback: false,
    platform: boot.platform,
    lateSettings: Promise.resolve(null),
    lateLanguage: Promise.resolve(null),
    seasonalPromptYear,
  };
}

/** 移除启动样式：取消 `#root` 隐藏，并交还 `html` 背景给 `app.css`。重复调用无副作用。 */
export function revealBootRoot(doc: Document = document): void {
  doc.getElementById(BOOT_STYLE_ID)?.remove();
}
