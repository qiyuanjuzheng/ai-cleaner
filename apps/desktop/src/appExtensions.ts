import type { ComponentType } from 'react';
import type { CoreClient } from './rpc/client';
import type { PlatformKind, ResolvedLocale, SidebarSelection } from './rpc/types';

export type AppSelection = SidebarSelection | { kind: 'extension'; pageId: string };

interface ExtensionContext {
  core: CoreClient;
  platform: PlatformKind;
}

export interface AppExtensionPage {
  readonly id: string;
  readonly label: (locale: ResolvedLocale) => string;
  readonly Component: ComponentType<ExtensionContext>;
}

/** Supplied by a distribution's entry point at build time. */
export interface AppExtensions {
  readonly pages?: readonly AppExtensionPage[];
  readonly ToolbarAction?: ComponentType<ExtensionContext>;
  readonly updatesEnabled?: boolean;
}
