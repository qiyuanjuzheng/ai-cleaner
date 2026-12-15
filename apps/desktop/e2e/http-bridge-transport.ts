import { CoreRpcError, type CoreTransport } from '../src/rpc/client';
import type { CoreNotification, MenuActionId, PlatformKind, RpcErrorPayload } from '../src/rpc/types';

function detectBrowserPlatform(): PlatformKind {
  if (typeof navigator === 'undefined') return 'macos';
  const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase();
  if (ua.includes('win')) return 'windows';
  if (ua.includes('linux')) return 'linux';
  return 'macos';
}

export class HttpBridgeTransport implements CoreTransport {
  async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch('/rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params }),
    });
    const payload = (await res.json()) as { result?: T; error?: RpcErrorPayload };
    if (payload.error) {
      throw new CoreRpcError(payload.error);
    }
    return payload.result as T;
  }

  onNotification(listener: (notification: CoreNotification) => void): () => void {
    const source = new EventSource('/events');
    source.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data) as CoreNotification;
        listener(parsed);
      } catch {
        // ignore malformed bridge event
      }
    };
    return () => source.close();
  }

  onMenuAction(_listener: (action: MenuActionId) => void): () => void {
    return () => {};
  }

  async revealScanItem(scanId: string, itemId: string): Promise<void> {
    await fetch('/reveal-scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scanId, itemId }),
    });
  }

  /** AICL-69：记录头部文件夹按钮请求的工作区路径，供 e2e 断言；不做真实打开。 */
  async revealWorkspacePath(path: string): Promise<void> {
    await fetch('/reveal-workspace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
  }

  async revealExcludedItem(recordId: string): Promise<void> {
    await fetch('/reveal-excluded', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recordId }),
    });
  }

  async revealInventoryItem(entryId: string): Promise<void> {
    const res = await fetch('/reveal-inventory', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryId }),
    });
    if (!res.ok) {
      const payload = (await res.json().catch(() => ({}))) as { error?: RpcErrorPayload };
      if (payload.error) {
        throw new CoreRpcError(payload.error);
      }
    }
  }

  async pickDirectory(): Promise<string | null> {
    return null;
  }

  async getHostPlatform(): Promise<PlatformKind> {
    try {
      const res = await fetch('/platform');
      const data = (await res.json()) as { platform?: PlatformKind };
      return data.platform ?? detectBrowserPlatform();
    } catch {
      return detectBrowserPlatform();
    }
  }
}
