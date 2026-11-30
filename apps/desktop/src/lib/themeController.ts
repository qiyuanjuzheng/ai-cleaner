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
import {
  applyChoice,
  choiceOf,
  resolveTheme,
  transitionKindBetween,
  type ResolvedTheme,
  type ThemeState,
} from './themeState';
import { runThemeTransition, type ThemeTransitionHandle } from './themeTransition';
import type { ThemeChoice } from './themes';
import { shouldOfferInvitation } from './season';
/**
 * ThemeController（需求 3.6、3.13、4.1、4.4–4.8）。
 *
 * 持有 ThemeState，把用户选择解析为主题并同步提交到根元素与 React 状态，
 * 随后乐观地把 `{ themeId, appearanceMode }` 持久化到边车。
 *
 * 同时订阅 `prefers-color-scheme: dark`：只有 `default` + `system` 时系统明暗变化才改变显示
 * （来源 `system`，从不走 Kiroween 编排）；其余情况只更新 `systemDark`。系统变化从不持久化。
 *
 * 每次切换经 `runThemeTransition` 播放过渡（circle / summon / dawn，或降级、Reduced_Motion 瞬时）；
 * 过渡进行中的新选择会打断当前过渡并以最新选择为目标（需求 8.5）。
 */
export type ThemeSelectionSource = 'panel' | 'menu' | 'invitation' | 'system' | 'boot';
export interface SelectThemeOptions {
  /** 过渡原点（视口坐标），由任务 8 的圆形揭示与召唤编排使用。 */
  origin?: { x: number; y: number };
  source: ThemeSelectionSource;
}
/**
 * 季节邀请状态（需求 7.1、7.3、7.4、7.7、7.9、7.10、7.13）：
 * - `none`：本次运行不提供邀请（季节外启动、Kiroween 已激活、本年已显示、设置未知，或 pending 期间进入 Kiroween 被丢弃）；
 * - `pending`：启动时条件已满足，等待扫描 / 清理结束；
 * - `shown`：对话框应显示，已立即请求记录本年已显示；
 * - `suppressed`：本次运行已显示并关闭，不再显示。
 */
