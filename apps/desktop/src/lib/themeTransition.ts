/**
 * 主题切换过渡引擎：编排数据与校验（需求 8.2、8.3、8.4、8.13）。
 *
 * 每种过渡以一组定时阶段描述（“编排即数据”）。运行前由 `validatePhases()` 校验：
 * - 阶段按声明顺序排列（起始时间单调不减）；
 * - 要求先后顺序的阶段（`concurrent` 未设置）彼此不重叠，后一个必须在前一个结束后开始；
 * - 总时长（最晚结束时间）落在该过渡的预算内。
 *
 * 校验失败视为执行错误（8.13 → 8.11），由运行时回退为瞬时切换。
 *
 * 模块前半部分是纯数据与纯函数；后半部分 `runThemeTransition` 是运行时框架
 * （特性检测、降级淡入淡出、Reduced_Motion、FX 层与清理），具体动画由按类型注册的
 * animator 提供（circle 见任务 8.3，summon/dawn 见任务 8.4）。
 */

export type TransitionKind = 'circle' | 'summon' | 'dawn';

/** 阶段作用对象：旧快照、新快照或 FX 层。 */
export type TransitionTarget = 'old' | 'new' | 'fx';

export interface TransitionPhase {
  name: string;
  /** 相对过渡开始的毫秒数。 */
  start: number;
  end: number;
  target: TransitionTarget;
  /**
   * 为 true 时可与其他阶段并行（例如蝙蝠散开与吞没同时进行）。
   * 默认 false：该阶段属于先后顺序链，必须在前一个顺序阶段结束后才开始。
   */
  concurrent?: boolean;
}

/** 总时长预算（毫秒，两端包含）。 */
export interface TransitionBudget {
  minMs: number;
  maxMs: number;
}

export interface TransitionSpec {
  kind: TransitionKind;
  /** 编排总时长（毫秒），等于各阶段最晚的结束时间。 */
  durationMs: number;
  budget: TransitionBudget;
  phases: readonly TransitionPhase[];
}

export type PhaseValidation = { ok: true; durationMs: number } | { ok: false; reason: string };

/** 编排不合法时抛出，运行时按执行错误处理（需求 8.11、8.13）。 */
export class TransitionPhaseError extends Error {
  constructor(kind: TransitionKind | string, reason: string) {
    super(`Invalid ${kind} transition phases: ${reason}`);
    this.name = 'TransitionPhaseError';
  }
}

/** 校验阶段列表；不抛错，返回结果与原因。 */
export function validatePhases(phases: readonly TransitionPhase[], budget: TransitionBudget): PhaseValidation {
  if (phases.length === 0) {
    return { ok: false, reason: 'no phases' };
  }
  if (!(budget.minMs >= 0) || !(budget.maxMs >= budget.minMs)) {
    return { ok: false, reason: 'invalid budget' };
  }

  let previousStart = -Infinity;
  let sequentialEnd = -Infinity;
  let previousSequential: string | null = null;
  let total = 0;

  for (const phase of phases) {
    const { name, start, end } = phase;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
      return { ok: false, reason: `phase "${name}" has an invalid time range` };
    }
    if (start < previousStart) {
      return { ok: false, reason: `phase "${name}" is out of declared order` };
    }
    if (!phase.concurrent) {
      if (start < sequentialEnd) {
        return { ok: false, reason: `phase "${name}" overlaps "${previousSequential}"` };
      }
      sequentialEnd = end;
      previousSequential = name;
    }
    previousStart = start;
    total = Math.max(total, end);
  }

  if (total < budget.minMs || total > budget.maxMs) {
    return { ok: false, reason: `total ${total} ms is outside ${budget.minMs}–${budget.maxMs} ms` };
  }
  return { ok: true, durationMs: total };
}

/** 校验一个过渡规格，包括声明的 `durationMs` 与实际阶段总时长一致。 */
export function validateTransitionSpec(spec: TransitionSpec): PhaseValidation {
  const result = validatePhases(spec.phases, spec.budget);
  if (result.ok && result.durationMs !== spec.durationMs) {
    return { ok: false, reason: `declared ${spec.durationMs} ms but phases total ${result.durationMs} ms` };
  }
  return result;
}

/** 校验失败时抛出 `TransitionPhaseError`，供运行时在播放前调用。 */
export function assertValidTransitionSpec(spec: TransitionSpec): void {
  const result = validateTransitionSpec(spec);
  if (!result.ok) {
    throw new TransitionPhaseError(spec.kind, result.reason);
  }
}

