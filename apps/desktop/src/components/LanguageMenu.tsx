import { Check, Globe } from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { SUPPORTED_LOCALES, localeMetaFor, useI18n } from '../i18n';
import type { LanguagePreference, ResolvedLocale } from '../rpc/types';
import { Presence } from './Presence';

export interface LanguageMenuProps {
  id?: string;
  open: boolean;
  preference: LanguagePreference;
  systemLocale: ResolvedLocale;
  anchor?: HTMLElement | null;
  onSelect: (preference: LanguagePreference) => void;
  onClose: () => void;
}

const ANCHOR_GAP = 8;

interface MenuOption {
  readonly value: LanguagePreference;
  readonly label: string;
  readonly hint?: string;
}

export function LanguageMenu({
  id,
  open,
  preference,
  systemLocale,
  anchor,
  onSelect,
  onClose,
}: LanguageMenuProps) {
  const { t } = useI18n();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const anchorRef = useRef(anchor);
  anchorRef.current = anchor;

  const options: readonly MenuOption[] = [
    {
      value: 'system',
      label: t('lang.followSystem'),
      hint: localeMetaFor(systemLocale).nativeLabel,
    },
    ...SUPPORTED_LOCALES.map((loc) => ({
      value: loc.id as LanguagePreference,
      label: loc.nativeLabel,
    })),
  ];

  const selectedIndex = Math.max(
    0,
    options.findIndex((o) => o.value === preference)
  );
  const [focusIndex, setFocusIndex] = useState(selectedIndex);
  const [position, setPosition] = useState<CSSProperties | undefined>(undefined);

  useLayoutEffect(() => {
    if (!open || !anchor) return;
    const updatePosition = () => {
      const rect = anchor.getBoundingClientRect();
      const right = Math.max(8, window.innerWidth - rect.right);
      setPosition({
        top: Math.round(rect.bottom + ANCHOR_GAP),
        right: Math.round(right),
      });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [open, anchor]);

  useEffect(() => {
    if (!open) return;
    setFocusIndex(selectedIndex);
    if (!panelRef.current?.contains(document.activeElement)) {
      itemRefs.current[selectedIndex]?.focus();
    }
  }, [open, selectedIndex]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || anchor?.contains(target)) return;
      onClose();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [open, anchor, onClose]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      anchorRef.current?.focus();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      const activeIdx = itemRefs.current.findIndex((el) => el === document.activeElement);
      const current = activeIdx >= 0 ? activeIdx : focusIndex;
      let next = current;
      if (event.key === 'ArrowDown') next = (current + 1) % options.length;
      else if (event.key === 'ArrowUp') next = (current - 1 + options.length) % options.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = options.length - 1;
      setFocusIndex(next);
      itemRefs.current[next]?.focus();
    }
  };

  return (
    <Presence present={open}>
      <div
        ref={panelRef}
        id={id}
        className="language-menu motion-popover"
        role="menu"
        aria-label={t('lang.menuAriaLabel')}
        style={position}
        data-testid="language-menu"
        onKeyDown={handleKeyDown}
      >
        <div className="language-menu-header">
          <Globe size={12} aria-hidden="true" />
          <span>{t('lang.menuAriaLabel')}</span>
        </div>
        <div className="language-menu-list">
          {options.map((option, index) => {
            const checked = option.value === preference;
            return (
              <button
                key={option.value}
                ref={(node) => {
                  itemRefs.current[index] = node;
                }}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                tabIndex={index === focusIndex ? 0 : -1}
                className={checked ? 'language-menu-item is-selected' : 'language-menu-item'}
                data-testid={`language-option-${option.value}`}
                onFocus={() => setFocusIndex(index)}
                onClick={() => {
                  onSelect(option.value);
                  onClose();
                  anchorRef.current?.focus();
                }}
              >
                <span className="language-menu-item-main">
                  <span className="language-menu-item-label">{option.label}</span>
                  {option.hint ? <span className="language-menu-item-hint">{option.hint}</span> : null}
                </span>
                <span className="language-menu-item-check" aria-hidden="true">
                  {checked ? <Check size={13} strokeWidth={2.6} /> : null}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </Presence>
  );
}
