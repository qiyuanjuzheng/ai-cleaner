import type { CleanableItemDTO } from '../rpc/types';

export type WorktreeStatusKind =
  | 'clean'
  | 'dirty'
  | 'unmerged'
  | 'dirtyAndUnmerged'
  | 'unknown'
  | 'protected';

export function classifyWorktreeStatus(item: CleanableItemDTO): WorktreeStatusKind {
  if (item.hardProtectionReason) return 'protected';
  switch (item.safetyNoteMessage?.key) {
    case 'core.workspace.uncommittedChanges':
    case 'core.workspace.repoUncommittedChanges':
      return 'dirty';
    case 'core.workspace.unmergedCommits':
    case 'core.workspace.repoUnmergedCommits':
      return 'unmerged';
    case 'core.workspace.dirtyAndUnmerged':
    case 'core.workspace.repoDirtyAndUnmerged':
      return 'dirtyAndUnmerged';
    case 'core.workspace.repoStatusUnknown':
      return 'unknown';
    default:
      return 'clean';
  }
}
