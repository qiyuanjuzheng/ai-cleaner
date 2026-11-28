import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { CoreClient } from '../rpc/client';
import type { SettingsPatch } from '../rpc/types';
import { applyThemeToRoot } from './themeRoot';
import { applyChoice, choiceOf, resolveTheme, type ResolvedTheme, type ThemeState } from './themeState';
import type { ThemeChoice } from './themes';
/**
 * ThemeController（需求 3.6、3.13、4.1、4.4–4.8）。
 *
 * 持有 ThemeState，把用户选择解析为主题并同步提交到根元素与 React 状态，
 * 随后乐观地把 `{ themeId, appearanceMode }` 持久化到边车。
 *
 * 同时订阅 `prefers-color-scheme: dark`：只有 `default` + `system` 时系统明暗变化才改变显示
 * （来源 `system`，从不走 Kiroween 编排）；其余情况只更新 `systemDark`。系统变化从不持久化。
 *
 * 本阶段为瞬时提交；任务 8 在 `selectTheme` 中用过渡引擎包裹 `commitTheme`。
 */
export type ThemeSelectionSource = 'panel' | 'menu' | 'invitation' | 'system' | 'boot';
export interface SelectThemeOptions {
  /** 过渡原点（视口坐标），由任务 8 的圆形揭示与召唤编排使用。 */
  origin?: { x: number; y: number };
  source: ThemeSelectionSource;
}
export interface ThemeControllerValue {
  state: ThemeState;
  resolved: ResolvedTheme;
  /** 主题面板与原生菜单中应标记为选中的项。 */
  choice: ThemeChoice;
  selectTheme(choice: ThemeChoice, opts: SelectThemeOptions): void;
  /**
   * 一次性应用完整的已保存设置（`themeId` 与 `appearanceMode`），与 `selectTheme` 走同一条
   * 提交与持久化路径（需求 5.16）。用于启动回退之后才到达的设置：`selectTheme('kiroween')`
   * 会保留回退的 `system` 外观，而这里同时恢复已保存的外观（需求 4.5）。`source: 'boot'` 不持久化。
   */
  applySavedSettings(saved: SavedThemeSettings, opts: SelectThemeOptions): void;
  /**
   * 更新系统明暗。只在 `default` + `system` 时改变显示（来源 `system`）；不持久化。
   * ThemeProvider 的 `matchMedia` 订阅也走这条路径。
   */
  setSystemDark(systemDark: boolean): void;
}
export type SavedThemeSettings = Pick<ThemeState, 'themeId' | 'appearanceMode'>;
type PersistClient = Pick<CoreClient, 'setSettings'>;
export const SYSTEM_DARK_QUERY = '(prefers-color-scheme: dark)';
/** 不支持 `matchMedia` 时返回 `null`，调用方视为浅色（需求 4.6–4.8）。 */
function systemDarkQuery(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  return window.matchMedia(SYSTEM_DARK_QUERY);
}
/** 系统明暗变化是否会改变显示：只有 `default` + `system`。 */
function followsSystem(state: ThemeState): boolean {
  return state.themeId === 'default' && state.appearanceMode === 'system';
}
const ThemeControllerContext = createContext<ThemeControllerValue | null>(null);
/**
 * 串行持久化：同一时刻最多一个 `settings.set` 在途；在途期间的新选择只保留最后一个，
 * 在途请求结束（成功或失败）后再发送。因此边车最后收到的写入总是最新的选择，
 * 较早的请求即使晚返回也不会覆盖它。
 */
