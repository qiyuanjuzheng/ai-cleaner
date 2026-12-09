import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  ChevronDown,
  ChevronUp,
  CloudOff,
  Download,
  FileJson,
  FolderPlus,
  Info,
  Puzzle,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { ClientLogo } from '../components/ClientLogo';
import { Presence, useRetainedValue } from '../components/Presence';
import {
  localizeBuiltinRuleName,
  localizeProfileDescription,
  localizeProfileProtectedSummary,
  useI18n,
} from '../i18n';
import { EN_PROFILE_COPY } from '../i18n/rules.en.generated';
import {
  categoryDisplayName,
  formatDateTime,
  recommendationDisplayName,
} from '../lib/format';
import type { PluginRegistryEntry, RegistryFetchResponse } from '../lib/pluginHost';
import {
  type PluginLogoSet,
  resolveThemedPluginLogoSrc,
  sanitizePluginAccentColor,
} from '../lib/theme';
import type {
  BuiltInClientPackDTO,
  InstalledPluginDTO,
  PlatformKind,
  PluginKind,
} from '../rpc/types';
import './PluginsView.css';

interface PluginCardIconProps {
  id: string;
  kind: PluginKind;
  effectiveTheme: 'light' | 'dark';
  installedLogos?: PluginLogoSet;
  registryLogos?: PluginLogoSet;
  accentColor?: string;
}

function PluginCardIcon({
  id,
  kind,
  effectiveTheme,
  installedLogos,
  registryLogos,
  accentColor,
}: PluginCardIconProps) {
  const [extImgFailed, setExtImgFailed] = useState(false);
  const registryLogoSrc = resolveThemedPluginLogoSrc(registryLogos, effectiveTheme);
  const extensionLogoSrc =
    kind === 'extension'
      ? resolveThemedPluginLogoSrc(installedLogos, effectiveTheme) ?? registryLogoSrc
      : null;

  useEffect(() => {
    setExtImgFailed(false);
  }, [id, extensionLogoSrc]);

  if (kind === 'client') {
    return (
      <ClientLogo
        clientId={id}
        effectiveTheme={effectiveTheme}
        size={32}
        fallbackLogoSrc={registryLogoSrc}
        fallbackAccentColor={accentColor}
      />
    );
  }

  if (extensionLogoSrc && !extImgFailed) {
    return (
      <img
        key={extensionLogoSrc}
        src={extensionLogoSrc}
        alt=""
        aria-hidden="true"
        width={32}
        height={32}
        onError={() => setExtImgFailed(true)}
        style={{
          width: 32,
          height: 32,
          borderRadius: 8,
          objectFit: 'contain',
          flexShrink: 0,
        }}
      />
    );
  }

  const safeAccent = sanitizePluginAccentColor(accentColor);
  return (
    <span
      className="plugin-icon-shell"
      aria-hidden="true"
      style={
        safeAccent
          ? {
              background: `color-mix(in srgb, ${safeAccent} 18%, transparent)`,
              color: safeAccent,
            }
          : undefined
      }
    >
      <Puzzle size={17} />
    </span>
  );
}

export interface PluginsViewProps {
  visible: boolean;
  effectiveTheme: 'light' | 'dark';
  hostPlatform: PlatformKind;
  plugins: readonly InstalledPluginDTO[];
  builtInClients?: readonly BuiltInClientPackDTO[];
  loadingPlugins: boolean;
  registryResponse: RegistryFetchResponse | null;
  loadingRegistry: boolean;
  registryError: unknown;
  busyPluginId: string | null;
  onToggleEnabled: (id: string, enabled: boolean) => Promise<void>;
  onReloadPlugins?: () => Promise<void>;
  onRefreshRegistry: (forceRefresh: boolean) => Promise<void>;
  onInstallFromRegistry: (entry: PluginRegistryEntry) => Promise<void>;
  onImportLocal: (mode: 'directory' | 'file') => Promise<boolean | void>;
  onRemovePlugin: (id: string) => Promise<void>;
  onRequestRescan?: () => void;
}

interface ParsedSemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;
const NUMERIC_IDENT_RE = /^\d+$/;

function parseStrictSemVer(raw: string): ParsedSemVer | null {
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] ? match[4].split('.') : [];
  return { major, minor, patch, prerelease };
}

/**
 * Strict SemVer 2.0.0 precedence comparison. Returns `true` iff both versions are valid SemVer
 * and `candidate` is strictly newer than `current`.
 */
export function isNewerSemVer(candidate: string, current: string): boolean {
  const a = parseStrictSemVer(candidate);
  const b = parseStrictSemVer(current);
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  if (a.patch !== b.patch) return a.patch > b.patch;

  const aHasPre = a.prerelease.length > 0;
  const bHasPre = b.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return false;
  if (!aHasPre && bHasPre) return true;
  if (aHasPre && !bHasPre) return false;

  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return false;
    if (bi === undefined) return true;
    if (ai === bi) continue;

    const aNum = NUMERIC_IDENT_RE.test(ai);
    const bNum = NUMERIC_IDENT_RE.test(bi);
    if (aNum && bNum) {
      return Number(ai) > Number(bi);
    }
    if (aNum !== bNum) {
      return !aNum;
    }
    return ai > bi;
  }
  return false;
}

type PluginsTab = 'installed' | 'builtin' | 'community';
const PLUGIN_CATEGORY_OPTIONS = ['all', 'client', 'plugin'] as const;
type PluginCategoryFilter = (typeof PLUGIN_CATEGORY_OPTIONS)[number];

