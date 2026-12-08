import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { DevCacheToolID } from '../rpc/types';
import { ClientLogo } from './ClientLogo';
import { DevToolIcon, parseDevCacheClientId } from './DevToolIcon';

const ALL_TOOL_IDS: DevCacheToolID[] = [
  'uv',
  'pnpm',
  'homebrew',
  'pip',
  'npm',
  'yarn',
  'bun',
  'cargo',
  'cargoTarget',
];

describe('DevToolIcon & ClientLogo integration', () => {
  it('renders an SVG icon for every DevCacheToolID', () => {
    for (const toolID of ALL_TOOL_IDS) {
      const { unmount } = render(<DevToolIcon toolID={toolID} size={22} />);
      const icon = screen.getByTestId(`devtool-icon-${toolID}`);
      expect(icon.querySelector('svg')).not.toBeNull();
      unmount();
    }
  });

  it('parses devcache:* client IDs and renders DevToolIcon inside ClientLogo for cleanup history', () => {
    expect(parseDevCacheClientId('devcache:pnpm')).toBe('pnpm');
    expect(parseDevCacheClientId('devcache:cargoTarget')).toBe('cargoTarget');
    expect(parseDevCacheClientId('codex')).toBeNull();
    expect(parseDevCacheClientId('devcache:unknown')).toBeNull();

    render(<ClientLogo clientId="devcache:bun" effectiveTheme="light" size={20} />);
    expect(screen.getByTestId('devtool-icon-bun')).toBeInTheDocument();
  });
});
