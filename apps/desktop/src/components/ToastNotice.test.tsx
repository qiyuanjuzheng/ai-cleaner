import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../i18n';
import { ToastProvider, useToast } from './ToastNotice';

function TriggerHarness() {
  const toast = useToast();
  return (
    <div>
      <button type="button" onClick={() => toast.success('Freed 4.23 GB', 3000)}>
        Trigger Success
      </button>
      <button type="button" onClick={() => toast.warning('1 item blocked', 3000)}>
        Trigger Warning
      </button>
      <button type="button" onClick={() => toast.error('Cleanup failed', 3000)}>
        Trigger Error
      </button>
      <button type="button" onClick={() => toast.info('Copied', 1500)}>
        Trigger Info
      </button>
    </div>
  );
}

describe('ToastNotice & ToastProvider', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders tone-aware toasts, supports manual dismissal, and resets timer on replacement', () => {
    vi.useFakeTimers();
    render(
      <LocaleProvider initialPreference="en" systemLanguages={() => ['en-US']}>
        <ToastProvider>
          <TriggerHarness />
        </ToastProvider>
      </LocaleProvider>,
    );

    fireEvent.click(screen.getByText('Trigger Success'));
    const toast = screen.getByTestId('toast-notice');
    expect(toast).toHaveAttribute('data-tone', 'success');
    expect(toast).toHaveAttribute('role', 'status');
    expect(toast).toHaveTextContent('Freed 4.23 GB');

    // Advance partway, then replace with warning — old timer must not clear new toast early
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    fireEvent.click(screen.getByText('Trigger Warning'));
    expect(screen.getByTestId('toast-notice')).toHaveAttribute('data-tone', 'warning');

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.getByTestId('toast-notice')).toHaveTextContent('1 item blocked');

    // Manual close dismisses immediately
    fireEvent.click(screen.getByTestId('toast-notice-close'));
    expect(screen.queryByTestId('toast-notice')).not.toBeInTheDocument();

    // Error tone uses role="alert" and auto-dismisses after duration
    fireEvent.click(screen.getByText('Trigger Error'));
    expect(screen.getByTestId('toast-notice')).toHaveAttribute('role', 'alert');
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.queryByTestId('toast-notice')).not.toBeInTheDocument();
  });
});
