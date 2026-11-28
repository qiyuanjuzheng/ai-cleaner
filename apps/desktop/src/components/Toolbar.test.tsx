import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Toolbar } from './Toolbar';

function baseProps() {
  return {
    themeChoice: 'light' as const,
    themeLabel: '浅色磨砂',
    onSelectNextTheme: vi.fn(),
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

it('shows the current theme label on the appearance entry and requests the next theme on click', () => {
  const props = baseProps();
  const { rerender } = render(<Toolbar {...props} />);
  const button = screen.getByTestId('toolbar-appearance');
  expect(button).toHaveTextContent('浅色磨砂');
  expect(button).toHaveAttribute('title', '切换主题（当前：浅色磨砂）');

  fireEvent.click(button);
  expect(props.onSelectNextTheme).toHaveBeenCalledOnce();

  rerender(<Toolbar {...props} themeChoice="kiroween" themeLabel="Kiroween" />);
  expect(screen.getByTestId('toolbar-appearance')).toHaveTextContent('Kiroween');
});
