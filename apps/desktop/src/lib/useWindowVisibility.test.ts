import { act, renderHook } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useWindowVisibility, WINDOW_HIDDEN_ATTR } from './useWindowVisibility';

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

const root = () => document.documentElement;

describe('useWindowVisibility', () => {
  afterEach(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    root().removeAttribute(WINDOW_HIDDEN_ATTR);
  });

  it('toggles data-window-hidden on the root as visibility changes', () => {
    setHidden(false);
    const { result } = renderHook(() => useWindowVisibility());
    expect(result.current).toBe(true);
    expect(root().hasAttribute(WINDOW_HIDDEN_ATTR)).toBe(false);

    act(() => setHidden(true));
    expect(result.current).toBe(false);
    expect(root().hasAttribute(WINDOW_HIDDEN_ATTR)).toBe(true);

    act(() => setHidden(false));
    expect(result.current).toBe(true);
    expect(root().hasAttribute(WINDOW_HIDDEN_ATTR)).toBe(false);
  });

  it('marks the root immediately when mounted while hidden', () => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    const { result } = renderHook(() => useWindowVisibility());
    expect(result.current).toBe(false);
    expect(root().hasAttribute(WINDOW_HIDDEN_ATTR)).toBe(true);
  });

  it('ignores window blur (focus loss is not invisibility)', () => {
    setHidden(false);
    renderHook(() => useWindowVisibility());
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(root().hasAttribute(WINDOW_HIDDEN_ATTR)).toBe(false);
  });

  it('stops listening and clears the attribute on unmount', () => {
    setHidden(false);
    const { unmount } = renderHook(() => useWindowVisibility());
    act(() => setHidden(true));
    unmount();
    expect(root().hasAttribute(WINDOW_HIDDEN_ATTR)).toBe(false);
    setHidden(true);
    expect(root().hasAttribute(WINDOW_HIDDEN_ATTR)).toBe(false);
  });

  it('motion.css pauses all animations under data-window-hidden', () => {
    const css = readFileSync(resolve(__dirname, '../styles/motion.css'), 'utf8');
    expect(css).toMatch(
      /html\[data-window-hidden\] \*[^{]*\{\s*animation-play-state:\s*paused !important;/,
    );
  });
});
