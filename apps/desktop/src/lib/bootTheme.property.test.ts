import { act, cleanup, render } from '@testing-library/react';
import fc from 'fast-check';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppearanceMode, HandshakeResult, NormalizedSettingsDTO, SettingsPatch, ThemeId } from '../rpc/types';
import { BOOT_SETTINGS_TIMEOUT_MS, bootTheme, type BootThemeResult } from './bootTheme';
import { ThemeProvider, useThemeController, type SavedThemeSettings } from './themeController';
import { DEFAULT_THEME_ID, resolveTheme } from './themeState';

// 每次运行包含一次 React 挂载与约 5 s 的假计时器推进，单次耗时为毫秒级，按设计文档运行 200 次。
const NUM_RUNS = 200;
/** 推进到所有可能的迟到到达之后：握手最多 1500 ms + 设置最多 2500 ms。 */
const SETTLE_MS = 5000;

const HELLO = { protocolVersion: '1.0', coreVersion: '1.0', platform: 'windows', capabilities: [] } as unknown as HandshakeResult;

/** 一次 RPC 的结果：`delayMs` 后成功或失败，或永不返回。`delayMs: 0` 时在微任务内完成。 */
type Outcome = { kind: 'resolve'; delayMs: number } | { kind: 'reject'; delayMs: number } | { kind: 'never' };

function delayed<T>(outcome: Outcome, value: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (outcome.kind === 'never') return;
    const settle = () => (outcome.kind === 'reject' ? reject(new Error('boom')) : resolve(value()));
    if (outcome.delayMs === 0) queueMicrotask(settle);
    else setTimeout(settle, outcome.delayMs);
  });
}

const savedArb: fc.Arbitrary<SavedThemeSettings> = fc.record({
  themeId: fc.constantFrom<ThemeId>('default', 'kiroween'),
  appearanceMode: fc.constantFrom<AppearanceMode>('light', 'dark', 'system'),
});

const outcomeArb = (maxDelayMs: number): fc.Arbitrary<Outcome> =>
  fc.oneof(
    { weight: 3, arbitrary: fc.integer({ min: 0, max: maxDelayMs }).map((delayMs) => ({ kind: 'resolve' as const, delayMs })) },
    { weight: 1, arbitrary: fc.integer({ min: 0, max: maxDelayMs }).map((delayMs) => ({ kind: 'reject' as const, delayMs })) },
    { weight: 1, arbitrary: fc.constant({ kind: 'never' as const }) },
  );

/**
 * 握手与设置读取的到达时机。除独立生成外，专门覆盖「握手 + 读取」总耗时落在 1000 ms 附近（±2 ms）的情形，
 * 随机独立生成几乎不会命中这一边界。
 */
const timingArb: fc.Arbitrary<{ handshake: Outcome; settings: Outcome }> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ handshake: outcomeArb(1500), settings: outcomeArb(2500) }) },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.integer({ min: 0, max: BOOT_SETTINGS_TIMEOUT_MS }), fc.integer({ min: -2, max: 2 }))
      .map(([handshakeMs, offset]) => ({
        handshake: { kind: 'resolve' as const, delayMs: handshakeMs },
        settings: { kind: 'resolve' as const, delayMs: Math.max(0, BOOT_SETTINGS_TIMEOUT_MS - handshakeMs + offset) },
      })),
  },
);

/** 让 ThemeProvider 内的控制器状态可从 DOM 读取。 */
function StateProbe() {
  const { state } = useThemeController();
  return createElement('output', { 'data-testid': 'probe', 'data-theme-id': state.themeId, 'data-mode': state.appearanceMode });
}

const root = document.documentElement;

function resetRoot() {
  delete root.dataset.themeKey;
  delete root.dataset.theme;
  delete root.dataset.platform;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetRoot();
});

