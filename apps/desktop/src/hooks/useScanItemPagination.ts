import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { buildLocalizedSearchHints, type I18nContextValue } from '../i18n';
import {
  applyItemToggle,
  areItemGroupsEqual,
  areProjectGroupsEqual,
  ITEMS_PAGE_SIZE,
  type ItemPage,
} from '../lib/virtualRows';
import { CoreClient, CoreRpcError, ScanNotFoundError } from '../rpc/client';
import type {
  FilterDTO,
  ItemGroupBy,
  ItemGroupDTO,
  ItemSortOrder,
  ProjectItemGroupDTO,
  ReportSummaryDTO,
  ScopeDTO,
} from '../rpc/types';
import type { AppSelection } from '../appExtensions';

export type ItemQueryParams = Omit<Parameters<CoreClient['queryItems']>[0], 'offset' | 'limit'>;

export interface ItemPageRequest {
  params: ItemQueryParams;
  selectionRevision: number;
  requestedPages: Set<number>;
  hasLayout: boolean;
  hasGroupSummary: boolean;
  groupSummaryPending: boolean;
}

interface UseScanItemPaginationOptions {
  core: CoreClient;
  scanId: string | null;
  reportSummary: ReportSummaryDTO | null;
  reportRevision: number;
  selectionRevision: number;
  sidebarSelection: AppSelection;
  isListPage: boolean;
  showSafeOverview: boolean;
  locale: I18nContextValue['locale'];
  t: I18nContextValue['t'];
  onError: (err: unknown) => void;
}

