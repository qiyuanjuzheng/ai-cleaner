import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatBytes } from '../lib/format';
import { CountUp, countUpDuration, formatCount } from './CountUp';

type FrameCallback = (now: number) => void;

let frames: Map<number, FrameCallback>;
let nextId: number;
let now: number;
let reduced: boolean;
const originalMatchMedia = window.matchMedia;

function advance(ms: number) {
  now += ms;
  const pending = [...frames.entries()];
  frames.clear();
  act(() => {
    for (const [, cb] of pending) cb(now);
  });
}

function runToEnd() {
  for (let i = 0; i < 100 && frames.size > 0; i += 1) advance(16);
}

beforeEach(() => {
  frames = new Map();
  nextId = 1;
  now = 0;
  reduced = false;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameCallback) => {
    const id = nextId++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frames.delete(id);
  });
  window.matchMedia = ((query: string) =>
    ({
      matches: query.includes('reduce') ? reduced : false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }) as unknown as MediaQueryList) as typeof window.matchMedia;
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.matchMedia = originalMatchMedia;
});

describe('CountUp', () => {
  it('shows the target immediately on first mount', () => {
    render(<CountUp value={1_500_000} data-testid="n" />);
    expect(screen.getByTestId('n')).toHaveTextContent(formatBytes(1_500_000));
    expect(frames.size).toBe(0);
  });

  it('tweens through intermediate values and lands exactly on the target', () => {
    const { rerender } = render(<CountUp value={0} format={formatCount} data-testid="n" />);
    rerender(<CountUp value={1000} format={formatCount} data-testid="n" />);
    expect(screen.getByTestId('n')).toHaveAttribute('aria-label', '1000');

    advance(16); // first frame sets start time
    advance(100);
    const mid = Number(screen.getByTestId('n').textContent);
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThan(1000);

    runToEnd();
    expect(screen.getByTestId('n')).toHaveTextContent('1000');
    expect(frames.size).toBe(0);
  });

  it('restarts from the currently displayed value when interrupted', () => {
    const { rerender } = render(<CountUp value={0} format={formatCount} data-testid="n" />);
    rerender(<CountUp value={1000} format={formatCount} data-testid="n" />);
    advance(16);
    advance(100);
    const mid = Number(screen.getByTestId('n').textContent);

    rerender(<CountUp value={0} format={formatCount} data-testid="n" />);
    expect(frames.size).toBe(1);
    advance(16);
    expect(Number(screen.getByTestId('n').textContent)).toBeCloseTo(mid, -1);
    runToEnd();
    expect(screen.getByTestId('n')).toHaveTextContent('0');
  });

  it('jumps straight to the target under reduced motion', () => {
    reduced = true;
    const { rerender } = render(<CountUp value={10} format={formatCount} data-testid="n" />);
    rerender(<CountUp value={500} format={formatCount} data-testid="n" />);
    expect(screen.getByTestId('n')).toHaveTextContent('500');
    expect(frames.size).toBe(0);
  });

  it('cancels the pending frame on unmount', () => {
    const { rerender, unmount } = render(<CountUp value={0} data-testid="n" />);
    rerender(<CountUp value={5_000_000} data-testid="n" />);
    expect(frames.size).toBe(1);
    unmount();
    expect(frames.size).toBe(0);
  });

  it('caps the duration at 600 ms and uses tabular numerals', () => {
    expect(countUpDuration(0, 1e15)).toBe(600);
    expect(countUpDuration(5, 5)).toBe(0);
    expect(countUpDuration(0, 1)).toBeLessThanOrEqual(600);
    render(<CountUp value={1} data-testid="n" />);
    expect(screen.getByTestId('n').style.fontVariantNumeric).toBe('tabular-nums');
  });
});