// Pack kind describes how AI Cleaner loads the rules. These client packs cover IDE plugins.
const IDE_PLUGIN_PACK_IDS = new Set(['continue', 'lingma', 'cline', 'roo-code']);

function getPluginCategory(id: string, kind: PluginKind = 'client'): Exclude<PluginCategoryFilter, 'all'> {
  return kind === 'extension' || IDE_PLUGIN_PACK_IDS.has(id) ? 'plugin' : 'client';
}

export function PluginsView({
  visible,
  effectiveTheme,
  hostPlatform,
  plugins,
  builtInClients = [],
  loadingPlugins,
  registryResponse,
  loadingRegistry,
  registryError,
  busyPluginId,
  onToggleEnabled,
  onRefreshRegistry,
  onInstallFromRegistry,
  onImportLocal,
  onRemovePlugin,
  onRequestRescan,
}: PluginsViewProps) {
  const { locale, t, translator, localizeClientName, localizeError } = useI18n();
  const [activeTab, setActiveTab] = useState<PluginsTab>('installed');
  const [categoryFilter, setCategoryFilter] = useState<PluginCategoryFilter>('all');
  const [search, setSearch] = useState('');
  const [builtInSearch, setBuiltInSearch] = useState('');
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [pendingInstall, setPendingInstall] = useState<{ entry: PluginRegistryEntry; isUpdate: boolean } | null>(null);
  const [pendingRemove, setPendingRemove] = useState<InstalledPluginDTO | null>(null);
  const [needsRescanHint, setNeedsRescanHint] = useState(false);

  const retainedInstall = useRetainedValue(pendingInstall);
  const retainedRemove = useRetainedValue(pendingRemove);

  const installedById = useMemo(() => {
    const map = new Map<string, InstalledPluginDTO>();
    for (const plugin of plugins) {
      map.set(plugin.id, plugin);
    }
    return map;
  }, [plugins]);

  const registryById = useMemo(() => {
    const map = new Map<string, PluginRegistryEntry>();
    for (const entry of registryResponse?.registry.plugins ?? []) {
      map.set(entry.id, entry);
    }
    return map;
  }, [registryResponse]);

  const filteredInstalledPlugins = useMemo(() => {
    if (categoryFilter === 'all') return plugins;
    return plugins.filter((plugin) => getPluginCategory(plugin.id, plugin.kind) === categoryFilter);
  }, [plugins, categoryFilter]);

  const searchFilteredRegistryEntries = useMemo(() => {
    const all = registryResponse?.registry.plugins ?? [];
    const q = search.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (entry) =>
        entry.name.toLowerCase().includes(q) ||
        entry.id.toLowerCase().includes(q) ||
        entry.description.toLowerCase().includes(q) ||
        (entry.descriptionEn?.toLowerCase().includes(q) ?? false) ||
        (entry.author?.toLowerCase().includes(q) ?? false)
    );
  }, [registryResponse, search]);

  const filteredRegistryEntries = useMemo(() => {
    if (categoryFilter === 'all') return searchFilteredRegistryEntries;
    return searchFilteredRegistryEntries.filter(
      (entry) => getPluginCategory(entry.id, entry.kind) === categoryFilter
    );
  }, [searchFilteredRegistryEntries, categoryFilter]);

  const searchFilteredBuiltInClients = useMemo(() => {
    const q = builtInSearch.trim().toLowerCase();
    if (!q) return builtInClients;
    return builtInClients.filter((client) => {
      const enCopy = EN_PROFILE_COPY[client.id];
      return (
        client.name.toLowerCase().includes(q) ||
        client.id.toLowerCase().includes(q) ||
        client.description.toLowerCase().includes(q) ||
        (enCopy?.description.toLowerCase().includes(q) ?? false) ||
        client.tempSignatures.some((sig) => sig.toLowerCase().includes(q))
      );
    });
  }, [builtInClients, builtInSearch]);

  const filteredBuiltInClients = useMemo(() => {
    if (categoryFilter === 'all') return searchFilteredBuiltInClients;
    return searchFilteredBuiltInClients.filter(
      (client) => getPluginCategory(client.id) === categoryFilter
    );
  }, [searchFilteredBuiltInClients, categoryFilter]);

  const categoryCounts = useMemo<Record<PluginCategoryFilter, number>>(() => {
    let client = 0;
    let plugin = 0;
    if (activeTab === 'installed') {
      for (const item of plugins) {
        if (getPluginCategory(item.id, item.kind) === 'plugin') plugin += 1;
        else client += 1;
      }
    } else if (activeTab === 'builtin') {
      for (const item of searchFilteredBuiltInClients) {
        if (getPluginCategory(item.id) === 'plugin') plugin += 1;
        else client += 1;
      }
    } else {
      for (const item of searchFilteredRegistryEntries) {
        if (getPluginCategory(item.id, item.kind) === 'plugin') plugin += 1;
        else client += 1;
      }
    }
    return {
      all: client + plugin,
      client,
      plugin,
    };
  }, [activeTab, plugins, searchFilteredBuiltInClients, searchFilteredRegistryEntries]);

  const disabledBuiltInCount = useMemo(
    () => builtInClients.filter((client) => !client.enabled).length,
    [builtInClients]
  );

  if (!visible) return null;

  const localizedPluginName = (plugin: InstalledPluginDTO): string => {
    const bundleName = plugin.locales?.[locale]?.name;
    if (bundleName) return bundleName;
    if (plugin.kind === 'client') {
      return localizeClientName(plugin.id, plugin.name);
    }
    return plugin.name;
  };

  const localizedPluginDescription = (plugin: InstalledPluginDTO): string => {
    // Plugin overlay for the active locale → en overlay → zh DTO baseline.
    return (
      plugin.locales?.[locale]?.description ??
      (locale !== 'zh-CN' ? plugin.locales?.en?.description : undefined) ??
      plugin.description
    );
  };

  const localizedRegistryDescription = (entry: PluginRegistryEntry): string => {
    // Registry entries ship zh + en copy only; any non-baseline locale falls back to en.
    return locale !== 'zh-CN' && entry.descriptionEn ? entry.descriptionEn : entry.description;
  };

  const localizedPluginKind = (id: string, kind: PluginKind): string => {
    if (kind === 'extension') return t('plugins.kind.extension');
    return t(getPluginCategory(id, kind) === 'plugin' ? 'plugins.kind.idePlugin' : 'plugins.kind.client');
  };

  const toggleDetails = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleToggleEnabled = async (id: string, currentlyEnabled: boolean) => {
    try {
      await onToggleEnabled(id, !currentlyEnabled);
      setNeedsRescanHint(true);
    } catch {
      // Error surfaced by parent handler
    }
  };

  const handleImport = async (mode: 'directory' | 'file') => {
    try {
      const outcome = await onImportLocal(mode);
      if (outcome !== false) {
        setNeedsRescanHint(true);
      }
    } catch {
      // Error surfaced by parent handler
    }
  };

  const handleConfirmInstall = async () => {
    if (!pendingInstall) return;
    const { entry } = pendingInstall;
    setPendingInstall(null);
    try {
      await onInstallFromRegistry(entry);
      setNeedsRescanHint(true);
    } catch {
      // Error surfaced by parent handler
    }
  };

  const handleConfirmRemove = async () => {
    if (!pendingRemove) return;
    const target = pendingRemove;
    setPendingRemove(null);
    try {
      await onRemovePlugin(target.id);
      setNeedsRescanHint(true);
    } catch {
      // Error surfaced by parent handler
    }
  };

  const anyMutationBusy = busyPluginId !== null || loadingPlugins;
  const categorySelector = (
    <div className="segmented-track" role="group" aria-label={t('plugins.filter.label')}>
      {PLUGIN_CATEGORY_OPTIONS.map((category) => (
        <button
          key={category}
          type="button"
          aria-pressed={categoryFilter === category}
          className={`segmented-btn ${categoryFilter === category ? 'active' : ''}`}
          onClick={() => setCategoryFilter(category)}
          data-testid={`plugins-category-${category}`}
        >
          <span>{t(`plugins.filter.${category}`)}</span>
          <span className="plugins-tab-count mono-num">{categoryCounts[category]}</span>
        </button>
      ))}
    </div>
  );
  const hasActiveSearch = (activeTab === 'builtin' && builtInSearch !== '')
    || (activeTab === 'community' && search !== '');
  const clearFiltersButton = (categoryFilter !== 'all' || hasActiveSearch) && (
    <button
      type="button"
      className="btn-subtle-pill"
      onClick={() => {
        setCategoryFilter('all');
        if (activeTab === 'builtin') setBuiltInSearch('');
        if (activeTab === 'community') setSearch('');
      }}
    >
      {t(categoryFilter === 'all' ? 'items.clearSearchAria' : 'plugins.filter.clear')}
    </button>
  );

  return (
    <div className="page-scroll plugins-scroll" data-testid="plugins-view">
      <div className="page-scroll-header plugins-header">
        <div className="plugins-header-top">
          <div className="plugins-title-group">
            <h1 className="plugins-title">{t('plugins.title')}</h1>
            <p className="plugins-subtitle">{t('plugins.subtitle')}</p>
          </div>

          <div className="segmented-track" role="tablist" aria-label={t('plugins.tabsAria')}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'installed'}
              className={`segmented-btn ${activeTab === 'installed' ? 'active' : ''}`}
              onClick={() => setActiveTab('installed')}
              data-testid="plugins-tab-installed"
            >
              <span>{t('plugins.tab.installed')}</span>
              <span className="plugins-tab-count mono-num">{plugins.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'builtin'}
              className={`segmented-btn ${activeTab === 'builtin' ? 'active' : ''}`}
              onClick={() => setActiveTab('builtin')}
              data-testid="plugins-tab-builtin"
            >
              <span>{t('plugins.tab.builtin')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'community'}
              className={`segmented-btn ${activeTab === 'community' ? 'active' : ''}`}
              onClick={() => setActiveTab('community')}
              data-testid="plugins-tab-community"
            >
              <span>{t('plugins.tab.community')}</span>
            </button>
          </div>
        </div>

        {activeTab === 'installed' ? (
          <div className="plugins-controls-row">
            {categorySelector}
            <button
              type="button"
              className="toolbar-btn"
              disabled={loadingPlugins || busyPluginId !== null}
              onClick={() => void handleImport('directory')}
              data-testid="plugins-import-dir-btn"
            >
              <FolderPlus size={13} />
              <span>{t('plugins.importDir')}</span>
            </button>
            <button
              type="button"
              className="toolbar-btn"
              disabled={loadingPlugins || busyPluginId !== null}
              onClick={() => void handleImport('file')}
              data-testid="plugins-import-file-btn"
            >
              <FileJson size={13} />
              <span>{t('plugins.importFile')}</span>
            </button>
          </div>
        ) : activeTab === 'builtin' ? (
          <div className="plugins-controls-row">
            {categorySelector}
            <div className="search-box">
              <Search size={13} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
              <input
                type="text"
                value={builtInSearch}
                onChange={(e) => setBuiltInSearch(e.target.value)}
                placeholder={t('plugins.builtinSearchPlaceholder')}
                aria-label={t('plugins.builtinSearchPlaceholder')}
                data-testid="plugins-builtin-search-input"
              />
              {builtInSearch && (
                <button
                  type="button"
                  style={{ border: 'none', background: 'transparent', padding: 0, color: 'var(--text-tertiary)' }}
                  onClick={() => setBuiltInSearch('')}
                  aria-label={t('items.clearSearchAria')}
                >
                  <X size={13} />
                </button>
              )}
            </div>
            <span className="plugins-controls-spacer" />
            <span className="plugin-builtin-summary" data-testid="plugins-builtin-summary">
              {disabledBuiltInCount > 0
                ? t('plugins.builtinSummaryDisabled', { count: disabledBuiltInCount })
                : t('plugins.builtinSummaryAllEnabled')}
            </span>
          </div>
        ) : (
          <div className="plugins-controls-row">
            {categorySelector}
            <div className="search-box">
              <Search size={13} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('plugins.searchPlaceholder')}
                aria-label={t('plugins.searchPlaceholder')}
                data-testid="plugins-search-input"
              />
              {search && (
                <button
                  type="button"
                  style={{ border: 'none', background: 'transparent', padding: 0, color: 'var(--text-tertiary)' }}
                  onClick={() => setSearch('')}
                  aria-label={t('items.clearSearchAria')}
                >
                  <X size={13} />
                </button>
              )}
            </div>
            <span className="plugins-controls-spacer" />
            <button
              type="button"
              className="toolbar-btn"
              disabled={loadingRegistry}
              onClick={() => void onRefreshRegistry(true)}
              data-testid="plugins-refresh-registry-btn"
            >
              <RefreshCw size={13} className={loadingRegistry ? 'spin-icon' : undefined} />
              <span>{t('plugins.refresh')}</span>
            </button>
          </div>
        )}
      </div>

      <div className="plugins-content">
        {needsRescanHint && (
          <div className="plugins-notice-banner is-info" role="status" data-testid="plugins-rescan-hint">
            <Info size={15} style={{ color: 'var(--text-link)', flexShrink: 0 }} />
            <span className="plugins-notice-text">{t('plugins.action.rescanHint')}</span>
            {onRequestRescan && (
              <button
                type="button"
                className="btn-subtle-pill"
                onClick={() => {
                  setNeedsRescanHint(false);
                  onRequestRescan();
                }}
                data-testid="plugins-rescan-btn"
              >
                {t('toolbar.rescan')}
              </button>
            )}
            <button
              type="button"
              className="row-action-btn"
              onClick={() => setNeedsRescanHint(false)}
              aria-label={t('bottomBar.dismissAria')}
            >
              <X size={13} />
            </button>
          </div>
        )}

        {activeTab === 'installed' ? (
          loadingPlugins && plugins.length === 0 ? (
            <div className="plugins-empty-stage">
              <RefreshCw size={20} className="spin-icon" />
              <span>{t('common.loading')}</span>
            </div>
          ) : filteredInstalledPlugins.length === 0 ? (
            <div className="plugins-empty-stage" data-testid="plugins-empty-installed">
              <div className="plugins-empty-icon">
                <Puzzle size={22} />
              </div>
              <strong>{t(plugins.length === 0 ? 'plugins.emptyInstalled' : 'plugins.filter.empty')}</strong>
              {clearFiltersButton}
            </div>
          ) : (
            <div className="plugins-list" data-testid="plugins-installed-list">
              {filteredInstalledPlugins.map((plugin) => {
                const displayName = localizedPluginName(plugin);
                const description = localizedPluginDescription(plugin);
                const registryMatch = registryById.get(plugin.id);
                const updateAvailable = Boolean(
                  registryMatch &&
                    plugin.trustTier === 'officialRegistry' &&
                    !plugin.tampered &&
                    isNewerSemVer(registryMatch.version, plugin.version)
                );
                const hasDiagnostics = plugin.status === 'error' || plugin.droppedRules.length > 0;
                const isExpanded = expandedIds.has(plugin.id);

                const trustBadgeClass = plugin.tampered
                  ? 'plugin-badge-risk'
                  : plugin.trustTier === 'officialRegistry'
                    ? 'plugin-badge-recommended'
                    : 'plugin-badge-review';
                const trustLabel = plugin.tampered
                  ? t('plugins.trust.tampered')
                  : plugin.trustTier === 'officialRegistry'
                    ? t('plugins.trust.official')
                    : t('plugins.trust.local');

                const statusBadgeClass =
                  plugin.status === 'active'
                    ? 'plugin-badge-recommended'
                    : plugin.status === 'error'
                      ? 'plugin-badge-risk'
                      : 'plugin-badge-neutral';
                const statusLabel =
                  plugin.status === 'active'
                    ? t('plugins.status.active')
                    : plugin.status === 'error'
                      ? t('plugins.status.error')
                      : t('plugins.status.disabled');

                const resolvedError =
                  plugin.status === 'error'
                    ? translator.resolveLocalizedMessage(plugin.errorMessage, plugin.errorReason ?? '')
                    : '';

                return (
                  <article
                    key={plugin.id}
                    className="glass-card plugin-card"
                    data-testid={`plugin-card-${plugin.id}`}
                  >
                    <div className="plugin-card-main">
                      <PluginCardIcon
                        id={plugin.id}
                        kind={plugin.kind}
                        effectiveTheme={effectiveTheme}
                        installedLogos={plugin}
                        registryLogos={registryResponse?.pluginIcons?.[plugin.id]}
                        accentColor={plugin.accentColor ?? registryMatch?.accentColor}
                      />

                      <div className="plugin-card-body">
                        <div className="plugin-card-title-row">
                          <span className="plugin-card-name">{displayName}</span>
                          <span className="plugin-card-version mono-num">v{plugin.version}</span>
                          {plugin.author && (
                            <span className="plugin-card-author">
                              {t('plugins.authorBy', { author: plugin.author })}
                            </span>
                          )}
                        </div>

                        {description && <p className="plugin-card-desc">{description}</p>}

                        <div className="plugin-badges-row">
                          <span className="badge-pill plugin-badge-neutral">
                            {localizedPluginKind(plugin.id, plugin.kind)}
                          </span>

                          {plugin.kind === 'extension' && plugin.extendsClientId && (
                            <span className="badge-pill plugin-badge-excluded">
                              {t('plugins.extendsLabel', {
                                client: localizeClientName(plugin.extendsClientId, plugin.extendsClientId),
                              })}
                            </span>
                          )}

                          <span
                            className={`badge-pill ${trustBadgeClass}`}
                            data-testid={`plugin-trust-${plugin.id}`}
                          >
                            {trustLabel}
                          </span>

                          <span
                            className={`badge-pill ${statusBadgeClass}`}
                            data-testid={`plugin-status-${plugin.id}`}
                          >
                            {statusLabel}
                          </span>

                          <span className="badge-pill plugin-badge-neutral mono-num">
                            {t('plugins.rulesCount', { count: plugin.ruleCount })}
                          </span>

                          {plugin.uninstallActive ? (
                            <span className="badge-pill plugin-badge-link">
                              {t('plugins.uninstallSupported')}
                            </span>
                          ) : plugin.hasUninstall ? (
                            <span className="badge-pill plugin-badge-review">
                              {t('plugins.uninstallStripped')}
                            </span>
                          ) : null}
                        </div>
                      </div>

                      <div className="plugin-card-actions">
                        {updateAvailable && registryMatch && (
                          <button
                            type="button"
                            className="btn-glow-primary"
                            disabled={anyMutationBusy}
                            onClick={() => setPendingInstall({ entry: registryMatch, isUpdate: true })}
                            data-testid={`plugin-update-btn-${plugin.id}`}
                          >
                            <ArrowUpCircle size={13} />
                            <span>{t('plugins.action.update')}</span>
                          </button>
                        )}

                        <button
                          type="button"
                          role="switch"
                          aria-checked={plugin.enabled}
                          className={`plugin-switch-btn ${plugin.enabled ? 'is-enabled' : ''}`}
                          disabled={anyMutationBusy}
                          onClick={() => void handleToggleEnabled(plugin.id, plugin.enabled)}
                          data-testid={`plugin-toggle-${plugin.id}`}
                        >
                          <span className="plugin-switch-track" aria-hidden="true">
                            <span className="plugin-switch-thumb" />
                          </span>
                          <span>{plugin.enabled ? t('plugins.action.disable') : t('plugins.action.enable')}</span>
                        </button>

                        {hasDiagnostics && (
                          <button
                            type="button"
                            className="btn-subtle-pill"
                            aria-expanded={isExpanded}
                            onClick={() => toggleDetails(plugin.id)}
                            data-testid={`plugin-details-btn-${plugin.id}`}
                          >
                            {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                            <span>{isExpanded ? t('plugins.action.hideDetails') : t('plugins.action.details')}</span>
                          </button>
                        )}

                        <button
                          type="button"
                          className="btn-subtle-pill plugins-danger-btn"
                          disabled={anyMutationBusy}
                          onClick={() => setPendingRemove(plugin)}
                          data-testid={`plugin-remove-btn-${plugin.id}`}
                        >
                          <Trash2 size={13} />
                          <span>{t('plugins.action.remove')}</span>
                        </button>
                      </div>
                    </div>

                    {plugin.tampered && (
                      <div
                        className="plugin-tampered-alert"
                        role="alert"
                        data-testid={`plugin-tampered-banner-${plugin.id}`}
                      >
                        <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                        <span>{t('plugins.tamperedBanner')}</span>
                      </div>
                    )}

                    {hasDiagnostics && isExpanded && (
                      <div
                        className="plugin-details-panel"
                        data-testid={`plugin-details-panel-${plugin.id}`}
                      >
                        {plugin.status === 'error' && resolvedError && (
                          <div className="plugin-error-box" role="alert">
                            <strong>{t('plugins.errorHeading')}</strong>
                            <span>{resolvedError}</span>
                          </div>
                        )}

                        {plugin.droppedRules.length > 0 && (
                          <div className="plugin-dropped-section">
                            <span className="plugin-dropped-heading">
                              {t('plugins.droppedRulesHeading', { count: plugin.droppedRules.length })}
                            </span>
                            <div className="plugin-dropped-list">
                              {plugin.droppedRules.map((rule) => (
                                <div key={`${rule.ruleId}:${rule.path}`} className="plugin-dropped-item">
                                  <div className="plugin-dropped-meta">
                                    <span className="plugin-dropped-id mono-path">{rule.ruleId}</span>
                                    <span className="plugin-dropped-path mono-path">{rule.path}</span>
                                  </div>
                                  <span className="plugin-dropped-reason">
                                    {translator.resolveLocalizedMessage(rule.reasonMessage, rule.reason)}
                                  </span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )
        ) : activeTab === 'builtin' ? (
          loadingPlugins && builtInClients.length === 0 ? (
            <div className="plugins-empty-stage">
              <RefreshCw size={20} className="spin-icon" />
              <span>{t('common.loading')}</span>
            </div>
          ) : filteredBuiltInClients.length === 0 ? (
            <div className="plugins-empty-stage" data-testid="plugins-empty-builtin">
              <div className="plugins-empty-icon">
                <Search size={20} />
              </div>
              <strong>{t(categoryFilter === 'all' ? 'plugins.emptyBuiltInSearch' : 'plugins.filter.empty')}</strong>
              {clearFiltersButton}
            </div>
          ) : (
            <div className="plugins-list" data-testid="plugins-builtin-list">
              {filteredBuiltInClients.map((client) => {
                const detailKey = `builtin:${client.id}`;
                const isExpanded = expandedIds.has(detailKey);
                const displayName = localizeClientName(client.id, client.name);
                const description = localizeProfileDescription(
                  client.id,
                  client.description,
                  locale
                );
                const protectedSummary = localizeProfileProtectedSummary(
                  client.id,
                  client.protectedSummary,
                  locale
                );

                return (
                  <article
                    key={client.id}
                    className={`glass-card plugin-card ${client.enabled ? '' : 'plugin-card-disabled'}`}
                    data-testid={`builtin-card-${client.id}`}
                  >
                    <div className="plugin-card-main">
                      <ClientLogo clientId={client.id} effectiveTheme={effectiveTheme} size={32} />

                      <div className="plugin-card-body">
                        <div className="plugin-card-title-row">
                          <span className="plugin-card-name">{displayName}</span>
                          <span className="plugin-card-version mono-path">{client.id}</span>
                        </div>

                        {description && <p className="plugin-card-desc">{description}</p>}

                        <div className="plugin-badges-row">
                          <span className="badge-pill plugin-badge-link">{t('plugins.builtinBadge')}</span>
                          <span
                            className={`badge-pill ${client.enabled ? 'plugin-badge-recommended' : 'plugin-badge-neutral'}`}
                            data-testid={`builtin-status-${client.id}`}
                          >
                            {client.enabled ? t('plugins.status.active') : t('plugins.status.disabled')}
                          </span>
                          <span className="badge-pill plugin-badge-neutral mono-num">
                            {t('plugins.rulesCount', { count: client.ruleCount })}
                          </span>
                          {client.hasUninstall && (
                            <span className="badge-pill plugin-badge-link">
                              {t('plugins.uninstallSupported')}
                            </span>
                          )}
                          {client.tempSignatures.length > 0 && (
                            <span className="badge-pill plugin-badge-neutral mono-num">
                              {t('plugins.tempSignaturesCount', { count: client.tempSignatures.length })}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="plugin-card-actions">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={client.enabled}
                          className={`plugin-switch-btn ${client.enabled ? 'is-enabled' : ''}`}
                          disabled={anyMutationBusy}
                          onClick={() => void handleToggleEnabled(client.id, client.enabled)}
                          data-testid={`builtin-toggle-${client.id}`}
                        >
                          <span className="plugin-switch-track" aria-hidden="true">
                            <span className="plugin-switch-thumb" />
                          </span>
                          <span>{client.enabled ? t('plugins.action.disable') : t('plugins.action.enable')}</span>
                        </button>

                        <button
                          type="button"
                          className="btn-subtle-pill"
                          aria-expanded={isExpanded}
                          onClick={() => toggleDetails(detailKey)}
                          data-testid={`builtin-details-btn-${client.id}`}
                        >
                          {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                          <span>{isExpanded ? t('plugins.action.hideDetails') : t('plugins.action.details')}</span>
                        </button>
                      </div>
                    </div>

                    {isExpanded && (
                      <div
                        className="plugin-details-panel"
                        data-testid={`builtin-details-panel-${client.id}`}
                      >
                        <div className="plugin-builtin-section">
                          <span className="plugin-dropped-heading">
                            {t('plugins.builtinDetails.protectedHeading')}
                          </span>
                          <p className="plugin-builtin-protected">{protectedSummary}</p>
                        </div>

                        {client.tempSignatures.length > 0 && (
                          <div className="plugin-builtin-section">
                            <span className="plugin-dropped-heading">
                              {t('plugins.builtinDetails.tempSignaturesHeading', {
                                count: client.tempSignatures.length,
                              })}
                            </span>
                            <div className="plugin-sig-list">
                              {client.tempSignatures.map((sig) => (
                                <span key={sig} className="plugin-sig-pill mono-path">
                                  {sig}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}

                        <div className="plugin-builtin-section">
                          <span className="plugin-dropped-heading">
                            {t('plugins.builtinDetails.rulesHeading', { count: client.rules.length })}
                          </span>
                          <div className="plugin-rule-list">
                            {client.rules.map((rule) => {
                              const ruleName = localizeBuiltinRuleName(
                                rule.id,
                                rule.displayName,
                                locale
                              );
                              const recClass =
                                rule.recommendation === 'recommended'
                                  ? 'plugin-badge-recommended'
                                  : rule.recommendation === 'reviewSuggested'
                                    ? 'plugin-badge-review'
                                    : 'plugin-badge-risk';
                              return (
                                <div key={`${rule.id}:${rule.path}`} className="plugin-rule-row">
                                  <div className="plugin-rule-top">
                                    <span className="plugin-rule-name">{ruleName}</span>
                                    <span className="badge-pill plugin-badge-neutral">
                                      {categoryDisplayName(rule.category, locale)}
                                    </span>
                                    <span className={`badge-pill ${recClass}`}>
                                      {recommendationDisplayName(rule.recommendation, locale)}
                                    </span>
                                  </div>
                                  <span className="plugin-rule-path mono-path" title={rule.path}>
                                    {rule.path}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )
        ) : (
          <>
            {registryResponse?.fromCache && (
              <div
                className="plugins-notice-banner is-warn"
                role="status"
                data-testid="plugins-offline-banner"
              >
                <CloudOff size={15} style={{ color: 'var(--text-review)', flexShrink: 0 }} />
                <div className="plugins-notice-text">
                  <span>{t('plugins.offlineBanner')}</span>
                  {registryResponse.cachedAt && (
                    <span className="plugins-notice-meta mono-num">
                      {t('plugins.offlineCachedAt', {
                        time: formatDateTime(registryResponse.cachedAt, locale),
                      })}
                    </span>
                  )}
                </div>
              </div>
            )}

            {registryError != null && (
              <div
                className="plugins-notice-banner is-danger"
                role="alert"
                data-testid="plugins-registry-error"
              >
                <AlertTriangle size={15} style={{ color: 'var(--text-risk)', flexShrink: 0 }} />
                <span className="plugins-notice-text">{localizeError(registryError)}</span>
                <button
                  type="button"
                  className="btn-subtle-pill"
                  disabled={loadingRegistry}
                  onClick={() => void onRefreshRegistry(true)}
                >
                  {t('common.retry')}
                </button>
              </div>
            )}

            {loadingRegistry && !registryResponse ? (
              <div className="plugins-empty-stage">
                <RefreshCw size={20} className="spin-icon" />
                <span>{t('common.loading')}</span>
              </div>
            ) : registryResponse && registryResponse.registry.plugins.length === 0 ? (
              <div className="plugins-empty-stage" data-testid="plugins-empty-community">
                <div className="plugins-empty-icon">
                  <Puzzle size={22} />
                </div>
                <strong>{t('plugins.emptyCommunity')}</strong>
                {clearFiltersButton}
              </div>
            ) : filteredRegistryEntries.length === 0 && registryResponse ? (
              <div className="plugins-empty-stage" data-testid="plugins-empty-search">
                <strong>{t(categoryFilter === 'all' ? 'plugins.emptySearch' : 'plugins.filter.empty')}</strong>
                {clearFiltersButton}
              </div>
            ) : (
              <div className="plugins-list" data-testid="plugins-community-list">
                {filteredRegistryEntries.map((entry) => {
                  const installed = installedById.get(entry.id);
                  const canUpdate = Boolean(
                    installed &&
                      installed.trustTier === 'officialRegistry' &&
                      !installed.tampered &&
                      isNewerSemVer(entry.version, installed.version)
                  );
                  const isCompatible = entry.platforms.includes(hostPlatform);

                  return (
                    <article
                      key={entry.id}
                      className="glass-card plugin-card"
                      data-testid={`registry-card-${entry.id}`}
                    >
                      <div className="plugin-card-main">
                        <PluginCardIcon
                          id={entry.id}
                          kind={entry.kind}
                          effectiveTheme={effectiveTheme}
                          installedLogos={installed}
                          registryLogos={registryResponse?.pluginIcons?.[entry.id]}
                          accentColor={installed?.accentColor ?? entry.accentColor}
                        />

                        <div className="plugin-card-body">
                          <div className="plugin-card-title-row">
                            <span className="plugin-card-name">{entry.name}</span>
                            <span className="plugin-card-version mono-num">v{entry.version}</span>
                            {entry.author && (
                              <span className="plugin-card-author">
                                {t('plugins.authorBy', { author: entry.author })}
                              </span>
                            )}
                          </div>

                          <p className="plugin-card-desc">{localizedRegistryDescription(entry)}</p>

                          <div className="plugin-badges-row">
                            <span className="badge-pill plugin-badge-neutral">
                              {localizedPluginKind(entry.id, entry.kind)}
                            </span>

                            {entry.kind === 'extension' && entry.extendsClientId && (
                              <span className="badge-pill plugin-badge-excluded">
                                {t('plugins.extendsLabel', {
                                  client: localizeClientName(entry.extendsClientId, entry.extendsClientId),
                                })}
                              </span>
                            )}

                            <span
                              className={`badge-pill ${isCompatible ? 'plugin-badge-recommended' : 'plugin-badge-review'}`}
                              data-testid={`registry-os-badge-${entry.id}`}
                            >
                              {isCompatible ? t('plugins.currentOsCompatible') : t('plugins.currentOsUnsupported')}
                            </span>

                            {entry.hasUninstall && (
                              <span className="badge-pill plugin-badge-link">
                                {t('plugins.uninstallSupported')}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="plugin-card-actions">
                          {!installed ? (
                            <button
                              type="button"
                              className="btn-glow-primary"
                              disabled={anyMutationBusy}
                              onClick={() => setPendingInstall({ entry, isUpdate: false })}
                              data-testid={`registry-action-btn-${entry.id}`}
                            >
                              <Download size={13} />
                              <span>{t('plugins.action.install')}</span>
                            </button>
                          ) : canUpdate ? (
                            <button
                              type="button"
                              className="btn-glow-primary"
                              disabled={anyMutationBusy}
                              onClick={() => setPendingInstall({ entry, isUpdate: true })}
                              data-testid={`registry-action-btn-${entry.id}`}
                            >
                              <ArrowUpCircle size={13} />
                              <span>{t('plugins.action.update')}</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn-subtle-pill"
                              disabled
                              data-testid={`registry-action-btn-${entry.id}`}
                            >
                              <Check size={13} />
                              <span>{t('plugins.action.installed')}</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>

      {/* Permission confirmation modal before Install / Update */}
      <Presence present={pendingInstall !== null}>
        {retainedInstall && (
          <div
            className="modal-backdrop motion-modal-backdrop"
            onClick={() => setPendingInstall(null)}
          >
            <div
              className="modal-panel motion-modal-panel"
              role="dialog"
              aria-modal="true"
              onClick={(e) => e.stopPropagation()}
              data-testid="plugin-install-modal"
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <ShieldCheck size={18} style={{ color: 'var(--text-recommended)', flexShrink: 0 }} />
                <h3 style={{ margin: 0, fontSize: 16 }}>{t('plugins.modal.installTitle')}</h3>
              </div>

              <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
                {t('plugins.modal.installDescription')}
              </p>

              <div className="plugins-modal-meta-grid">
                <div className="plugins-modal-meta-item">
                  <span className="plugins-modal-meta-label">
                    {localizedPluginKind(retainedInstall.entry.id, retainedInstall.entry.kind)}
                  </span>
                  <span className="plugins-modal-meta-value">
                    {retainedInstall.entry.name}{' '}
                    <span className="mono-num">v{retainedInstall.entry.version}</span>
                  </span>
                </div>
                <div className="plugins-modal-meta-item">
                  <span className="plugins-modal-meta-label">{t('plugins.modal.trustTierLabel')}</span>
                  <span className="plugins-modal-meta-value">{t('plugins.trust.official')}</span>
                </div>
                <div className="plugins-modal-meta-item">
                  <span className="plugins-modal-meta-label">{t('plugins.modal.platformsLabel')}</span>
                  <span className="plugins-modal-meta-value mono-path">
                    {retainedInstall.entry.platforms.join(', ')}
                  </span>
                </div>
              </div>

              {retainedInstall.entry.hasUninstall && (
                <div
                  className="plugins-notice-banner is-warn"
                  role="alert"
                  data-testid="plugin-install-uninstall-warning"
                >
                  <ShieldAlert size={16} style={{ color: 'var(--text-review)', flexShrink: 0 }} />
                  <span>{t('plugins.modal.uninstallWarning')}</span>
                </div>
              )}

              <div className="plugins-modal-actions">
                <button
                  type="button"
                  className="btn-subtle-pill"
                  onClick={() => setPendingInstall(null)}
                  data-testid="plugin-install-cancel-btn"
                >
                  {t('plugins.modal.cancel')}
                </button>
                <button
                  type="button"
                  className="btn-glow-primary"
                  onClick={() => void handleConfirmInstall()}
                  data-testid="plugin-install-confirm-btn"
                >
                  {retainedInstall.isUpdate
                    ? t('plugins.modal.confirmUpdate')
                    : t('plugins.modal.confirmInstall')}
                </button>
              </div>
            </div>
          </div>
        )}
      </Presence>

      {/* Remove confirmation modal */}
      <Presence present={pendingRemove !== null}>
        {retainedRemove && (
          <div
            className="modal-backdrop motion-modal-backdrop"
            onClick={() => setPendingRemove(null)}
          >
            <div
              className="modal-panel motion-modal-panel"
              style={{ maxWidth: 420 }}
              role="dialog"
              aria-modal="true"
              onClick={(e) => e.stopPropagation()}
              data-testid="plugin-remove-modal"
            >
              <h3 style={{ margin: 0, fontSize: 16 }}>{t('plugins.modal.removeTitle')}</h3>
              <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: 13 }}>
                {t('plugins.modal.removeConfirm', { name: localizedPluginName(retainedRemove) })}
              </p>
              <div className="plugins-modal-actions">
                <button
                  type="button"
                  className="btn-subtle-pill"
                  onClick={() => setPendingRemove(null)}
                  data-testid="plugin-remove-cancel-btn"
                >
                  {t('plugins.modal.cancel')}
                </button>
                <button
                  type="button"
                  className="btn-glow-danger"
                  onClick={() => void handleConfirmRemove()}
                  data-testid="plugin-remove-confirm-btn"
                >
                  {t('plugins.action.remove')}
                </button>
              </div>
            </div>
          </div>
        )}
      </Presence>
    </div>
  );
}
