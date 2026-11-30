import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  ClientSummaryDTO,
  UninstallExecuteResponse,
  UninstallPreviewResponse,
} from '../rpc/types';
import { UninstallDialog } from './UninstallDialog';

const cursorClient: ClientSummaryDTO = {
  id: 'cursor',
  name: 'Cursor',
  symbolName: 'cursorarrow',
  accentToken: 'cursor',
  kind: 'builtInClient',
  itemCount: 2,
  totalSizeBytes: 2048,
  recommendedSizeBytes: 1024,
  reviewSuggestedSizeBytes: 1024,
  protectedSizeBytes: 512,
  install: { installed: true, running: false },
};

function makePreview(overrides: Partial<UninstallPreviewResponse['plan']> = {}, token: string | null = 'TOK-1'): UninstallPreviewResponse {
  return {
    confirmationToken: token,
    plan: {
      clientId: 'cursor',
      clientName: 'Cursor',
      includeUserData: false,
      includeCredentials: false,
      totalBytes: 6000,
      isExecutable: token !== null,
      entries: [
        {
          id: 'app:cursor-app:0',
          kind: 'appBundle',
          tier: 'app',
          displayName: 'Cursor',
          path: '/Applications/Cursor.app',
          commandLine: null,
          sizeBytes: 5000,
          fileCount: 10,
          isDirectory: true,
          isPackage: false,
        },
        {
          id: 'rule:cursor-cache',
          kind: 'data',
          tier: 'residual',
          displayName: '缓存',
          path: '/Users/test/Library/Caches/Cursor',
          commandLine: null,
          sizeBytes: 1000,
          fileCount: 3,
          isDirectory: true,
          isPackage: false,
        },
      ],
      skipped: [],
      blockers: [],
      warnings: [],
      ...overrides,
    },
  };
}

describe('UninstallDialog', () => {
  it('loads default preview and executes uninstall then closes with didUninstall=true', async () => {
    const onPreview = vi.fn().mockResolvedValue(makePreview());
    const execResult: UninstallExecuteResponse = {
      result: {
        clientId: 'cursor',
        clientName: 'Cursor',
        trashed: [
          {
            entry: makePreview().plan.entries[0],
            resultingTrashPath: '/Users/test/.Trash/Cursor.app',
            trashedBytes: 5000,
          },
        ],
        packageOutcomes: [],
        skipped: [],
        failed: [],
        freedBytes: 5000,
        hasFailures: false,
        completedAt: '2026-11-30T00:00:00Z',
      },
    };
    const onExecute = vi.fn().mockResolvedValue(execResult);
    const onClose = vi.fn();

    render(
      <UninstallDialog
        client={cursorClient}
        platform="macos"
        onPreview={onPreview}
        onExecute={onExecute}
        onCopyText={vi.fn()}
        onClose={onClose}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('uninstall-entry-list')).toBeTruthy();
    });
    expect(onPreview).toHaveBeenCalledWith({
      clientId: 'cursor',
      includeUserData: false,
      includeCredentials: false,
    });

    const confirmBtn = screen.getByTestId('uninstall-confirm-btn') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(screen.getByTestId('uninstall-done-btn')).toBeTruthy();
    });
    expect(onExecute).toHaveBeenCalledWith({
      confirmationToken: 'TOK-1',
      acknowledgedDataLoss: false,
    });

    fireEvent.click(screen.getByTestId('uninstall-done-btn'));
    expect(onClose).toHaveBeenCalledWith(true);
  });

  it('disables confirm when client is running and lets user recheck', async () => {
    const blockedPreview = makePreview(
      {
        isExecutable: false,
        blockers: [
          {
            kind: 'running',
            process: '/Applications/Cursor.app/Contents/MacOS/Cursor',
            message: '客户端仍在运行，请先退出后再卸载',
          },
        ],
      },
      null
    );
    const onPreview = vi.fn().mockResolvedValueOnce(blockedPreview).mockResolvedValueOnce(makePreview());

    render(
      <UninstallDialog
        client={cursorClient}
        platform="macos"
        onPreview={onPreview}
        onExecute={vi.fn()}
        onCopyText={vi.fn()}
        onClose={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('uninstall-blockers')).toBeTruthy();
    });
    expect((screen.getByTestId('uninstall-confirm-btn') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId('uninstall-recheck-btn'));
    await waitFor(() => {
      expect((screen.getByTestId('uninstall-confirm-btn') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(onPreview).toHaveBeenCalledTimes(2);
  });

  it('requires double confirmation (checkbox + client name) when credentials tier is selected', async () => {
    const onPreview = vi.fn().mockImplementation(async ({ includeUserData, includeCredentials }) =>
      makePreview({ includeUserData, includeCredentials })
    );
    const onExecute = vi.fn().mockResolvedValue({
      result: {
        clientId: 'cursor',
        clientName: 'Cursor',
        trashed: [],
        packageOutcomes: [],
        skipped: [],
        failed: [],
        freedBytes: 0,
        hasFailures: false,
        completedAt: '2026-11-30T00:00:00Z',
      },
    });

    render(
      <UninstallDialog
        client={cursorClient}
        platform="macos"
        onPreview={onPreview}
        onExecute={onExecute}
        onCopyText={vi.fn()}
        onClose={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('uninstall-entry-list')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('uninstall-toggle-credentials'));

    await waitFor(() => {
      expect(screen.getByTestId('uninstall-credentials-confirm')).toBeTruthy();
    });

    const confirmBtn = screen.getByTestId('uninstall-confirm-btn') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.click(screen.getByTestId('uninstall-ack-dataloss'));
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.change(screen.getByTestId('uninstall-confirm-name-input'), { target: { value: 'Cursor' } });
    expect(confirmBtn.disabled).toBe(false);

    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(onExecute).toHaveBeenCalledWith({
        confirmationToken: 'TOK-1',
        acknowledgedDataLoss: true,
      });
    });
  });
});
