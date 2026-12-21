import type { DevCacheToolID } from '../rpc/types';

const DEV_CACHE_TOOL_IDS: ReadonlySet<string> = new Set<DevCacheToolID>([
  'uv',
  'pnpm',
  'homebrew',
  'pip',
  'npm',
  'yarn',
  'bun',
  'cargo',
  'cargoTarget',
]);

export function parseDevCacheClientId(clientId: string): DevCacheToolID | null {
  if (!clientId.startsWith('devcache:')) return null;
  const raw = clientId.slice('devcache:'.length);
  return DEV_CACHE_TOOL_IDS.has(raw) ? (raw as DevCacheToolID) : null;
}

export function devCacheToolAccent(toolID: DevCacheToolID): string {
  switch (toolID) {
    case 'uv':
      return 'var(--chart-4)';
    case 'pnpm':
      return 'var(--fill-caution)';
    case 'homebrew':
      return 'var(--chart-5)';
    case 'pip':
      return 'var(--fill-link)';
    case 'npm':
      return 'var(--fill-risk)';
    case 'yarn':
      return 'var(--chart-2)';
    case 'bun':
      return 'var(--chart-3)';
    case 'cargo':
    case 'cargoTarget':
      return 'var(--chart-1)';
  }
}

export interface DevToolIconProps {
  toolID: DevCacheToolID;
  size?: number;
}

function renderGlyph(toolID: DevCacheToolID) {
  switch (toolID) {
    case 'uv':
      // Crisp geometric lightning/uv mark
      return (
        <svg viewBox="0 0 24 24" width="72%" height="72%" fill="none" aria-hidden="true">
          <path
            d="M4.5 7.5v5.8a3.2 3.2 0 0 0 6.4 0V7.5"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M13.5 7.5l3 9 3-9"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'pnpm':
      // Iconic pnpm 4-block grid mark
      return (
        <svg viewBox="0 0 24 24" width="70%" height="70%" fill="currentColor" aria-hidden="true">
          <rect x="3" y="3" width="5.2" height="5.2" rx="1" />
          <rect x="9.4" y="3" width="5.2" height="5.2" rx="1" />
          <rect x="15.8" y="3" width="5.2" height="5.2" rx="1" />
          <rect x="15.8" y="9.4" width="5.2" height="5.2" rx="1" />
          <rect x="9.4" y="9.4" width="5.2" height="5.2" rx="1" opacity="0.65" />
          <rect x="3" y="15.8" width="5.2" height="5.2" rx="1" opacity="0.65" />
          <rect x="9.4" y="15.8" width="5.2" height="5.2" rx="1" opacity="0.65" />
          <rect x="15.8" y="15.8" width="5.2" height="5.2" rx="1" opacity="0.65" />
        </svg>
      );
    case 'homebrew':
      // Homebrew mug glyph
      return (
        <svg viewBox="0 0 24 24" width="72%" height="72%" fill="none" aria-hidden="true">
          <path
            d="M5.5 9h10v9.5a2 2 0 0 1-2 2h-6a2 2 0 0 1-2-2V9Z"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinejoin="round"
          />
          <path
            d="M15.5 11h2a2.2 2.2 0 0 1 0 4.4h-2"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
          <path
            d="M6.2 9a2.5 2.5 0 0 1 2.3-3.5 3 3 0 0 1 4.5-1 2.4 2.4 0 0 1 2.5 4.5"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'pip':
      // Python package cube mark
      return (
        <svg viewBox="0 0 24 24" width="72%" height="72%" fill="none" aria-hidden="true">
          <path
            d="M12 3.5 19.5 7.7v8.6L12 20.5 4.5 16.3V7.7L12 3.5Z"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinejoin="round"
          />
          <path
            d="M4.5 7.7 12 12l7.5-4.3M12 12v8.5"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'npm':
      // Classic npm bold block mark
      return (
        <svg viewBox="0 0 24 24" width="72%" height="72%" fill="none" aria-hidden="true">
          <rect x="3.5" y="6" width="17" height="12" rx="2" stroke="currentColor" strokeWidth="2.1" />
          <path
            d="M8.5 17.5V10.5h3.5v7M15.5 10.5v4"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'yarn':
      // Yarn ball glyph
      return (
        <svg viewBox="0 0 24 24" width="72%" height="72%" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="2" />
          <path
            d="M6.2 9.5c3.5.3 6.8 2.3 9.2 6.2M8.8 5.4c3.4 2.3 5.5 5.6 6.2 10.2M5.5 14.8c2.8-2.2 6.5-3.4 11.2-3.4"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'bun':
      // Bun dumpling silhouette
      return (
        <svg viewBox="0 0 24 24" width="74%" height="74%" fill="none" aria-hidden="true">
          <path
            d="M12 5.2c4.8 0 8.5 3.3 8.5 7.3 0 3.4-3.2 5.8-8.5 5.8s-8.5-2.4-8.5-5.8c0-4 3.7-7.3 8.5-7.3Z"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinejoin="round"
          />
          <circle cx="9.2" cy="12.6" r="1.15" fill="currentColor" />
          <circle cx="14.8" cy="12.6" r="1.15" fill="currentColor" />
          <path
            d="M10.7 14.7c.5.5 2.1.5 2.6 0"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'cargo':
    case 'cargoTarget':
      // Cargo crate + diagonal brace mark
      return (
        <svg viewBox="0 0 24 24" width="72%" height="72%" fill="none" aria-hidden="true">
          <rect x="4" y="4" width="16" height="16" rx="2.5" stroke="currentColor" strokeWidth="2" />
          <path
            d="M4 9.5h16M4 14.5h16M9.5 4v16M14.5 4v16"
            stroke="currentColor"
            strokeWidth="1.5"
            opacity="0.7"
          />
          <path d="M8.5 15.5 15.5 8.5" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
        </svg>
      );
  }
}

export function DevToolIcon({ toolID, size = 20 }: DevToolIconProps) {
  const accent = devCacheToolAccent(toolID);
  const radius = Math.max(5, Math.round(size * 0.26));

  return (
    <span
      data-testid={`devtool-icon-${toolID}`}
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        background: `color-mix(in srgb, ${accent} 16%, transparent)`,
        border: `1px solid color-mix(in srgb, ${accent} 28%, transparent)`,
        color: accent,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      {renderGlyph(toolID)}
    </span>
  );
}