function createPersistQueue(getCore: () => PersistClient) {
  let inFlight = false;
  let pending: SettingsPatch | null = null;
  const pump = () => {
    if (inFlight || !pending) return;
    const patch = pending;
    pending = null;
    inFlight = true;
    getCore()
      .setSettings(patch)
      .catch((err: unknown) => {
        // 不回滚：已应用的主题保留，下次启动恢复边车中已持久化的值（需求 3.13）。
        console.warn('[theme] 主题设置持久化失败，保留当前已应用的主题', err);
      })
      .finally(() => {
        inFlight = false;
        pump();
      });
  };
  return (patch: SettingsPatch) => {
    pending = patch;
    pump();
  };
}
export interface ThemeProviderProps {
  core: PersistClient;
  /** 启动序列（任务 5.3）读取到的设置或回退值；只在挂载时读取。 */
  initialState: ThemeState;
  /**
   * 启动回退之后才到达的已保存设置（`bootTheme` 的 `lateSettings`）。到达时经
   * `applySavedSettings(…, { source: 'boot' })` 应用，不回写（需求 5.16）；为 `null` 时忽略。
   * 到达前用户已主动选择过主题时也忽略，不覆盖用户的新选择。只在挂载时读取。
   */
  lateSettings?: Promise<SavedThemeSettings | null>;
  children?: ReactNode;
}
/** 启动迟到设置的过渡原点：视口中心（设计文档 Boot Sequence）。 */
function viewportCenter(): { x: number; y: number } | undefined {
  if (typeof window === 'undefined') return undefined;
  return { x: window.innerWidth / 2, y: window.innerHeight / 2 };
}
export function ThemeProvider({ core, initialState, lateSettings, children }: ThemeProviderProps) {
  const [state, setState] = useState<ThemeState>(initialState);
  // 最新已提交状态；连续的同步选择基于它计算，不依赖可能过期的闭包。
  const stateRef = useRef<ThemeState>(initialState);
  const coreRef = useRef(core);
  coreRef.current = core;
  const persistRef = useRef<((patch: SettingsPatch) => void) | null>(null);
  if (!persistRef.current) persistRef.current = createPersistQueue(() => coreRef.current);
  /**
   * 提交步骤：同步写根元素两个属性，并用 `flushSync` 让依赖主题的组件在同一帧完成渲染。
   * 任务 8 在 View Transition 的 update 回调内调用它，并按 `source` 选择过渡：
   * `system` 只用圆形揭示规则，从不使用 Kiroween 的进入/退出编排。本阶段为瞬时提交。
   */
  const commitTheme = useCallback((next: ThemeState, _source: ThemeSelectionSource) => {
    stateRef.current = next;
    applyThemeToRoot(resolveTheme(next.themeId, next.appearanceMode, next.systemDark));
    flushSync(() => setState(next));
  }, []);
  // 启动后是否已有主动选择（`boot` / `system` 以外的来源）；为真时忽略迟到的启动设置。
  const userSelectedRef = useRef(false);
  /**
   * `selectTheme` 与 `applySavedSettings` 共用的切换路径：提交，再按来源决定是否持久化。
   * 任务 8 在这里接入过渡引擎，两种入口因此遵循相同的过渡规则（需求 5.16）。
   */
  const switchTo = useCallback(
    (next: ThemeState, opts: SelectThemeOptions) => {
      if (opts.source !== 'boot' && opts.source !== 'system') userSelectedRef.current = true;
      commitTheme(next, opts.source);
      if (opts.source !== 'boot') {
        persistRef.current?.({ themeId: next.themeId, appearanceMode: next.appearanceMode });
      }
    },
    [commitTheme],
  );
  const selectTheme = useCallback(
    (choice: ThemeChoice, opts: SelectThemeOptions) => switchTo(applyChoice(stateRef.current, choice), opts),
    [switchTo],
  );
  const applySavedSettings = useCallback(
    (saved: SavedThemeSettings, opts: SelectThemeOptions) => {
      const current = stateRef.current;
      if (current.themeId === saved.themeId && current.appearanceMode === saved.appearanceMode) return;
      switchTo({ ...current, themeId: saved.themeId, appearanceMode: saved.appearanceMode }, opts);
    },
    [switchTo],
  );
  const setSystemDark = useCallback(
    (systemDark: boolean) => {
      const current = stateRef.current;
      if (current.systemDark === systemDark) return;
      const next = { ...current, systemDark };
      if (followsSystem(current)) {
        commitTheme(next, 'system');
        return;
      }
      // Kiroween 或固定浅色 / 深色：解析结果不变，只记录最新的系统明暗，不触碰根元素（需求 4.7、4.8）。
      stateRef.current = next;
      setState(next);
    },
    [commitTheme],
  );
  // 挂载时：先读取当前系统明暗（与初始状态不一致时以系统为准），再保证根元素与状态一致，
  // 最后订阅 `change`。在绘制前完成，避免先画出过期的明暗。
  useLayoutEffect(() => {
    const query = systemDarkQuery();
    const initialDark = query ? query.matches : false;
    if (initialDark !== stateRef.current.systemDark) {
      const next = { ...stateRef.current, systemDark: initialDark };
      stateRef.current = next;
      setState(next);
    }
    // 启动序列通常已应用过，重复写入无副作用。
    const current = stateRef.current;
    applyThemeToRoot(resolveTheme(current.themeId, current.appearanceMode, current.systemDark));
    if (!query) return;
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', onChange);
      return () => query.removeEventListener('change', onChange);
    }
    // 旧版 WebKit 只支持已废弃的 addListener / removeListener。
    query.addListener(onChange);
    return () => query.removeListener(onChange);
  }, [setSystemDark]);
  // 启动回退后迟到的已保存设置：走与用户选择相同的切换路径，来源 `boot`，不回写（需求 5.16）。
  const lateSettingsRef = useRef(lateSettings);
  useEffect(() => {
    const pending = lateSettingsRef.current;
    if (!pending) return;
    let active = true;
    void pending.then(
      (saved) => {
        if (!active || !saved || userSelectedRef.current) return;
        applySavedSettings(saved, { origin: viewportCenter(), source: 'boot' });
      },
      () => {
        // bootTheme 已把读取失败折叠为 null；这里兜底，保持回退主题。
      },
    );
    return () => {
      active = false;
    };
  }, [applySavedSettings]);
  const value = useMemo<ThemeControllerValue>(
    () => ({
      state,
      resolved: resolveTheme(state.themeId, state.appearanceMode, state.systemDark),
      choice: choiceOf(state),
      selectTheme,
      applySavedSettings,
      setSystemDark,
    }),
    [state, selectTheme, applySavedSettings, setSystemDark],
  );
  return createElement(ThemeControllerContext.Provider, { value }, children);
}
export function useThemeController(): ThemeControllerValue {
  const value = useContext(ThemeControllerContext);
  if (!value) throw new Error('useThemeController 必须在 ThemeProvider 内使用');
  return value;
}
