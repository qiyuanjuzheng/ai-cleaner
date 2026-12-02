import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider, setPluginLocaleCatalog } from '../i18n';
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
  afterEach(() => {
    setPluginLocaleCatalog([]);
  });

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

  it('uses localized plugin client name in English mode for title, placeholder, and credential confirmation', async () => {
    const CJK_RE = /[\u4e00-\u9fff]/;
    setPluginLocaleCatalog([
      {
        id: 'starlight-ai',
        kind: 'client',
        version: '1.0.0',
        name: '星辰助手',
        description: '星辰 AI 桌面客户端',
        enabled: true,
        status: 'active',
        trustTier: 'officialRegistry',
        tampered: false,
        ruleCount: 1,
        droppedRules: [],
        hasUninstall: true,
        uninstallActive: true,
        locales: {
          en: {
            name: 'Starlight Assistant',
            description: 'Starlight AI Desktop Client',
            rules: {},
            installEntries: {
              'starlight-app': 'Starlight Assistant App',
            },
          },
        },
      },
    ]);

    const pluginClient: ClientSummaryDTO = {
      id: 'starlight-ai',
      name: '星辰助手',
      symbolName: 'sparkles',
      accentToken: 'starlight-ai',
      kind: 'builtInClient',
      itemCount: 1,
      totalSizeBytes: 4096,
      recommendedSizeBytes: 4096,
      reviewSuggestedSizeBytes: 0,
      protectedSizeBytes: 0,
      install: { installed: true, running: false },
    };

    const makePluginPreview = (includeUserData: boolean, includeCredentials: boolean): UninstallPreviewResponse => ({
      confirmationToken: 'TOK-PLUGIN',
      plan: {
        clientId: 'starlight-ai',
        clientName: '星辰助手',
        includeUserData,
        includeCredentials,
        totalBytes: 4096,
        isExecutable: true,
        entries: [
          {
            id: 'app:starlight-app:0',
            kind: 'appBundle',
            tier: 'app',
            displayName: '星辰助手应用',
            path: '/Applications/Starlight.app',
            commandLine: null,
            sizeBytes: 4096,
            fileCount: 5,
            isDirectory: true,
            isPackage: false,
          },
        ],
        skipped: [],
        blockers: [],
        warnings: [],
      },
    });

    const onPreview = vi
      .fn()
      .mockImplementation(async ({ includeUserData, includeCredentials }) =>
        makePluginPreview(includeUserData, includeCredentials)
      );
    const onExecute = vi.fn().mockResolvedValue({
      result: {
        clientId: 'starlight-ai',
        clientName: '星辰助手',
        trashed: [
          {
            entry: makePluginPreview(true, true).plan.entries[0],
            resultingTrashPath: '/Users/test/.Trash/Starlight.app',
            trashedBytes: 4096,
          },
        ],
        packageOutcomes: [],
        skipped: [],
        failed: [],
        freedBytes: 4096,
        hasFailures: false,
        completedAt: '2026-12-01T00:00:00Z',
      },
    } satisfies UninstallExecuteResponse);

    render(
      <LocaleProvider initialPreference="en">
        <UninstallDialog
          client={pluginClient}
          platform="macos"
          onPreview={onPreview}
          onExecute={onExecute}
          onCopyText={vi.fn()}
          onClose={vi.fn()}
        />
      </LocaleProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('uninstall-entry-list')).toBeTruthy();
    });

    const heading = screen.getByRole('heading', { level: 3 });
    expect(heading.textContent).toContain('Starlight Assistant');
    expect(heading.textContent ?? '').not.toMatch(CJK_RE);

    fireEvent.click(screen.getByTestId('uninstall-toggle-credentials'));
    await waitFor(() => {
      expect(screen.getByTestId('uninstall-credentials-confirm')).toBeTruthy();
    });

    const nameInput = screen.getByTestId('uninstall-confirm-name-input') as HTMLInputElement;
    expect(nameInput.placeholder).toContain('Starlight Assistant');
    expect(nameInput.placeholder).not.toMatch(CJK_RE);

    fireEvent.click(screen.getByTestId('uninstall-ack-dataloss'));
    const confirmBtn = screen.getByTestId('uninstall-confirm-btn') as HTMLButtonElement;

    // Raw Chinese manifest name must NOT match in English mode
    fireEvent.change(nameInput, { target: { value: '星辰助手' } });
    expect(confirmBtn.disabled).toBe(true);

    // Localized English name MUST enable confirmation
    fireEvent.change(nameInput, { target: { value: 'Starlight Assistant' } });
    expect(confirmBtn.disabled).toBe(false);

    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(screen.getByTestId('uninstall-done-btn')).toBeTruthy();
    });
    expect(onExecute).toHaveBeenCalledWith({
      confirmationToken: 'TOK-PLUGIN',
      acknowledgedDataLoss: true,
    });

    const doneHeading = screen.getByRole('heading', { level: 3 });
    expect(doneHeading.textContent).toContain('Starlight Assistant');
    expect(doneHeading.textContent ?? '').not.toMatch(CJK_RE);
  });
});
