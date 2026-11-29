import { cloneElement, isValidElement, useCallback, useEffect, useRef, useState } from 'react';
import type { AnimationEvent, ReactElement } from 'react';
import { motionDuration } from '../lib/motion';
import type { DurationToken } from '../lib/motion';

/** 退出动画结束事件丢失时的额外等待（需求 9.6）。 */
export const PRESENCE_FALLBACK_SLACK_MS = 50;

/**
 * Presence 注入到子元素的属性。把子元素换成组件时，组件需把这两个属性透传到其根 DOM 元素
 * （即播放共享进入/退出动画的那个元素）。
 */
export interface PresenceInjectedProps {
  'data-state'?: 'open' | 'closed';
  onAnimationEnd?: (event: AnimationEvent<Element>) => void;
}

export interface PresenceProps {
  /** 是否应当显示。变为 false 后先播放退出动画，再卸载子元素。 */
  present: boolean;
  /**
   * 单个 DOM 元素（或把 `data-state` 与 `onAnimationEnd` 透传到 DOM 的组件）。
   * 共享模式类名见 `styles/motion.css`：`motion-modal-backdrop`、`motion-popover`、`motion-dock`。
   * 为空时什么也不渲染（通常配合 `useRetainedValue` 保证退出期间仍有内容）。
   */
  children: ReactElement<PresenceInjectedProps> | null | false;
  /** 退出时长令牌，用于兜底超时，默认 `exit`。 */
  exitDuration?: DurationToken;
  /** 退出动画完成、子元素卸载后调用。 */
  onExitComplete?: () => void;
}

/**
 * 返回 `value`；`value` 变为 null/undefined 时返回最后一次非空的值。
 *
 * 由数据驱动显隐的弹层（例如 `trashPreview && <Modal preview={trashPreview} />`）在关闭时
 * 数据已被清空，用它保留最后的内容，使退出动画期间弹层仍显示原内容。
 */
export function useRetainedValue<T>(value: T | null | undefined): T | null {
  const [retained, setRetained] = useState<T | null>(value ?? null);
  // 渲染期调整：新值立即生效，不多渲染一帧旧内容。
  if (value != null && value !== retained) setRetained(value);
  return value ?? retained;
}

/**
 * 统一的进入/退出包装（需求 9.5、9.6、9.17、9.18）。
 *
 * - 子元素保持挂载并带 `data-state="open" | "closed"`，CSS 按状态播放进入或退出动画；
 * - 关闭后在子元素自身的 `animationend` 时卸载（后代元素冒泡上来的事件不算），
 *   另设“退出令牌 + 50 ms”的兜底超时，Reduced_Motion 下令牌自动收短；
 * - 动画进行中再次打开，立即翻回 `open` 并取消卸载，不等待当前动画。
 */
export function Presence({ present, children, exitDuration = 'exit', onExitComplete }: PresenceProps) {
  const [mounted, setMounted] = useState(present);
  // 渲染期调整：重新打开时立即挂载，避免多一帧空白。
  if (present && !mounted) setMounted(true);

  const presentRef = useRef(present);
  presentRef.current = present;
  const onExitCompleteRef = useRef(onExitComplete);
  onExitCompleteRef.current = onExitComplete;

  const mountedRef = useRef(mounted);
  mountedRef.current = mounted || present;

  const finishExit = useCallback(() => {
    if (presentRef.current || !mountedRef.current) return;
    mountedRef.current = false;
    setMounted(false);
    onExitCompleteRef.current?.();
  }, []);

  const closing = mounted && !present;
  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(finishExit, motionDuration(exitDuration) + PRESENCE_FALLBACK_SLACK_MS);
    return () => clearTimeout(timer);
  }, [closing, exitDuration, finishExit]);

  if (!mounted || !isValidElement(children)) return null;

  const childOnAnimationEnd = children.props.onAnimationEnd;
  return cloneElement(children, {
    'data-state': present ? 'open' : 'closed',
    onAnimationEnd: (event: AnimationEvent<Element>) => {
      childOnAnimationEnd?.(event);
      if (event.target === event.currentTarget && !presentRef.current) finishExit();
    }
  });
}
