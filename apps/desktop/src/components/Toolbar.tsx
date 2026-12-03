import { ChevronDown, Contrast, Ghost, Globe, Loader2, Moon, RefreshCw, Sun } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { localeMetaFor, useI18n } from '../i18n';
import { formatShortcut } from '../lib/shortcuts';
import type { ColorScheme, ThemeChoice } from '../lib/themes';
import type { PlatformKind } from '../rpc/types';
import { LanguageMenu } from './LanguageMenu';
import { ThemePanel } from './ThemePanel';

const THEME_CHOICE_ICONS = { light: Sun, dark: Moon, system: Contrast, kiroween: Ghost } as const;

interface ToolbarProps {
  /** 当前选中的主题选项（`choiceOf`）。 */
  themeChoice: ThemeChoice;
  /** 当前选项在注册表中的名称。 */
  themeLabel: string;
  /** 当前实际生效的明暗方案，供「跟随系统」在面板顶栏展示实时解析结果。 */
  effectiveScheme?: ColorScheme;
  /**
   * 在 ThemePanel 中选择了一项；`originRect` 为被点击卡片的矩形，用作主题过渡的原点（需求 3.6）。
   * 回调返回后面板立即关闭。
   */
  onSelectTheme: (choice: ThemeChoice, originRect: DOMRect) => void;
  onStartScan: () => void;
  hasScanResults: boolean;
  isScanning: boolean;
  isCleaning: boolean;
  isUpdating: boolean;
  platform: PlatformKind;
  extensionAction?: ReactNode;
}

