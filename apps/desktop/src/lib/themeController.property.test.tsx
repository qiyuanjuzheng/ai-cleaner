import { act, cleanup, render } from '@testing-library/react';
import fc from 'fast-check';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedSettingsDTO, SettingsPatch } from '../rpc/types';
import { SYSTEM_DARK_QUERY, ThemeProvider, useThemeController, type ThemeControllerValue } from './themeController';
import { applyChoice, resolveTheme, type ThemeState } from './themeState';
import {
  FX_LAYER_ID,
  TRANSITION_SPECS,
  XFADE_CLASS,
  registerTransitionAnimator,
  type TransitionKind,
} from './themeTransition';
import type { ThemeChoice } from './themes';

// 每次运行挂载一次 ThemeProvider 并用假计时器推进数秒，单次为毫秒级；按设计文档运行 200 次。
const NUM_RUNS = 200;
/** 推进到所有过渡（最长 summon 1400 ms）、降级淡入淡出与持久化延迟都结束之后。 */
const SETTLE_MS = 10_000;
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

/**
 * 一次过渡可能出现的执行错误（需求 8.11）：
 * - `update`：View Transition 的 update 回调失败前浏览器已中止（updateCallbackDone reject）；
 * - `ready`：浏览器在 ready 前中止过渡；
 * - `animator-sync` / `animator-async`：animator 同步抛错或稍后 reject。
 */
type Failure = 'none' | 'update' | 'ready' | 'animator-sync' | 'animator-async';

interface Step {
  choice: ThemeChoice;
  /** 本次选择之后、下一次选择之前推进的毫秒数；0 到超过最长过渡时长，以覆盖打断。 */
  delayMs: number;
  /** 本次选择时的环境。 */
  reducedMotion: boolean;
  viewTransitions: boolean;
  mask: boolean;
  failure: Failure;
  /** 本次选择触发的 settings.set 的响应延迟与结果。 */
  persistDelayMs: number;
  persistFails: boolean;
}

/** 以 3:1 偏向 `likely` 的布尔值。 */
const biasedBoolean = (likely: boolean) =>
  fc.oneof({ weight: 3, arbitrary: fc.constant(likely) }, { weight: 1, arbitrary: fc.constant(!likely) });

const choiceArb = fc.constantFrom<ThemeChoice>('light', 'dark', 'system', 'kiroween');

const stepArb: fc.Arbitrary<Step> = fc.record({
  choice: choiceArb,
  delayMs: fc.oneof(
    fc.constant(0),
    fc.integer({ min: 0, max: 100 }),
    fc.integer({ min: 0, max: 1600 }),
  ),
  // 偏向「可播放动画」的环境，使打断更常落在 View Transition 的各个阶段中。
  reducedMotion: biasedBoolean(false),
  viewTransitions: biasedBoolean(true),
  mask: biasedBoolean(true),
  failure: fc.oneof(
    { weight: 4, arbitrary: fc.constant<Failure>('none') },
    { weight: 1, arbitrary: fc.constantFrom<Failure>('update', 'ready', 'animator-sync', 'animator-async') },
  ),
  persistDelayMs: fc.integer({ min: 0, max: 400 }),
  persistFails: fc.boolean(),
});

const initialArb: fc.Arbitrary<ThemeState> = fc.record({
  themeId: fc.constantFrom('default' as const, 'kiroween' as const),
  appearanceMode: fc.constantFrom('light' as const, 'dark' as const, 'system' as const),
  systemDark: fc.boolean(),
});

const root = document.documentElement;

/** 当前选择步骤的环境；假的 matchMedia / CSS / startViewTransition / animator 在调用时读取。 */
const env = { reducedMotion: false, mask: true, failure: 'none' as Failure, systemDark: false };

function installMatchMedia() {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: query === REDUCED_MOTION_QUERY ? env.reducedMotion : query === SYSTEM_DARK_QUERY ? env.systemDark : false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList,
  );
}

/** 每个过渡对象创建时的失败模式，供 animator 读取。 */
const failureOf = new WeakMap<object, Failure>();

/**
 * 近似浏览器行为的 `startViewTransition`：update 回调在下一帧（16 ms）异步执行；
 * ready 紧随其后；finished 在 animator 播放完毕（或 skipTransition）后 resolve。
 * `skipTransition()` 若回调尚未执行则先执行回调（规范行为）。
 */
