import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ThemeChoice } from '../lib/themes';
import type { ToolbarRefreshAction } from '../lib/toolbarRefresh';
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
    refreshAction: null as ToolbarRefreshAction | null,
  };
}

it('hides the refresh button when refreshAction is null and renders contextual refresh when provided', () => {
  const props = baseProps();
  const onRefresh = vi.fn();
  const { rerender } = render(<Toolbar {...props} />);
  expect(screen.queryByTestId('toolbar-scan')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '检查更新' })).not.toBeInTheDocument();
  expect(screen.getByTestId('toolbar-language')).toHaveClass('toolbar-btn-quiet');
  expect(screen.getByTestId('toolbar-appearance')).toHaveClass('toolbar-btn-quiet');

  rerender(
    <Toolbar
      {...props}
      refreshAction={{
        label: '重新扫描',
        title: '重新扫描 (Ctrl+R)',
        isRefreshing: false,
        disabled: false,
        onRefresh,
      }}
    />,
  );
  const rescanBtn = screen.getByRole('button', { name: '重新扫描' });
  fireEvent.click(rescanBtn);
  expect(onRefresh).toHaveBeenCalledOnce();

  rerender(
    <Toolbar
      {...props}
      refreshAction={{
        label: '重新扫描开发工具缓存',
        title: '重新扫描开发工具缓存',
        isRefreshing: true,
        disabled: true,
        onRefresh,
      }}
    />,
  );
  expect(screen.getByRole('button', { name: '重新扫描开发工具缓存' })).toBeDisabled();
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
  // 选择主题时面板同步卸载（不播放退出动画），焦点同时还给按钮。
  expect(screen.queryByTestId('theme-panel')).not.toBeInTheDocument();
  expect(button).toHaveFocus();
});

it('removes the panel from the DOM before the theme selection (and its transition) starts', () => {
  const props = baseProps();
  let panelPresentWhenSelected: boolean | null = null;
  props.onSelectTheme.mockImplementation(() => {
    panelPresentWhenSelected = screen.queryByTestId('theme-panel') !== null;
  });
  render(<Toolbar {...props} />);
  fireEvent.click(screen.getByTestId('toolbar-appearance'));
  fireEvent.click(screen.getByTestId('theme-option-kiroween'));
  expect(panelPresentWhenSelected).toBe(false);
  // 之后仍可正常再次打开。
  fireEvent.click(screen.getByTestId('toolbar-appearance'));
  expect(screen.getByTestId('theme-panel')).toHaveAttribute('data-state', 'open');
});

it('closes the panel on an outside pointerdown without selecting', () => {
  const props = baseProps();
  render(<Toolbar {...props} />);
  fireEvent.click(screen.getByTestId('toolbar-appearance'));
  fireEvent.pointerDown(document.body);
  expectPanelClosesAfterExit();
  expect(props.onSelectTheme).not.toHaveBeenCalled();
});

it('toggles open class on the trigger and plays contextual icon entrance only after theme changes', () => {
  const props = baseProps();
  const { rerender } = render(<Toolbar {...props} />);
  const button = screen.getByTestId('toolbar-appearance');
  expect(button).not.toHaveClass('is-open');
  expect(button.querySelector('.theme-trigger-icon')).not.toHaveClass('is-entering');

  fireEvent.click(button);
  expect(button).toHaveClass('is-open');

  rerender(<Toolbar {...props} themeChoice="kiroween" themeLabel="Kiroween" />);
  const icon = button.querySelector('.theme-trigger-icon');
  expect(icon).toHaveClass('is-kiroween', 'is-entering');
});
