import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DURATION, REDUCED_MOTION_FADE_MS } from '../lib/motion';
import { Presence, PRESENCE_FALLBACK_SLACK_MS, useRetainedValue } from './Presence';

function setReducedMotion(reduced: boolean) {
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: reduced && query.includes('prefers-reduced-motion'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {}
      }) as unknown as MediaQueryList
  );
}

function Harness({ present, onExitComplete }: { present: boolean; onExitComplete?: () => void }) {
  return (
    <Presence present={present} onExitComplete={onExitComplete}>
      <div className="motion-modal-backdrop" data-testid="backdrop">
        <div className="motion-modal-panel" data-testid="panel" />
      </div>
    </Presence>
  );
}

describe('Presence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setReducedMotion(false);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('renders nothing while not present and mounts open when shown', () => {
    const { rerender } = render(<Harness present={false} />);
    expect(screen.queryByTestId('backdrop')).toBeNull();
    rerender(<Harness present />);
    expect(screen.getByTestId('backdrop')).toHaveAttribute('data-state', 'open');
  });

  it('keeps the node mounted as closed until its own animationend, then unmounts', () => {
    const onExitComplete = vi.fn();
    const { rerender } = render(<Harness present onExitComplete={onExitComplete} />);
    rerender(<Harness present={false} onExitComplete={onExitComplete} />);
    const backdrop = screen.getByTestId('backdrop');
    expect(backdrop).toHaveAttribute('data-state', 'closed');

    // 后代元素冒泡上来的 animationend 不触发卸载。
    fireEvent.animationEnd(screen.getByTestId('panel'));
    expect(screen.getByTestId('backdrop')).toBeInTheDocument();

    fireEvent.animationEnd(backdrop);
    expect(screen.queryByTestId('backdrop')).toBeNull();
    expect(onExitComplete).toHaveBeenCalledTimes(1);

    act(() => vi.advanceTimersByTime(1000));
    expect(onExitComplete).toHaveBeenCalledTimes(1);
  });

  it('unmounts after the exit token + 50 ms when animationend never fires', () => {
    const { rerender } = render(<Harness present />);
    rerender(<Harness present={false} />);
    act(() => vi.advanceTimersByTime(DURATION.exit + PRESENCE_FALLBACK_SLACK_MS - 1));
    expect(screen.getByTestId('backdrop')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByTestId('backdrop')).toBeNull();
  });

  it('shortens the fallback timeout under reduced motion', () => {
    setReducedMotion(true);
    const { rerender } = render(<Harness present />);
    rerender(<Harness present={false} />);
    act(() => vi.advanceTimersByTime(REDUCED_MOTION_FADE_MS + PRESENCE_FALLBACK_SLACK_MS));
    expect(screen.queryByTestId('backdrop')).toBeNull();
  });

  it('reverses immediately when reopened mid-exit and cancels the pending unmount', () => {
    const onExitComplete = vi.fn();
    const { rerender } = render(<Harness present onExitComplete={onExitComplete} />);
    const node = screen.getByTestId('backdrop');
    rerender(<Harness present={false} onExitComplete={onExitComplete} />);
    act(() => vi.advanceTimersByTime(DURATION.exit / 2));
    rerender(<Harness present onExitComplete={onExitComplete} />);
    expect(screen.getByTestId('backdrop')).toBe(node);
    expect(node).toHaveAttribute('data-state', 'open');

    // 退出动画残留的 animationend 与原兜底超时都不再卸载。
    fireEvent.animationEnd(node);
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByTestId('backdrop')).toBe(node);
    expect(onExitComplete).not.toHaveBeenCalled();
  });

  it('keeps showing the last data-driven content while exiting', () => {
    function DataModal({ item }: { item: string | null }) {
      const shown = useRetainedValue(item);
      return (
        <Presence present={item !== null}>
          {shown !== null && (
            <div className="motion-modal-backdrop" data-testid="data-modal">
              {shown}
            </div>
          )}
        </Presence>
      );
    }
    const { rerender } = render(<DataModal item="first" />);
    rerender(<DataModal item={null} />);
    const node = screen.getByTestId('data-modal');
    expect(node).toHaveTextContent('first');
    expect(node).toHaveAttribute('data-state', 'closed');
    fireEvent.animationEnd(node);
    expect(screen.queryByTestId('data-modal')).toBeNull();

    rerender(<DataModal item="second" />);
    expect(screen.getByTestId('data-modal')).toHaveTextContent('second');
  });

  it('chains the child onAnimationEnd handler', () => {
    const own = vi.fn();
    render(
      <Presence present>
        <div data-testid="dock" className="motion-dock" onAnimationEnd={own} />
      </Presence>
    );
    fireEvent.animationEnd(screen.getByTestId('dock'));
    expect(own).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('dock')).toBeInTheDocument();
  });
});
