import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { THEME_OPTIONS } from '../lib/themes';
import { choiceOf } from '../lib/themeState';
import { ThemePanel } from './ThemePanel';

function renderPanel(props: Partial<Parameters<typeof ThemePanel>[0]> = {}) {
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(<ThemePanel open selectedChoice="light" onSelect={onSelect} onClose={onClose} {...props} />);
  return { onSelect, onClose };
}

describe('ThemePanel', () => {
  it('renders the four registry options as radios in registry order with one checked', () => {
    renderPanel({ selectedChoice: 'system' });
    const group = screen.getByRole('radiogroup', { name: '主题' });
    const radios = within(group).getAllByRole('radio');
    expect(radios.map((radio) => radio.dataset.choice)).toEqual(['light', 'dark', 'system', 'kiroween']);
    expect(radios.map((radio) => radio.textContent)).toEqual(THEME_OPTIONS.map((option) => option.label));
    expect(radios.filter((radio) => radio.getAttribute('aria-checked') === 'true')).toEqual([
      screen.getByTestId('theme-option-system'),
    ]);
  });

  it('leaves every appearance card unchecked while Kiroween is active', () => {
    renderPanel({ selectedChoice: choiceOf({ themeId: 'kiroween', appearanceMode: 'dark' }) });
    for (const choice of ['light', 'dark', 'system'] as const) {
      expect(screen.getByTestId(`theme-option-${choice}`)).toHaveAttribute('aria-checked', 'false');
    }
    expect(screen.getByTestId('theme-option-kiroween')).toHaveAttribute('aria-checked', 'true');
  });

  it.each(['light', 'kiroween'] as const)(
    'marks only the selected card (%s) with a check icon and outline class, not by color alone',
    (selected) => {
      renderPanel({ selectedChoice: selected });
      for (const option of THEME_OPTIONS) {
        const card = screen.getByTestId(`theme-option-${option.choice}`);
        const check = card.querySelector('.theme-card-check');
        if (option.choice === selected) {
          expect(card).toHaveClass('is-selected');
          expect(check).not.toBeNull();
          expect(check!.querySelector('svg')).not.toBeNull();
          // 勾选图标只是视觉标记，选中状态由 aria-checked 朗读。
          expect(check).toHaveAttribute('aria-hidden', 'true');
        } else {
          expect(card).not.toHaveClass('is-selected');
          expect(check).toBeNull();
        }
      }
    },
  );

  it('draws the system card as a diagonal split of the light and dark previews', () => {
    renderPanel();
    const windows = screen.getByTestId('theme-option-system').querySelectorAll<HTMLElement>('.theme-mini');
    expect(windows).toHaveLength(2);
    const [light, dark] = THEME_OPTIONS.find((option) => option.choice === 'system')!.previews;
    expect(windows[0].style.getPropertyValue('--pv-canvas')).toBe(light.canvas);
    expect(windows[1].style.getPropertyValue('--pv-canvas')).toBe(dark.canvas);
    expect(windows[1]).toHaveClass('theme-mini-split');
  });

  it('gives each card its theme mini decoration, hidden from assistive tech', () => {
    renderPanel();
    const fxKeys = (choice: string) =>
      [...screen.getByTestId(`theme-option-${choice}`).querySelectorAll<HTMLElement>('[data-mini-fx]')].map(
        (fx) => fx.dataset.miniFx,
      );
    expect(fxKeys('light')).toEqual(['light']);
    expect(fxKeys('dark')).toEqual(['dark']);
    expect(fxKeys('system')).toEqual(['light', 'dark']);
    expect(fxKeys('kiroween')).toEqual(['kiroween']);

    const light = screen.getByTestId('theme-option-light').querySelector('[data-mini-fx]')!;
    expect(light.querySelector('.theme-mini-gloss')).not.toBeNull();
    const dark = screen.getByTestId('theme-option-dark').querySelector('[data-mini-fx]')!;
    expect(dark.querySelectorAll('.theme-mini-blob')).toHaveLength(2);
    const kiroween = screen.getByTestId('theme-option-kiroween').querySelector('[data-mini-fx]')!;
    expect(kiroween.querySelector('.theme-mini-ghost path')).not.toBeNull();
    expect(kiroween.querySelector('.theme-mini-bat path')).not.toBeNull();

    for (const fx of document.querySelectorAll('[data-mini-fx]')) {
      expect(fx.closest('[aria-hidden="true"]')).not.toBeNull();
    }
  });

  it('selects immediately when the hovered card is clicked while its decoration plays', async () => {
    const user = userEvent.setup();
    const { onSelect } = renderPanel();
    const card = screen.getByTestId('theme-option-kiroween');
    await user.hover(card);
    // 点击落在装饰元素上时仍冒泡到卡片按钮，同步回调，不等待任何动画。
    fireEvent.click(card.querySelector('.theme-mini-ghost')!);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0][0]).toBe('kiroween');
  });

  it('reports the clicked choice with its card rect, and closes on outside pointerdown', () => {
    const { onSelect, onClose } = renderPanel();
    fireEvent.click(screen.getByTestId('theme-option-dark'));
    expect(onSelect).toHaveBeenCalledWith(
      'dark',
      expect.objectContaining({ left: expect.any(Number), top: expect.any(Number), width: expect.any(Number) }),
    );
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.pointerDown(document.body);
    expect(onClose).toHaveBeenCalledOnce();
  });

  describe('keyboard and accessibility', () => {
    function makeAnchor() {
      const anchor = document.createElement('button');
      anchor.textContent = '外观';
      document.body.appendChild(anchor);
      return anchor;
    }

    const tabStops = () =>
      screen.getAllByRole('radio').filter((radio) => radio.tabIndex === 0).map((radio) => radio.dataset.choice);

    it('focuses the selected card on open and makes it the only tab stop', () => {
      renderPanel({ selectedChoice: 'system' });
      expect(screen.getByTestId('theme-option-system')).toHaveFocus();
      expect(tabStops()).toEqual(['system']);
    });

    it('falls back to the first card when no option is selected', () => {
      renderPanel({
        selectedChoice: 'kiroween',
        options: THEME_OPTIONS.filter((option) => option.choice !== 'kiroween'),
      });
      expect(screen.getByTestId('theme-option-light')).toHaveFocus();
      expect(tabStops()).toEqual(['light']);
    });

    it('moves focus linearly with wrapping arrows and jumps with Home/End, without selecting', async () => {
      const user = userEvent.setup();
      const { onSelect } = renderPanel({ selectedChoice: 'light' });
      const focused = () => (document.activeElement as HTMLElement).dataset.choice;

      await user.keyboard('{ArrowRight}');
      expect(focused()).toBe('dark');
      await user.keyboard('{ArrowDown}');
      expect(focused()).toBe('system');
      await user.keyboard('{ArrowDown}{ArrowRight}');
      expect(focused()).toBe('light');
      await user.keyboard('{ArrowLeft}');
      expect(focused()).toBe('kiroween');
      await user.keyboard('{ArrowUp}');
      expect(focused()).toBe('system');
      expect(tabStops()).toEqual(['system']);

      await user.keyboard('{Home}');
      expect(focused()).toBe('light');
      await user.keyboard('{End}');
      expect(focused()).toBe('kiroween');

      expect(onSelect).not.toHaveBeenCalled();
    });

    it.each([
      ['Enter', '{Enter}'],
      ['Space', ' '],
    ])('selects the focused card exactly once with %s', async (_name, keys) => {
      const user = userEvent.setup();
      const { onSelect } = renderPanel({ selectedChoice: 'light' });
      await user.keyboard('{ArrowRight}');
      await user.keyboard(keys);
      expect(onSelect).toHaveBeenCalledOnce();
      expect(onSelect).toHaveBeenCalledWith('dark', expect.objectContaining({ width: expect.any(Number) }));

      // 键盘选择后，真实点击仍照常生效。
      await user.click(screen.getByTestId('theme-option-system'));
      expect(onSelect).toHaveBeenCalledTimes(2);
      expect(onSelect).toHaveBeenLastCalledWith('system', expect.any(Object));
    });

    it('closes on Escape and returns focus to the anchor', async () => {
      const user = userEvent.setup();
      const anchor = makeAnchor();
      const { onClose } = renderPanel({ anchor });
      expect(screen.getByTestId('theme-option-light')).toHaveFocus();

      await user.keyboard('{Escape}');
      expect(onClose).toHaveBeenCalledOnce();
      expect(anchor).toHaveFocus();
      anchor.remove();
    });

    it('returns focus to the anchor when the caller closes the panel after a selection', async () => {
      const user = userEvent.setup();
      const anchor = makeAnchor();
      const onSelect = vi.fn();
      const { rerender } = render(
        <ThemePanel open selectedChoice="light" anchor={anchor} onSelect={onSelect} onClose={vi.fn()} />,
      );
      await user.keyboard('{ArrowRight}{Enter}');
      expect(onSelect).toHaveBeenCalledWith('dark', expect.any(Object));

      rerender(<ThemePanel open={false} selectedChoice="dark" anchor={anchor} onSelect={onSelect} onClose={vi.fn()} />);
      // 焦点立即归还；面板先播放共享弹出层的退出动画，在自身 animationend 后才卸载。
      expect(anchor).toHaveFocus();
      const panel = screen.getByTestId('theme-panel');
      expect(panel).toHaveAttribute('data-state', 'closed');
      expect(panel).toHaveClass('motion-popover');
      fireEvent.animationEnd(panel);
      expect(screen.queryByTestId('theme-panel')).toBeNull();
      anchor.remove();
    });

    it('names each radio by its label and exposes its checked state', () => {
      renderPanel({ selectedChoice: 'dark' });
      for (const option of THEME_OPTIONS) {
        const radio = screen.getByRole('radio', { name: option.label });
        expect(radio).toBe(screen.getByTestId(`theme-option-${option.choice}`));
        expect(radio).toHaveAttribute('aria-checked', String(option.choice === 'dark'));
      }
      expect(screen.getByRole('radio', { checked: true })).toHaveAccessibleName(THEME_OPTIONS[1].label);
      expect(screen.getByRole('dialog', { name: '选择主题' })).toHaveAttribute('aria-modal', 'false');
    });
  });

  it('renders nothing while closed', () => {
    renderPanel({ open: false });
    expect(screen.queryByTestId('theme-panel')).toBeNull();
  });

  it('shows resolved scheme badge for system and seasonal badge for kiroween without changing radio labels', () => {
    const { rerender } = render(
      <ThemePanel open selectedChoice="system" effectiveScheme="dark" onSelect={vi.fn()} onClose={vi.fn()} />,
    );
    expect(screen.getByText('当前 · 深色')).toBeInTheDocument();
    expect(screen.getAllByRole('radio').map((radio) => radio.textContent)).toEqual(
      THEME_OPTIONS.map((option) => option.label),
    );

    rerender(<ThemePanel open selectedChoice="kiroween" effectiveScheme="dark" onSelect={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByText('万圣限定')).toBeInTheDocument();
  });

  it('tracks pointer 3D tilt and glare on hover, resets on leave, and skips tilt under reduced motion', () => {
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        }) as MediaQueryList,
    );
    try {
      renderPanel();
      const card = screen.getByTestId('theme-option-dark');
      vi.spyOn(card, 'getBoundingClientRect').mockReturnValue({
        left: 0, top: 0, width: 160, height: 130, right: 160, bottom: 130, x: 0, y: 0, toJSON: () => ({}),
      } as DOMRect);

      fireEvent.pointerMove(card, { clientX: 160, clientY: 0 });
      expect(card.style.getPropertyValue('--tilt-rx')).toBe('5.50deg');
      expect(card.style.getPropertyValue('--tilt-ry')).toBe('6.50deg');
      expect(card.style.getPropertyValue('--glare-x')).toBe('100.0%');
      expect(card.style.getPropertyValue('--glare-y')).toBe('0.0%');

      fireEvent.pointerLeave(card);
      expect(card.style.getPropertyValue('--tilt-rx')).toBe('');
      expect(card.style.getPropertyValue('--tilt-ry')).toBe('');

      matchMedia.mockImplementation(
        (query: string) =>
          ({
            matches: query.includes('prefers-reduced-motion: reduce'),
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
          }) as MediaQueryList,
      );
      fireEvent.pointerMove(card, { clientX: 160, clientY: 0 });
      expect(card.style.getPropertyValue('--tilt-rx')).toBe('');
    } finally {
      matchMedia.mockRestore();
    }
  });
});