/** 浅色 ↔ 深色：从点击位置展开的圆形揭示，带发光边缘（需求 8.2，600–700 ms）。 */
export const CIRCLE_TRANSITION: TransitionSpec = {
  kind: 'circle',
  durationMs: 680,
  budget: { minMs: 600, maxMs: 700 },
  phases: [
    { name: 'reveal', start: 0, end: 680, target: 'new' },
    { name: 'ring', start: 0, end: 680, target: 'fx', concurrent: true },
    { name: 'recede', start: 0, end: 680, target: 'old', concurrent: true },
  ],
};

/** 进入 Kiroween：闪烁熄灯 → 幽灵飞向中心 → 幽灵遮罩吞没，蝙蝠散开（需求 8.3，约 1.4 s）。 */
export const SUMMON_TRANSITION: TransitionSpec = {
  kind: 'summon',
  durationMs: 1400,
  budget: { minMs: 1300, maxMs: 1500 },
  phases: [
    { name: 'flicker', start: 0, end: 120, target: 'old' },
    { name: 'flight', start: 120, end: 700, target: 'fx' },
    { name: 'engulf', start: 700, end: 1400, target: 'new' },
    { name: 'bats', start: 700, end: 1300, target: 'fx', concurrent: true },
  ],
};

/**
 * 离开 Kiroween：幽灵缩小消失 → 自上而下破晓擦除（需求 8.4、8.13，≤ 1.0 s）。
 * 两个阶段都是顺序阶段，vanish 必须在 wipe 开始前结束；日光线属于 wipe 阶段的 FX 效果。
 */
export const DAWN_TRANSITION: TransitionSpec = {
  kind: 'dawn',
  durationMs: 950,
  budget: { minMs: 0, maxMs: 1000 },
  phases: [
    { name: 'vanish', start: 0, end: 300, target: 'fx' },
    { name: 'wipe', start: 300, end: 950, target: 'new' },
  ],
};

export const TRANSITION_SPECS: Readonly<Record<TransitionKind, TransitionSpec>> = {
  circle: CIRCLE_TRANSITION,
  summon: SUMMON_TRANSITION,
  dawn: DAWN_TRANSITION,
};

// ---------------------------------------------------------------------------
// 运行时框架（需求 8.6、8.7、8.8、8.10、8.11、8.14、13.6）
// ---------------------------------------------------------------------------

/** 降级淡入淡出时长（需求 8.6：220–420 ms）。与 `styles/themeTransition.css` 保持一致。 */
export const FALLBACK_TRANSITION_MS = 320;
/** 降级时加在根元素上的类名。 */
export const XFADE_CLASS = 'theme-xfade';
/** 常驻 FX 层容器的 id。 */
export const FX_LAYER_ID = 'theme-fx-layer';

/** 一次过渡实际采用的方式。 */
export type TransitionMode = 'animated' | 'fallback' | 'instant';

export interface TransitionOrigin {
  x: number;
  y: number;
}

/** 交给按类型注册的 animator 的上下文。 */
export interface TransitionAnimatorContext {
  kind: TransitionKind;
  spec: TransitionSpec;
  /** 过渡原点（视口坐标）；未提供时为视口中心。 */
  origin: TransitionOrigin;
  root: HTMLElement;
  /** 本次运行专属的 FX 节点（常驻 FX 层的子节点），运行结束后被移除。 */
  fx: HTMLElement;
  transition: ViewTransition;
  /** 过渡被跳过（打断）或出错时中止。 */
  signal: AbortSignal;
  /** 登记 Web Animation，清理或打断时统一取消。 */
  track(animation: Animation): Animation;
}

/**
 * 某一类过渡的动画实现，在 View Transition 的 `ready` 之后调用。
 * 返回的 Promise 结束表示动画播放完毕；抛错或 reject 视为执行错误（需求 8.11）。
 */
export type TransitionAnimator = (ctx: TransitionAnimatorContext) => void | Promise<void>;

const animators = new Map<TransitionKind, TransitionAnimator>();

/** 注册某一类过渡的动画实现，返回注销函数。未注册的类型走降级淡入淡出。 */
export function registerTransitionAnimator(kind: TransitionKind, animator: TransitionAnimator): () => void {
  animators.set(kind, animator);
  return () => {
    if (animators.get(kind) === animator) animators.delete(kind);
  };
}

