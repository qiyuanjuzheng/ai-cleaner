import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { formatBytes } from '../lib/format';
import { DURATION, motionDuration } from '../lib/motion';

/** 整数计数的格式化（已选数量等）。 */
export const formatCount = (value: number): string => String(Math.round(value));

/**
 * 按变化幅度计算补间时长，上限为 `--dur-count`（600 ms，需求 9.9）。
 * 变化越大时长越长：每增加一个数量级约 80 ms，最短 200 ms。
 */
export function countUpDuration(from: number, to: number, maxMs: number = DURATION.count): number {
  if (maxMs <= 0) return 0;
  const delta = Math.abs(to - from);
  if (delta === 0) return 0;
  return Math.min(maxMs, 200 + 80 * Math.log10(1 + delta));
}

/** ease-out cubic。 */
export const easeOutCubic = (t: number): number => 1 - Math.pow(1 - t, 3);

interface CountUpProps {
  value: number;
  /** 每帧调用的格式化函数，默认 `formatBytes`。 */
  format?: (value: number) => string;
  className?: string;
  style?: CSSProperties;
  'data-testid'?: string;
}

/**
 * 数值滚动动画（需求 9.9、9.15）。
 *
 * - 首次挂载直接显示目标值；之后数值变化时用 rAF 从当前显示值补间到新值。
 * - 补间中途数值再次变化，从当前显示值开始新的补间。
 * - Reduced_Motion 或环境不支持 rAF 时直接跳到目标值。
 * - `aria-label` 始终为最终值，辅助技术不会读到中间值。
 */
export function CountUp({ value, format = formatBytes, className, style, 'data-testid': testId }: CountUpProps) {
  const [displayed, setDisplayed] = useState(value);
  const displayedRef = useRef(value);
  const frameRef = useRef<number | null>(null);

  useEffect(() => {
    const cancel = () => {
      if (frameRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameRef.current);
      }
      frameRef.current = null;
    };
    cancel();

    const from = displayedRef.current;
    const jump = () => {
      displayedRef.current = value;
      setDisplayed(value);
    };
    if (from === value) {
      jump();
      return cancel;
    }

    const duration = countUpDuration(from, value, motionDuration('count'));
    if (duration <= 0 || typeof requestAnimationFrame !== 'function') {
      jump();
      return cancel;
    }

    let start: number | null = null;
    const step = (now: number) => {
      if (start === null) start = now;
      const t = Math.min(1, (now - start) / duration);
      const next = t >= 1 ? value : from + (value - from) * easeOutCubic(t);
      displayedRef.current = next;
      setDisplayed(next);
      frameRef.current = t >= 1 ? null : requestAnimationFrame(step);
    };
    frameRef.current = requestAnimationFrame(step);
    return cancel;
  }, [value]);

  return (
    <span
      className={className}
      style={{ fontVariantNumeric: 'tabular-nums', ...style }}
      aria-label={format(value)}
      data-testid={testId}
    >
      {format(displayed)}
    </span>
  );
}
