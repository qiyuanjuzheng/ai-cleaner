import { fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { expect, it, vi } from 'vitest';
import type { ThemeChoice } from '../lib/themes';
import { Toolbar } from './Toolbar';

/** 关闭后面板先以 data-state="closed" 播放退出动画，在自身 animationend 后才卸载（需求 9.6）。 */
function expectPanelClosesAfterExit() {
  const panel = screen.getByTestId('theme-panel');
  expect(panel).toHaveAttribute('data-state', 'closed');
  fireEvent.animationEnd(panel);
  expect(screen.queryByTestId('theme-panel')).not.toBeInTheDocument();
}

function baseProps() {
  return {
    themeChoice: 'light' as ThemeChoice,
    themeLabel: '浅色磨砂',
    onSelectTheme: vi.fn<(choice: ThemeChoice, originRect: DOMRect) => void>(),
    onOpenAddCustom: vi.fn(),
    onStartScan: vi.fn(),
    hasScanResults: false,
    isScanning: false,
    isCleaning: false,
    isUpdating: false,
    platform: 'linux' as const,
  };
}

it('checks for updates from the toolbar and prevents duplicate or conflicting actions', () => {
  const onCheckUpdates = vi.fn();
  const props = { ...baseProps(), onCheckUpdates };
  const { rerender } = render(<Toolbar {...props} />);
  fireEvent.click(screen.getByRole('button', { name: '检查更新' }));
  expect(onCheckUpdates).toHaveBeenCalledOnce();

  rerender(<Toolbar {...props} isUpdating />);
  expect(screen.getByRole('button', { name: '检查更新' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '开始扫描' })).toBeDisabled();

  rerender(<Toolbar {...props} isCleaning />);
  expect(screen.getByRole('button', { name: '检查更新' })).toBeDisabled();
});

it('shows the current theme label on the appearance entry and toggles the theme panel', () => {
  const props = baseProps();
  const { rerender } = render(<Toolbar {...props} />);
  const button = screen.getByTestId('toolbar-appearance');
  expect(button).toHaveTextContent('浅色磨砂');
  expect(button).toHaveAttribute('title', '选择主题（当前：浅色磨砂）');
  expect(button).toHaveAttribute('aria-haspopup', 'dialog');
  expect(button).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByTestId('theme-panel')).not.toBeInTheDocument();

  fireEvent.click(button);
  const panel = screen.getByTestId('theme-panel');
  expect(button).toHaveAttribute('aria-expanded', 'true');
  expect(button).toHaveAttribute('aria-controls', panel.id);
  expect(screen.getByTestId('theme-option-light')).toHaveAttribute('aria-checked', 'true');

  // 再次点击按钮关闭面板：按钮不算作面板外部，pointerdown 不会先关闭再被 click 重新打开。
  fireEvent.pointerDown(button);
  fireEvent.click(button);
  expect(button).toHaveAttribute('aria-expanded', 'false');
  expect(button).not.toHaveAttribute('aria-controls');
  expectPanelClosesAfterExit();

  rerender(<Toolbar {...props} themeChoice="kiroween" themeLabel="Kiroween" />);
  expect(screen.getByTestId('toolbar-appearance')).toHaveTextContent('Kiroween');
});

it('reports the picked card with its rect, closes the panel at once and returns focus to the button', () => {
  const props = baseProps();
  render(<Toolbar {...props} />);
  const button = screen.getByTestId('toolbar-appearance');
  fireEvent.click(button);
  fireEvent.click(screen.getByTestId('theme-option-dark'));

  expect(props.onSelectTheme).toHaveBeenCalledOnce();
  const [choice, rect] = props.onSelectTheme.mock.calls[0];
  expect(choice).toBe('dark');
  expect(rect).toEqual(expect.objectContaining({ left: expect.any(Number), width: expect.any(Number) }));
  expect(button).toHaveAttribute('aria-expanded', 'false');
  // 焦点在退出动画开始时就还给按钮，不等待动画结束。
  expect(button).toHaveFocus();
  expectPanelClosesAfterExit();
});

it('closes the panel on an outside pointerdown without selecting', () => {
  const props = baseProps();
  render(<Toolbar {...props} />);
  fireEvent.click(screen.getByTestId('toolbar-appearance'));
  fireEvent.pointerDown(screen.getByTestId('toolbar-add-custom'));
  expectPanelClosesAfterExit();
  expect(props.onSelectTheme).not.toHaveBeenCalled();
});

it('forwards the appearance button to the caller ref', () => {
  const appearanceButtonRef = createRef<HTMLButtonElement>();
  render(<Toolbar {...baseProps()} appearanceButtonRef={appearanceButtonRef} />);
  expect(appearanceButtonRef.current).toBe(screen.getByTestId('toolbar-appearance'));
});
