import { Check } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type {
  CSSProperties,
  FocusEvent as ReactFocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import { useI18n } from '../i18n';
import { prefersReducedMotion } from '../lib/motion';
import {
  THEME_OPTIONS,
  themeOptionLabel,
  type ColorScheme,
  type ThemeChoice,
  type ThemeKey,
  type ThemeOption,
  type ThemePreview,
} from '../lib/themes';
import { BAT_PATH, BAT_VIEWBOX } from './decorations/bat';
import { GHOST_PATH, GHOST_VIEWBOX } from './decorations/ghost';
import { Presence } from './Presence';

/**
 * 主题面板（需求 1.10、3.1–3.5、4.3、10.1）。
 *
 * 纯展示组件：选项来自注册表派生的 `THEME_OPTIONS`（可注入，便于用任意注册表渲染），
 * 选中项由调用方按 `choiceOf(state)` 传入。Kiroween 生效时传入 `'kiroween'`，
 * 三张外观卡片因此都不选中。选择后由调用方关闭面板。
 */
export interface ThemePanelProps {
  /** 面板根元素的 id，供锚点按钮的 `aria-controls` 引用。 */
  id?: string;
  open: boolean;
  /** 当前选中的选项，取 `choiceOf(state)`。 */
  selectedChoice: ThemeChoice;
  /** 当前实际生效的明暗方案，在「跟随系统」时用于顶栏胶囊提示。 */
  effectiveScheme?: ColorScheme;
  /** 面板锚定的工具栏按钮：面板贴在其下方右对齐，点击它不算作“点击面板外部”。 */
  anchor?: HTMLElement | null;
  /** 默认为 `THEME_OPTIONS`。 */
  options?: readonly ThemeOption[];
  /** `originRect` 为被点击卡片的矩形，用作主题过渡的原点。 */
  onSelect: (choice: ThemeChoice, originRect: DOMRect) => void;
  onClose: () => void;
}

/** 锚点与面板之间的间距（px）。 */
const ANCHOR_GAP = 8;
/** 卡片悬停时最大 3D 倾角（deg）。 */
const MAX_TILT_X = 5.5;
const MAX_TILT_Y = 6.5;

type PreviewStyle = CSSProperties & Record<`--pv-${string}`, string>;

/** 预览配色只经由内联自定义属性传入，色值本身留在 `lib/themes.ts`。 */
function previewStyle(preview: ThemePreview): PreviewStyle {
  return {
    '--pv-canvas': preview.canvas,
    '--pv-sidebar': preview.sidebar,
    '--pv-card': preview.card,
    '--pv-accent': preview.accent,
    '--pv-accent-alt': preview.accentAlt,
  };
}

/**
 * 迷你装饰动画（需求 10.3、10.4）：只在卡片悬停或键盘聚焦时播放，由 themePanel.css 驱动。
 * 浅色为光泽扫过加柔和折光点，深色为极光光斑漂移加微星闪烁，Kiroween 为幽灵漂浮加蝙蝠振翅掠过。
 * 整层 `aria-hidden` 且不接收指针事件，点击始终直接落在卡片按钮上，选择立即生效。
 */
function MiniDecoration({ themeKey }: { themeKey: ThemeKey }) {
  return (
    <span className={`theme-mini-fx theme-mini-fx-${themeKey}`} data-mini-fx={themeKey} aria-hidden="true">
      {themeKey === 'light' && (
        <>
          <span className="theme-mini-gloss" />
          <span className="theme-mini-prism prism-a" />
          <span className="theme-mini-prism prism-b" />
        </>
      )}
      {themeKey === 'dark' && (
        <>
          <span className="theme-mini-blob blob-a" />
          <span className="theme-mini-blob blob-b" />
          <span className="theme-mini-star star-a" />
          <span className="theme-mini-star star-b" />
          <span className="theme-mini-star star-c" />
        </>
      )}
      {themeKey === 'kiroween' && (
        <>
          <span className="theme-mini-spook-glow" />
          <svg
            className="theme-mini-ghost"
            viewBox={`0 0 ${GHOST_VIEWBOX.width} ${GHOST_VIEWBOX.height}`}
            focusable="false"
          >
            <path d={GHOST_PATH} fill="currentColor" fillRule="evenodd" />
          </svg>
          <svg className="theme-mini-bat" viewBox={`0 0 ${BAT_VIEWBOX.width} ${BAT_VIEWBOX.height}`} focusable="false">
            <path d={BAT_PATH} fill="currentColor" />
          </svg>
        </>
      )}
    </span>
  );
}

function MiniWindow({
  preview,
  themeKey,
  className,
}: {
  preview: ThemePreview;
  themeKey?: ThemeKey;
  className?: string;
}) {
  return (
    <span className={className ? `theme-mini ${className}` : 'theme-mini'} style={previewStyle(preview)}>
      {themeKey && <MiniDecoration themeKey={themeKey} />}
      <span className="theme-mini-sidebar">
        <span className="theme-mini-logo" />
        <span className="theme-mini-nav is-active" />
        <span className="theme-mini-nav" />
        <span className="theme-mini-nav short" />
      </span>
      <span className="theme-mini-main">
        <span className="theme-mini-card card-top">
          <span className="theme-mini-card-head">
            <span className="theme-mini-dot" />
            <span className="theme-mini-line" />
          </span>
          <span className="theme-mini-progress">
            <span className="theme-mini-progress-fill" />
          </span>
        </span>
        <span className="theme-mini-card card-bottom">
          <span className="theme-mini-line wide" />
          <span className="theme-mini-line" />
        </span>
      </span>
    </span>
  );
}

function OptionPreview({ option }: { option: ThemeOption }) {
  const [first, second] = option.previews;
  const [firstKey, secondKey] = option.previewKeys ?? [];
  if (!first) return <span className="theme-preview" aria-hidden="true" />;
  return (
    <span className={second ? 'theme-preview is-split' : 'theme-preview'} aria-hidden="true">
      <MiniWindow preview={first} themeKey={firstKey} />
      {/* 跟随系统：右下半区为第二套（深色）预览，沿对角线拼接（需求 3.4）。 */}
      {second && <MiniWindow preview={second} themeKey={secondKey} className="theme-mini-split" />}
      {second && <span className="theme-split-glint" />}
    </span>
  );
}

function useAnchorPosition(open: boolean, anchor: HTMLElement | null | undefined): CSSProperties | undefined {
  const [position, setPosition] = useState<CSSProperties>();

  useLayoutEffect(() => {
    if (!anchor) {
      setPosition(undefined);
      return;
    }
    // 关闭后保留最后的位置：退出动画期间面板留在原处。
    if (!open) return;
    const update = () => {
      const rect = anchor.getBoundingClientRect();
      setPosition({
        top: rect.bottom + ANCHOR_GAP,
        right: Math.max(ANCHOR_GAP, window.innerWidth - rect.right),
      });
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [open, anchor]);

  return position;
}

/** 选中项所在下标；没有选中项时为第一张卡片。 */
function initialIndex(options: readonly ThemeOption[], selectedChoice: ThemeChoice): number {
  return Math.max(0, options.findIndex((option) => option.choice === selectedChoice));
}

/**
 * 方向键在注册表顺序上线性移动并首尾循环：ArrowRight / ArrowDown 前进，ArrowLeft / ArrowUp 后退，
 * Home / End 跳到首尾。面板在视觉上是 2×2 网格，但按 radiogroup 模式把它当作一维列表处理，
 * 这样任意数量的注册项都无需计算行列，且 ArrowDown 与 ArrowRight 行为一致、可预期。
 */
function nextIndex(key: string, current: number, count: number): number | null {
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return (current + 1) % count;
    case 'ArrowLeft':
    case 'ArrowUp':
      return (current - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

export function ThemePanel({
  id,
  open,
  selectedChoice,
  effectiveScheme,
  anchor,
  options = THEME_OPTIONS,
  onSelect,
  onClose,
}: ThemePanelProps) {
  const { locale, t } = useI18n();
  const panelRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const position = useAnchorPosition(open, anchor);
  const idPrefix = useId();

  // roving tabindex：只有 focusIndex 对应的卡片可 Tab 聚焦（需求 3.7）。
  const [focusIndex, setFocusIndex] = useState(() => initialIndex(options, selectedChoice));
  const activeIndex = Math.min(focusIndex, Math.max(0, options.length - 1));

  // 键盘确认后，浏览器可能还会为同一次按键合成一个 click（Space 在 keyup 时激活）。
  // 记下这次按键，忽略随后 `detail === 0` 的键盘合成 click，保证只选择一次。
  const keyboardSelectedRef = useRef(false);

  // 焦点是否在面板内。焦点元素随面板一起被移除时浏览器不一定发出 blur，
  // 因此只在焦点明确移到面板外的元素时才清除。
  const focusInsideRef = useRef(false);
  const anchorRef = useRef(anchor);
  anchorRef.current = anchor;

  // 打开时把焦点移到选中卡片（没有选中项时为第一张）。
  useLayoutEffect(() => {
    if (!open) return;
    const index = initialIndex(options, selectedChoice);
    setFocusIndex(index);
    cardRefs.current[index]?.focus();
    // 只在打开时执行一次；之后的选中变化不抢焦点。
  }, [open]);

  // 关闭（含选择后由调用方关闭、卸载）时，若焦点仍在面板内，则还给工具栏按钮。
  // 焦点已移到面板外的其他元素时不抢夺。
  // 用 passive effect 而非 layout effect：关闭后面板仍挂载以播放退出动画，React 在提交的
  // mutation 阶段之后会把焦点恢复到提交前的元素（仍在文档中的卡片），layout effect 清理中
  // 移走的焦点会被它拉回；passive effect 在这之后执行，离散事件中也会同步刷新。
  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    return () => {
      const wasInside = focusInsideRef.current;
      focusInsideRef.current = false;
      keyboardSelectedRef.current = false;
      const active = document.activeElement;
      const focusLost = !active || active === document.body || (panel?.contains(active) ?? false);
      if ((wasInside || (panel?.contains(active) ?? false)) && focusLost) {
        anchorRef.current?.focus();
      }
    };
  }, [open]);

  const select = (choice: ThemeChoice, card: HTMLElement) => {
    onSelect(choice, card.getBoundingClientRect());
  };

  const handleGroupKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = nextIndex(event.key, activeIndex, options.length);
    if (target === null || options.length === 0) return;
    event.preventDefault();
    setFocusIndex(target);
    cardRefs.current[target]?.focus();
  };

  const handleCardPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (prefersReducedMotion()) return;
    const card = event.currentTarget;
    const rect = card.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const ratioX = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1);
    const ratioY = Math.min(Math.max((event.clientY - rect.top) / rect.height, 0), 1);
    const rx = (0.5 - ratioY) * 2 * MAX_TILT_X;
    const ry = (ratioX - 0.5) * 2 * MAX_TILT_Y;
    card.style.setProperty('--tilt-rx', `${rx.toFixed(2)}deg`);
    card.style.setProperty('--tilt-ry', `${ry.toFixed(2)}deg`);
    card.style.setProperty('--glare-x', `${(ratioX * 100).toFixed(1)}%`);
    card.style.setProperty('--glare-y', `${(ratioY * 100).toFixed(1)}%`);
  };

  const handleCardPointerLeave = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const card = event.currentTarget;
    card.style.removeProperty('--tilt-rx');
    card.style.removeProperty('--tilt-ry');
  };

  const handleCardKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, choice: ThemeChoice) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    // 阻止按钮的默认激活，并在 keydown 时立即选择，不等待任何预览动画（需求 10.4）。
    event.preventDefault();
    if (event.repeat) return;
    keyboardSelectedRef.current = true;
    select(choice, event.currentTarget);
  };

  const handleCardKeyUp = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== ' ') return;
    // Chromium / WebKit 在 Space 的 keyup 上激活按钮；阻止它，避免第二次选择。
    event.preventDefault();
    // 若浏览器仍合成了 click，它会在本轮任务内派发；之后清除标记，让后续真实点击照常生效。
    window.setTimeout(() => {
      keyboardSelectedRef.current = false;
    }, 0);
  };

  const handleCardClick = (event: ReactMouseEvent<HTMLButtonElement>, choice: ThemeChoice) => {
    if (keyboardSelectedRef.current && event.detail === 0) {
      keyboardSelectedRef.current = false;
      return;
    }
    keyboardSelectedRef.current = false;
    select(choice, event.currentTarget);
  };

  const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    // 不让 Esc 继续冒泡到窗口级处理（例如关闭其他弹出层）。
    event.stopPropagation();
    onClose();
    anchorRef.current?.focus();
  };

  const handlePanelFocus = () => {
    focusInsideRef.current = true;
  };

  const handlePanelBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (next && !event.currentTarget.contains(next)) focusInsideRef.current = false;
  };

  // 点击面板与锚点以外的区域时关闭。
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || anchor?.contains(target)) return;
      onClose();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [open, anchor, onClose]);

  const headerBadge =
    selectedChoice === 'system' && effectiveScheme
      ? effectiveScheme === 'dark'
        ? t('theme.panel.badgeSystemDark')
        : t('theme.panel.badgeSystemLight')
      : selectedChoice === 'kiroween'
        ? t('theme.panel.badgeKiroween')
        : null;

  return (
    // 共享弹出层模式：关闭时先播放退出动画再卸载（需求 9.6、10.2）。
    // 非模态弹出层：不困住焦点，Tab 会自然离开 radiogroup。
    <Presence present={open}>
    <div
      ref={panelRef}
      id={id}
      className="theme-panel motion-popover"
      role="dialog"
      aria-modal={false}
      aria-label={t('theme.panel.ariaLabel')}
      style={position}
      data-testid="theme-panel"
      onKeyDown={handlePanelKeyDown}
      onFocus={handlePanelFocus}
      onBlur={handlePanelBlur}
    >
      <div className="theme-panel-header">
        <div className="theme-panel-title">{t('theme.panel.title')}</div>
        {headerBadge && (
          <span className={`theme-panel-badge${selectedChoice === 'kiroween' ? ' is-kiroween' : ''}`}>
            {headerBadge}
          </span>
        )}
      </div>
      <div
        className="theme-panel-grid"
        role="radiogroup"
        aria-label={t('theme.panel.title')}
        onKeyDown={handleGroupKeyDown}
      >
        {options.map((option, index) => {
          const checked = option.choice === selectedChoice;
          const labelId = `${idPrefix}-${option.choice}-label`;
          const displayLabel =
            options === THEME_OPTIONS ? themeOptionLabel(option.choice, options, locale) : option.label;
          return (
            <button
              key={option.choice}
              ref={(node) => {
                cardRefs.current[index] = node;
              }}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-labelledby={labelId}
              tabIndex={index === activeIndex ? 0 : -1}
              className={checked ? 'theme-card is-selected' : 'theme-card'}
              style={{ '--card-index': index } as CSSProperties}
              data-choice={option.choice}
              data-testid={`theme-option-${option.choice}`}
              onPointerMove={handleCardPointerMove}
              onPointerLeave={handleCardPointerLeave}
              onFocus={() => setFocusIndex(index)}
              onKeyDown={(event) => handleCardKeyDown(event, option.choice)}
              onKeyUp={handleCardKeyUp}
              onClick={(event) => handleCardClick(event, option.choice)}
            >
              <span className="theme-card-frame">
                <OptionPreview option={option} />
                <span className="theme-card-glare" aria-hidden="true" />
                {checked && (
                  <span className="theme-card-check" aria-hidden="true">
                    <Check size={11} strokeWidth={3} className="theme-card-check-icon" />
                  </span>
                )}
              </span>
              <span id={labelId} className="theme-card-label">
                {displayLabel}
              </span>
            </button>
          );
        })}
      </div>
    </div>
    </Presence>
  );
}
