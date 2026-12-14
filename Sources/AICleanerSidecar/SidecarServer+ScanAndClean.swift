import AICleanerCore
import CPlatformSupport
import Dispatch
#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SidecarServer {
    func startScan() throws -> RPCValue {
        guard scanTask == nil else { throw RPCError.scanInProgress }
        let id = UUID().uuidString
        let configuredRepoRoots = try withStorage { try repoRoots.loadChecked() }
        // Apply project rules in Session so their rows and snapshots can be restored without rescanning.
        let excludedItems = try withStorage { try exclusions.loadChecked() }.filter { $0.isProject != true }
        let scanner = self.scanner
        let progress = AsyncStream<ScanProgressEvent>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let relay = Task { [weak self] in
            for await event in progress.stream { await self?.sendProgress(event, scanID: id) }
        }
        let cancelFlag = CoreLock(initialState: false)
        activeScanID = id
        activeScanCancelFlag = cancelFlag
        lastProgressAt = nil
        session = nil
        cachedQueries.removeAll()
        replaceSelection([])
        preview = nil
        uninstallPreview = nil
        scanTask = Task.detached(priority: .utility) { [weak self] in
            let isCancelled: @Sendable () -> Bool = {
                cancelFlag.withLock { $0 }
            }
            // 在 GCD 后台队列执行同步阻塞的文件系统扫描，避免占用 Swift 协作线程池导致 scan.cancel 无法及时调度。
            let (report, snapshots): (ScanReport, [String: FileCleanupSnapshot]) = await withCheckedContinuation { continuation in
                DispatchQueue.global(qos: .utility).async {
                    let report = scanner.scan(
                        repoRoots: configuredRepoRoots,
                        excludedItems: excludedItems,
                        now: nil,
                        onProgress: { event in
                            if !isCancelled() {
                                progress.continuation.yield(event)
                            }
                        },
                        isCancelled: isCancelled
                    )
                    var snapshots: [String: FileCleanupSnapshot] = [:]
                    var missingSnapshots = 0
                    for item in report.allDisplayedItems where item.hardProtectionReason == nil {
                        if isCancelled() { break }
                        // A failed scan-time capture cannot authorize cleanup from a newer filesystem state.
                        if let captured = item.cleanupSnapshot {
                            snapshots[item.id] = captured
                        } else {
                            missingSnapshots += 1
                        }
                    }
                    if missingSnapshots > 0 && !isCancelled() {
                        SidecarRuntime.writeDiagnostic("aicleaner-core: SCAN_SNAPSHOT_MISSING \(missingSnapshots) item(s)")
                    }
                    continuation.resume(returning: (report, snapshots))
                }
            }
            progress.continuation.finish()
            await relay.value
            await self?.finishScan(id: id, report: report, snapshots: snapshots, cancelled: isCancelled() || Task.isCancelled)
        }
        return .object(["scanId": .string(id)])
    }

    func sendProgress(_ event: ScanProgressEvent, scanID: String) {
        guard activeScanID == scanID,
              activeScanCancelFlag?.withLock({ $0 }) != true,
              scanTask?.isCancelled != true else { return }
        let now = ContinuousClock.now
        if let lastProgressAt, lastProgressAt.duration(to: now) < .milliseconds(150) { return }
        lastProgressAt = now
        notify("scan.progress", params: RPCWire.progress(event, scanID: scanID))
    }

    func finishScan(id: String, report: ScanReport, snapshots: [String: FileCleanupSnapshot], cancelled: Bool) {
        guard activeScanID == id else { return }
        let wasCancelled = cancelled || activeScanCancelFlag?.withLock({ $0 }) == true || scanTask?.isCancelled == true
        activeScanID = nil
        activeScanCancelFlag = nil
        scanTask = nil
        lastRequestAt = .now
        var params: [String: RPCValue] = ["scanId": .string(id), "status": .string("cancelled"), "summary": .null]
        if !wasCancelled {
            do {
                let paths = try projectProtection.load()
                let projectSpaces = try projectProtection.loadProjectSpaces()
                let excludedItems = try exclusions.loadChecked()
                let next = Session(id: id, report: report, snapshots: snapshots, protectedPaths: paths,
                                   protectedProjectSpaces: projectSpaces, excludedItems: excludedItems, platform: platform)
                session = next
                cachedQueries.removeAll()
                reportRevision += 1
                params["status"] = .string("completed")
                params["summary"] = RPCWire.summary(next.report, platform: platform)
            } catch {
                params["status"] = .string("failed")
                params["error"] = RPCError.storage(error).value
            }
        }
        params["reportRevision"] = .count(reportRevision)
        notify("scan.completed", params: .object(params))
    }

    func requiredSession(_ params: [String: RPCValue]) throws -> Session {
        let id = try requiredString("scanId", in: params)
        if let session, session.id == id { return session }
        if activeScanID == id { throw RPCError.scanNotReady }
        throw RPCError.scanNotFound
    }

    func rejectUnknownFields(in params: [String: RPCValue], allowing names: Set<String>) throws {
        guard params.keys.allSatisfy(names.contains) else { throw RPCError.invalidParams }
    }

    func validateQueryObjects(in params: [String: RPCValue]) throws {
        if let value = params["scope"], value != .null {
            guard let scope = value.object else { throw RPCError.invalidParams }
            try rejectUnknownFields(in: scope, allowing: ["kind", "clientId", "projectId"])
        }
        if let value = params["filter"], value != .null {
            guard let filter = value.object else { throw RPCError.invalidParams }
            try rejectUnknownFields(in: filter, allowing: [
                "search", "category", "recommendation", "age", "matchingRuleIds", "matchingClientIds",
                "matchingCategories", "matchingRecommendations", "matchRecentlyModified"
            ])
        }
    }

    func scopedItems(_ params: [String: RPCValue], scan: Session, project: ProjectScope? = nil) throws -> ScopedItems {
        let all: [CleanableItem]
        var projectScope = project
        var isProjectSpaceScope = false
        if let project {
            all = projectSessions(project, scan: scan)
        } else if let value = params["scope"], value != .null {
            guard let scope = value.object else { throw RPCError.invalidParams }
            switch try requiredString("kind", in: scope) {
            case "all": all = scan.report.allDisplayedItems
            case "worktrees":
                all = scan.report.allDisplayedItems.filter { $0.worktreeSubpath != nil }
            case "client":
                let id = try requiredString("clientId", in: scope)
                all = scan.report.clientSummaries.first { $0.id == id }?.allDisplayedItems ?? []
            case "clientProjects":
                let clientID = try requiredString("clientId", in: scope)
                let id = try requiredString("projectId", in: scope)
                let scope = ProjectScope(project: try requiredProject(id, scan: scan), clientID: clientID)
                projectScope = scope
                all = projectSessions(scope, scan: scan)
            case "projectSpace":
                guard scope["clientId"] == nil else { throw RPCError.invalidParams }
                let id = try requiredString("projectId", in: scope)
                guard let spaceID = scan.report.projectSpaceIndex.project(forWireValue: id) else {
                    throw RPCError.invalidParams
                }
                isProjectSpaceScope = true
                all = scan.report.projectSpaceIndex.items(for: spaceID, in: scan.report.allDisplayedItems, platform: platform)
            default: throw RPCError.invalidParams
            }
        } else {
            all = scan.report.allDisplayedItems
        }
        let values: [String: RPCValue]
        if let rawFilter = params["filter"], rawFilter != .null {
            guard let decoded = rawFilter.object else { throw RPCError.invalidParams }
            values = decoded
        } else {
            values = [:]
        }
        let filter = ScanItemFilter(
            search: try optionalString("search", in: values) ?? "",
            category: try optionalEnum("category", in: values),
            recommendation: try optionalEnum("recommendation", in: values),
            age: try optionalEnum("age", in: values) ?? .all,
            matchingRuleIDs: try optionalStringSet("matchingRuleIds", in: values),
            matchingClientIDs: try optionalStringSet("matchingClientIds", in: values),
            matchingCategories: try optionalEnumSet("matchingCategories", in: values),
            matchingRecommendations: try optionalEnumSet("matchingRecommendations", in: values),
            matchRecentlyModified: try optionalBool("matchRecentlyModified", in: values) ?? false
        )
        let isProjectScope = projectScope != nil
        let filtered = filter.applying(to: all, modificationDate: { item in
            if isProjectScope { return item.cleanupSnapshot?.modifiedAt }
            return item.isCleanable ? item.modifiedAt : nil
        }, searchIndex: { scan.searchIndex[$0] })
        return ScopedItems(
            all: all,
            filtered: filtered,
            isProjectScope: isProjectScope,
            isProjectSpaceScope: isProjectSpaceScope
        )
    }

    func queryItems(_ params: [String: RPCValue], scan: Session, project: ProjectScope? = nil) throws -> RPCValue {
        let sort: ScanItemSort = try optionalEnum("sort", in: params) ?? .sizeDescending
        let groupBy: ScanItemGroupBy = try optionalEnum("groupBy", in: params) ?? .recommendation
        let offset = try optionalInt("offset", in: params) ?? 0
        let limit = try optionalInt("limit", in: params) ?? 200
        guard offset >= 0, (1...200).contains(limit) else { throw RPCError.invalidParams }

        let cacheKey = QueryCacheKey(
            scanID: scan.id,
            reportRevision: reportRevision,
            projectID: project?.project.id,
            projectClientID: project?.clientID,
            scope: params["scope"],
            filter: params["filter"],
            sort: sort,
            groupBy: groupBy
        )

        // The cutoff for an age filter can change while the report stays open.
        let age = params["filter"]?.object?["age"]
        let cacheable = age == nil || age == .null || age == .string("all")
        let resolved: CachedQuery
        if cacheable, let index = cachedQueries.firstIndex(where: { $0.key == cacheKey }) {
            resolved = cachedQueries.remove(at: index)
        } else {
            let scoped = try scopedItems(params, scan: scan, project: project)
            let items = scoped.isProjectSpaceScope ? scoped.filtered : sort.sorting(scoped.filtered)
            let buckets = ScanItemBuckets(items: items)
            let projectBuckets = (!scoped.isProjectSpaceScope && groupBy == .project)
                ? ScanItemProjectBuckets(items: items, catalog: scan.catalog)
                : nil
            let orderedItems = scoped.isProjectSpaceScope
                ? items
                : (projectBuckets?.sections.flatMap(\.items) ?? buckets.sections.flatMap(\.items))
            resolved = CachedQuery(
                key: cacheKey,
                scoped: scoped,
                buckets: buckets,
                projectBuckets: projectBuckets,
                orderedItems: orderedItems
            )
        }
        if cacheable {
            cachedQueries.append(resolved)
            if cachedQueries.count > 4 { cachedQueries.removeFirst() }
        }

        let selectedIDs = self.selectedIDs
        let fullySelected = ScanItemSelection.fullySelectedSections(in: resolved.buckets.bulkSelectable, selectedIDs: selectedIDs)
        let groups = resolved.buckets.sections.map { section in
            RPCValue.object([
                "recommendation": .string(section.recommendation.rawValue), "itemCount": .count(section.items.count),
                "totalBytes": .integer(section.totalBytes), "allBulkSelected": .bool(fullySelected.contains(section.recommendation))
            ])
        }
        let projectGroupsPayload: [RPCValue]? = resolved.projectBuckets?.sections.map { section in
            let bulkIDs = section.items.lazy.filter(\.isBulkSelectable).map(\.id)
            let isAllBulkSelected = section.bulkSelectableCount > 0 && bulkIDs.allSatisfy(selectedIDs.contains)
            let path = section.project.workspacePath
            let isProtectedSpace = section.items.contains { item in
                guard let spaceID = scan.report.projectSpaceIndex.project(forItemID: item.id), spaceID != .unidentified else {
                    return false
                }
                return scan.protectedProjectSpaces[spaceID.wireValue] != nil
            }
            let isProtected = (path.map(scan.protectedPaths.contains) ?? false) || isProtectedSpace
            var fields: [String: RPCValue] = [
                "projectId": .string(projectID(section.project)),
                "name": .string(section.project.name),
                "itemCount": .count(section.items.count),
                "totalBytes": .integer(section.totalBytes),
                "bulkSelectableCount": .count(section.bulkSelectableCount),
                "individualOnlyCount": .count(section.individualOnlyCount),
                "allBulkSelected": .bool(isAllBulkSelected),
                "selectedCount": .count(section.items.count { selectedIDs.contains($0.id) }),
                "isProtected": .bool(isProtected),
            ]
            if let path { fields["workspacePath"] = .string(path) }
            return .object(fields)
        }
        let page = resolved.orderedItems.dropFirst(min(offset, resolved.orderedItems.count)).prefix(limit)
        let rows = Array(page.map { item in
            let kind = resolved.scoped.isProjectSpaceScope ? scan.report.projectSpaceIndex.kind(forItemID: item.id) : nil
            let row = RPCWire.item(item, selected: selectedIDs, projectSpaceKind: kind)
            guard resolved.scoped.isProjectScope, var fields = row.object else { return row }
            let artifacts = scan.catalog.artifacts(for: item).compactMap { scan.itemsByID[$0.id] }
            fields["artifacts"] = .array(artifacts.map { RPCWire.item($0, selected: selectedIDs) })
            return .object(fields)
        })
        var reply: [String: RPCValue] = [
            "reportRevision": .count(reportRevision), "total": .count(resolved.scoped.filtered.count),
            "groups": .array(groups), "items": .array(rows)
        ]
        if let projectGroupsPayload {
            reply["projectGroups"] = .array(projectGroupsPayload)
        }
        return .object(reply)
    }

    func applySelection(_ params: [String: RPCValue], scan: Session) throws -> RPCValue {
        let op = try requiredString("op", in: params)
        if op == "clearAll" {
            replaceSelection([])
            return selectionResult(scan)
        }
        let cached = cachedQueries.last { entry in
            let key = entry.key
            return key.scanID == scan.id && key.reportRevision == reportRevision && key.projectID == nil
                && key.scope == params["scope"] && key.filter == params["filter"]
        }
        let scope = try cached?.scoped ?? scopedItems(params, scan: scan)
        if scope.isProjectSpaceScope {
            guard op == "toggle" else { throw RPCError.invalidParams }
            let ids = try requiredIDs("itemIds", in: params)
            guard ids.count == 1 else { throw RPCError.invalidParams }
        }
        var next = selectedIDs
        switch op {
        case "toggle":
            var visibleIDs = Set(scope.filtered.map(\.id))
            if scope.isProjectScope {
                for item in scope.filtered {
                    visibleIDs.formUnion(scan.catalog.artifacts(for: item).map(\.id))
                }
            }
            for id in Set(try requiredIDs("itemIds", in: params)) {
                let item = try requiredItem(id, in: scan)
                guard visibleIDs.contains(id) else { throw RPCError.invalidParams }
                switch ScanItemSelection.toggle(item, isSelected: next.contains(id)) {
                case .select: next.insert(id)
                case .deselect: next.remove(id)
                case .confirmRisk: throw RPCError.riskConfirmation
                case .blocked: throw safetyBlocked(item.hardProtectionReason ?? "Protected item", localized: item.hardProtectionMessage)
                }
            }
        case "selectRecommendedInScope":
            next = ScanItemSelection.selecting(scope.all, from: next, recommendation: .recommended)
        case "selectSafeBuckets":
            guard let rawCategories = params["categories"]?.array, rawCategories.count <= 16 else {
                throw RPCError.invalidParams
            }
            var categories: Set<ScanCategory> = []
            for value in rawCategories {
                guard let raw = value.string, let category = ScanCategory(rawValue: raw) else {
                    throw RPCError.invalidParams
                }
                categories.insert(category)
            }
            next = ScanItemSelection.selectingSafeBuckets(scope.all, categories: categories)
        case "selectSection", "deselectSection", "toggleSection":
            let recommendation: CleanupRecommendation? = try optionalEnum("recommendation", in: params)
            guard let recommendation, recommendation.isCleanable else { throw RPCError.invalidParams }
            let deselect = op == "deselectSection" || (op == "toggleSection" &&
                ScanItemSelection.fullySelectedSections(in: scope.filtered, selectedIDs: next).contains(recommendation))
            next = deselect
                ? ScanItemSelection.deselecting(scope.filtered, from: next, recommendation: recommendation)
                : ScanItemSelection.selecting(scope.filtered, from: next, recommendation: recommendation)
        case "selectProjectGroup", "deselectProjectGroup", "toggleProjectGroup":
            let targetProjectID = try requiredString("projectId", in: params)
            let groupItems = scope.filtered.filter { projectID(scan.catalog.projectID(for: $0)) == targetProjectID }
            let bulkIDs = groupItems.filter(\.isBulkSelectable).map(\.id)
            let hasSelection = groupItems.contains { next.contains($0.id) }
            let deselect = op == "deselectProjectGroup"
                || (op == "toggleProjectGroup" && hasSelection && bulkIDs.allSatisfy(next.contains))
            next = deselect
                ? ScanItemSelection.deselecting(groupItems, from: next)
                : ScanItemSelection.selecting(groupItems, from: next)
        case "selectAllVisible": next = ScanItemSelection.selecting(scope.filtered, from: next)
        case "invertVisible": next = ScanItemSelection.inverting(scope.filtered, from: next)
        case "clearVisible": next = ScanItemSelection.deselecting(scope.filtered, from: next)
        default: throw RPCError.invalidParams
        }
        replaceSelection(next)
        return selectionResult(scan)
    }

    func replaceSelection(_ next: Set<String>) {
        guard next != selectedIDs else { return }
        selectedIDs = next
        selectionRevision += 1
        preview = nil
    }

    func selectionResult(_ scan: Session) -> RPCValue {
        RPCWire.selection(CleanupSelectionSummary(selectedIDs: selectedIDs, itemsByID: scan.itemsByID), revision: selectionRevision)
    }

    func makePreview(_ scan: Session) throws -> RPCValue {
        let summary = CleanupSelectionSummary(selectedIDs: selectedIDs, itemsByID: scan.itemsByID)
        guard !summary.items.isEmpty else { throw RPCError.invalidParams }
        let token = UUID().uuidString
        preview = Preview(token: token, scanID: scan.id, reportRevision: reportRevision,
                          selectionRevision: selectionRevision, summary: summary)
        return .object(["confirmationToken": .string(token), "totalBytes": .integer(summary.totalBytes),
                        "hasNotRecommended": .bool(!summary.riskItems.isEmpty),
                        "items": .array(summary.items.map { RPCWire.item($0, selected: selectedIDs) })])
    }

    func executeTrash(_ params: [String: RPCValue], scan: Session) async throws -> RPCValue {
        let token = try requiredString("confirmationToken", in: params)
        guard let preview, preview.token == token, preview.scanID == scan.id,
              preview.reportRevision == reportRevision, preview.selectionRevision == selectionRevision else {
            throw RPCError.invalidConfirmation
        }
        let acknowledged = try optionalBool("acknowledgedNotRecommendedRisk", in: params) ?? false
        if !preview.summary.riskItems.isEmpty && !acknowledged { throw RPCError.riskConfirmation }
        let protectedPaths = try withStorage { try projectProtection.load() }
        let protectedProjectSpaces = try withStorage { try projectProtection.loadProjectSpaces() }
        let excludedItems = try withStorage { try exclusions.loadChecked() }
        var containsExcludedItem = false
        if excludedItems != scan.excludedItems {
            let current = scan.rawReport.filtering(excludedItems: excludedItems, catalog: scan.catalog, platform: platform)
            let availableIDs = Set(current.allDisplayedItems.map(\.id))
            containsExcludedItem = preview.summary.items.contains { !availableIDs.contains($0.id) }
        }
        if protectedPaths != scan.protectedPaths || protectedProjectSpaces != scan.protectedProjectSpaces || containsExcludedItem {
            refreshSession(scan, report: scan.rawReport, protectedPaths: protectedPaths,
                           protectedProjectSpaces: protectedProjectSpaces, excludedItems: excludedItems)
            throw RPCError.invalidConfirmation
        }

        self.preview = nil
        let trashCleaner = self.cleaner
        let protectionStore = self.projectProtection
        let exclusionStore = self.exclusions
        let itemsToTrash = preview.summary.items
        let scanCatalog = scan.catalog
        let scanSpaceIndex = scan.rawReport.projectSpaceIndex
        let scanSnapshots = scan.snapshots
        let result = await Task.detached(priority: .userInitiated) {
            trashCleaner.trash(items: itemsToTrash, allowNotRecommendedOverride: acknowledged,
                               projectCatalog: scanCatalog, projectSpaceIndex: scanSpaceIndex,
                               projectProtectionStore: protectionStore,
                               verifyProjectSelection: true, scannedSnapshots: scanSnapshots,
                               excludedItemStore: exclusionStore)
        }.value
        if !result.trashedItems.isEmpty, let activeScan = session, activeScan.id == scan.id {
            let report = activeScan.rawReport.removing(trashedRecords: result.trashedItems)
            refreshSession(activeScan, report: report, protectedPaths: protectedPaths,
                           protectedProjectSpaces: protectedProjectSpaces, excludedItems: excludedItems)
        }
        var reply: [String: RPCValue] = ["result": RPCWire.cleanup(result), "reportRevision": .count(reportRevision)]
        appendHistory(result: result, to: &reply)
        return .object(reply)
    }
}
