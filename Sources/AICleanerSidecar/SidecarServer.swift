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

    private let extensionMethods: [String: SidecarExtensionHandler]

    private struct Session {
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

    private struct ProjectScope {
        let project: SessionProject
        let clientID: String?
    }

    private struct ScopedItems {
        let all: [CleanableItem]
        let filtered: [CleanableItem]
        let isProjectScope: Bool
        let isProjectSpaceScope: Bool
    }

    private struct QueryCacheKey: Equatable {
        let scanID: String
        let reportRevision: Int
        let projectID: SessionProjectID?
        let projectClientID: String?
        let scope: RPCValue?
        let filter: RPCValue?
        let sort: ScanItemSort
        let groupBy: ScanItemGroupBy
    }

    private struct CachedQuery {
        let key: QueryCacheKey
        let scoped: ScopedItems
        let buckets: ScanItemBuckets
        let projectBuckets: ScanItemProjectBuckets?
        let orderedItems: [CleanableItem]
    }

    private struct Preview {
        let token: String
        let scanID: String
        let reportRevision: Int
        let selectionRevision: Int
        let summary: CleanupSelectionSummary
    }

    private struct UninstallPreview {
        let token: String
        let plan: UninstallPlan
    }

    private struct BuiltInClientState {
        let profile: AIClientProfile
        let enabled: Bool
        let hasUninstall: Bool
    }

    private let platform: any PlatformAdapter
    private var scanner: any ScanPerforming
    private let cleaner: TrashCleaner
    private var uninstallPlanner: UninstallPlanner
    private let uninstallExecutor: UninstallExecutor
    private let commandLauncher: any ProcessLaunching
    private let repoRoots: RepoRootStore
    private let exclusions: ExcludedItemStore
    private let history: CleanupHistoryStore
    private let projectProtection: ProjectProtectionStore
    private let settings: SettingsStore
    private let pluginStore: ClientPackStore
    private let pluginLoader: ClientPackLoader
    private let usingDefaultScanner: Bool
    private let usingDefaultUninstallPlanner: Bool
    private var pluginSnapshots: [InstalledPluginSnapshot]
    private var builtInClientStates: [BuiltInClientState]
    private let emit: @Sendable (RPCValue) -> Void

    private var handshaken = false
    private var shouldShutdown = false
    private var lastRequestAt = ContinuousClock.now
    private var lastProgressAt: ContinuousClock.Instant?
    private var activeScanID: String?
    private var activeScanCancelFlag: CoreLock<Bool>?
    private var scanTask: Task<Void, Never>?
    private var inFlightTasks: [UUID: Task<Void, Never>] = [:]
    private var session: Session?

    private static let detachedMethods: Set<String> = [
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
    private var cachedQueries: [CachedQuery] = []
    private var reportRevision = 0
    private var selectionRevision = 0
    private var selectedIDs: Set<String> = []
    private var preview: Preview?
    private var uninstallPreview: UninstallPreview?
    private var inventorySnapshot: InventorySnapshot?
    private var inventoryRevision = 0
    private var inventoryPathsByID: [String: String] = [:]
    private var inventorySources: [ResolvedInventorySource] = []
    private var inventoryCleaner: InventoryCleaner?
    private var inventoryPreview: InventoryPreview?
    private var latestDevCacheSnapshot: DevCacheScannedSnapshot?
    private var latestDevCachePreview: DevCachePreview?

    private struct DevCachePreview {
        let snapshotID: String
        let requestedItemIDs: Set<String>
    }

    private struct InventoryPreview {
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

    private func clearInFlightTask(_ id: UUID) {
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

    private func receivePayload(_ payload: RPCValue) async -> Bool {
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

    private func handle(_ payload: RPCValue) async -> RPCValue? {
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

    private func pluginsListPayload() -> RPCValue {
        .object([
            "plugins": .array(pluginSnapshots.map(RPCWire.plugin)),
            "builtInClients": .array(builtInClientStates.map { state in
                RPCWire.builtInClientPack(
                    profile: state.profile,
                    enabled: state.enabled,
                    hasUninstall: state.hasUninstall,
                    homeDirectory: platform.homeDirectory
                )
            })
        ])
    }

    private static func builtInSessionActivityGuards(platform: any PlatformAdapter) -> [String: any SessionActivityGuard] {
        [MulticaSessionActivityGuard.clientID: MulticaSessionActivityGuard(platform: platform)]
    }

    private func reloadPluginCatalogAsync() async {
        let safetyGuard = scanner.safetyGuard
        let targetPlatform = self.platform
        let settingsStore = self.settings
        let loader = self.pluginLoader
        let (disabledBuiltInIDs, builtInProfiles, builtInInstallSpecs, catalog) = await Task.detached(priority: .userInitiated) {
            let disabledBuiltInIDs = Set((try? settingsStore.load().disabledBuiltInClientIds) ?? [])
            let builtInProfiles = BuiltInClientRules.profiles(for: targetPlatform, safetyGuard: safetyGuard)
            let builtInInstallSpecs = InstallRuleCatalog.specs(for: targetPlatform)
            let catalog = loader.loadAndMerge(
                builtInProfiles: builtInProfiles,
                builtInInstallSpecs: builtInInstallSpecs
            )
            return (disabledBuiltInIDs, builtInProfiles, builtInInstallSpecs, catalog)
        }.value
        applyReloadedPluginCatalog(
            safetyGuard: safetyGuard,
            disabledBuiltInIDs: disabledBuiltInIDs,
            builtInProfiles: builtInProfiles,
            builtInInstallSpecs: builtInInstallSpecs,
            catalog: catalog
        )
    }

    private func reloadPluginCatalog() {
        let safetyGuard = scanner.safetyGuard
        let disabledBuiltInIDs = Set((try? settings.load().disabledBuiltInClientIds) ?? [])
        let builtInProfiles = BuiltInClientRules.profiles(for: platform, safetyGuard: safetyGuard)
        let builtInInstallSpecs = InstallRuleCatalog.specs(for: platform)
        let catalog = pluginLoader.loadAndMerge(
            builtInProfiles: builtInProfiles,
            builtInInstallSpecs: builtInInstallSpecs
        )
        applyReloadedPluginCatalog(
            safetyGuard: safetyGuard,
            disabledBuiltInIDs: disabledBuiltInIDs,
            builtInProfiles: builtInProfiles,
            builtInInstallSpecs: builtInInstallSpecs,
            catalog: catalog
        )
    }

    private func applyReloadedPluginCatalog(
        safetyGuard: SafetyGuard,
        disabledBuiltInIDs: Set<String>,
        builtInProfiles: [AIClientProfile],
        builtInInstallSpecs: [String: ClientInstallSpec],
        catalog: LoadedPluginCatalog
    ) {
        let activeScanProfiles = catalog.mergedProfiles.filter { !disabledBuiltInIDs.contains($0.id) }
        pluginSnapshots = catalog.snapshots
        builtInClientStates = builtInProfiles.map { profile in
            BuiltInClientState(
                profile: profile,
                enabled: !disabledBuiltInIDs.contains(profile.id),
                hasUninstall: builtInInstallSpecs[profile.id] != nil
            )
        }
        if usingDefaultScanner {
            scanner = ScanEngine(
                homeDirectory: platform.homeDirectory,
                builtInProfiles: activeScanProfiles,
                safetyGuard: safetyGuard,
                sessionActivityGuards: Self.builtInSessionActivityGuards(platform: platform),
                platform: platform
            )
        }
        if usingDefaultUninstallPlanner {
            uninstallPlanner = UninstallPlanner(
                platform: platform,
                safetyGuard: safetyGuard,
                profiles: catalog.mergedProfiles,
                specs: catalog.mergedInstallSpecs,
                projectProtection: projectProtection
            )
        }
        uninstallPreview = nil
        inventoryPreview = nil
        clearInventoryState()
    }

    private func clearInventoryState() {
        inventorySnapshot = nil
        inventoryPathsByID = [:]
        inventorySources = []
        inventoryCleaner = nil
    }

    private func appendHistory(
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

    private func setPluginEnabled(_ params: [String: RPCValue]) async throws -> RPCValue {
        guard Set(params.keys) == ["id", "enabled"] else { throw RPCError.invalidParams }
        let id = try requiredString("id", in: params)
        guard let enabled = params["enabled"]?.bool else { throw RPCError.invalidParams }
        guard ClientPackValidation.isValidPluginID(id) else {
            throw RPCError.invalidParams
        }
        if pluginSnapshots.contains(where: { $0.id == id }) {
            let store = pluginStore
            do {
                _ = try await Task.detached(priority: .userInitiated) {
                    try store.setEnabled(pluginID: id, enabled: enabled)
                }.value
            } catch let error as RPCError {
                throw error
            } catch {
                throw RPCError.storage(error)
            }
            await reloadPluginCatalogAsync()
            guard let updated = pluginSnapshots.first(where: { $0.id == id }) else {
                throw RPCError.invalidParams
            }
            return .object(["plugin": RPCWire.plugin(updated)])
        }
        if builtInClientStates.contains(where: { $0.profile.id == id }) {
            let settingsStore = self.settings
            do {
                _ = try await Task.detached(priority: .userInitiated) {
                    try settingsStore.setBuiltInClientEnabled(clientID: id, enabled: enabled)
                }.value
            } catch let error as RPCError {
                throw error
            } catch {
                throw RPCError.storage(error)
            }
            await reloadPluginCatalogAsync()
            guard let updated = builtInClientStates.first(where: { $0.profile.id == id }) else {
                throw RPCError.invalidParams
            }
            return .object([
                "builtInClient": RPCWire.builtInClientPack(
                    profile: updated.profile,
                    enabled: updated.enabled,
                    hasUninstall: updated.hasUninstall,
                    homeDirectory: platform.homeDirectory
                )
            ])
        }
        throw RPCError.invalidParams
    }

    private func startScan() throws -> RPCValue {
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

    private func sendProgress(_ event: ScanProgressEvent, scanID: String) {
        guard activeScanID == scanID,
              activeScanCancelFlag?.withLock({ $0 }) != true,
              scanTask?.isCancelled != true else { return }
        let now = ContinuousClock.now
        if let lastProgressAt, lastProgressAt.duration(to: now) < .milliseconds(150) { return }
        lastProgressAt = now
        notify("scan.progress", params: RPCWire.progress(event, scanID: scanID))
    }

    private func finishScan(id: String, report: ScanReport, snapshots: [String: FileCleanupSnapshot], cancelled: Bool) {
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

    private func requiredSession(_ params: [String: RPCValue]) throws -> Session {
        let id = try requiredString("scanId", in: params)
        if let session, session.id == id { return session }
        if activeScanID == id { throw RPCError.scanNotReady }
        throw RPCError.scanNotFound
    }

    private func rejectUnknownFields(in params: [String: RPCValue], allowing names: Set<String>) throws {
        guard params.keys.allSatisfy(names.contains) else { throw RPCError.invalidParams }
    }

    private func validateQueryObjects(in params: [String: RPCValue]) throws {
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

    private func scopedItems(_ params: [String: RPCValue], scan: Session, project: ProjectScope? = nil) throws -> ScopedItems {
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

    private func queryItems(_ params: [String: RPCValue], scan: Session, project: ProjectScope? = nil) throws -> RPCValue {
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

    private func applySelection(_ params: [String: RPCValue], scan: Session) throws -> RPCValue {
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

    private func replaceSelection(_ next: Set<String>) {
        guard next != selectedIDs else { return }
        selectedIDs = next
        selectionRevision += 1
        preview = nil
    }

    private func selectionResult(_ scan: Session) -> RPCValue {
        RPCWire.selection(CleanupSelectionSummary(selectedIDs: selectedIDs, itemsByID: scan.itemsByID), revision: selectionRevision)
    }

    private func makePreview(_ scan: Session) throws -> RPCValue {
        let summary = CleanupSelectionSummary(selectedIDs: selectedIDs, itemsByID: scan.itemsByID)
        guard !summary.items.isEmpty else { throw RPCError.invalidParams }
        let token = UUID().uuidString
        preview = Preview(token: token, scanID: scan.id, reportRevision: reportRevision,
                          selectionRevision: selectionRevision, summary: summary)
        return .object(["confirmationToken": .string(token), "totalBytes": .integer(summary.totalBytes),
                        "hasNotRecommended": .bool(!summary.riskItems.isEmpty),
                        "items": .array(summary.items.map { RPCWire.item($0, selected: selectedIDs) })])
    }

    private func executeTrash(_ params: [String: RPCValue], scan: Session) async throws -> RPCValue {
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

    private func previewUninstall(_ params: [String: RPCValue]) async throws -> RPCValue {
        let clientID = try requiredString("clientId", in: params)
        let includeUserData = try optionalBool("includeUserData", in: params) ?? false
        let includeCredentials = try optionalBool("includeCredentials", in: params) ?? false
        let planner = uninstallPlanner
        let plan: UninstallPlan
        do {
            plan = try await Task.detached(priority: .userInitiated) {
                try planner.plan(
                    clientID: clientID,
                    includeUserData: includeUserData,
                    includeCredentials: includeCredentials
                )
            }.value
        } catch UninstallError.unknownClient {
            throw RPCError.invalidParams
        }
        let token: String?
        if plan.isExecutable {
            let issued = UUID().uuidString
            uninstallPreview = UninstallPreview(token: issued, plan: plan)
            token = issued
        } else {
            uninstallPreview = nil
            token = nil
        }
        return .object([
            "confirmationToken": token.map(RPCValue.string) ?? .null,
            "plan": RPCWire.uninstallPlan(plan)
        ])
    }

    private func executeUninstall(_ params: [String: RPCValue]) async throws -> RPCValue {
        let token = try requiredString("confirmationToken", in: params)
        guard let current = uninstallPreview, current.token == token else {
            throw RPCError.invalidConfirmation
        }
        let acknowledged = try optionalBool("acknowledgedDataLoss", in: params) ?? false
        if current.plan.includeCredentials && !acknowledged {
            throw RPCError.riskConfirmation
        }
        uninstallPreview = nil
        let executor = uninstallExecutor
        let plan = current.plan
        let result = await Task.detached(priority: .userInitiated) {
            executor.execute(plan: plan)
        }.value
        let cleanupResult = result.asCleanupResult()
        if let scan = session, !cleanupResult.trashedItems.isEmpty {
            let protectedPaths = (try? withStorage { try projectProtection.load() }) ?? scan.protectedPaths
            let protectedProjectSpaces = (try? withStorage { try projectProtection.loadProjectSpaces() }) ?? scan.protectedProjectSpaces
            let excludedItems = (try? withStorage { try exclusions.loadChecked() }) ?? scan.excludedItems
            let report = scan.rawReport.removing(trashedRecords: cleanupResult.trashedItems)
            refreshSession(scan, report: report, protectedPaths: protectedPaths,
                           protectedProjectSpaces: protectedProjectSpaces, excludedItems: excludedItems)
        }
        var reply: [String: RPCValue] = [
            "result": RPCWire.uninstallResult(result),
            "reportRevision": .count(reportRevision)
        ]
        appendHistory(result: cleanupResult, kind: .uninstall, to: &reply)
        return .object(reply)
    }

    private func listExclusions() throws -> RPCValue {
        let records = try withStorage { try exclusions.loadChecked() }
        let statuses = Dictionary(records.map { record in
            (record.id.uuidString, RPCValue.bool(record.isProject == true || (try? platform.identity(at: record.url)) != nil))
        }, uniquingKeysWith: { first, _ in first })
        return try .object(["records": .model(records), "statuses": .object(statuses)])
    }

    private func excludeItem(_ params: [String: RPCValue], scan: Session) throws -> RPCValue {
        let id = try requiredString("itemId", in: params)
        let item = try requiredItem(id, in: scan)
        let protectedPaths = try withStorage { try projectProtection.load() }
        let protectedProjectSpaces = try withStorage { try projectProtection.loadProjectSpaces() }
        let record = ExcludedItemRecord.from(item: item)
        let records = try withStorage { try exclusions.add(record) }
        let canonical = ExcludedItemMatcher.canonicalMatchPath(record.normalizedPath)
        let key = PlatformPath.comparisonKey(canonical, caseInsensitive: platform.pathsAreCaseInsensitive)
        let saved = records.first { candidate in
            guard candidate.isProject != true else { return false }
            let candidatePath = ExcludedItemMatcher.canonicalMatchPath(candidate.normalizedPath)
            return PlatformPath.comparisonKey(candidatePath, caseInsensitive: platform.pathsAreCaseInsensitive) == key
        } ?? record
        refreshSession(scan, report: scan.rawReport, protectedPaths: protectedPaths,
                       protectedProjectSpaces: protectedProjectSpaces, excludedItems: records)
        return try .object(["record": .model(saved), "reportRevision": .count(reportRevision)])
    }

    private func excludeProject(_ params: [String: RPCValue], scan: Session) throws -> RPCValue {
        let project = try requiredProject(requiredString("projectId", in: params), scan: scan)
        let clientID = try requiredString("clientId", in: params)
        guard let path = project.id.workspacePath,
              let representative = project.sessions.first(where: { $0.clientID == clientID }) else {
            throw RPCError.invalidParams
        }
        let protectedPaths = try withStorage { try projectProtection.load() }
        let protectedProjectSpaces = try withStorage { try projectProtection.loadProjectSpaces() }
        let record = ExcludedItemRecord(
            path: path, displayName: project.id.name, clientID: clientID, clientName: representative.clientName,
            category: .sessions, isDirectory: true, isProject: true
        )
        let records = try withStorage { try exclusions.add(record) }
        let saved = records.first { $0.isProject == true && $0.clientID == clientID && $0.normalizedPath == path } ?? record
        let next = refreshSession(scan, report: scan.rawReport, protectedPaths: protectedPaths,
                                  protectedProjectSpaces: protectedProjectSpaces, excludedItems: records)
        return try .object(["record": .model(saved), "reportRevision": .count(reportRevision), "selection": selectionResult(next)])
    }

    private func restoreExclusions(id: UUID?) throws -> RPCValue {
        let previous = try withStorage { try exclusions.loadChecked() }
        let remaining = id.map { id in previous.filter { $0.id != id } } ?? []
        guard remaining.count != previous.count else { return .object([:]) }
        let paths = try withStorage { try projectProtection.load() }
        let protectedProjectSpaces = try withStorage { try projectProtection.loadProjectSpaces() }
        try withStorage { try exclusions.save(remaining) }
        if let scan = session {
            refreshSession(scan, report: scan.rawReport, protectedPaths: paths,
                           protectedProjectSpaces: protectedProjectSpaces, excludedItems: remaining)
        }
        return .object([:])
    }

    private func listProjects(_ params: [String: RPCValue], scan: Session) throws -> RPCValue {
        let clientID = try optionalString("clientId", in: params)
        let includeAll = try optionalBool("includeAllClients", in: params) ?? false
        let projects = scan.catalog.projects.compactMap { project -> RPCValue? in
            if let clientID, !project.sessions.contains(where: { $0.clientID == clientID }) { return nil }
            let path = project.id.workspacePath
            let isProtected = path.map(scan.protectedPaths.contains) ?? false
            let scope = ProjectScope(project: project, clientID: includeAll && path != nil ? nil : clientID)
            let sessions = projectSessions(scope, scan: scan)
            guard !sessions.isEmpty || isProtected else { return nil }
            var fields: [String: RPCValue] = [
                "projectId": .string(projectID(project.id)), "name": .string(project.id.name),
                "sessionCount": .count(sessions.count), "sizeBytes": .integer(sessions.reduce(0) { $0 + $1.sizeBytes }),
                "isProtected": .bool(isProtected)
            ]
            if let path { fields["workspacePath"] = .string(path) }
            return .object(fields)
        }
        return .object(["projects": .array(projects)])
    }

    private func projectSessions(_ scope: ProjectScope, scan: Session) -> [CleanableItem] {
        scope.project.sessions.compactMap { item in
            guard scope.clientID == nil || item.clientID == scope.clientID else { return nil }
            return scan.itemsByID[item.id]
        }
    }

    private func projectID(_ project: SessionProjectID) -> String {
        project.workspacePath.map { "workspace:\($0)" } ?? "unidentified"
    }

    private func requiredProject(_ id: String, scan: Session) throws -> SessionProject {
        guard let project = scan.catalog.projects.first(where: { projectID($0.id) == id }) else {
            throw RPCError.invalidParams
        }
        return project
    }

    private func setProjectProtection(_ params: [String: RPCValue]) throws -> RPCValue {
        guard let scan = session else { throw RPCError.scanNotFound }
        let project = try requiredProject(requiredString("projectId", in: params), scan: scan)
        guard let path = project.id.workspacePath,
              let enabled = try optionalBool("enabled", in: params) else { throw RPCError.invalidParams }
        var paths = try withStorage { try projectProtection.load() }
        let protectedProjectSpaces = try withStorage { try projectProtection.loadProjectSpaces() }
        let original = paths
        if enabled { paths.insert(path) } else { paths.remove(path) }
        if paths != scan.protectedPaths || protectedProjectSpaces != scan.protectedProjectSpaces || paths != original {
            let records = try withStorage { try exclusions.loadChecked() }
            if paths != original { try withStorage { try projectProtection.save(paths) } }
            refreshSession(scan, report: scan.rawReport, protectedPaths: paths,
                           protectedProjectSpaces: protectedProjectSpaces, excludedItems: records)
        }
        return .object(["isProtected": .bool(enabled)])
    }

    private func listProjectSpaces(_ params: [String: RPCValue]) throws -> RPCValue {
        guard Set(params.keys).isSubset(of: ["scanId"]) else { throw RPCError.invalidParams }
        let scan = try requiredSession(params)
        let index = scan.report.projectSpaceIndex
        let displayed = scan.report.allDisplayedItems
        var summaries = index.summaries(items: displayed, platform: platform)
        let existingIDs = Set(summaries.map(\.id))

        // 已开启项目级保护的项目即使当前所有条目被排除/清理，也保留在列表中，确保用户仍可解除保护。
        for wireID in scan.protectedProjectSpaces.keys.sorted() {
            guard let project = index.project(forWireValue: wireID),
                  project != .unidentified,
                  !existingIDs.contains(project) else { continue }
            let meta = index.metadata(for: project)
            summaries.append(ProjectSpaceSummary(
                id: project,
                name: meta?.name ?? project.displayName,
                displayPath: meta?.displayPath ?? project.displayPath,
                identifiedBytes: 0,
                recommendedBytes: 0
            ))
        }

        let payload: [RPCValue] = summaries.map { summary in
            let members = index.items(for: summary.id, in: displayed, platform: platform)
            let state = index.protectionState(
                for: summary.id,
                items: members,
                legacyProtection: scan.legacyProtection,
                protectedProjectSpaces: scan.protectedProjectSpaces,
                platform: platform
            )
            let isProjectProtected = summary.id != .unidentified && scan.protectedProjectSpaces[summary.id.wireValue] != nil
            var fields: [String: RPCValue] = [
                "projectId": .string(summary.id.wireValue),
                "name": .string(summary.name),
                "identifiedBytes": .integer(summary.identifiedBytes),
                "recommendedBytes": .integer(summary.recommendedBytes),
                "protection": .string(state.rawValue),
                "isProjectProtected": .bool(isProjectProtected),
                "spaceKind": .string(summary.spaceKind.rawValue),
                "clientIds": .array(summary.clientIDs.map(RPCValue.string)),
                "itemCount": .integer(Int64(summary.itemCount)),
                "sessionCount": .integer(Int64(summary.sessionCount)),
                "taskWorkspaceCount": .integer(Int64(summary.taskWorkspaceCount)),
                "worktreeCount": .integer(Int64(summary.worktreeCount)),
            ]
            if let path = summary.displayPath {
                fields["workspacePath"] = .string(path)
            }
            return .object(fields)
        }
        return .object(["projects": .array(payload)])
    }

    private func setProjectSpaceProtection(_ params: [String: RPCValue]) throws -> RPCValue {
        guard Set(params.keys).isSubset(of: ["scanId", "projectId", "enabled"]) else { throw RPCError.invalidParams }
        let scan = try requiredSession(params)
        let rawID = try requiredString("projectId", in: params)
        guard let enabled = try optionalBool("enabled", in: params) else { throw RPCError.invalidParams }
        let index = scan.report.projectSpaceIndex
        guard let project = index.project(forWireValue: rawID), project != .unidentified else {
            throw RPCError.invalidParams
        }
        let protectedPaths = try withStorage { try projectProtection.load() }
        var spaces = try withStorage { try projectProtection.loadProjectSpaces() }
        let original = spaces
        if enabled {
            var trustedPaths = Set(index.metadata(for: project)?.checkoutPaths ?? [])
            if let displayPath = index.metadata(for: project)?.displayPath ?? project.displayPath {
                trustedPaths.insert(displayPath)
            }
            let validPaths = Set(trustedPaths.filter { PlatformPath.isAbsolute($0) && !$0.contains("\0") })
            guard !validPaths.isEmpty else { throw RPCError.invalidParams }
            spaces[project.wireValue] = validPaths
        } else {
            spaces.removeValue(forKey: project.wireValue)
        }
        if spaces != original {
            try withStorage { try projectProtection.saveProjectSpaces(spaces) }
        }
        let excludedItems = try withStorage { try exclusions.loadChecked() }
        let refreshed = refreshSession(
            scan,
            report: scan.rawReport,
            protectedPaths: protectedPaths,
            protectedProjectSpaces: spaces,
            excludedItems: excludedItems
        )
        return .object(["reportRevision": .count(reportRevision), "selection": selectionResult(refreshed)])
    }

    @discardableResult
    private func refreshSession(_ scan: Session, report: ScanReport, protectedPaths: Set<String>,
                                protectedProjectSpaces: [String: Set<String>],
                                excludedItems: [ExcludedItemRecord]) -> Session {
        let next = Session(id: scan.id, report: report, snapshots: scan.snapshots, protectedPaths: protectedPaths,
                           protectedProjectSpaces: protectedProjectSpaces, excludedItems: excludedItems, platform: platform)
        session = next
        cachedQueries.removeAll()
        reportRevision += 1
        preview = nil
        replaceSelection(selectedIDs.filter { id in
            guard let item = next.itemsByID[id] else { return false }
            return item.hardProtectionReason == nil
        })
        return next
    }

    private func listRepoRoots() throws -> RPCValue {
        let roots = try withStorage { try repoRoots.loadChecked() }
        let statuses = Dictionary(roots.map { root in
            let exists = (try? platform.identity(at: root.url))?.kind == .directory
            return (root.id.uuidString, RPCValue.bool(exists))
        }, uniquingKeysWith: { first, _ in first })
        return try .object(["roots": .model(roots), "statuses": .object(statuses)])
    }

    private func validateRepoRoot(_ params: [String: RPCValue]) throws -> RPCValue {
        guard Set(params.keys) == ["path"] else { throw RPCError.invalidParams }
        let url = try directoryURL(params)
        let decision = repoRoots.validate(url: url)
        if let reason = decision.blockReason {
            var payload: [String: RPCValue] = ["allowed": .bool(false), "reason": .string(reason)]
            if let localized = decision.localizedReason {
                payload["reasonMessage"] = RPCWire.localizedMessage(localized)
            }
            return .object(payload)
        }
        return .object(["allowed": .bool(true)])
    }

    private func addRepoRoot(_ params: [String: RPCValue]) throws -> RPCValue {
        guard params["path"] != nil,
              params.keys.allSatisfy({ $0 == "path" || $0 == "displayName" }) else {
            throw RPCError.invalidParams
        }
        let url = try directoryURL(params)
        let title = try optionalString("displayName", in: params)
        do {
            let added = try repoRoots.add(url: url, displayName: title)
            return try .object(["root": .model(added)])
        } catch RepoRootError.protectedPath(let reason) {
            let decision = repoRoots.validate(url: url)
            throw safetyBlocked(reason, localized: decision.localizedReason)
        } catch let error as RepoRootError {
            throw RPCError(-32011, "Invalid path", name: "INVALID_PATH", reason: error.description, localizedMessage: error.localizedMessage())
        } catch {
            throw RPCError.storage(error)
        }
    }

    private func removeRepoRoot(_ params: [String: RPCValue]) throws -> RPCValue {
        guard Set(params.keys) == ["id"] else { throw RPCError.invalidParams }
        let id = try requiredUUID("id", in: params)
        let remaining = try withStorage { try repoRoots.remove(id: id) }
        return try .object(["roots": .model(remaining)])
    }

    private func listInventory() async -> RPCValue {
        inventoryPreview = nil
        let platform = self.platform
        let safetyGuard = scanner.safetyGuard
        let disabledBuiltInIDs = Set((try? settings.load().disabledBuiltInClientIds) ?? [])
        let plugins = pluginSnapshots
        let launcher = commandLauncher

        let (resolved, enrichedScan, mcpServers) = await Task.detached(priority: .userInitiated) {
            let resolved = InventorySourceCatalog.resolve(
                platform: platform,
                safetyGuard: safetyGuard,
                disabledBuiltInIDs: disabledBuiltInIDs,
                plugins: plugins
            )
            let scan = SkillInventoryScanner.scan(
                sources: resolved.accepted,
                platform: platform,
                safetyGuard: safetyGuard
            )

            // M2: MCP 配置解析 → 健康判定；Skill 依赖检查。两者共用同一个 launcher 与 10 秒总预算。
            var mcpSourceStatuses: [String: InventorySourceStatus] = [:]
            var pendingMCPServers: [MCPServerEntry] = []
            for source in resolved.accepted where source.kind == .mcpConfig {
                let output = MCPSConfigReader.read(source: source, platform: platform)
                mcpSourceStatuses[source.sourceID] = output.status
                pendingMCPServers.append(contentsOf: output.servers)
            }
            let probeStart = Date()
            let mcpServers = MCPHealthEvaluator.evaluate(
                entries: pendingMCPServers,
                platform: platform,
                launcher: launcher
            )
            let remainingProbeBudget = max(0, MCPHealthEvaluator.totalBudget - Date().timeIntervalSince(probeStart))
            let entitiesWithDeps = SkillDependencyChecker.check(
                entities: scan.entities,
                requiresBinsByEntryID: scan.requiresBinsByEntryID,
                platform: platform,
                launcher: launcher,
                budget: remainingProbeBudget
            )
            var mergedSourceStatuses = scan.sourceStatuses
            for (sourceID, status) in mcpSourceStatuses {
                mergedSourceStatuses[sourceID] = status
            }
            let enrichedScan = SkillScanOutput(
                entities: entitiesWithDeps,
                unlinkedMounts: scan.unlinkedMounts,
                sourceStatuses: mergedSourceStatuses,
                requiresBinsByEntryID: scan.requiresBinsByEntryID
            )
            return (resolved, enrichedScan, mcpServers)
        }.value

        inventoryPreview = nil
        inventoryRevision += 1
        let snapshot = SkillDedupePlanner.plan(
            scan: enrichedScan,
            sources: resolved.accepted,
            platform: platform.platform,
            keepRule: .keepAgents,
            rejectedSources: resolved.rejected,
            revision: inventoryRevision,
            generatedAt: Date(),
            mcpServers: mcpServers
        )

        var pathsByID: [String: String] = [:]
        for source in snapshot.sources {
            pathsByID[source.sourceID] = PlatformPath.fileSystemPath(for: URL(fileURLWithPath: source.path))
        }
        for entity in snapshot.skillEntities {
            pathsByID[entity.entryID] = PlatformPath.fileSystemPath(for: URL(fileURLWithPath: entity.path))
            for mount in entity.mounts {
                pathsByID[mount.entryID] = PlatformPath.fileSystemPath(for: URL(fileURLWithPath: mount.path))
            }
        }
        for unlinked in snapshot.unlinkedMounts {
            pathsByID[unlinked.entryID] = PlatformPath.fileSystemPath(for: URL(fileURLWithPath: unlinked.path))
        }
        for server in snapshot.mcpServers {
            pathsByID[server.entryID] = PlatformPath.fileSystemPath(for: URL(fileURLWithPath: server.configPath))
        }

        inventorySnapshot = snapshot
        inventoryPathsByID = pathsByID
        inventorySources = resolved.accepted
        let inventoryGuard = safetyGuard.withSkillMountRoots(
            SafetyGuard.skillMountRootKeys(from: resolved.accepted, platform: platform)
        )
        inventoryCleaner = InventoryCleaner(
            platform: platform,
            safetyGuard: inventoryGuard,
            trashCleaner: TrashCleaner(platform: platform, safetyGuard: inventoryGuard),
            excludedItemStore: exclusions
        )
        return RPCWire.inventorySnapshot(snapshot)
    }

    private func resolveInventoryPath(_ params: [String: RPCValue]) throws -> RPCValue {
        guard Set(params.keys) == ["entryId"] else { throw RPCError.invalidParams }
        let entryID = try requiredString("entryId", in: params)
        guard let path = inventoryPathsByID[entryID] else { throw RPCError.invalidParams }
        return .object(["path": .string(path)])
    }

    private func previewInventoryCleanup(_ params: [String: RPCValue]) async throws -> RPCValue {
        guard Set(params.keys) == ["entryIds"] else { throw RPCError.invalidParams }
        guard case .array(let rawIDs) = params["entryIds"] else { throw RPCError.invalidParams }
        let entryIDs = rawIDs.compactMap { value -> String? in
            if case .string(let id) = value { return id } else { return nil }
        }
        guard entryIDs.count == rawIDs.count, (1...200).contains(entryIDs.count) else { throw RPCError.invalidParams }
        guard let snapshot = inventorySnapshot, let cleaner = inventoryCleaner else { throw RPCError.invalidParams }

        let sources = inventorySources
        let prepared: PreparedInventoryCleanup
        do {
            prepared = try await Task.detached(priority: .userInitiated) {
                try cleaner.preview(entryIDs: entryIDs, snapshot: snapshot, sources: sources)
            }.value
        } catch InventoryCleanerError.invalidEntryIDs {
            throw RPCError.invalidParams
        }
        guard inventorySnapshot?.revision == snapshot.revision else {
            throw RPCError.invalidConfirmation
        }
        inventoryPreview = InventoryPreview(token: prepared.token, prepared: prepared, sources: sources, cleaner: cleaner)
        return .object([
            "token": .string(prepared.token),
            "revision": .count(prepared.revision),
            "plan": RPCWire.inventoryCleanupPlan(prepared.plan),
            "totalBytes": .integer(prepared.plan.totalBytes)
        ])
    }

    private func executeInventoryCleanup(_ params: [String: RPCValue]) async throws -> RPCValue {
        guard Set(params.keys) == ["token"] else { throw RPCError.invalidParams }
        let token = try requiredString("token", in: params)
        guard let current = inventoryPreview, current.token == token,
              let snapshot = inventorySnapshot, snapshot.revision == current.prepared.revision else {
            throw RPCError.invalidConfirmation
        }
        inventoryPreview = nil // single-use: cleared on success AND failure

        let result: CleanupResult
        do {
            result = try await Task.detached(priority: .userInitiated) {
                try current.cleaner.execute(current.prepared, snapshot: snapshot, sources: current.sources)
            }.value
        } catch InventoryCleanerError.premiseFailed(let reason, let message) {
            throw RPCError(
                RPCError.invalidConfirmation.code,
                reason,
                name: RPCError.invalidConfirmation.name,
                reason: reason,
                localizedMessage: message
            )
        }
        if !result.trashedItems.isEmpty {
            clearInventoryState()
            inventoryRevision += 1
        }
        var reply: [String: RPCValue] = ["result": RPCWire.cleanup(result)]
        appendHistory(result: result, to: &reply)
        return .object(reply)
    }

    private func makeDevCacheScanner() -> DevCacheScanner {
        DevCacheScanner(
            platform: platform,
            safetyGuard: scanner.safetyGuard,
            repoRootStore: repoRoots,
            projectProtectionStore: projectProtection,
            excludedItemStore: exclusions,
            launcher: commandLauncher
        )
    }

    private func makeDevCacheCleaner() -> DevCacheCleaner {
        let devCacheScanner = makeDevCacheScanner()
        return DevCacheCleaner(
            platform: platform,
            scanner: devCacheScanner,
            safetyGuard: scanner.safetyGuard,
            launcher: commandLauncher,
            projectProtectionStore: projectProtection,
            excludedItemStore: exclusions,
            historyStore: history
        )
    }

    private func requiredDevCacheItemIDs(in params: [String: RPCValue]) throws -> [String] {
        guard case .array(let rawIDs) = params["itemIDs"],
              (1...200).contains(rawIDs.count) else {
            throw RPCError.invalidParams
        }
        var itemIDs: [String] = []
        itemIDs.reserveCapacity(rawIDs.count)
        for value in rawIDs {
            guard let id = value.string, !id.isEmpty else {
                throw RPCError.invalidParams
            }
            itemIDs.append(id)
        }
        return itemIDs
    }

    private func scanDevCaches(_ params: [String: RPCValue]) async throws -> RPCValue {
        try rejectUnknownFields(in: params, allowing: ["forceRefresh"])
        let forceRefresh: Bool
        if let value = params["forceRefresh"] {
            guard let flag = value.bool else { throw RPCError.invalidParams }
            forceRefresh = flag
        } else {
            forceRefresh = false
        }

        if !forceRefresh, let cached = latestDevCacheSnapshot {
            return try .model(cached.snapshot)
        }

        let devCacheScanner = makeDevCacheScanner()
        let scanned = await Task.detached(priority: .userInitiated) {
            devCacheScanner.scan()
        }.value
        latestDevCacheSnapshot = scanned
        latestDevCachePreview = nil
        return try .model(scanned.snapshot)
    }

    private func previewDevCacheCleanup(_ params: [String: RPCValue]) async throws -> RPCValue {
        guard Set(params.keys) == ["snapshotID", "itemIDs"] else { throw RPCError.invalidParams }
        let snapshotID = try requiredString("snapshotID", in: params)
        let itemIDs = try requiredDevCacheItemIDs(in: params)
        guard let snapshot = latestDevCacheSnapshot, snapshot.snapshot.snapshotID == snapshotID else {
            throw RPCError.invalidParams
        }

        let devCacheCleaner = makeDevCacheCleaner()
        let previewResult: DevCachePreviewResult
        do {
            previewResult = try await Task.detached(priority: .userInitiated) {
                try devCacheCleaner.preview(snapshot: snapshot, itemIDs: itemIDs)
            }.value
        } catch DevCacheCleanerError.unknownSnapshot, DevCacheCleanerError.invalidItemIDs {
            throw RPCError.invalidParams
        }
        if latestDevCacheSnapshot?.snapshot.snapshotID == snapshotID {
            latestDevCachePreview = DevCachePreview(
                snapshotID: snapshotID,
                requestedItemIDs: Set(itemIDs)
            )
        }
        return try .model(previewResult)
    }

    private func executeDevCacheCleanup(_ params: [String: RPCValue]) async throws -> RPCValue {
        guard Set(params.keys) == ["snapshotID", "itemIDs"] else { throw RPCError.invalidParams }
        let snapshotID = try requiredString("snapshotID", in: params)
        let itemIDs = try requiredDevCacheItemIDs(in: params)
        guard let snapshot = latestDevCacheSnapshot, snapshot.snapshot.snapshotID == snapshotID else {
            throw RPCError.invalidParams
        }
        guard let pendingPreview = latestDevCachePreview,
              pendingPreview.snapshotID == snapshotID,
              Set(itemIDs).isSubset(of: pendingPreview.requestedItemIDs) else {
            throw RPCError.invalidConfirmation
        }
        latestDevCachePreview = nil

        let devCacheCleaner = makeDevCacheCleaner()
        let outcome: (result: DevCacheExecuteResult, refreshed: DevCacheScannedSnapshot)
        do {
            outcome = try await Task.detached(priority: .userInitiated) {
                try devCacheCleaner.execute(snapshot: snapshot, itemIDs: itemIDs)
            }.value
        } catch DevCacheCleanerError.unknownSnapshot, DevCacheCleanerError.invalidItemIDs {
            throw RPCError.invalidParams
        }
        latestDevCacheSnapshot = outcome.refreshed
        return try .model(outcome.result)
    }

    private func resolveDevCachePath(_ params: [String: RPCValue]) throws -> RPCValue {
        guard Set(params.keys) == ["snapshotID", "itemID"] else { throw RPCError.invalidParams }
        let snapshotID = try requiredString("snapshotID", in: params)
        let itemID = try requiredString("itemID", in: params)
        guard let snapshot = latestDevCacheSnapshot,
              snapshot.snapshot.snapshotID == snapshotID,
              let entry = snapshot.entriesByID[itemID] else {
            throw RPCError.invalidParams
        }
        return .object(["path": .string(PlatformPath.fileSystemPath(for: entry.candidate.cacheURL))])
    }

    private func directoryURL(_ params: [String: RPCValue]) throws -> URL {
        let path = try requiredString("path", in: params)
        let normalized = PlatformPath.normalize(path)
        let isAbsolute: Bool
        if platform.platform == .windows {
            isAbsolute = normalized.hasPrefix("//") ||
                (path.utf8.count > 2 && PlatformPath.hasWindowsDrivePrefix(normalized))
        } else {
            isAbsolute = path.hasPrefix("/")
        }
        guard isAbsolute, !path.contains("\0") else {
            throw RPCError(-32011, "Invalid path", name: "INVALID_PATH")
        }
        return URL(fileURLWithPath: path, isDirectory: true)
    }

    private func requiredItem(_ id: String, in scan: Session) throws -> CleanableItem {
        guard let item = scan.itemsByID[id] else { throw RPCError.invalidParams }
        return item
    }

    private func requiredIDs(_ key: String, in params: [String: RPCValue]) throws -> [String] {
        guard let values = params[key]?.array, values.count <= 500 else { throw RPCError.invalidParams }
        return try values.map {
            guard let id = $0.string, !id.isEmpty else { throw RPCError.invalidParams }
            return id
        }
    }

    private func requiredUUID(_ key: String, in params: [String: RPCValue]) throws -> UUID {
        guard let id = UUID(uuidString: try requiredString(key, in: params)) else { throw RPCError.invalidParams }
        return id
    }

    private func requiredString(_ key: String, in params: [String: RPCValue]) throws -> String {
        guard let value = params[key]?.string, !value.isEmpty else { throw RPCError.invalidParams }
        return value
    }

    private func optionalString(_ key: String, in params: [String: RPCValue]) throws -> String? {
        guard let value = params[key], value != .null else { return nil }
        guard let string = value.string else { throw RPCError.invalidParams }
        return string
    }

    private func optionalInt(_ key: String, in params: [String: RPCValue]) throws -> Int? {
        guard let value = params[key], value != .null else { return nil }
        guard let int = value.int else { throw RPCError.invalidParams }
        return int
    }

    private func optionalEnum<T: RawRepresentable>(_ key: String, in params: [String: RPCValue]) throws -> T? where T.RawValue == String {
        guard let value = try optionalString(key, in: params) else { return nil }
        guard let decoded = T(rawValue: value) else { throw RPCError.invalidParams }
        return decoded
    }

    private func optionalBool(_ key: String, in params: [String: RPCValue]) throws -> Bool? {
        guard let value = params[key], value != .null else { return nil }
        guard let flag = value.bool else { throw RPCError.invalidParams }
        return flag
    }

    private func optionalStringSet(_ key: String, in params: [String: RPCValue]) throws -> Set<String> {
        guard let value = params[key], value != .null else { return [] }
        guard let items = value.array, items.count <= 1000 else { throw RPCError.invalidParams }
        var result: Set<String> = []
        result.reserveCapacity(items.count)
        for item in items {
            guard let string = item.string, !string.isEmpty else { throw RPCError.invalidParams }
            result.insert(string)
        }
        return result
    }

    private func optionalEnumSet<T: RawRepresentable & Hashable>(_ key: String, in params: [String: RPCValue]) throws -> Set<T> where T.RawValue == String {
        guard let value = params[key], value != .null else { return [] }
        guard let items = value.array, items.count <= 64 else { throw RPCError.invalidParams }
        var result: Set<T> = []
        for item in items {
            guard let raw = item.string, let decoded = T(rawValue: raw) else { throw RPCError.invalidParams }
            result.insert(decoded)
        }
        return result
    }

    private func withStorage<Value>(_ operation: () throws -> Value) throws -> Value {
        do { return try operation() } catch { throw RPCError.storage(error) }
    }

    private func safetyBlocked(_ reason: String, localized: LocalizedMessage? = nil) -> RPCError {
        RPCError(-32010, "Safety check blocked the item", name: "SAFETY_BLOCKED", reason: reason, localizedMessage: localized)
    }

    private func response(id: RPCValue, key: String, value: RPCValue) -> RPCValue {
        .object(["jsonrpc": .string("2.0"), "id": id, key: value])
    }

    private func fail(_ error: RPCError, id: RPCValue) {
        emit(response(id: id, key: "error", value: error.value))
    }

    private func notify(_ method: String, params: RPCValue) {
        emit(.object(["jsonrpc": .string("2.0"), "method": .string(method), "params": params]))
    }
}