export function useScanItemPagination({
  core,
  scanId,
  reportSummary,
  reportRevision,
  selectionRevision,
  sidebarSelection,
  isListPage,
  showSafeOverview,
  locale,
  t,
  onError,
}: UseScanItemPaginationOptions) {
  const [filter, setFilter] = useState<FilterDTO>({ age: 'all' });
  const [searchInput, setSearchInput] = useState('');
  const [sortOrder, setSortOrder] = useState<ItemSortOrder>('sizeDesc');
  const [groupsSessionsByProject, setGroupsSessionsByProject] = useState(true);
  const [groups, setGroups] = useState<ItemGroupDTO[]>([]);
  const [projectGroups, setProjectGroups] = useState<ProjectItemGroupDTO[] | undefined>(undefined);
  const [totalItems, setTotalItems] = useState(0);
  const [pageItems, setPageItems] = useState<ReadonlyMap<number, ItemPage>>(() => new Map());
  const [scopeUnfilteredGroups, setScopeUnfilteredGroups] = useState<ItemGroupDTO[] | null>(null);
  const pageRequestRef = useRef<ItemPageRequest | null>(null);

  // Debounce search input -> filter.search
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setFilter((prev) => {
        const nextSearch = searchInput.trim() || null;
        if ((prev.search ?? null) === nextSearch) return prev;
        return { ...prev, search: nextSearch };
      });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const currentScope: ScopeDTO = useMemo(() => {
    if (sidebarSelection.kind === 'client') {
      return { kind: 'client', clientId: sidebarSelection.clientId };
    }
    return { kind: 'all' };
  }, [sidebarSelection]);

  const activeGroupBy: ItemGroupBy =
    filter.category === 'sessions' && groupsSessionsByProject ? 'project' : 'recommendation';

  const effectiveFilter: FilterDTO = useMemo(
    () => ({ ...filter, ...buildLocalizedSearchHints(filter.search, locale, t) }),
    [filter, locale, t],
  );

  // Only a change to the report or query can change which item belongs at an offset.
  const itemQuery = useMemo<ItemQueryParams | null>(() => {
    if (!scanId || !reportSummary || !isListPage || showSafeOverview) return null;
    return {
      scanId,
      scope: currentScope,
      filter: effectiveFilter,
      sort: sortOrder,
      ...(activeGroupBy === 'project' ? { groupBy: activeGroupBy } : {}),
    };
  }, [scanId, reportSummary, isListPage, showSafeOverview, currentScope, effectiveFilter, sortOrder, activeGroupBy, reportRevision]);

  const fetchPage = useCallback(async (request: ItemPageRequest, pageIndex: number, groupsOnly = false) => {
    if (groupsOnly) {
      if (request.hasGroupSummary || request.groupSummaryPending || request.requestedPages.size > 0) return;
      request.groupSummaryPending = true;
    } else {
      if (request.requestedPages.has(pageIndex)) return;
      request.requestedPages.add(pageIndex);
    }
    const queryPage = () => core.queryItems({
      ...request.params,
      offset: pageIndex * ITEMS_PAGE_SIZE,
      limit: groupsOnly ? 1 : ITEMS_PAGE_SIZE,
    });
    try {
      const res = await queryPage().catch((err: unknown) => {
        const transient = err instanceof TypeError || (err instanceof CoreRpcError && (
          err.errorName === 'SIDECAR_TIMEOUT' ||
          err.errorName === 'SIDECAR_CHANNEL_CLOSED' ||
          err.errorName === 'SIDECAR_WRITE_FAILED'
        ));
        if (!transient || pageRequestRef.current !== request) throw err;
        return queryPage();
      });
      if (pageRequestRef.current !== request) return;
      if (!request.hasGroupSummary) {
        request.hasLayout = true;
        request.hasGroupSummary = true;
        setGroups((prev) => (areItemGroupsEqual(prev, res.groups) ? prev : res.groups));
        setProjectGroups((prev) => {
          const next = request.params.groupBy === 'project' ? res.projectGroups : undefined;
          return areProjectGroupsEqual(prev, next) ? prev : next;
        });
        setTotalItems(res.total);
      }
      if (!groupsOnly) {
        setPageItems((prev) => {
          const previousItems = prev.get(pageIndex)?.items;
          const items = res.items.map((item, index) => {
            const previous = previousItems?.[index];
            // Selection is the only mutable item field within the same scan report and query.
            if (previous?.id === item.id && previous.selected === item.selected) return previous;
            return item;
          });
          return new Map(prev).set(pageIndex, { items, selectionRevision: request.selectionRevision });
        });
      }
    } catch (err) {
      if (!groupsOnly) request.requestedPages.delete(pageIndex);
      if (err instanceof ScanNotFoundError || pageRequestRef.current === request) {
        onError(err);
      }
    } finally {
      if (groupsOnly) request.groupSummaryPending = false;
    }
  }, [core, onError]);

  // Set up the generation before the list requests pages for its visible range.
  useLayoutEffect(() => {
    const previous = pageRequestRef.current;
    if (!itemQuery) {
      pageRequestRef.current = null;
      setGroups([]);
      setProjectGroups(undefined);
      setTotalItems(0);
      setPageItems(new Map());
      return;
    }
    const sameQuery = previous?.params === itemQuery;
    const request: ItemPageRequest = {
      params: itemQuery,
      selectionRevision,
      requestedPages: new Set(),
      hasLayout: sameQuery && previous.hasLayout,
      hasGroupSummary: false,
      groupSummaryPending: false,
    };
    pageRequestRef.current = request;
    if (!sameQuery) setPageItems(new Map());
    // Selection refreshes keep the row bodies mounted and fetch the current viewport first.
    if (!request.hasLayout) void fetchPage(request, 0);
  }, [itemQuery, selectionRevision, fetchPage]);

  // Keep scope-level unfiltered counts accurate for client dashboard headers
  useEffect(() => {
    if (!scanId || !reportSummary || sidebarSelection.kind !== 'client') {
      setScopeUnfilteredGroups(null);
      return;
    }
    let cancelled = false;
    void core
      .queryItems({
        scanId,
        scope: { kind: 'client', clientId: sidebarSelection.clientId },
        offset: 0,
        limit: 1,
      })
      .then((res) => {
        if (!cancelled) setScopeUnfilteredGroups(res.groups);
      })
      .catch((err) => {
        if (err instanceof ScanNotFoundError) onError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [core, onError, scanId, reportSummary, sidebarSelection, reportRevision]);

  const handleRequestPage = useCallback((pageIndex: number, hasCurrentItems: boolean) => {
    const request = pageRequestRef.current;
    if (request?.params === itemQuery && request.selectionRevision === selectionRevision && request.hasLayout) {
      void fetchPage(request, pageIndex, hasCurrentItems);
    }
  }, [itemQuery, selectionRevision, fetchPage]);

  const patchItemToggleIfCurrent = useCallback(
    (previousParams: ItemQueryParams | undefined, itemId: string, nextRevision: number, forcedSelected?: boolean) => {
      if (previousParams && pageRequestRef.current?.params === previousParams && nextRevision > 0) {
        setPageItems((current) =>
          applyItemToggle(current, itemId, nextRevision - 1, nextRevision, forcedSelected),
        );
      }
    },
    [],
  );

  const resetPagination = useCallback(() => {
    pageRequestRef.current = null;
    setGroups([]);
    setProjectGroups(undefined);
    setTotalItems(0);
    setPageItems(new Map());
    setScopeUnfilteredGroups(null);
  }, []);

  const resetFilters = useCallback(() => {
    setSearchInput('');
    setFilter({ age: 'all' });
    setSortOrder('sizeDesc');
    setGroupsSessionsByProject(true);
  }, []);

  return {
    filter,
    setFilter,
    searchInput,
    setSearchInput,
    sortOrder,
    setSortOrder,
    groupsSessionsByProject,
    setGroupsSessionsByProject,
    groups,
    projectGroups,
    totalItems,
    pageItems,
    scopeUnfilteredGroups,
    pageRequestRef,
    currentScope,
    activeGroupBy,
    effectiveFilter,
    handleRequestPage,
    patchItemToggleIfCurrent,
    resetPagination,
    resetFilters,
  };
}