export interface RunThemeTransitionOptions {
  /** 过渡类型；`null` 表示主题 key 未变化，直接瞬时提交。 */
  kind: TransitionKind | null;
  origin?: TransitionOrigin;
  /**
   * 提交新主题：应同步调用 `applyThemeToRoot` 并用 `flushSync` 更新 React 状态，
   * 以便 View Transition 在回调返回后捕获最终 DOM。保证恰好被调用一次。
   */
  commit: () => void;
  /** 测试注入点，默认 `document.documentElement`。 */
  root?: HTMLElement;
}

export interface ThemeTransitionHandle {
  /** 结束（含清理）后 resolve，从不 reject。 */
  readonly finished: Promise<TransitionMode>;
  /** 立即结束当前过渡：确保已提交，取消动画并清理（需求 8.5）。 */
  skip(): void;
}

function prefersReducedMotion(win: (Window & typeof globalThis) | null): boolean {
  try {
    return Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  } catch {
    return false;
  }
}

function cssSupports(win: (Window & typeof globalThis) | null, property: string, value: string): boolean {
  try {
    return Boolean(win?.CSS?.supports?.(property, value));
  } catch {
    return false;
  }
}

/** summon / dawn 依赖 mask；标准或 `-webkit-` 前缀任一可用即可。 */
export function supportsMaskImage(win: (Window & typeof globalThis) | null = typeof window === 'undefined' ? null : window): boolean {
  return cssSupports(win, 'mask-image', 'url(x)') || cssSupports(win, '-webkit-mask-image', 'url(x)');
}

function supportsViewTransitions(doc: Document): boolean {
  return typeof (doc as Partial<Pick<Document, 'startViewTransition'>>).startViewTransition === 'function';
}

/** 取得（必要时创建）常驻 FX 层容器。 */
export function ensureFxLayer(doc: Document = document): HTMLElement {
  const existing = doc.getElementById(FX_LAYER_ID);
  if (existing) return existing;
  const layer = doc.createElement('div');
  layer.id = FX_LAYER_ID;
  layer.className = 'theme-fx-layer';
  layer.setAttribute('aria-hidden', 'true');
  (doc.body ?? doc.documentElement).appendChild(layer);
  return layer;
}

function viewportCenter(win: (Window & typeof globalThis) | null): TransitionOrigin {
  return { x: (win?.innerWidth ?? 0) / 2, y: (win?.innerHeight ?? 0) / 2 };
}

function logTransitionError(error: unknown): void {
  console.warn('[theme] transition failed, applied theme instantly', error);
}

/**
 * 运行一次主题切换过渡。
 *
 * - `kind === null` 或 Reduced_Motion：瞬时提交，不创建任何 FX 节点（8.7）。
 * - 不支持 View Transitions、summon/dawn 缺少 mask 支持或该类型尚无 animator：
 *   根元素加 `theme-xfade` 做 320 ms 颜色淡入淡出（8.6、8.14）。
 * - 否则走 View Transition，由已注册的 animator 驱动（8.1）。
 * - 编排校验失败（`TransitionPhaseError`）或任何步骤出错：回退为瞬时提交（8.11、13.6）。
 * - `finally` 中移除本次 FX 节点、`data-theme-transition` 与 `theme-xfade`（8.10）。
 *
 * 函数同步返回句柄，从不等待 RPC（8.8）。
 */
export function runThemeTransition(options: RunThemeTransitionOptions): ThemeTransitionHandle {
  const root = options.root ?? document.documentElement;
  const doc = root.ownerDocument;
  const win = doc.defaultView as (Window & typeof globalThis) | null;

  let committed = false;
  const commitOnce = () => {
    if (committed) return;
    committed = true;
    options.commit();
  };
  const commitSafely = () => {
    try {
      commitOnce();
    } catch (error) {
      logTransitionError(error);
    }
  };

  const instant = (): ThemeTransitionHandle => {
    commitSafely();
    return { finished: Promise.resolve('instant'), skip: () => undefined };
  };

  const kind = options.kind;
  if (kind === null || prefersReducedMotion(win)) {
    return instant();
  }

  let spec: TransitionSpec;
  try {
    spec = TRANSITION_SPECS[kind];
    if (!spec) throw new TransitionPhaseError(kind, 'unknown transition kind');
    assertValidTransitionSpec(spec);
  } catch (error) {
    logTransitionError(error);
    return instant();
  }

  const animator = animators.get(kind);
  const needsMask = kind !== 'circle';
  const canAnimate = supportsViewTransitions(doc) && animator !== undefined && (!needsMask || supportsMaskImage(win));

  if (!canAnimate) {
    return runFallback(root, win, commitOnce, commitSafely);
  }
  return runViewTransition({
    root,
    doc,
    kind,
    spec,
    animator,
    origin: options.origin ?? viewportCenter(win),
    commitOnce,
    commitSafely,
  });
}