export type InvitationState = 'none' | 'pending' | 'shown' | 'suppressed';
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
  /** 季节邀请状态。 */
  invitation: InvitationState;
  /** 记录“已显示”的写入失败后为 true：本次运行内不再显示邀请（需求 7.9）。 */
  invitationSuppressedThisRun: boolean;
  /** 告知扫描或清理是否进行中；进行中时 `pending` 邀请保持推迟（需求 7.10）。 */
  setInvitationBusy(busy: boolean): void;
  /** 用户选择试用：关闭邀请并切换到 Kiroween（来源 `invitation`，需求 7.5）。 */
  acceptInvitation(opts?: { origin?: { x: number; y: number } }): void;
  /** 用户关闭邀请：保持当前主题（需求 7.6）。 */
  dismissInvitation(): void;
}
export type SavedThemeSettings = Pick<ThemeState, 'themeId' | 'appearanceMode'>;
type PersistClient = Pick<CoreClient, 'setSettings'> & Partial<Pick<CoreClient, 'syncWindowScheme'>>;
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
  /**
   * 启动读取到的已保存 `seasonalPromptYear`（`bootTheme` 的同名字段）。resolve 为 `null` 表示从未显示过；
   * `undefined`、reject 或缺省表示未知，不提供邀请。只在挂载时读取。
   */
  seasonalPromptYear?: Promise<number | null | undefined>;
  /** 时钟，默认 `new Date()`；挂载时读取一次作为启动日期。 */
  now?: () => Date;
  children?: ReactNode;
}
/** 启动迟到设置的过渡原点：视口中心（设计文档 Boot Sequence）。 */
function viewportCenter(): { x: number; y: number } | undefined {
  if (typeof window === 'undefined') return undefined;
  return { x: window.innerWidth / 2, y: window.innerHeight / 2 };
}
export function ThemeProvider({
  core,
  initialState,
  lateSettings,
  seasonalPromptYear,
  now,
  children,
}: ThemeProviderProps) {
  const [state, setState] = useState<ThemeState>(initialState);
  // 最新已提交状态；连续的同步选择基于它计算，不依赖可能过期的闭包。
  const stateRef = useRef<ThemeState>(initialState);
  const coreRef = useRef(core);
  coreRef.current = core;
  const persistRef = useRef<((patch: SettingsPatch) => void) | null>(null);
  if (!persistRef.current) persistRef.current = createPersistQueue(() => coreRef.current);
  // 最新的目标状态：等于已提交状态，或进行中过渡将要提交的状态。新选择基于它计算，
  // 这样打断时以“最新选择”为准，而不是以尚未提交的中间状态为准（需求 8.5）。
  const targetRef = useRef<ThemeState>(initialState);
  // 最近一次切换的 commit 是否尚未执行（View Transition 的 update 回调是异步的）。
  const pendingCommitRef = useRef(false);
  // 进行中的过渡句柄与代次；代次用于让被打断的过渡的迟到 commit 成为空操作。
  const activeRef = useRef<ThemeTransitionHandle | null>(null);
  const generationRef = useRef(0);
  /**
   * 结束进行中的过渡（需求 8.5）：`skip()` 取消 Web Animations、移除 FX 节点与
   * `data-theme-transition`。被打断的过渡若尚未提交，其迟到的 commit 会因代次过期而被忽略，
   * 随后的新过渡从当前已应用状态出发直接走向最新选择，不留中间态。
   */
  const interruptActive = useCallback(() => {
    const active = activeRef.current;
    activeRef.current = null;
    generationRef.current += 1;
    active?.skip();
  }, []);
  // 启动后是否已有主动选择（`boot` / `system` 以外的来源）；为真时忽略迟到的启动设置。
  const userSelectedRef = useRef(false);
  /**
   * 所有改变显示的切换共用的路径（面板、菜单、邀请、系统明暗、迟到的启动设置，需求 5.16）：
   * 1. 打断进行中的过渡；
   * 2. 用 `transitionKindBetween(已应用 key, 目标 key)` 选择过渡类型，`system` 只会是 `circle`；
   * 3. `runThemeTransition` 的 commit 内同步 `applyThemeToRoot` 并 `flushSync` 更新 React 状态；
   * 4. 立即（不等待过渡，过渡也不等待 RPC，需求 8.8）把选择交给串行持久化队列，
   *    队列只发送最新一次选择；`boot` 与系统明暗变化（`persist = false`）不持久化。
   */
  const switchTo = useCallback(
    (next: ThemeState, opts: SelectThemeOptions, persist = true) => {
      if (opts.source !== 'boot' && opts.source !== 'system') userSelectedRef.current = true;
      interruptActive();
      targetRef.current = next;
      const generation = generationRef.current;

      const applied = stateRef.current;
      const fromKey = resolveTheme(applied.themeId, applied.appearanceMode, applied.systemDark).key;
      const resolved = resolveTheme(next.themeId, next.appearanceMode, next.systemDark);
      let kind = transitionKindBetween(fromKey, resolved.key);
      // 系统明暗变化从不使用 Kiroween 的进入/退出编排（需求 4.8）。
      if (opts.source === 'system' && kind !== null) kind = 'circle';

      pendingCommitRef.current = true;
      const commit = () => {
        if (generation !== generationRef.current) return;
        pendingCommitRef.current = false;
        // 读取最新目标：过渡期间仅 systemDark 可能被更新（不改变解析出的 key）。
        const final = targetRef.current;
        stateRef.current = final;
        const finalResolved = resolveTheme(final.themeId, final.appearanceMode, final.systemDark);
        applyThemeToRoot(finalResolved);
        flushSync(() => setState(final));
      };
      const handle = runThemeTransition({ kind, origin: opts.origin, commit });
      // 原生窗口外观（macOS vibrancy 材质）不在 View Transition 快照内，立即切换会让侧边栏区域在
      // 过渡开始时瞬间变色（闪一下）。因此等过渡结束再同步；瞬时路径（无过渡、Reduced_Motion、
      // 出错回退）的句柄已 resolve，等同立即同步。被打断的过渡不同步，由打断它的那次负责。
      void handle.finished.then(() => {
        if (generation !== generationRef.current) return;
        const settled = stateRef.current;
        void coreRef.current.syncWindowScheme?.(resolveTheme(settled.themeId, settled.appearanceMode, settled.systemDark).scheme);
      });
      // 降级与瞬时路径会在 runThemeTransition 内同步提交，此时代次仍有效，句柄照常登记。
      if (generation === generationRef.current) {
        activeRef.current = handle;
        void handle.finished.then(() => {
          if (activeRef.current === handle) activeRef.current = null;
        });
      }

      if (persist && opts.source !== 'boot') {
        persistRef.current?.({ themeId: next.themeId, appearanceMode: next.appearanceMode });
      }
    },
    [interruptActive],
  );
  const selectTheme = useCallback(
    (choice: ThemeChoice, opts: SelectThemeOptions) => switchTo(applyChoice(targetRef.current, choice), opts),
    [switchTo],
  );
  const applySavedSettings = useCallback(
    (saved: SavedThemeSettings, opts: SelectThemeOptions) => {
      const current = targetRef.current;
      if (current.themeId === saved.themeId && current.appearanceMode === saved.appearanceMode) return;
      switchTo({ ...current, themeId: saved.themeId, appearanceMode: saved.appearanceMode }, opts);
    },
    [switchTo],
  );
  const setSystemDark = useCallback(
    (systemDark: boolean) => {
      const current = targetRef.current;
      if (current.systemDark === systemDark) return;
      const next = { ...current, systemDark };
      if (followsSystem(current)) {
        // 系统明暗变化不是用户选择，从不持久化。
        switchTo(next, { source: 'system' }, false);
        return;
      }
      // Kiroween 或固定浅色 / 深色：解析结果不变，只记录最新的系统明暗，不触碰根元素（需求 4.7、4.8）。
      // 过渡尚未提交时只更新目标，commit 落地时会带上最新 systemDark；stateRef 保持为已应用状态。
      targetRef.current = next;
      if (!pendingCommitRef.current) {
        stateRef.current = next;
        setState(next);
      }
    },
    [switchTo],
  );
  // 卸载时结束进行中的过渡，清理 FX 节点与根元素标记。
  useEffect(() => () => interruptActive(), [interruptActive]);
  // 挂载时：先读取当前系统明暗（与初始状态不一致时以系统为准），再保证根元素与状态一致，
  // 最后订阅 `change`。在绘制前完成，避免先画出过期的明暗。
  useLayoutEffect(() => {
    const query = systemDarkQuery();
    const initialDark = query ? query.matches : false;
    if (initialDark !== stateRef.current.systemDark) {
      const next = { ...stateRef.current, systemDark: initialDark };
      stateRef.current = next;
      targetRef.current = next;
      setState(next);
    }
    // 启动序列通常已应用过，重复写入无副作用。
    const current = stateRef.current;
    const currentResolved = resolveTheme(current.themeId, current.appearanceMode, current.systemDark);
    applyThemeToRoot(currentResolved);
    void coreRef.current.syncWindowScheme?.(currentResolved.scheme);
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
  // ---- 季节邀请状态机 ----
  // 启动日期只在挂载时读取一次；之后季节结束也不重新判断（需求 7.13）。
  const [bootDate] = useState<Date>(() => (now ? now() : new Date()));
  const [invitation, setInvitation] = useState<InvitationState>('none');
  const [invitationBusy, setInvitationBusyState] = useState(false);
  const [suppressedThisRun, setSuppressedThisRun] = useState(false);
  const suppressedRef = useRef(false);
  const invitationYearRef = useRef<number | null>(null);
  const promptYearRef = useRef(seasonalPromptYear);
  useEffect(() => {
    const pending = promptYearRef.current;
    if (!pending) return;
    let active = true;
    void pending.then(
      (year) => {
        if (!active || year === undefined) return;
        const offer = shouldOfferInvitation({
          date: bootDate,
          // 以最新目标主题为准：迟到设置或用户已进入 Kiroween 时不邀请（需求 7.3）。
          themeId: targetRef.current.themeId,
          seasonalPromptYear: year,
          suppressedThisRun: suppressedRef.current,
        });
        if (!offer) return;
        invitationYearRef.current = bootDate.getFullYear();
        setInvitation((current) => (current === 'none' ? 'pending' : current));
      },
      () => {
        // 设置未知：不提供邀请。
      },
    );
    return () => {
      active = false;
    };
  }, [bootDate]);
  // pending 期间进入 Kiroween：丢弃邀请（需求 7.3）。
  useEffect(() => {
    if (invitation === 'pending' && state.themeId === 'kiroween') setInvitation('none');
  }, [invitation, state.themeId]);
  // pending 且没有扫描 / 清理：显示，并立即记录本年已显示（需求 7.4、7.10、7.13）。
  useEffect(() => {
    if (invitation !== 'pending' || invitationBusy || targetRef.current.themeId === 'kiroween') return;
    const year = invitationYearRef.current;
    setInvitation('shown');
    if (year === null) return;
    coreRef.current.setSettings({ seasonalPromptYear: year }).catch((err: unknown) => {
      // 写入失败：本次运行内不再显示（需求 7.9）。
      console.warn('[theme] 记录季节邀请已显示失败，本次运行内不再显示', err);
      suppressedRef.current = true;
      setSuppressedThisRun(true);
    });
  }, [invitation, invitationBusy]);
  const setInvitationBusy = useCallback((busy: boolean) => setInvitationBusyState(busy), []);
  const dismissInvitation = useCallback(() => {
    setInvitation((current) => (current === 'shown' ? 'suppressed' : current));
  }, []);
  const acceptInvitation = useCallback(
    (opts?: { origin?: { x: number; y: number } }) => {
      dismissInvitation();
      selectTheme('kiroween', { origin: opts?.origin, source: 'invitation' });
    },
    [dismissInvitation, selectTheme],
  );
  const value = useMemo<ThemeControllerValue>(
    () => ({
      state,
      resolved: resolveTheme(state.themeId, state.appearanceMode, state.systemDark),
      choice: choiceOf(state),
      selectTheme,
      applySavedSettings,
      setSystemDark,
      invitation,
      invitationSuppressedThisRun: suppressedThisRun,
      setInvitationBusy,
      acceptInvitation,
      dismissInvitation,
    }),
    [
      state,
      selectTheme,
      applySavedSettings,
      setSystemDark,
      invitation,
      suppressedThisRun,
      setInvitationBusy,
      acceptInvitation,
      dismissInvitation,
    ],
  );
  return createElement(ThemeControllerContext.Provider, { value }, children);
}
export function useThemeController(): ThemeControllerValue {
  const value = useContext(ThemeControllerContext);
  if (!value) throw new Error('useThemeController 必须在 ThemeProvider 内使用');
  return value;
}
