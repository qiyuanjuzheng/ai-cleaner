import { memo, useLayoutEffect, useRef, useState } from 'react';
import { canvasMeasurer, sharedPathEllipsisCache } from '../lib/pathEllipsis';
import type { MeasureText } from '../lib/pathEllipsis';

/**
 * 单个共享 ResizeObserver：虚拟列表中只有可见行挂载，但每行各建一个观察器仍有开销，
 * 这里按元素登记回调，所有行共用一个观察器。
 */
type WidthListener = (width: number) => void;
const listeners = new Map<Element, WidthListener>();
let sharedObserver: ResizeObserver | null = null;

function observeWidth(element: Element, listener: WidthListener): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {};
  if (!sharedObserver) {
    sharedObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        listeners.get(entry.target)?.(entry.contentRect.width);
      }
    });
  }
  listeners.set(element, listener);
  sharedObserver.observe(element);
  return () => {
    listeners.delete(element);
    sharedObserver?.unobserve(element);
  };
}

/** 同类元素字体相同：按 className 缓存 canvas font 字符串，避免每行都读取计算样式。 */
const fontByClass = new Map<string, string>();
function fontOf(element: Element): string {
  const key = element.className;
  const cached = fontByClass.get(key);
  if (cached) return cached;
  const style = getComputedStyle(element);
  const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  fontByClass.set(key, font);
  return font;
}

/** canvas 与 DOM 的渲染宽度可能略有差异，预留少量余量。 */
const SAFETY_PX = 2;
const SEPARATOR = ' · ';
/** 后缀（安全说明）最多占用容器宽度的比例，其余留给路径。 */
const MAX_SUFFIX_SHARE = 0.4;

interface MiddleEllipsisPathProps {
  /** 显示用路径（可已缩写为 `~`）。 */
  path: string;
  /** 完整路径，放入 title 与无障碍文本；默认与 path 相同。 */
  fullPath?: string;
  /** 路径之后可截断的说明文字，以 “ · ” 分隔。 */
  suffix?: string;
  className?: string;
  title?: string;
}

/**
 * 以中间省略显示路径，保留首段与末段（需求 11.4）；完整路径通过 title 与屏幕阅读器文本提供（11.5）。
 * 测量的是外层容器宽度而非路径文本本身，避免“文本变短 → 宽度变小 → 再次变短”的反馈循环。
 * 没有布局能力的环境（宽度为 0、无 canvas）直接显示完整路径，交给 CSS 截断。
 */
export const MiddleEllipsisPath = memo(function MiddleEllipsisPath({
  path,
  fullPath,
  suffix,
  className,
  title,
}: MiddleEllipsisPathProps) {
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const pathRef = useRef<HTMLSpanElement | null>(null);
  const suffixRef = useRef<HTMLSpanElement | null>(null);
  const [display, setDisplay] = useState(path);
  const full = fullPath ?? path;

  useLayoutEffect(() => {
    const container = containerRef.current;
    const pathEl = pathRef.current;
    if (!container || !pathEl) return;
    let measurePath: MeasureText | null | undefined;
    let measureSuffix: MeasureText | null | undefined;
    let pathFont = '';
    const update = (width: number) => {
      if (width <= 0) {
        setDisplay(path);
        return;
      }
      if (measurePath === undefined) {
        pathFont = fontOf(pathEl);
        measurePath = canvasMeasurer(pathFont);
        measureSuffix = suffix && suffixRef.current ? canvasMeasurer(fontOf(suffixRef.current)) : null;
      }
      if (!measurePath) {
        setDisplay(path);
        return;
      }
      const suffixWidth = suffix && measureSuffix ? measureSuffix(`${SEPARATOR}${suffix}`) : 0;
      const reserve = Math.min(suffixWidth, width * MAX_SUFFIX_SHARE);
      const budget = Math.max(0, width - reserve - SAFETY_PX);
      setDisplay(sharedPathEllipsisCache.get(pathFont, path, budget, measurePath).text);
    };
    setDisplay(path);
    return observeWidth(container, update);
  }, [path, suffix]);

  const visibleTitle = title ?? full;
  return (
    <span ref={containerRef} className={`middle-ellipsis ${className ?? ''}`} title={visibleTitle}>
      <span ref={pathRef} className="middle-ellipsis-path mono-path" aria-hidden="true">
        {display}
      </span>
      {suffix && (
        <span ref={suffixRef} className="middle-ellipsis-suffix" aria-hidden="true">
          {SEPARATOR}
          {suffix}
        </span>
      )}
      <span className="sr-only">
        {full}
        {suffix ? `${SEPARATOR}${suffix}` : ''}
      </span>
    </span>
  );
});