const xfadeOwners = new WeakMap<HTMLElement, object>();

function runFallback(
  root: HTMLElement,
  win: (Window & typeof globalThis) | null,
  commitOnce: () => void,
  commitSafely: () => void
): ThemeTransitionHandle {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let release: (() => void) | undefined;
  // 被打断的降级过渡在微任务中才进入 finally；此时紧接着的新降级过渡可能已经加上类名，
  // 只有最后一次运行才负责移除，避免提前去掉新过渡的淡入淡出。
  const token = {};
  xfadeOwners.set(root, token);

  const finished = (async (): Promise<TransitionMode> => {
    try {
      root.classList.add(XFADE_CLASS);
      commitOnce();
      await new Promise<void>((resolve) => {
        release = resolve;
        timer = (win?.setTimeout ?? setTimeout)(resolve, FALLBACK_TRANSITION_MS);
      });
      return 'fallback';
    } catch (error) {
      logTransitionError(error);
      commitSafely();
      return 'instant';
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (xfadeOwners.get(root) === token) {
        xfadeOwners.delete(root);
        root.classList.remove(XFADE_CLASS);
      }
    }
  })();

  return {
    finished,
    skip: () => release?.(),
  };
}

interface ViewTransitionRun {
  root: HTMLElement;
  doc: Document;
  kind: TransitionKind;
  spec: TransitionSpec;
  animator: TransitionAnimator;
  origin: TransitionOrigin;
  commitOnce: () => void;
  commitSafely: () => void;
}

const transitionOwners = new WeakMap<HTMLElement, object>();

function runViewTransition(run: ViewTransitionRun): ThemeTransitionHandle {
  const { root, doc, kind, spec, animator, origin, commitOnce, commitSafely } = run;
  const controller = new AbortController();
  const tracked = new Set<Animation>();
  let transition: ViewTransition | undefined;
  let fx: HTMLElement | undefined;

  const cancelAnimations = () => {
    for (const animation of tracked) {
      try {
        animation.cancel();
      } catch {
        // 动画可能已结束或所属元素已移除，忽略即可。
      }
    }
    tracked.clear();
  };

  // 与降级路径相同：被打断的运行稍后才清理，只有最后一次运行负责移除根元素标记。
  const token = {};
  transitionOwners.set(root, token);

  const finished = (async (): Promise<TransitionMode> => {
    try {
      root.dataset.themeTransition = kind;
      const fxNode = doc.createElement('div');
      fxNode.className = `theme-fx theme-fx-${kind}`;
      ensureFxLayer(doc).appendChild(fxNode);
      fx = fxNode;

      const vt = doc.startViewTransition(() => {
        commitOnce();
      });
      transition = vt;
      // 回调抛错时 updateCallbackDone 会 reject；这里先等它，确保已提交。
      await vt.updateCallbackDone;
      if (controller.signal.aborted) {
        await vt.finished.catch(() => undefined);
        return 'instant';
      }
      await vt.ready;
      const aborted = new Promise<void>((resolve) => {
        controller.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      // 打断时不等待 animator 自行结束（需求 8.5、9.18）。
      const animation = Promise.resolve().then(() => animator({
        kind,
        spec,
        origin,
        root,
        fx: fxNode,
        transition: vt,
        signal: controller.signal,
        track: (entry) => {
          tracked.add(entry);
          return entry;
        },
      }));
      await Promise.race([animation, aborted]);
      await vt.finished;
      return controller.signal.aborted ? 'instant' : 'animated';
    } catch (error) {
      if (!controller.signal.aborted) logTransitionError(error);
      controller.abort();
      try {
        transition?.skipTransition();
      } catch {
        // 已结束的过渡无法再跳过，忽略。
      }
      commitSafely();
      return 'instant';
    } finally {
      cancelAnimations();
      fx?.remove();
      if (transitionOwners.get(root) === token) {
        transitionOwners.delete(root);
        delete root.dataset.themeTransition;
      }
    }
  })();

  return {
    finished,
    skip: () => {
      if (controller.signal.aborted) return;
      controller.abort();
      cancelAnimations();
      // 同步移除 FX 节点：紧接着开始的新过渡会创建同名 view-transition-name 的节点，
      // 名称重复会使新过渡失败。
      fx?.remove();
      try {
        transition?.skipTransition();
      } catch {
        // 忽略：过渡已结束。
      }
      // skipTransition 仍会执行 update 回调；未开始时也确保已提交。
      if (!transition) commitSafely();
    },
  };
}
