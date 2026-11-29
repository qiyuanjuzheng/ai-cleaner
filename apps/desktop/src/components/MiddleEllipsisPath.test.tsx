import { act, render } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MiddleEllipsisPath } from './MiddleEllipsisPath';

/**
 * jsdom 没有 canvas 与真实布局：这里把 canvas `measureText` 换成等宽测量（每字符 1 px），
 * 并用可手动触发的 ResizeObserver 模拟容器宽度变化。组件内部共享一个观察器，
 * 因此替身必须在首次渲染前安装。
 */
type ResizeCallback = (entries: Array<{ target: Element; contentRect: { width: number } }>) => void;
let resizeCallback: ResizeCallback | null = null;
const OriginalResizeObserver = globalThis.ResizeObserver;

class ControlledResizeObserver {
  constructor(callback: ResizeCallback) {
    resizeCallback = callback;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

function resize(target: Element, width: number) {
  act(() => {
    resizeCallback?.([{ target, contentRect: { width } }]);
  });
}

const fakeContext = {
  font: '',
  measureText: (text: string) => ({ width: [...text].length }),
};

beforeAll(() => {
  globalThis.ResizeObserver = ControlledResizeObserver as unknown as typeof ResizeObserver;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => fakeContext as unknown as CanvasRenderingContext2D,
  );
});

afterAll(() => {
  globalThis.ResizeObserver = OriginalResizeObserver;
  vi.restoreAllMocks();
});

const LONG = '~/Library/Application Support/Claude/sessions/2024/abc.jsonl';
const FULL = '/Users/alice/Library/Application Support/Claude/sessions/2024/abc.jsonl';

function setup(props: Partial<Parameters<typeof MiddleEllipsisPath>[0]> = {}) {
  const view = render(<MiddleEllipsisPath path={LONG} fullPath={FULL} {...props} />);
  const container = view.container.querySelector('.middle-ellipsis') as HTMLElement;
  const visible = view.container.querySelector('.middle-ellipsis-path') as HTMLElement;
  const srOnly = view.container.querySelector('.sr-only') as HTMLElement;
  return { ...view, container, visible, srOnly };
}

describe('MiddleEllipsisPath', () => {
  it('shortens the visible text while keeping the last segment', () => {
    const { container, visible } = setup();
    resize(container, 30);
    const text = visible.textContent ?? '';
    expect(text).not.toBe(LONG);
    expect(text).toContain('…');
    expect(text.endsWith('/abc.jsonl')).toBe(true);
    expect(text.startsWith('~/')).toBe(true);
    // 预算 = 宽度 - 2 px 安全余量
    expect([...text].length).toBeLessThanOrEqual(28);
  });

  it('exposes the full path in title and screen reader text, and hides the shortened text', () => {
    const { container, visible, srOnly } = setup();
    resize(container, 30);
    expect(container).toHaveAttribute('title', FULL);
    expect(srOnly).toHaveTextContent(FULL);
    expect(visible).toHaveAttribute('aria-hidden', 'true');
  });

  it('uses an explicit title when provided but keeps the full path for screen readers', () => {
    const { container, srOnly } = setup({ title: `${FULL}\nsafe to delete` });
    resize(container, 30);
    expect(container.getAttribute('title')).toContain(FULL);
    expect(srOnly).toHaveTextContent(FULL);
  });

  it('shows the full path when it fits', () => {
    const { container, visible } = setup();
    resize(container, 200);
    expect(visible).toHaveTextContent(LONG);
  });

  it('falls back to the full path when the container width is 0', () => {
    const { container, visible } = setup();
    resize(container, 30);
    expect(visible.textContent).not.toBe(LONG);
    resize(container, 0);
    expect(visible.textContent).toBe(LONG);
  });

  it('reserves room for the suffix and includes it in screen reader text', () => {
    const { container, visible, srOnly } = setup({ suffix: 'Safe' });
    resize(container, 40);
    const text = visible.textContent ?? '';
    expect(text.endsWith('/abc.jsonl')).toBe(true);
    // 后缀 “ · Safe” 宽 7 px，预算 = 40 - 7 - 2
    expect([...text].length).toBeLessThanOrEqual(31);
    expect(container.querySelector('.middle-ellipsis-suffix')).toHaveTextContent('· Safe');
    expect(srOnly).toHaveTextContent(`${FULL} · Safe`);
  });
});
