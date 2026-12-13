import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

/**
 * Renders overlays and modal dialogs at `document.body` so they escape
 * `.detail-content`'s `z-index: 1` stacking context and always stack above
 * shell chrome (`BottomActionBar`, `KiroweenDecorations`, etc.).
 */
export function ModalPortal({ children }: { children: ReactNode }) {
  if (typeof document === 'undefined' || !document.body) {
    return <>{children}</>;
  }
  return createPortal(children, document.body);
}
