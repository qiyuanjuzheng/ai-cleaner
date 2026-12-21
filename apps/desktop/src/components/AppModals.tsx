import { lazy, Suspense } from 'react';
import { FullTitleModal } from './FullTitleModal';
import { Presence, useRetainedValue } from './Presence';
import { RiskConfirmDialog } from './RiskConfirmDialog';
import { SeasonalInvitationDialog } from './SeasonalInvitationDialog';
import { TrashConfirmationModal } from './TrashConfirmationModal';
import type { UpdateAvailableResult } from './UpdateModal';
import { CoreClient, CoreRpcError } from '../rpc/client';
import type {
  CleanableItemDTO,
  ClientSummaryDTO,
  PlatformKind,
  TrashPreviewResponse,
} from '../rpc/types';

const UninstallDialog = lazy(() =>
  import('./UninstallDialog').then((module) => ({ default: module.UninstallDialog })),
);
const UpdateModal = lazy(() =>
  import('./UpdateModal').then((module) => ({ default: module.UpdateModal })),
);

export interface AppModalsProps {
  core: CoreClient;
  scanId: string | null;
  platform: PlatformKind;
  pendingRiskItem: CleanableItemDTO | null;
  onCancelRisk: () => void;
  onConfirmRisk: () => void;
  trashPreview: TrashPreviewResponse | null;
  isCleaning: boolean;
  trashStaleError: string | null;
  onCancelTrashPreview: () => void;
  onExecuteTrash: (acknowledgedRisk: boolean) => void;
  onRefreshTrashPreview: () => void;
  inspectedItem: CleanableItemDTO | null;
  onCloseInspectedItem: () => void;
  onCopyText: (text: string) => void;
  onRevealItem: (item: CleanableItemDTO) => void;
  uninstallTargetClient: ClientSummaryDTO | null;
  onCloseUninstall: () => void;
  onUninstallRevision: (rev: number) => void;
  onRefreshReportSnapshot: (scanId: string) => Promise<void>;
  onRefreshHistory: () => Promise<void>;
  onRefreshDiskCapacity: () => Promise<void>;
  onCoreError: (err: unknown) => void;
  updatesEnabled: boolean;
  updateInfo: UpdateAvailableResult | null;
  isInstallingUpdate: boolean;
  onInstallUpdate: () => void;
  onCloseUpdate: () => void;
  seasonalInvitationShown: boolean;
  onAcceptSeasonalInvitation: (origin: { x: number; y: number }) => void;
  onDismissSeasonalInvitation: () => void;
}

export function AppModals({
  core,
  scanId,
  platform,
  pendingRiskItem,
  onCancelRisk,
  onConfirmRisk,
  trashPreview,
  isCleaning,
  trashStaleError,
  onCancelTrashPreview,
  onExecuteTrash,
  onRefreshTrashPreview,
  inspectedItem,
  onCloseInspectedItem,
  onCopyText,
  onRevealItem,
  uninstallTargetClient,
  onCloseUninstall,
  onUninstallRevision,
  onRefreshReportSnapshot,
  onRefreshHistory,
  onRefreshDiskCapacity,
  onCoreError,
  updatesEnabled,
  updateInfo,
  isInstallingUpdate,
  onInstallUpdate,
  onCloseUpdate,
  seasonalInvitationShown,
  onAcceptSeasonalInvitation,
  onDismissSeasonalInvitation,
}: AppModalsProps) {
  // 模态框关闭时数据立即清空；保留最后的内容供退出动画期间显示。
  const retainedRiskItem = useRetainedValue(pendingRiskItem);
  const retainedTrashPreview = useRetainedValue(trashPreview);
  const retainedInspectedItem = useRetainedValue(inspectedItem);
  const retainedUninstallClient = useRetainedValue(uninstallTargetClient);

  return (
    <>
      {/* 模态框经 Presence 先播放退出动画再卸载；退出期间用保留的数据继续显示原内容（需求 9.5、9.6）。 */}
      <Presence present={pendingRiskItem !== null}>
        {retainedRiskItem && (
          <RiskConfirmDialog
            item={retainedRiskItem}
            platform={platform}
            onCancel={onCancelRisk}
            onConfirm={onConfirmRisk}
          />
        )}
      </Presence>

      <Presence present={trashPreview !== null}>
        {retainedTrashPreview && (
          <TrashConfirmationModal
            preview={retainedTrashPreview}
            platform={platform}
            isExecuting={isCleaning}
            staleError={trashStaleError}
            onCancel={onCancelTrashPreview}
            onConfirm={onExecuteTrash}
            onRefreshPreview={onRefreshTrashPreview}
          />
        )}
      </Presence>

      <Presence present={inspectedItem !== null}>
        {retainedInspectedItem && (
          <FullTitleModal
            item={retainedInspectedItem}
            platform={platform}
            onClose={onCloseInspectedItem}
            onCopyText={onCopyText}
            onReveal={onRevealItem}
          />
        )}
      </Presence>

      <Suspense fallback={null}>
        <Presence present={uninstallTargetClient !== null}>
          {retainedUninstallClient && (
            <UninstallDialog
              client={retainedUninstallClient}
              platform={platform}
              onPreview={(params) => core.previewUninstall(params)}
              onExecute={async (params) => {
                const res = await core.executeUninstall(params);
                if (typeof res.reportRevision === 'number') {
                  onUninstallRevision(res.reportRevision);
                }
                if (res.historyError) {
                  onCoreError(new CoreRpcError(res.historyError));
                }
                if (scanId) {
                  void onRefreshReportSnapshot(scanId);
                }
                void onRefreshHistory();
                void onRefreshDiskCapacity();
                return res;
              }}
              onCopyText={onCopyText}
              onClose={onCloseUninstall}
            />
          )}
        </Presence>
      </Suspense>

      <Suspense fallback={null}>
        <Presence present={updatesEnabled && updateInfo !== null}>
          {updateInfo && (
            <UpdateModal
              info={updateInfo}
              isInstalling={isInstallingUpdate}
              onInstall={onInstallUpdate}
              onClose={onCloseUpdate}
            />
          )}
        </Presence>
      </Suspense>

      {/* Kiroween 季节邀请：状态机在 ThemeController 中，扫描/清理期间推迟（需求 7.10、7.14）。 */}
      <Presence present={seasonalInvitationShown}>
        <SeasonalInvitationDialog
          onAccept={onAcceptSeasonalInvitation}
          onDismiss={onDismissSeasonalInvitation}
        />
      </Presence>
    </>
  );
}