function fakeStartViewTransition(update: () => void) {
  const failure = env.failure;
  let ran = false;
  let readySettled = false;
  let doneResolve!: () => void;
  let doneReject!: (err: unknown) => void;
  let readyResolve!: () => void;
  let readyReject!: (err: unknown) => void;
  let finishedResolve!: () => void;
  const updateCallbackDone = new Promise<void>((res, rej) => {
    doneResolve = res;
    doneReject = rej;
  });
  const ready = new Promise<void>((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  const finished = new Promise<void>((res) => (finishedResolve = res));
  updateCallbackDone.catch(() => {});
  ready.catch(() => {});

  const runUpdate = () => {
    if (ran) return;
    ran = true;
    if (failure === 'update') {
      doneReject(new DOMException('update aborted', 'AbortError'));
      return;
    }
    update();
    doneResolve();
  };
  const rejectReady = () => {
    if (readySettled) return;
    readySettled = true;
    readyReject(new DOMException('skipped', 'AbortError'));
  };

  setTimeout(() => {
    runUpdate();
    if (failure === 'update' || failure === 'ready') {
      rejectReady();
      finishedResolve();
      return;
    }
    if (!readySettled) {
      readySettled = true;
      readyResolve();
    }
  }, 16);

  const transition = {
    updateCallbackDone,
    ready,
    finished,
    skipTransition: () => {
      runUpdate();
      rejectReady();
      finishedResolve();
    },
    // animator 播放完毕时由 fake animator 调用。
    __finish: () => finishedResolve(),
  };
  failureOf.set(transition, failure);
  return transition;
}

/** 假 animator：在 FX 节点中放一个子元素并登记一个 Animation，按编排时长播放或按失败模式出错。 */
function installFakeAnimators(): Array<() => void> {
  return (Object.keys(TRANSITION_SPECS) as TransitionKind[]).map((kind) =>
    registerTransitionAnimator(kind, (ctx) => {
      const failure = failureOf.get(ctx.transition) ?? 'none';
      if (failure === 'animator-sync') throw new Error('animator boom');
      const sprite = document.createElement('div');
      sprite.className = 'fake-sprite';
      ctx.fx.appendChild(sprite);
      ctx.track({ cancel: () => {} } as unknown as Animation);
      return new Promise<void>((resolve, reject) => {
        const finishTransition = () => (ctx.transition as unknown as { __finish(): void }).__finish();
        const timer = setTimeout(
          () => {
            if (failure === 'animator-async') {
              reject(new Error('late animator boom'));
              return;
            }
            finishTransition();
            resolve();
          },
          failure === 'animator-async' ? ctx.spec.durationMs / 2 : ctx.spec.durationMs,
        );
        ctx.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }),
  );
}

function setViewTransitions(enabled: boolean) {
  const doc = document as unknown as { startViewTransition?: unknown };
  if (enabled) doc.startViewTransition = fakeStartViewTransition;
  else delete doc.startViewTransition;
}

function resetDom() {
  delete root.dataset.themeKey;
  delete root.dataset.theme;
  delete root.dataset.themeTransition;
  root.classList.remove(XFADE_CLASS);
  document.getElementById(FX_LAYER_ID)?.remove();
}

afterEach(() => {
  cleanup();
  setViewTransitions(false);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetDom();
});

describe('theme transition controller properties', () => {
  // Feature: theme-system-and-motion-redesign, Property 9: 过渡控制器最终状态一致
  // For any 任意时序的选择序列（含过渡中途打断、Reduced_Motion 开或关、是否支持 View Transitions、
  // 过渡执行出错），所有过渡结束后：根元素属性等于 resolveTheme(最后一次选择)；FX 层没有子元素；
  // data-theme-transition 与 theme-xfade 不存在；最后一次持久化的是最后一次选择。
  // **Validates: Requirements 8.5, 8.10, 8.11, 1.3**
  it('Property 9: after all transitions settle the root, FX layer and persistence reflect the last choice', async () => {
    await fc.assert(
      fc.asyncProperty(initialArb, fc.array(stepArb, { minLength: 1, maxLength: 8 }), async (initial, steps) => {
        vi.useFakeTimers();
        resetDom();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        env.systemDark = initial.systemDark;
        env.reducedMotion = false;
        env.mask = true;
        env.failure = 'none';
        installMatchMedia();
        vi.stubGlobal('CSS', {
          supports: (property: string) => (property.includes('mask') ? env.mask : true),
        });
        const unregister = installFakeAnimators();

        const sent: SettingsPatch[] = [];
        let persistStep: Step = steps[0];
        const core = {
          setSettings: (patch: SettingsPatch) => {
            sent.push(patch);
            const { persistDelayMs, persistFails } = persistStep;
            return new Promise<NormalizedSettingsDTO>((resolve, reject) => {
              setTimeout(() => {
                if (persistFails) reject(new Error('persist failed'));
                else resolve({ themeId: 'default', appearanceMode: 'system', seasonalPromptYear: null, language: 'system', ...patch });
              }, persistDelayMs);
            });
          },
        };

        const controller: { current: ThemeControllerValue | null } = { current: null };
        function Probe() {
          controller.current = useThemeController();
          return null;
        }

        try {
          render(createElement(ThemeProvider, { core, initialState: initial }, createElement(Probe)));

          let expected = initial;
          for (const step of steps) {
            env.reducedMotion = step.reducedMotion;
            env.mask = step.mask;
            env.failure = step.failure;
            setViewTransitions(step.viewTransitions);
            persistStep = step;
            expected = applyChoice(expected, step.choice);
            act(() => controller.current!.selectTheme(step.choice, { source: 'panel', origin: { x: 10, y: 10 } }));
            await act(() => vi.advanceTimersByTimeAsync(step.delayMs));
          }
          await act(() => vi.advanceTimersByTimeAsync(SETTLE_MS));

          const resolved = resolveTheme(expected.themeId, expected.appearanceMode, expected.systemDark);
          expect({ key: root.dataset.themeKey, scheme: root.dataset.theme }).toEqual(resolved);
          expect(controller.current!.state).toEqual(expected);
          expect(document.getElementById(FX_LAYER_ID)?.childElementCount ?? 0).toBe(0);
          expect(root.dataset.themeTransition).toBeUndefined();
          expect(root.classList.contains(XFADE_CLASS)).toBe(false);
          expect(sent.at(-1)).toEqual({ themeId: expected.themeId, appearanceMode: expected.appearanceMode });
        } finally {
          cleanup();
          unregister.forEach((off) => off());
          setViewTransitions(false);
          vi.unstubAllGlobals();
          vi.clearAllTimers();
          vi.useRealTimers();
          vi.restoreAllMocks();
          resetDom();
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