export function Toolbar({
  themeChoice,
  themeLabel,
  effectiveScheme,
  onSelectTheme,
  onStartScan,
  hasScanResults,
  isScanning,
  isCleaning,
  isUpdating,
  platform,
  extensionAction,
}: ToolbarProps) {
  const { preference, locale, systemLocale, setLanguage, t } = useI18n();
  const AppearanceIcon = THEME_CHOICE_ICONS[themeChoice];
  const themePanelId = useId();
  const languageMenuId = useId();
  const [themePanelOpen, setThemePanelOpen] = useState(false);
  const [languageMenuOpen, setLanguageMenuOpen] = useState(false);
  // 首次挂载不触发图标切换动画，只在用户切换主题后播放情境入场。
  const prevChoiceRef = useRef(themeChoice);
  const [iconEpoch, setIconEpoch] = useState(0);
  useEffect(() => {
    if (prevChoiceRef.current !== themeChoice) {
      prevChoiceRef.current = themeChoice;
      setIconEpoch((n) => n + 1);
    }
  }, [themeChoice]);
  // ThemePanel / LanguageMenu 需要锚点元素本身（定位、外部点击判断、关闭后归还焦点），因此用回调 ref 存入 state。
  const [appearanceButton, setAppearanceButton] = useState<HTMLButtonElement | null>(null);
  const [languageButton, setLanguageButton] = useState<HTMLButtonElement | null>(null);
  const closeThemePanel = useCallback(() => setThemePanelOpen(false), []);
  const closeLanguageMenu = useCallback(() => setLanguageMenuOpen(false), []);
  // 面板被整个卸载（而不是仅 open=false）时没有退出动画。
  const [themePanelSuppressed, setThemePanelSuppressed] = useState(false);
  /**
   * 同步卸载面板并把焦点还给外观按钮：主题过渡的旧快照在 `startViewTransition` 之后的下一帧拍摄，
   * 面板必须在那之前已从 DOM 中移除，否则它会被拍进旧快照，或在揭示期间播放退出动画。
   * Esc / 点击外部仍走带退出动画的 `closeThemePanel`。
   */
  const dismissThemePanelNow = useCallback(() => {
    flushSync(() => {
      setThemePanelOpen(false);
      setThemePanelSuppressed(true);
    });
    appearanceButton?.focus({ preventScroll: true });
    // 面板已卸载；恢复挂载 ThemePanel（open=false 时它不渲染任何内容）。
    setThemePanelSuppressed(false);
  }, [appearanceButton]);
  const handleSelectTheme = useCallback(
    (choice: ThemeChoice, originRect: DOMRect) => {
      // 先移除面板，再启动主题过渡（需求 3.6）：过渡在整个窗口上不被遮挡地播放。
      dismissThemePanelNow();
      onSelectTheme(choice, originRect);
    },
    [dismissThemePanelNow, onSelectTheme]
  );

  const activeLocaleMeta = localeMetaFor(locale);
  const languageCurrentLabel =
    preference === 'system'
      ? t('lang.followSystemDetail', { resolved: activeLocaleMeta.nativeLabel })
      : activeLocaleMeta.nativeLabel;

  return (
    <header className="top-toolbar" data-tauri-drag-region>
      <button
        type="button"
        className="toolbar-btn"
        ref={setLanguageButton}
        onClick={() => {
          setThemePanelOpen(false);
          setLanguageMenuOpen((open) => !open);
        }}
        title={t('lang.switchTitle', { current: languageCurrentLabel })}
        aria-haspopup="menu"
        aria-expanded={languageMenuOpen}
        aria-controls={languageMenuOpen ? languageMenuId : undefined}
        data-testid="toolbar-language"
      >
        <Globe size={14} aria-hidden="true" />
        <span>{activeLocaleMeta.shortLabel}</span>
        <ChevronDown size={11} aria-hidden="true" style={{ opacity: 0.7 }} />
      </button>
      {createPortal(
        <LanguageMenu
          id={languageMenuId}
          open={languageMenuOpen}
          preference={preference}
          systemLocale={systemLocale}
          anchor={languageButton}
          onSelect={setLanguage}
          onClose={closeLanguageMenu}
        />,
        document.body
      )}

      <button
        type="button"
        className={`toolbar-btn theme-trigger-btn${themePanelOpen ? ' is-open' : ''}`}
        ref={setAppearanceButton}
        onClick={() => {
          setLanguageMenuOpen(false);
          setThemePanelOpen((open) => !open);
        }}
        title={t('toolbar.themeTitle', { label: themeLabel })}
        aria-haspopup="dialog"
        aria-expanded={themePanelOpen}
        aria-controls={themePanelOpen ? themePanelId : undefined}
        data-theme-choice={themeChoice}
        data-testid="toolbar-appearance"
      >
        <span
          key={iconEpoch > 0 ? `${themeChoice}-${iconEpoch}` : 'initial'}
          className={`theme-trigger-icon is-${themeChoice}${iconEpoch > 0 ? ' is-entering' : ''}`}
          aria-hidden="true"
        >
          <span className="theme-trigger-icon-glyph">
            <AppearanceIcon size={14} />
          </span>
        </span>
        <span className="theme-trigger-label">{themeLabel}</span>
        <ChevronDown size={12} className="theme-trigger-chevron" aria-hidden="true" />
      </button>
      {/* 渲染到 body：面板为 fixed 定位，避免受详情区层叠上下文影响。 */}
      {createPortal(
        !themePanelSuppressed && (
        <ThemePanel
          id={themePanelId}
          open={themePanelOpen}
          selectedChoice={themeChoice}
          effectiveScheme={effectiveScheme}
          anchor={appearanceButton}
          onSelect={handleSelectTheme}
          onClose={closeThemePanel}
        />
        ),
        document.body
      )}

      {hasScanResults && (
        <button
          type="button"
          className="toolbar-btn icon-only"
          onClick={onStartScan}
          disabled={isScanning || isCleaning || isUpdating}
          aria-label={t('toolbar.rescan')}
          title={t('toolbar.rescanWithShortcut', { shortcut: formatShortcut(platform, 'R') })}
          data-testid="toolbar-scan"
        >
          {isScanning ? <Loader2 size={14} className="spin-icon" /> : <RefreshCw size={14} />}
        </button>
      )}
      {extensionAction}
    </header>
  );
}
