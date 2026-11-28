import { Contrast, Download, FolderPlus, Ghost, Loader2, Moon, Play, RefreshCw, Sun } from 'lucide-react';
import type { Ref } from 'react';
import { formatShortcut } from '../lib/shortcuts';
import type { ThemeChoice } from '../lib/themes';
import type { PlatformKind } from '../rpc/types';

const THEME_CHOICE_ICONS = { light: Sun, dark: Moon, system: Contrast, kiroween: Ghost } as const;

interface ToolbarProps {
  /** 当前选中的主题选项（`choiceOf`）。 */
  themeChoice: ThemeChoice;
  /** 当前选项在注册表中的名称。 */
  themeLabel: string;
  /** 外观入口：暂按注册表顺序选择下一项，任务 7 换为 ThemePanel。 */
  onSelectNextTheme: () => void;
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
  onSelectNextTheme,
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
        ref={appearanceButtonRef}
        onClick={onSelectNextTheme}
        title={`切换主题（当前：${themeLabel}）`}
        data-testid="toolbar-appearance"
      >
        <AppearanceIcon size={14} />
        <span>{themeLabel}</span>
      </button>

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
