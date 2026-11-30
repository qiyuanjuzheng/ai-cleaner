import { useEffect, useState } from 'react';

/** 窗口隐藏时写在根元素上的属性；CSS 据此暂停所有循环与装饰动画（需求 6.14、9.16）。 */
export const WINDOW_HIDDEN_ATTR = 'data-window-hidden';

function isDocumentHidden(doc: Document | undefined): boolean {
  return Boolean(doc?.hidden);
}

/** 按当前可见性同步根元素上的 `data-window-hidden`。 */
export function syncWindowHiddenAttr(doc: Document = document): boolean {
  const hidden = isDocumentHidden(doc);
  const root = doc.documentElement;
  if (hidden) {
    root.setAttribute(WINDOW_HIDDEN_ATTR, '');
  } else {
    root.removeAttribute(WINDOW_HIDDEN_ATTR);
  }
  return hidden;
}

/**
 * 以 `document.hidden` 与 `visibilitychange` 为唯一依据跟踪窗口可见性。
 * 不使用 blur/focus：窗口失焦并不等于不可见。
 * 返回窗口当前是否可见；卸载时移除根元素上的属性。
 */
export function useWindowVisibility(): boolean {
  const [visible, setVisible] = useState(() =>
    typeof document === 'undefined' ? true : !isDocumentHidden(document),
  );

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const update = () => {
      setVisible(!syncWindowHiddenAttr(document));
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
      document.documentElement.removeAttribute(WINDOW_HIDDEN_ATTR);
    };
  }, []);

  return visible;
}
