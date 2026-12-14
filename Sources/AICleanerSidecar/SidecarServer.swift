import AICleanerCore
import AICleanerMulticaClient
import CPlatformSupport
import Dispatch
#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

actor SidecarServer {
    static let protocolVersion = "1.0"
    static let coreVersion = String(cString: aicl_core_build_version())
    static let idleTimeout = Duration.seconds(600)

    let extensionMethods: [String: SidecarExtensionHandler]

    struct Session {
        let id: String
        let rawReport: ScanReport
        let catalog: ProjectSessionCatalog
        let legacyProtection: ProjectLocationMatcher
        let report: ScanReport
        let itemsByID: [String: CleanableItem]
        let searchIndex: [String: String]
        let snapshots: [String: FileCleanupSnapshot]
        let protectedPaths: Set<String>
        let protectedProjectSpaces: [String: Set<String>]
        let excludedItems: [ExcludedItemRecord]

        init(id: String, report: ScanReport, snapshots: [String: FileCleanupSnapshot],
             protectedPaths: Set<String>, protectedProjectSpaces: [String: Set<String>],
             excludedItems: [ExcludedItemRecord], platform: any PlatformAdapter) {
            let catalog = ProjectSessionCatalog(items: report.projectItems)
            let legacyProtection = catalog.protection(for: protectedPaths, platform: platform)
            let unionProtection = catalog.protection(
                for: protectedPaths,
                projectSpaceIndex: report.projectSpaceIndex,
                protectedProjectSpaces: protectedProjectSpaces,
                platform: platform
            )
            let displayReport = report.filtering(excludedItems: excludedItems, catalog: catalog, platform: platform)
                .applyingProjectProtection(unionProtection)
            let itemsByID = Dictionary(displayReport.allDisplayedItems.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            self.id = id
            self.rawReport = report
            self.catalog = catalog
            self.legacyProtection = legacyProtection
            self.report = displayReport
            self.itemsByID = itemsByID
            self.searchIndex = itemsByID.mapValues(ScanItemFilter.searchableText)
            self.snapshots = snapshots
            self.protectedPaths = protectedPaths
            self.protectedProjectSpaces = protectedProjectSpaces
            self.excludedItems = excludedItems
        }
    }

    struct ProjectScope {
        let project: SessionProject
        let clientID: String?
    }

    struct ScopedItems {
        let all: [CleanableItem]
        let filtered: [CleanableItem]
        let isProjectScope: Bool
        let isProjectSpaceScope: Bool
    }

    struct QueryCacheKey: Equatable {
        let scanID: String
        let reportRevision: Int
        let projectID: SessionProjectID?
        let projectClientID: String?
        let scope: RPCValue?
        let filter: RPCValue?
        let sort: ScanItemSort
        let groupBy: ScanItemGroupBy
    }

    struct CachedQuery {
        let key: QueryCacheKey
        let scoped: ScopedItems
        let buckets: ScanItemBuckets
        let projectBuckets: ScanItemProjectBuckets?
        let orderedItems: [CleanableItem]
    }

    struct Preview {
        let token: String
        let scanID: String
        let reportRevision: Int
        let selectionRevision: Int
        let summary: CleanupSelectionSummary
    }

    struct UninstallPreview {
        let token: String
        let plan: UninstallPlan
    }

    struct BuiltInClientState {
        let profile: AIClientProfile
        let enabled: Bool
        let hasUninstall: Bool
    }

    let platform: any PlatformAdapter
    var scanner: any ScanPerforming
    let cleaner: TrashCleaner
    var uninstallPlanner: UninstallPlanner
    let uninstallExecutor: UninstallExecutor
    let commandLauncher: any ProcessLaunching
    let repoRoots: RepoRootStore
    let exclusions: ExcludedItemStore
    let history: CleanupHistoryStore
    let projectProtection: ProjectProtectionStore
    let settings: SettingsStore
    let pluginStore: ClientPackStore
    let pluginLoader: ClientPackLoader
    let usingDefaultScanner: Bool
    let usingDefaultUninstallPlanner: Bool
    var pluginSnapshots: [InstalledPluginSnapshot]
    var builtInClientStates: [BuiltInClientState]
    let emit: @Sendable (RPCValue) -> Void

    var handshaken = false
    var shouldShutdown = false
    var lastRequestAt = ContinuousClock.now
    var lastProgressAt: ContinuousClock.Instant?
    var activeScanID: String?
    var activeScanCancelFlag: CoreLock<Bool>?
    var scanTask: Task<Void, Never>?
    var inFlightTasks: [UUID: Task<Void, Never>] = [:]
    var session: Session?

    static let detachedMethods: Set<String> = [
        "clients.list",
        "trash.execute",
        "uninstall.preview",
        "uninstall.execute",
        "plugins.setEnabled",
        "plugins.reload",
        "inventory.list",
        "inventory.preview",
        "inventory.execute",
        "devCache.scan",
        "devCache.preview",
        "devCache.execute",
    ]
    var cachedQueries: [CachedQuery] = []
    var reportRevision = 0
    var selectionRevision = 0
    var selectedIDs: Set<String> = []
    var preview: Preview?
    var uninstallPreview: UninstallPreview?
    var inventorySnapshot: InventorySnapshot?
    var inventoryRevision = 0
    var inventoryPathsByID: [String: String] = [:]
    var inventorySources: [ResolvedInventorySource] = []
    var inventoryCleaner: InventoryCleaner?
    var inventoryPreview: InventoryPreview?
    var latestDevCacheSnapshot: DevCacheScannedSnapshot?
    var latestDevCachePreview: DevCachePreview?

    struct DevCachePreview {
        let snapshotID: String
        let requestedItemIDs: Set<String>
    }

    struct InventoryPreview {
        let token: String
        let prepared: PreparedInventoryCleanup
        let sources: [ResolvedInventorySource]
        let cleaner: InventoryCleaner
    }

    init(platform: any PlatformAdapter = HostPlatformAdapter.shared, scanner: (any ScanPerforming)? = nil,
         uninstallPlanner: UninstallPlanner? = nil, uninstallExecutor: UninstallExecutor? = nil,
         legacyAppearance: @escaping @Sendable () -> AppearanceMode? = SettingsStore.installedAppearance,
         extensionMethods: [String: SidecarExtensionHandler] = [:],
         launcher: (any ProcessLaunching)? = nil,
         emit: @escaping @Sendable (RPCValue) -> Void) {
        self.extensionMethods = extensionMethods
        let usingDefaultScanner = scanner == nil
        let usingDefaultUninstallPlanner = uninstallPlanner == nil
        let projectProtection = ProjectProtectionStore(platform: platform)
        let safetyGuard = scanner?.safetyGuard ?? SafetyGuard(platform: platform)
        let settings = SettingsStore(directory: platform.userDataDirectory(), legacyAppearance: legacyAppearance)
        let disabledBuiltInIDs = Set((try? settings.load().disabledBuiltInClientIds) ?? [])
        let pluginStore = ClientPackStore(platform: platform)
        let pluginLoader = ClientPackLoader(platform: platform, safetyGuard: safetyGuard, store: pluginStore)
        let allBuiltInProfiles = BuiltInClientRules.profiles(for: platform, safetyGuard: safetyGuard)
        let allBuiltInInstallSpecs = InstallRuleCatalog.specs(for: platform)
        let catalog = pluginLoader.loadAndMerge(
            builtInProfiles: allBuiltInProfiles,
            builtInInstallSpecs: allBuiltInInstallSpecs
        )
        let activeScanProfiles = catalog.mergedProfiles.filter { !disabledBuiltInIDs.contains($0.id) }
        let builtInStates = allBuiltInProfiles.map { profile in
            BuiltInClientState(
                profile: profile,
                enabled: !disabledBuiltInIDs.contains(profile.id),
                hasUninstall: allBuiltInInstallSpecs[profile.id] != nil
            )
        }
        let resolvedScanner: any ScanPerforming = scanner ?? ScanEngine(
            homeDirectory: platform.homeDirectory,
            builtInProfiles: activeScanProfiles,
            safetyGuard: safetyGuard,
            sessionActivityGuards: Self.builtInSessionActivityGuards(platform: platform),
            platform: platform
        )
        let resolvedUninstallPlanner = uninstallPlanner ?? UninstallPlanner(
            platform: platform,
            safetyGuard: safetyGuard,
            profiles: catalog.mergedProfiles,
            specs: catalog.mergedInstallSpecs,
            projectProtection: projectProtection
        )
        self.platform = platform
        self.usingDefaultScanner = usingDefaultScanner
        self.usingDefaultUninstallPlanner = usingDefaultUninstallPlanner
        self.pluginStore = pluginStore
        self.pluginLoader = pluginLoader
        self.pluginSnapshots = catalog.snapshots
        self.builtInClientStates = builtInStates
        self.scanner = resolvedScanner
        self.commandLauncher = launcher ?? SystemProcessLauncher()
        self.cleaner = TrashCleaner(safetyGuard: resolvedScanner.safetyGuard)
        self.uninstallPlanner = resolvedUninstallPlanner
        self.uninstallExecutor = uninstallExecutor ?? UninstallExecutor(
            platform: platform, safetyGuard: resolvedScanner.safetyGuard, projectProtection: projectProtection
        )
        self.repoRoots = RepoRootStore(platform: platform, safetyGuard: resolvedScanner.safetyGuard)
        self.exclusions = ExcludedItemStore(platform: platform)
        self.history = CleanupHistoryStore(platform: platform)
        self.projectProtection = projectProtection
        self.settings = settings
        self.emit = emit
    }

    /// Dispatches a JSON-RPC line in strict stdin FIFO order for fast requests while
    /// detaching heavy I/O / subprocess methods so they never head-of-line block stdin.
    func dispatch(_ line: String, onComplete: @escaping @Sendable () -> Void) async -> Bool {
        let payload: RPCValue
        do {
            payload = try JSONDecoder().decode(RPCValue.self, from: Data(line.utf8))
        } catch {
            fail(RPCError(-32700, "Parse error"), id: .null)
            onComplete()
            return true
        }
        if let object = payload.object,
           let method = object["method"]?.string,
           Self.detachedMethods.contains(method) {
            let taskID = UUID()
            inFlightTasks[taskID] = Task { [weak self] in
                defer { onComplete() }
                guard let self else { return }
                if let reply = await self.handle(payload) {
                    self.emit(reply)
                }
                await self.clearInFlightTask(taskID)
            }
            return true
        }
        defer { onComplete() }
        return await receivePayload(payload)
    }

    func clearInFlightTask(_ id: UUID) {
        inFlightTasks.removeValue(forKey: id)
    }

    func waitForInFlightTasks() async {
        while !inFlightTasks.isEmpty {
            let pending = Array(inFlightTasks.values)
            for task in pending {
                await task.value
            }
        }
    }

    /// Returns false after the shutdown response has been written.
    func receive(_ line: String) async -> Bool {
        let payload: RPCValue
        do {
            payload = try JSONDecoder().decode(RPCValue.self, from: Data(line.utf8))
        } catch {
            fail(RPCError(-32700, "Parse error"), id: .null)
            return true
        }
        return await receivePayload(payload)
    }

    func receivePayload(_ payload: RPCValue) async -> Bool {
        if let batch = payload.array {
            guard !batch.isEmpty else {
                fail(.invalidRequest, id: .null)
                return true
            }
            var replies: [RPCValue] = []
            replies.reserveCapacity(batch.count)
            for item in batch {
                if let reply = await handle(item) {
                    replies.append(reply)
                }
            }
            if !replies.isEmpty { emit(.array(replies)) }
        } else if let reply = await handle(payload) {
            emit(reply)
        }
        return !shouldShutdown
    }

    func isIdle(now: ContinuousClock.Instant = .now) -> Bool {
        // The desktop still needs the completed report, selection, cleanup preview, inventory snapshot, and dev cache snapshot.
        scanTask == nil && inFlightTasks.isEmpty && session == nil && inventorySnapshot == nil && inventoryPreview == nil && latestDevCacheSnapshot == nil && lastRequestAt.duration(to: now) >= Self.idleTimeout
    }

    func stop() {
        activeScanID = nil
        activeScanCancelFlag?.withLock { $0 = true }
        activeScanCancelFlag = nil
        scanTask?.cancel()
        scanTask = nil
        for task in inFlightTasks.values {
            task.cancel()
        }
        inFlightTasks.removeAll()
    }

    func handle(_ payload: RPCValue) async -> RPCValue? {
        guard let request = payload.object,
              request["jsonrpc"] == .string("2.0"),
              let method = request["method"]?.string,
              request["id"]?.isRequestID != false else {
            return response(id: .null, key: "error", value: RPCError.invalidRequest.value)
        }
        let id = request["id"]
        lastRequestAt = .now
        do {
            guard !shouldShutdown else { throw RPCError.invalidRequest }
            guard request["params"] == nil || request["params"]?.object != nil else { throw RPCError.invalidParams }
            let result = try await route(method, params: request["params"]?.object ?? [:])
            return id.map { response(id: $0, key: "result", value: result) }
        } catch let error as RPCError {
            return id.map { response(id: $0, key: "error", value: error.value) }
        } catch {
            let error = RPCError(-32603, "Internal error")
            return id.map { response(id: $0, key: "error", value: error.value) }
        }
    }

    private func route(_ method: String, params: [String: RPCValue]) async throws -> RPCValue {
        if method == "core.handshake" {
            try rejectUnknownFields(in: params, allowing: ["protocolVersion", "clientVersion", "locale"])
            _ = try optionalString("clientVersion", in: params)
            _ = try optionalString("locale", in: params)
            let version = try requiredString("protocolVersion", in: params).split(separator: ".", omittingEmptySubsequences: false)
            guard version.count == 2, Int(version[0]) == 1, let minor = Int(version[1]), minor >= 0 else {
                throw RPCError.versionMismatch
            }
            handshaken = true
            return .object([
                "protocolVersion": .string(Self.protocolVersion), "coreVersion": .string(Self.coreVersion),
                "platform": .string(platform.platform.rawValue),
                "capabilities": .array([
                    "scan", "scan.progress", "items", "selection", "trash", "uninstall", "repoRoots", "worktrees", "history", "excluded", "projects", "settings", "plugins", "inventory", "devCache"
                ].map(RPCValue.string))
            ])
        }
        guard handshaken else { throw RPCError.versionMismatch }

        switch method {
        case "core.ping": return .object([:])
        case "core.shutdown":
            shouldShutdown = true
            stop()
            return .object([:])
        case "scan.start": return try startScan()
        case "scan.cancel":
            guard try requiredString("scanId", in: params) == activeScanID else { throw RPCError.scanNotFound }
            activeScanCancelFlag?.withLock { $0 = true }
            scanTask?.cancel()
            return .object([:])
        case "report.summary": return RPCWire.summary(try requiredSession(params).report, platform: platform)
        case "clients.list":
            let scan = try requiredSession(params)
            let planner = uninstallPlanner
            let statuses = await Task.detached(priority: .userInitiated) {
                planner.installStatuses()
            }.value
            return .object(["clients": .array(scan.report.clientSummaries.map { client in
                RPCWire.client(client, installStatus: statuses[client.id])
            })])
        case "items.query":
            try rejectUnknownFields(in: params, allowing: ["scanId", "scope", "filter", "sort", "groupBy", "offset", "limit"])
            try validateQueryObjects(in: params)
            return try queryItems(params, scan: requiredSession(params))
        case "items.get":
            let scan = try requiredSession(params)
            let items = try requiredIDs("ids", in: params).map { id in try requiredItem(id, in: scan) }
            return .object(["items": .array(items.map { RPCWire.item($0, selected: selectedIDs) })])
        case "items.resolvePath":
            let scan = try requiredSession(params)
            let item = try requiredItem(requiredString("itemId", in: params), in: scan)
            return .object(["path": .string(PlatformPath.fileSystemPath(for: item.url))])
        case "selection.apply":
            try rejectUnknownFields(in: params, allowing: ["scanId", "op", "scope", "filter", "itemIds", "recommendation", "projectId", "categories"])
            try validateQueryObjects(in: params)
            return try applySelection(params, scan: requiredSession(params))
        case "selection.confirmRisk":
            let scan = try requiredSession(params)
            let item = try requiredItem(requiredString("itemId", in: params), in: scan)
            if let reason = item.hardProtectionReason {
                throw safetyBlocked(reason, localized: item.hardProtectionMessage)
            }
            guard !item.isCleanable else { throw RPCError.invalidParams }
            replaceSelection(selectedIDs.union([item.id]))
            return selectionResult(scan)
        case "trash.preview": return try makePreview(requiredSession(params))
        case "trash.execute": return try await executeTrash(params, scan: requiredSession(params))
        case "uninstall.preview": return try await previewUninstall(params)
        case "uninstall.execute": return try await executeUninstall(params)
        case "history.list": return try .object(["records": .model(withStorage { try history.loadChecked() })])
        case "history.delete":
            let id = try requiredUUID("id", in: params)
            _ = try withStorage { try history.delete(id: id) }
            return .object([:])
        case "history.clear":
            try withStorage { try history.clearAll() }
            return .object([:])
        case "excluded.list": return try listExclusions()
        case "excluded.add": return try excludeItem(params, scan: requiredSession(params))
        case "excluded.addProject": return try excludeProject(params, scan: requiredSession(params))
        case "excluded.restore":
            let id = try requiredUUID("id", in: params)
            return try restoreExclusions(id: id)
        case "excluded.restoreAll": return try restoreExclusions(id: nil)
        case "projects.list": return try listProjects(params, scan: requiredSession(params))
        case "projects.sessions":
            let scan = try requiredSession(params)
            let project = try requiredProject(requiredString("projectId", in: params), scan: scan)
            let scope = ProjectScope(project: project, clientID: try optionalString("clientId", in: params))
            return try queryItems(params, scan: scan, project: scope)
        case "projects.setProtection": return try setProjectProtection(params)
        case "projectSpace.list": return try listProjectSpaces(params)
        case "projectSpace.setProtection": return try setProjectSpaceProtection(params)
        case "settings.get": return try .model(withStorage { try settings.load() })
        case "settings.set": return try setSettings(params)
        case "plugins.list":
            guard params.isEmpty else { throw RPCError.invalidParams }
            return pluginsListPayload()
        case "plugins.setEnabled":
            return try await setPluginEnabled(params)
        case "plugins.reload":
            guard params.isEmpty else { throw RPCError.invalidParams }
            await reloadPluginCatalogAsync()
            return pluginsListPayload()
        case "inventory.list":
            guard params.isEmpty else { throw RPCError.invalidParams }
            return await listInventory()
        case "inventory.resolvePath":
            return try resolveInventoryPath(params)
        case "inventory.preview":
            return try await previewInventoryCleanup(params)
        case "inventory.execute":
            return try await executeInventoryCleanup(params)
        case "devCache.scan":
            return try await scanDevCaches(params)
        case "devCache.preview":
            return try await previewDevCacheCleanup(params)
        case "devCache.execute":
            return try await executeDevCacheCleanup(params)
        case "devCache.resolvePath":
            return try resolveDevCachePath(params)
        case "repoRoots.list":
            guard params.isEmpty else { throw RPCError.invalidParams }
            return try listRepoRoots()
        case "repoRoots.validate":
            return try validateRepoRoot(params)
        case "repoRoots.add":
            return try addRepoRoot(params)
        case "repoRoots.remove":
            return try removeRepoRoot(params)
        case "disk.capacity":
            let capacity = StartupDiskCapacityReader(platform: platform).read()
            return .object(["total": capacity.map { .integer($0.totalBytes) } ?? .null,
                            "available": capacity.map { .integer($0.availableBytes) } ?? .null])
        default:
            guard method.hasPrefix("pro."), method.count > 4, !method.contains("*"),
                  let handler = extensionMethods[method] else { throw RPCError.methodNotFound }
            return try handler(params, platform)
        }
    }

    /// Partial patch: only supplied fields change. A supplied field must carry a
    /// valid value (`null` is rejected), and at least one known field is required.
    private func setSettings(_ params: [String: RPCValue]) throws -> RPCValue {
        var mode: AppearanceMode?
        var theme: ThemeID?
        var year: Int?
        var language: LanguagePreference?
        if let value = params["appearanceMode"] {
            guard let raw = value.string, let decoded = AppearanceMode(rawValue: raw) else { throw RPCError.invalidParams }
            mode = decoded
        }
        if let value = params["themeId"] {
            guard let raw = value.string, let decoded = ThemeID(rawValue: raw) else { throw RPCError.invalidParams }
            theme = decoded
        }
        if let value = params["seasonalPromptYear"] {
            guard let decoded = value.int, (2000...9999).contains(decoded) else { throw RPCError.invalidParams }
            year = decoded
        }
        if let value = params["language"] {
            guard let raw = value.string, let decoded = LanguagePreference(rawValue: raw) else { throw RPCError.invalidParams }
            language = decoded
        }
        guard mode != nil || theme != nil || year != nil || language != nil else { throw RPCError.invalidParams }
        return try .model(withStorage {
            try settings.update(appearanceMode: mode, themeId: theme, seasonalPromptYear: year, language: language)
        })
    }

    func clearInventoryState() {
        inventorySnapshot = nil
        inventoryPathsByID = [:]
        inventorySources = []
        inventoryCleaner = nil
    }

    func appendHistory(
        result: CleanupResult,
        kind: CleanupOperationKind = .cleanup,
        to reply: inout [String: RPCValue]
    ) {
        do {
            if let record = try history.record(result: result, kind: kind) {
                reply["historyRecord"] = try .model(record)
            }
        } catch {
            // Cleanup already happened. Preserve its result so the client cannot retry the same operation.
            reply["historyError"] = RPCError.storage(error).value
        }
    }
}
