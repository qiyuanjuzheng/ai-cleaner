import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Presence } from './Presence';
import { SeasonalInvitationDialog } from './SeasonalInvitationDialog';

function Harness({ onAccept, onDismiss }: { onAccept: (o: { x: number; y: number }) => void; onDismiss: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        打开
      </button>
      <Presence present={open}>
        <SeasonalInvitationDialog
          onAccept={(origin) => {
            onAccept(origin);
            setOpen(false);
          }}
          onDismiss={() => {
            onDismiss();
            setOpen(false);
          }}
        />
      </Presence>
    </>
  );
}

async function openDialog() {
  const onAccept = vi.fn();
  const onDismiss = vi.fn();
  const user = userEvent.setup();
  render(<Harness onAccept={onAccept} onDismiss={onDismiss} />);
  const opener = screen.getByRole('button', { name: '打开' });
  await user.click(opener);
  return { onAccept, onDismiss, user, opener };
}

describe('SeasonalInvitationDialog', () => {
  it('is an accessible modal dialog with initial focus on the try button', async () => {
    await openDialog();
    const dialog = screen.getByRole('dialog', { name: 'Kiroween 来了' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleDescription(/Kiroween 主题/);
    expect(screen.getByRole('button', { name: '试用 Kiroween' })).toHaveFocus();
  });

  it('keeps Tab and Shift+Tab focus inside the dialog', async () => {
    const { user } = await openDialog();
    const tryBtn = screen.getByRole('button', { name: '试用 Kiroween' });
    const closeBtn = screen.getByRole('button', { name: '关闭' });
    await user.tab();
    expect(closeBtn).toHaveFocus();
    await user.tab({ shift: true });
    expect(tryBtn).toHaveFocus();
    await user.tab({ shift: true });
    expect(closeBtn).toHaveFocus();
  });

  it('treats Esc as close and returns focus to the previously focused element', async () => {
    const { onDismiss, onAccept, opener } = await openDialog();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onAccept).not.toHaveBeenCalled();
    // jsdom 不播放 CSS 动画，手动派发退出动画结束事件以触发卸载。
    fireEvent.animationEnd(screen.getByTestId('seasonal-invitation-dialog'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it('close button dismisses without accepting', async () => {
    const { user, onDismiss, onAccept } = await openDialog();
    await user.click(screen.getByRole('button', { name: '关闭' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onAccept).not.toHaveBeenCalled();
  });

  it('try passes the button centre as the transition origin', async () => {
    const { user, onAccept, onDismiss } = await openDialog();
    const tryBtn = screen.getByRole('button', { name: '试用 Kiroween' });
    vi.spyOn(tryBtn, 'getBoundingClientRect').mockReturnValue({
      left: 100, top: 200, width: 80, height: 30, right: 180, bottom: 230, x: 100, y: 200, toJSON: () => ({}),
    } as DOMRect);
    await user.click(tryBtn);
    expect(onAccept).toHaveBeenCalledWith({ x: 140, y: 215 });
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
