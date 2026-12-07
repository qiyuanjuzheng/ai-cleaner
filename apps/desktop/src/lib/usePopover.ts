import { useEffect, useLayoutEffect, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';

/** 锚点与浮层之间的默认间距（px）。 */
export const POPOVER_ANCHOR_GAP = 8;

/**
 * 把浮层贴在锚点下方并右对齐；窗口尺寸变化时重新定位。
 * 关闭后保留最后的位置，让退出动画期间浮层不跳动。
 */
export function useAnchorPosition(
  open: boolean,
  anchor: HTMLElement | null | undefined,
  gap: number = POPOVER_ANCHOR_GAP,
): CSSProperties | undefined {
  const [position, setPosition] = useState<CSSProperties>();

  useLayoutEffect(() => {
    if (!anchor) {
      setPosition(undefined);
      return;
    }
    if (!open) return;
    const update = () => {
      const rect = anchor.getBoundingClientRect();
      setPosition({
        top: Math.round(rect.bottom + gap),
        right: Math.max(gap, Math.round(window.innerWidth - rect.right)),
      });
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [open, anchor, gap]);

  return position;
}

/**
 * 点击浮层与锚点以外的区域时关闭。用于主题面板、语言菜单等锚定弹出层。
 */
export function useDismissOnOutside(
  open: boolean,
  panelRef: RefObject<HTMLElement | null>,
  anchor: HTMLElement | null | undefined,
  onClose: () => void,
): void {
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
  }, [open, panelRef, anchor, onClose]);
}