describe('boot sequence properties', () => {
  // Feature: theme-system-and-motion-redesign, Property 12: 启动时序
  // For any 设置到达时间 t（含永不到达与读取失败）：若握手 + 读取在 t ≤ 1000 ms 内成功，首次应用的主题等于
  // 已保存主题且之后不再切换（无过渡）；否则首次应用 default + system，设置迟到后应用已保存主题；
  // 任何情况下都不发送 settings.set。
  // **Validates: Requirements 5.14, 5.15, 5.16**
  it('Property 12: saved theme first within 1000 ms, otherwise fallback then the saved theme, never settings.set', async () => {
    await fc.assert(
      fc.asyncProperty(savedArb, timingArb, fc.boolean(), async (saved, timing, systemDark) => {
        vi.useFakeTimers();
        resetRoot();
        // bootTheme 与 ThemeProvider 读取同一个系统明暗，避免挂载时因环境不一致而重写根元素。
        vi.spyOn(window, 'matchMedia').mockImplementation(
          (query: string) =>
            ({
              matches: systemDark,
              media: query,
              onchange: null,
              addListener: () => {},
              removeListener: () => {},
              addEventListener: () => {},
              removeEventListener: () => {},
              dispatchEvent: () => false,
            }) as MediaQueryList,
        );

        const setSettings = vi.fn(
          (patch: SettingsPatch): Promise<NormalizedSettingsDTO> =>
            Promise.resolve({ ...saved, seasonalPromptYear: null, language: 'system' as const, ...patch }),
        );
        const core = {
          handshake: vi.fn(() => delayed(timing.handshake, () => HELLO)),
          getSettings: vi.fn(() =>
            delayed<NormalizedSettingsDTO>(timing.settings, () => ({ ...saved, seasonalPromptYear: null, language: 'system' })),
          ),
          setSettings,
        };

        const { handshake, settings } = timing;
        const totalMs = handshake.kind === 'resolve' && settings.kind === 'resolve' ? handshake.delayMs + settings.delayMs : null;
        const inBudget = totalMs !== null && totalMs <= BOOT_SETTINGS_TIMEOUT_MS;
        const eventuallyArrives = totalMs !== null;

        const savedTheme = resolveTheme(saved.themeId, saved.appearanceMode, systemDark);
        const fallbackTheme = resolveTheme(DEFAULT_THEME_ID, 'system', systemDark);

        // 回调会在微任务中取走记录，因此在回调中累积，读取时再用 takeRecords 取走尚未投递的部分。
        const records: MutationRecord[] = [];
        const observer = new MutationObserver((batch) => records.push(...batch));
        const drain = () => records.splice(0).concat(observer.takeRecords());
        observer.observe(root, { attributes: true, attributeFilter: ['data-theme-key'], attributeOldValue: true });

        try {
          let boot: BootThemeResult | null = null;
          void bootTheme(core).then((result) => (boot = result));
          // 按时到达时在到达时刻即完成；其余情况在 1000 ms 截止后让出的那一个宏任务内完成（假计时器中为 1001 ms），
          // 不再等待（5.15）。
          await vi.advanceTimersByTimeAsync(inBudget ? totalMs : BOOT_SETTINGS_TIMEOUT_MS + 1);
          const result = boot as BootThemeResult | null;
          expect(result).not.toBeNull();
          if (!result) return;

          // 首次应用：bootTheme 完成时根元素只被写过一次主题。
          expect(drain()).toHaveLength(1);
          const firstApplied = { key: root.dataset.themeKey, scheme: root.dataset.theme };
          expect(result.bootFallback).toBe(!inBudget);
          expect(firstApplied).toEqual(inBudget ? savedTheme : fallbackTheme);
          expect(result.initialState).toEqual(
            inBudget
              ? { ...saved, systemDark }
              : { themeId: DEFAULT_THEME_ID, appearanceMode: 'system', systemDark },
          );

          const view = render(
            createElement(
              ThemeProvider,
              { core, initialState: result.initialState, lateSettings: result.lateSettings },
              createElement(StateProbe),
            ),
          );
          await act(() => vi.advanceTimersByTimeAsync(SETTLE_MS));
          const laterWrites = drain().map((record) => record.oldValue);

          const finalApplied = { key: root.dataset.themeKey, scheme: root.dataset.theme };
          const probe = view.getByTestId('probe');
          const finalState = { themeId: probe.dataset.themeId, appearanceMode: probe.dataset.mode };
          if (inBudget) {
            // 无过渡：挂载与迟到处理之后根元素始终停在已保存主题。
            expect(laterWrites.every((oldValue) => oldValue === savedTheme.key)).toBe(true);
          }
          if (inBudget || eventuallyArrives) {
            expect(finalApplied).toEqual(savedTheme);
            expect(finalState).toEqual(saved);
          } else {
            expect(finalApplied).toEqual(fallbackTheme);
            expect(finalState).toEqual({ themeId: DEFAULT_THEME_ID, appearanceMode: 'system' });
          }
          expect(setSettings).not.toHaveBeenCalled();

        } finally {
          observer.disconnect();
          cleanup();
          vi.clearAllTimers();
          vi.useRealTimers();
          vi.restoreAllMocks();
          resetRoot();
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
