import { Contrast, Download, FolderPlus, Ghost, Loader2, Moon, Play, RefreshCw, Sun } from 'lucide-react';
import { useCallback, useId, useState } from 'react';
import type { MutableRefObject, Ref } from 'react';
import { createPortal } from 'react-dom';
import { formatShortcut } from '../lib/shortcuts';
import type { ThemeChoice } from '../lib/themes';
import type { PlatformKind } from '../rpc/types';
import { ThemePanel } from './ThemePanel';

const THEME_CHOICE_ICONS = { light: Sun, dark: Moon, system: Contrast, kiroween: Ghost } as const;

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === 'function') ref(value);
  else if (ref) (ref as MutableRefObject<T | null>).current = value;
}

interface ToolbarProps {
  /** 当前选中的主题选项（`choiceOf`）。 */
  themeChoice: ThemeChoice;
  /** 当前选项在注册表中的名称。 */
  themeLabel: string;
  /**
   * 在 ThemePanel 中选择了一项；`originRect` 为被点击卡片的矩形，用作主题过渡的原点（需求 3.6）。
   * 回调返回后面板立即关闭。
   */
  onSelectTheme: (choice: ThemeChoice, originRect: DOMRect) => void;
  /** 外观按钮，App 用其中心作为主题过渡的原点。 */
  appearanceButtonRef?: Ref<HTMLButtonElement>;
  onOpenAddCustom: () => void;
  onStartScan: () => void;
  onCheckUpdates?: () => void;
  hasScanResults: boolean;
  isScanning: boolean;
  isCleaning: boolean;
  isUpdating: boolean;
  platform: PlatformKind;
}

export function Toolbar({
  themeChoice,
  themeLabel,
  onSelectTheme,
  appearanceButtonRef,
  onOpenAddCustom,
  onStartScan,
  onCheckUpdates,
  hasScanResults,
  isScanning,
  isCleaning,
  isUpdating,
  platform,
}: ToolbarProps) {
  const AppearanceIcon = THEME_CHOICE_ICONS[themeChoice];
  const themePanelId = useId();
  const [themePanelOpen, setThemePanelOpen] = useState(false);
  // ThemePanel 需要锚点元素本身（定位、外部点击判断、关闭后归还焦点），因此用回调 ref 存入 state，
  // 同时转发给 App 的 ref（菜单触发的过渡以按钮中心为原点）。
  const [appearanceButton, setAppearanceButton] = useState<HTMLButtonElement | null>(null);
  const setAppearanceButtonRef = useCallback(
    (node: HTMLButtonElement | null) => {
      setAppearanceButton(node);
      assignRef(appearanceButtonRef, node);
    },
    [appearanceButtonRef]
  );
  const closeThemePanel = useCallback(() => setThemePanelOpen(false), []);
  const handleSelectTheme = useCallback(
    (choice: ThemeChoice, originRect: DOMRect) => {
      onSelectTheme(choice, originRect);
      // 立即关闭，让主题过渡在整个窗口上不被遮挡地播放（需求 3.6）。
      setThemePanelOpen(false);
    },
    [onSelectTheme]
  );

  return (
    <header className="top-toolbar" data-tauri-drag-region>
      {onCheckUpdates && (
        <button
          type="button"
          className="toolbar-btn"
          onClick={onCheckUpdates}
          disabled={isScanning || isCleaning || isUpdating}
          aria-label="检查更新"
          aria-busy={isUpdating}
        >
          {isUpdating ? <Loader2 size={14} className="spin-icon" /> : <Download size={14} />}
          <span>{isUpdating ? '更新处理中' : '检查更新'}</span>
        </button>
      )}
      <button
        type="button"
        className="toolbar-btn"
        ref={setAppearanceButtonRef}
        onClick={() => setThemePanelOpen((open) => !open)}
        title={`选择主题（当前：${themeLabel}）`}
        aria-haspopup="dialog"
        aria-expanded={themePanelOpen}
        aria-controls={themePanelOpen ? themePanelId : undefined}
        data-testid="toolbar-appearance"
      >
        <AppearanceIcon size={14} />
        <span>{themeLabel}</span>
      </button>
      {/* 渲染到 body：面板为 fixed 定位，避免受详情区层叠上下文影响。 */}
      {createPortal(
        <ThemePanel
          id={themePanelId}
          open={themePanelOpen}
          selectedChoice={themeChoice}
          anchor={appearanceButton}
          onSelect={handleSelectTheme}
          onClose={closeThemePanel}
        />,
        document.body
      )}

      <button
        type="button"
        className="toolbar-btn"
        onClick={onOpenAddCustom}
        title={`添加自定义目录 (${formatShortcut(platform, 'A', { shift: true })})`}
        data-testid="toolbar-add-custom"
      >
        <FolderPlus size={14} />
        <span>添加目录</span>
      </button>

      <button
        type="button"
        className="toolbar-btn icon-only"
        onClick={onStartScan}
        disabled={isScanning || isCleaning || isUpdating}
        aria-label={hasScanResults ? '重新扫描' : '开始扫描'}
        title={`${hasScanResults ? '重新扫描' : '开始扫描'} (${formatShortcut(platform, 'R')})`}
        data-testid="toolbar-scan"
      >
        {isScanning ? (
          <Loader2 size={14} className="spin-icon" />
        ) : hasScanResults ? (
          <RefreshCw size={14} />
        ) : (
          <Play size={14} />
        )}
      </button>
    </header>
  );
}
