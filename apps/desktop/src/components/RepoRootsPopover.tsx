import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Folder, FolderPlus, Plus, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { abbreviatePath } from '../lib/format';
import type { PlatformKind, RepoRootDTO } from '../rpc/types';

export interface RepoRootsPopoverProps {
  repoRoots: RepoRootDTO[];
  repoRootStatuses: Record<string, boolean>;
  platform: PlatformKind;
  disabled?: boolean;
  open?: boolean;
  onOpenChange?: (nextOpen: boolean) => void;
  onAddRepoRoot: (path: string) => Promise<void>;
  onRemoveRepoRoot: (id: string) => Promise<void>;
  onPickDirectory: (title: string) => Promise<string | null>;
  buttonTestId?: string;
  popoverTestId?: string;
  addButtonTestId?: string;
  errorTestId?: string;
}

export function RepoRootsPopover({
  repoRoots,
  repoRootStatuses,
  platform,
  disabled = false,
  open: controlledOpen,
  onOpenChange,
  onAddRepoRoot,
  onRemoveRepoRoot,
  onPickDirectory,
  buttonTestId = 'worktrees-scan-folders-btn',
  popoverTestId = 'worktrees-scan-folders-popover',
  addButtonTestId = 'worktrees-add-folder-btn',
  errorTestId = 'worktrees-folder-error',
}: RepoRootsPopoverProps) {
  const { t, localizeError } = useI18n();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const foldersOpen = controlledOpen ?? uncontrolledOpen;
  const setFoldersOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === 'function' ? next(foldersOpen) : next;
      if (controlledOpen === undefined) {
        setUncontrolledOpen(resolved);
      }
      onOpenChange?.(resolved);
    },
    [controlledOpen, foldersOpen, onOpenChange],
  );
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const anchorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!foldersOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (anchorRef.current && target && !anchorRef.current.contains(target)) {
        setFoldersOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFoldersOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [foldersOpen]);

  const handleAddFolderClick = useCallback(async () => {
    setFolderError(null);
    setFolderBusy(true);
    try {
      const picked = await onPickDirectory(t('worktrees.scanFolders.pickTitle'));
      if (!picked) return;
      await onAddRepoRoot(picked);
    } catch (err) {
      setFolderError(localizeError(err));
    } finally {
      setFolderBusy(false);
    }
  }, [localizeError, onAddRepoRoot, onPickDirectory, t]);

  const handleRemoveFolderClick = useCallback(
    async (id: string) => {
      setFolderError(null);
      setFolderBusy(true);
      try {
        await onRemoveRepoRoot(id);
      } catch (err) {
        setFolderError(localizeError(err));
      } finally {
        setFolderBusy(false);
      }
    },
    [localizeError, onRemoveRepoRoot],
  );

  return (
    <div className="worktrees-header-actions" ref={anchorRef}>
      <button
        type="button"
        className={`toolbar-btn worktrees-folders-btn ${foldersOpen ? 'active' : ''}`}
        onClick={() => {
          setFolderError(null);
          setFoldersOpen((open) => !open);
        }}
        data-testid={buttonTestId}
        aria-expanded={foldersOpen}
      >
        <FolderPlus size={14} />
        <span>{t('worktrees.scanFolders.button')}</span>
        {repoRoots.length > 0 && (
          <span className="worktrees-folders-count mono-num">{repoRoots.length}</span>
        )}
      </button>

      {foldersOpen && (
        <div className="worktrees-folders-popover" role="dialog" data-testid={popoverTestId}>
          <div className="worktrees-popover-head">
            <span className="worktrees-popover-title">{t('worktrees.scanFolders.title')}</span>
            <button
              type="button"
              className="toolbar-btn worktrees-popover-add"
              onClick={() => void handleAddFolderClick()}
              disabled={folderBusy || disabled}
              data-testid={addButtonTestId}
            >
              <Plus size={13} />
              <span>{t('worktrees.scanFolders.add')}</span>
            </button>
          </div>

          {folderError && (
            <div className="worktrees-popover-error" role="alert" data-testid={errorTestId}>
              <AlertTriangle size={13} style={{ flexShrink: 0 }} />
              <span>{folderError}</span>
            </div>
          )}

          {repoRoots.length === 0 ? (
            <div className="worktrees-popover-empty">{t('worktrees.scanFolders.empty')}</div>
          ) : (
            <div className="worktrees-popover-list">
              {repoRoots.map((root) => {
                const missing = repoRootStatuses[root.id] === false;
                return (
                  <div key={root.id} className="worktrees-popover-item" data-testid={`repo-root-${root.id}`}>
                    <Folder size={14} style={{ color: 'var(--cat-sessions)', flexShrink: 0 }} />
                    <div className="worktrees-popover-item-text">
                      <div className="worktrees-popover-item-name">
                        <span>{root.displayName}</span>
                        {missing && (
                          <span className="worktrees-missing-tag">{t('worktrees.scanFolders.missing')}</span>
                        )}
                      </div>
                      <div className="worktrees-popover-item-path mono-path" title={root.path}>
                        {abbreviatePath(root.path, platform)}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="row-action-btn"
                      onClick={() => void handleRemoveFolderClick(root.id)}
                      disabled={folderBusy || disabled}
                      aria-label={t('worktrees.scanFolders.removeAria', { name: root.displayName })}
                      data-testid={`remove-repo-root-${root.id}`}
                    >
                      <X size={13} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
