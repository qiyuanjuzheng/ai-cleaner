# Unified Space Checkup Overview (4-Domain Parallel Scan)

**Date**: 2026-12-13  
**Status**: Approved

## 1. Goal

Eliminate the fragmented cleanup experience where users must visit 4 separate views (AI Clients, Project Space / Worktrees, Dev Caches, Skills & MCP Inventory) and manually trigger scans one by one.

Upgrade the existing home screen (`SafeCleanView` under `allClients`) into a **Unified Space Checkup Overview** that scans all 4 domains in parallel on a single scan action and surfaces a clear cross-domain reclaimable space bill, while preserving every existing safety gate and keeping the sidebar uncluttered.

## 2. Core Decisions

1. **Entry point**: Upgrade `SafeCleanView` directly — no new top-level sidebar destination.
2. **Hero clarity (Option A)**:
   - The Hero primary number and CTA button continue to reflect **only** the selected AI-client safe buckets (`一键安全清理 AI 客户端 (X GB)`), so clicking the CTA never surprises the user by cleaning other domains.
   - Directly below the AI safe buckets, render a unified **4-Domain Checkup Summary & Cards** section (`CheckupDomainsGrid`) showing the cross-domain total reclaimable space and 3 live domain cards (DevCache, Skills & MCP Inventory, Git Worktrees / Project Space).
3. **Zero protocol breaking changes**:
   - Frontend orchestrates existing RPCs in parallel when starting a scan / rescan:
     - `core.startScan()` (covers AI Clients + Project Space / Git Worktrees)
     - `loadDevCaches(true)` (`devCache.scan`)
     - `loadInventory(true)` (`inventory.list`)
   - All three run concurrently in Sidecar's detached task model; each domain card renders progressively as its snapshot arrives. Failures in any secondary domain degrade only that card with a retry button.
4. **Safety boundaries preserved**:
   - Every domain keeps its own preview/confirmation modal (`trash.preview`, `devCache.preview`, `inventory.preview`, Worktree confirmation) and `SafetyGuard` / `ExcludedItemStore` / TOCTOU checks untouched.

## 3. Architecture

- `apps/desktop/src/lib/checkupSummary.ts`: Pure aggregation functions computing per-domain status (`idle` | `loading` | `ready` | `clean` | `error`), reclaimable bytes, item counts, estimate flags, and combined 4-domain totals without double-counting.
- `apps/desktop/src/components/CheckupDomainsGrid.tsx`: Presentational component styled with semantic CSS tokens (`tokens.css`, responsive at `1020×660`) and trilingual copy (`zh-CN`, `en`, `ja`).
- `apps/desktop/src/views/SafeCleanView.tsx`: Integrates `CheckupDomainsGrid` seamlessly between the AI safe buckets and the safety promise strip.
- `apps/desktop/src/App.tsx`: Triggers parallel `loadDevCaches(true)` and `loadInventory(true)` alongside `core.startScan()` (guarded for partial test mocks), passes derived checkup summary and navigation/retry callbacks into `SafeCleanView`.

## 4. Verification

- Unit tests: `checkupSummary.test.ts`, `SafeCleanView.test.tsx`, `bilingualViews.test.tsx` (zero residual CJK in English mode), `no-raw-colors.test.ts`, `layout.test.ts`.
- Full frontend suite: `npm run typecheck && npm test && npm run build && npm run test:e2e`.
