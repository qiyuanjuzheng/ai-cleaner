#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Errors thrown by `DevCacheCleaner` when snapshot or item ID validation fails.
public enum DevCacheCleanerError: Error, Equatable, Sendable {
    case unknownSnapshot
    case invalidItemIDs([String])
}

/// Snapshot-bound preview and execution engine for developer tool caches and Cargo `target/`
/// build artifacts. Enforces live process checks, `SafetyGuard`, `ProjectProtectionStore`,
/// `FileCleanupSnapshot` TOCTOU verification, Trash-only deletion, fixed-argv `cliPrune`
/// execution with whitelisted environments, and `.devCache` cleanup history recording.
public struct DevCacheCleaner: Sendable {
    public static let defaultPruneTimeout: TimeInterval = 120
    public static let defaultPruneOutputLimit = 64 * 1024

    public let platform: any PlatformAdapter
    public let scanner: DevCacheScanner
    public let safetyGuard: SafetyGuard
    public let trashPerformer: any TrashPerforming
    public let sizer: DirectorySizer
    public let launcher: any ProcessLaunching
    public let processLister: any RunningProcessListing
    public let projectProtectionStore: ProjectProtectionStore
    public let excludedItemStore: ExcludedItemStore?
    public let historyStore: CleanupHistoryStore
    public let executableSearchDirectories: [URL]?
    public let pruneTimeout: TimeInterval
    public let pruneOutputLimit: Int

    public init(
        platform: any PlatformAdapter = HostPlatformAdapter.shared,
        scanner: DevCacheScanner? = nil,
        safetyGuard: SafetyGuard? = nil,
        trashPerformer: (any TrashPerforming)? = nil,
        sizer: DirectorySizer? = nil,
        launcher: (any ProcessLaunching)? = nil,
        processLister: (any RunningProcessListing)? = nil,
        projectProtectionStore: ProjectProtectionStore? = nil,
        excludedItemStore: ExcludedItemStore? = nil,
        historyStore: CleanupHistoryStore? = nil,
        executableSearchDirectories: [URL]? = nil,
        pruneTimeout: TimeInterval = DevCacheCleaner.defaultPruneTimeout,
        pruneOutputLimit: Int = DevCacheCleaner.defaultPruneOutputLimit
    ) {
        let resolvedPlatform = scanner?.platform ?? platform
        let resolvedGuard = safetyGuard ?? scanner?.safetyGuard ?? SafetyGuard(platform: resolvedPlatform)
        let resolvedSizer = sizer ?? scanner?.sizer ?? DirectorySizer(platform: resolvedPlatform)
        let resolvedLauncher = launcher ?? scanner?.launcher ?? SystemProcessLauncher()
        let resolvedProcessLister = processLister
            ?? scanner?.processLister
            ?? SystemRunningProcessLister(platform: resolvedPlatform.platform, launcher: resolvedLauncher)
        let resolvedProtectionStore = projectProtectionStore
            ?? scanner?.projectProtectionStore
            ?? ProjectProtectionStore(platform: resolvedPlatform)
        let resolvedExcludedStore = excludedItemStore ?? scanner?.excludedItemStore
        let resolvedSearchDirs = executableSearchDirectories ?? scanner?.executableSearchDirectories
        let resolvedScanner = scanner ?? DevCacheScanner(
            platform: resolvedPlatform,
            safetyGuard: resolvedGuard,
            sizer: resolvedSizer,
            projectProtectionStore: resolvedProtectionStore,
            excludedItemStore: resolvedExcludedStore,
            processLister: resolvedProcessLister,
            launcher: resolvedLauncher,
            executableSearchDirectories: resolvedSearchDirs
        )

        self.platform = resolvedPlatform
        self.scanner = resolvedScanner
        self.safetyGuard = resolvedGuard
        self.trashPerformer = trashPerformer ?? PlatformTrashPerformer(platform: resolvedPlatform)
        self.sizer = resolvedSizer
        self.launcher = resolvedLauncher
        self.processLister = resolvedProcessLister
        self.projectProtectionStore = resolvedProtectionStore
        self.excludedItemStore = resolvedExcludedStore
        self.historyStore = historyStore ?? CleanupHistoryStore(platform: resolvedPlatform)
        self.executableSearchDirectories = resolvedSearchDirs
        self.pruneTimeout = pruneTimeout
        self.pruneOutputLimit = pruneOutputLimit
    }

    // MARK: - Preview

    /// Re-verifies running processes, project protection, `SafetyGuard`, and CLI availability
    /// for the requested item IDs, partitioning them into executable and blocked lists.
    public func preview(
        snapshot: DevCacheScannedSnapshot,
        itemIDs: [String]
    ) throws -> DevCachePreviewResult {
        let entries = try validatedEntries(for: itemIDs, in: snapshot)
        let runningExecutables = processLister.runningExecutables()
        let protectedState = loadProtectedProjectState()
        let exclusionState = loadExclusionState()
        let searchDirs = DevCacheScanner.trustedSearchDirectories(
            platform: platform,
            override: executableSearchDirectories
        )

        var executableItems: [DevCachePreviewItem] = []
        var blockedItems: [DevCachePreviewItem] = []
        var trashBytes: Int64 = 0
        var pruneTotalBytes: Int64 = 0

        for entry in entries {
            let item = entry.item
            let commandPreview = item.commandPreview ?? entry.candidate.commandPreview
            if let block = liveBlockReason(
                for: entry,
                runningExecutables: runningExecutables,
                protectedState: protectedState,
                exclusionState: exclusionState,
                searchDirectories: searchDirs
            ) {
                blockedItems.append(
                    DevCachePreviewItem(
                        id: item.id,
                        toolID: item.toolID,
                        toolName: item.toolName,
                        subLabelKey: item.subLabelKey,
                        projectName: item.projectName,
                        ecosystem: item.ecosystem,
                        scope: item.scope,
                        cachePath: item.cachePath,
                        sizeBytes: item.sizeBytes,
                        sizeIsEstimate: item.sizeIsEstimate,
                        actionKind: item.actionKind,
                        commandPreview: commandPreview,
                        blocked: true,
                        statusReason: block.reason,
                        statusMessage: block.message
                    )
                )
            } else {
                executableItems.append(
                    DevCachePreviewItem(
                        id: item.id,
                        toolID: item.toolID,
                        toolName: item.toolName,
                        subLabelKey: item.subLabelKey,
                        projectName: item.projectName,
                        ecosystem: item.ecosystem,
                        scope: item.scope,
                        cachePath: item.cachePath,
                        sizeBytes: item.sizeBytes,
                        sizeIsEstimate: item.sizeIsEstimate,
                        actionKind: item.actionKind,
                        commandPreview: commandPreview,
                        blocked: false,
                        statusReason: nil,
                        statusMessage: nil
                    )
                )
                switch item.actionKind {
                case .trashDirectory:
                    trashBytes += item.sizeBytes
                case .cliPrune:
                    pruneTotalBytes += item.sizeBytes
                }
            }
        }

        return DevCachePreviewResult(
            snapshotID: snapshot.snapshot.snapshotID,
            executableItems: executableItems,
            blockedItems: blockedItems,
            trashBytes: trashBytes,
            pruneTotalBytes: pruneTotalBytes
        )
    }

    // MARK: - Execute

    /// Executes cleanup for the requested item IDs after live safety, process, project protection,
    /// and TOCTOU verification. Records `.devCache` cleanup history on success and returns a
    /// freshly scanned snapshot.
    public func execute(
        snapshot: DevCacheScannedSnapshot,
        itemIDs: [String]
    ) throws -> (result: DevCacheExecuteResult, refreshed: DevCacheScannedSnapshot) {
        let entries = try validatedEntries(for: itemIDs, in: snapshot)
        let runningExecutables = processLister.runningExecutables()
        let protectedState = loadProtectedProjectState()
        let exclusionState = loadExclusionState()
        let searchDirs = DevCacheScanner.trustedSearchDirectories(
            platform: platform,
            override: executableSearchDirectories
        )

        var itemResults: [DevCacheExecuteItemResult] = []
        itemResults.reserveCapacity(entries.count)

        var totalFreedBytes: Int64 = 0
        var succeededCount = 0
        var blockedCount = 0
        var failedCount = 0

        for entry in entries {
            let outcome = executeEntry(
                entry,
                runningExecutables: runningExecutables,
                protectedState: protectedState,
                exclusionState: exclusionState,
                searchDirectories: searchDirs
            )
            itemResults.append(outcome)
            switch outcome.status {
            case .succeeded:
                succeededCount += 1
                totalFreedBytes += outcome.freedBytes
            case .blocked:
                blockedCount += 1
            case .failed:
                failedCount += 1
            }
        }

        var historyError: String?
        if succeededCount > 0 {
            historyError = recordHistory(from: itemResults, totalFreedBytes: totalFreedBytes, succeededCount: succeededCount)
        }

        let refreshed = scanner.scan()
        let executeResult = DevCacheExecuteResult(
            snapshotID: snapshot.snapshot.snapshotID,
            results: itemResults,
            totalFreedBytes: totalFreedBytes,
            succeededCount: succeededCount,
            blockedCount: blockedCount,
            failedCount: failedCount,
            snapshot: refreshed.snapshot,
            historyError: historyError
        )
        return (result: executeResult, refreshed: refreshed)
    }

    // MARK: - Validation & Live Safety Checks

    private func validatedEntries(
        for itemIDs: [String],
        in snapshot: DevCacheScannedSnapshot
    ) throws -> [DevCacheResolvedEntry] {
        guard !itemIDs.isEmpty else {
            throw DevCacheCleanerError.invalidItemIDs([])
        }
        var seen: Set<String> = []
        var uniqueIDs: [String] = []
        uniqueIDs.reserveCapacity(itemIDs.count)
        for id in itemIDs where seen.insert(id).inserted {
            uniqueIDs.append(id)
        }

        var unknownIDs: [String] = []
        var entries: [DevCacheResolvedEntry] = []
        entries.reserveCapacity(uniqueIDs.count)
        for id in uniqueIDs {
            if let entry = snapshot.entriesByID[id] {
                entries.append(entry)
            } else {
                unknownIDs.append(id)
            }
        }
        if !unknownIDs.isEmpty {
            throw DevCacheCleanerError.invalidItemIDs(unknownIDs)
        }
        return entries
    }

    private struct ProtectedProjectState {
        let variants: [String]
        let unreadable: Bool
    }

    private func loadProtectedProjectState() -> ProtectedProjectState {
        do {
            let rawProtected = try projectProtectionStore.loadUninstallProtectedPaths()
            var variants: [String] = []
            for path in rawProtected {
                let normalized = PlatformPath.normalize(path)
                variants.append(normalized)
                let resolved = PlatformPath.normalize(
                    platform.resolveSymlinks(at: URL(fileURLWithPath: path, isDirectory: true))
                )
                if resolved != normalized {
                    variants.append(resolved)
                }
            }
            return ProtectedProjectState(variants: variants, unreadable: false)
        } catch {
            // Fail-closed: if protected projects cannot be loaded, block all projectBuild items.
            return ProtectedProjectState(variants: [], unreadable: true)
        }
    }

    private func isProjectProtected(
        candidate: DevCacheCandidateSpec,
        state: ProtectedProjectState
    ) -> Bool {
        if state.unreadable { return true }
        guard !state.variants.isEmpty else { return false }

        let caseInsensitive = platform.pathsAreCaseInsensitive
        var candidatePaths = [
            PlatformPath.normalize(candidate.cacheURL),
            PlatformPath.normalize(platform.resolveSymlinks(at: candidate.cacheURL)),
        ]
        if let projectRoot = candidate.projectRootURL {
            candidatePaths.append(PlatformPath.normalize(projectRoot))
            candidatePaths.append(PlatformPath.normalize(platform.resolveSymlinks(at: projectRoot)))
        }

        for candidatePath in candidatePaths {
            for protectedPath in state.variants {
                if PlatformPath.isEqualOrDescendant(
                    candidatePath,
                    of: protectedPath,
                    caseInsensitive: caseInsensitive
                ) {
                    return true
                }
            }
        }
        return false
    }

    private struct ExclusionState {
        let matcher: ExcludedItemMatcher?
        let unreadable: Bool
    }

    private func loadExclusionState() -> ExclusionState {
        guard let excludedItemStore else {
            return ExclusionState(matcher: nil, unreadable: false)
        }
        do {
            let records = try excludedItemStore.loadChecked()
            return ExclusionState(
                matcher: ExcludedItemMatcher(records: records, caseInsensitive: platform.pathsAreCaseInsensitive),
                unreadable: false
            )
        } catch {
            // Fail-closed: if exclusions cannot be loaded, block cleanup rather than deleting excluded paths.
            return ExclusionState(matcher: nil, unreadable: true)
        }
    }

    private func liveBlockReason(
        for entry: DevCacheResolvedEntry,
        runningExecutables: [String],
        protectedState: ProtectedProjectState,
        exclusionState: ExclusionState,
        searchDirectories: [URL]
    ) -> (reason: String, message: LocalizedMessage)? {
        let candidate = entry.candidate

        if exclusionState.unreadable {
            return ("excluded", LocalizedMessage(key: "core.cleanup.exclusionStoreReadFailed"))
        }
        if exclusionState.matcher?.blocksCleanup(at: candidate.cacheURL, isDirectory: true) == true {
            return ("excluded", LocalizedMessage(key: "devCache.reason.excluded"))
        }

        if let rawEnvPath = candidate.rawEnvPath, !DevCacheScanner.isSafeRawEnvPath(rawEnvPath) {
            return ("envPathProtected", LocalizedMessage(key: "devCache.reason.envPathProtected"))
        }

        let targetDecision = safetyGuard.validateTarget(candidate.cacheURL, safetyProfile: .devCache)
        if !targetDecision.isAllowed {
            return (
                "envPathProtected",
                targetDecision.localizedReason ?? LocalizedMessage(key: "devCache.reason.envPathProtected")
            )
        }

        if candidate.actionKind == .trashDirectory {
            guard DevCacheCatalog.hasVerifiedCustomTrashLayout(candidate, platform: platform) else {
                return ("unverifiedCacheLayout", LocalizedMessage(key: "devCache.reason.unverifiedCacheLayout"))
            }
            let recursiveDecision = safetyGuard.validateTargetRecursively(
                candidate.cacheURL,
                safetyProfile: .devCache
            )
            if !recursiveDecision.isAllowed {
                return (
                    "envPathProtected",
                    recursiveDecision.localizedReason ?? LocalizedMessage(key: "devCache.reason.envPathProtected")
                )
            }
        }

        if candidate.scope == .projectBuild, isProjectProtected(candidate: candidate, state: protectedState) {
            return ("projectProtected", LocalizedMessage(key: "devCache.reason.projectProtected"))
        }

        if RunningProcessMatcher.firstMatch(
            in: runningExecutables,
            appURLs: [],
            processNames: candidate.processNames,
            caseInsensitive: platform.pathsAreCaseInsensitive
        ) != nil {
            return ("processRunning", LocalizedMessage(key: "devCache.reason.processRunning"))
        }

        switch candidate.actionKind {
        case .cliPrune:
            guard let execName = candidate.executableName,
                  !candidate.pruneArguments.isEmpty,
                  DevCacheScanner.resolveTrustedExecutable(
                      named: execName,
                      platform: platform,
                      searchDirectories: searchDirectories
                  ) != nil else {
                return ("cliNotFound", LocalizedMessage(key: "devCache.reason.cliNotFound"))
            }
        case .trashDirectory:
            if entry.fileSnapshot == nil {
                return ("snapshotStale", LocalizedMessage(key: "devCache.reason.snapshotStale"))
            }
        }

        return nil
    }

    // MARK: - Per-Item Execution

    private func executeEntry(
        _ entry: DevCacheResolvedEntry,
        runningExecutables: [String],
        protectedState: ProtectedProjectState,
        exclusionState: ExclusionState,
        searchDirectories: [URL]
    ) -> DevCacheExecuteItemResult {
        let item = entry.item
        let candidate = entry.candidate

        if let block = liveBlockReason(
            for: entry,
            runningExecutables: runningExecutables,
            protectedState: protectedState,
            exclusionState: exclusionState,
            searchDirectories: searchDirectories
        ) {
            return makeResult(
                from: item,
                status: .blocked,
                beforeBytes: item.sizeBytes,
                afterBytes: item.sizeBytes,
                freedBytes: 0,
                statusReason: block.reason,
                messageDetail: block.message
            )
        }

        switch candidate.actionKind {
        case .trashDirectory:
            return executeTrashDirectory(entry: entry)
        case .cliPrune:
            return executeCliPrune(entry: entry, searchDirectories: searchDirectories)
        }
    }

    private func executeTrashDirectory(entry: DevCacheResolvedEntry) -> DevCacheExecuteItemResult {
        let item = entry.item
        let candidate = entry.candidate
        let beforeBytes = item.sizeBytes

        guard let fileSnapshot = entry.fileSnapshot,
              fileSnapshot.changeReasonDetail(at: candidate.cacheURL, platform: platform) == nil else {
            return makeResult(
                from: item,
                status: .blocked,
                beforeBytes: beforeBytes,
                afterBytes: beforeBytes,
                freedBytes: 0,
                statusReason: "snapshotStale",
                messageDetail: LocalizedMessage(key: "devCache.reason.snapshotStale")
            )
        }

        do {
            _ = try trashPerformer.trashItem(at: candidate.cacheURL)
            return makeResult(
                from: item,
                status: .succeeded,
                beforeBytes: beforeBytes,
                afterBytes: 0,
                freedBytes: beforeBytes
            )
        } catch {
            let detail = String(describing: error)
            return makeResult(
                from: item,
                status: .failed,
                beforeBytes: beforeBytes,
                afterBytes: beforeBytes,
                freedBytes: 0,
                statusReason: "trashFailed",
                messageDetail: LocalizedMessage(
                    key: "devCache.reason.trashFailed",
                    params: ["detail": .string(detail)]
                )
            )
        }
    }

    private func executeCliPrune(
        entry: DevCacheResolvedEntry,
        searchDirectories: [URL]
    ) -> DevCacheExecuteItemResult {
        let item = entry.item
        let candidate = entry.candidate

        guard let execName = candidate.executableName,
              !candidate.pruneArguments.isEmpty,
              let executable = DevCacheScanner.resolveTrustedExecutable(
                  named: execName,
                  platform: platform,
                  searchDirectories: searchDirectories
              ) else {
            return makeResult(
                from: item,
                status: .blocked,
                beforeBytes: item.sizeBytes,
                afterBytes: item.sizeBytes,
                freedBytes: 0,
                statusReason: "cliNotFound",
                messageDetail: LocalizedMessage(key: "devCache.reason.cliNotFound")
            )
        }

        let beforeBytes: Int64
        if (try? platform.identity(at: candidate.cacheURL))?.kind == .directory {
            beforeBytes = sizer.inspect(url: candidate.cacheURL)?.sizeBytes ?? item.sizeBytes
        } else {
            beforeBytes = 0
        }
        let env = buildPruneEnvironment(
            for: executable,
            candidate: candidate,
            searchDirectories: searchDirectories
        )

        guard let runResult = launcher.run(
            executable: executable,
            arguments: candidate.pruneArguments,
            environment: env,
            timeout: pruneTimeout,
            outputLimit: pruneOutputLimit
        ) else {
            return makeResult(
                from: item,
                status: .failed,
                beforeBytes: beforeBytes,
                afterBytes: beforeBytes,
                freedBytes: 0,
                statusReason: "commandFailed",
                messageDetail: LocalizedMessage(key: "devCache.reason.commandFailed")
            )
        }

        let outputSummary = Self.summarizeOutput(runResult)

        if runResult.timedOut {
            return makeResult(
                from: item,
                status: .failed,
                beforeBytes: beforeBytes,
                afterBytes: beforeBytes,
                freedBytes: 0,
                statusReason: "commandTimedOut",
                commandOutputSummary: outputSummary,
                messageDetail: LocalizedMessage(key: "devCache.reason.commandTimedOut")
            )
        }

        guard runResult.succeeded else {
            return makeResult(
                from: item,
                status: .failed,
                beforeBytes: beforeBytes,
                afterBytes: beforeBytes,
                freedBytes: 0,
                statusReason: "commandFailed",
                commandOutputSummary: outputSummary,
                messageDetail: LocalizedMessage(key: "devCache.reason.commandFailed")
            )
        }

        let afterBytes = measureDirectorySize(at: candidate.cacheURL) ?? 0
        let freedBytes = max(0, beforeBytes - afterBytes)

        return makeResult(
            from: item,
            status: .succeeded,
            beforeBytes: beforeBytes,
            afterBytes: afterBytes,
            freedBytes: freedBytes,
            commandOutputSummary: outputSummary
        )
    }

    private func measureDirectorySize(at url: URL) -> Int64? {
        guard (try? platform.identity(at: url))?.kind == .directory else {
            return nil
        }
        return sizer.inspect(url: url)?.sizeBytes
    }

    private func buildPruneEnvironment(
        for executable: URL,
        candidate: DevCacheCandidateSpec,
        searchDirectories: [URL]
    ) -> [String: String] {
        var env: [String: String]
        if platform.platform == .windows {
            let systemRoot = nonEmptyEnv("SystemRoot") ?? "C:\\Windows"
            let trimmedSystemRoot = systemRoot.hasSuffix("\\") ? String(systemRoot.dropLast()) : systemRoot
            var pathEntries: [String] = []
            func appendUniquePath(_ raw: String) {
                guard !raw.isEmpty else { return }
                let key = raw.lowercased()
                if !pathEntries.contains(where: { $0.lowercased() == key }) {
                    pathEntries.append(raw)
                }
            }
            appendUniquePath(PlatformPath.fileSystemPath(for: executable.deletingLastPathComponent()))
            for directory in searchDirectories {
                appendUniquePath(PlatformPath.fileSystemPath(for: directory))
            }
            appendUniquePath("\(trimmedSystemRoot)\\System32")
            appendUniquePath(trimmedSystemRoot)

            env = [
                "PATH": pathEntries.joined(separator: ";"),
                "USERPROFILE": nonEmptyEnv("USERPROFILE") ?? PlatformPath.fileSystemPath(for: platform.homeDirectory),
                "SystemRoot": trimmedSystemRoot,
                "PATHEXT": nonEmptyEnv("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD",
                "COMSPEC": nonEmptyEnv("COMSPEC") ?? "\(trimmedSystemRoot)\\System32\\cmd.exe",
                "LANG": "en_US.UTF-8",
                "CI": "1",
                "NONINTERACTIVE": "1",
                "NPM_CONFIG_UPDATE_NOTIFIER": "false",
                "NPM_CONFIG_FUND": "false",
                "NPM_CONFIG_AUDIT": "false",
            ]
            if let localAppData = nonEmptyEnv("LOCALAPPDATA")
                ?? platform.resolve(.localAppData).map({ PlatformPath.fileSystemPath(for: $0) }) {
                env["LOCALAPPDATA"] = localAppData
            }
            if let appData = nonEmptyEnv("APPDATA")
                ?? platform.resolve(.appData).map({ PlatformPath.fileSystemPath(for: $0) }) {
                env["APPDATA"] = appData
            }
            if let temp = nonEmptyEnv("TEMP") {
                env["TEMP"] = temp
            }
            if let tmp = nonEmptyEnv("TMP") {
                env["TMP"] = tmp
            }
        } else {
            env = PackageManagerRunner(
                platform: platform,
                launcher: launcher,
                searchDirectories: searchDirectories
            ).environment(for: executable)
        }

        for key in candidate.preservedEnvKeys {
            if let value = nonEmptyEnv(key) {
                env[key] = value
            }
        }
        return env
    }

    private func nonEmptyEnv(_ key: String) -> String? {
        guard let value = platform.environmentVariable(key)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !value.isEmpty else {
            return nil
        }
        return value
    }

    private func makeResult(
        from item: DevCacheScanItem,
        status: DevCacheExecuteStatus,
        beforeBytes: Int64,
        afterBytes: Int64,
        freedBytes: Int64,
        statusReason: String? = nil,
        commandOutputSummary: String? = nil,
        messageDetail: LocalizedMessage? = nil
    ) -> DevCacheExecuteItemResult {
        DevCacheExecuteItemResult(
            id: item.id,
            toolID: item.toolID,
            toolName: item.toolName,
            subLabelKey: item.subLabelKey,
            projectName: item.projectName,
            actionKind: item.actionKind,
            status: status,
            beforeBytes: beforeBytes,
            afterBytes: afterBytes,
            freedBytes: freedBytes,
            statusReason: statusReason,
            commandOutputSummary: commandOutputSummary,
            messageDetail: messageDetail
        )
    }

    private static func summarizeOutput(_ result: ProcessRunResult) -> String? {
        let raw = result.succeeded
            ? (result.standardOutput.isEmpty ? result.standardError : result.standardOutput)
            : (result.standardError.isEmpty ? result.standardOutput : result.standardError)
        let lines = raw
            .split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        let tail = lines.suffix(3).joined(separator: " | ")
        guard !tail.isEmpty else { return nil }
        return String(tail.prefix(400))
    }

    // MARK: - History Recording

    private func recordHistory(
        from itemResults: [DevCacheExecuteItemResult],
        totalFreedBytes: Int64,
        succeededCount: Int
    ) -> String? {
        let succeeded = itemResults.filter { $0.status == .succeeded }
        guard !succeeded.isEmpty else { return nil }

        let byTool = Dictionary(grouping: succeeded, by: \.toolID)
        let clientBreakdown: [ClientCleanupDelta] = byTool.compactMap { toolID, grouped in
            guard let first = grouped.first else { return nil }
            let sum = grouped.reduce(Int64(0)) { $0 + $1.freedBytes }
            return ClientCleanupDelta(
                clientID: "devcache:\(toolID.rawValue)",
                clientName: first.toolName,
                freedBytes: sum,
                itemCount: grouped.count
            )
        }
        .sorted { lhs, rhs in
            if lhs.freedBytes != rhs.freedBytes {
                return lhs.freedBytes > rhs.freedBytes
            }
            return CoreTextCompare.caseInsensitiveAscending(lhs.clientName, rhs.clientName)
        }

        let sampleItemNames: [String] = succeeded
            .sorted { $0.freedBytes > $1.freedBytes }
            .prefix(3)
            .map { item in
                if let projectName = item.projectName, !projectName.isEmpty {
                    return "\(item.toolName) (\(projectName))"
                }
                if let subLabelKey = item.subLabelKey, !subLabelKey.isEmpty {
                    return "\(item.toolName) (\(subLabelKey))"
                }
                return item.toolName
            }

        let record = CleanupHistoryRecord(
            freedBytes: totalFreedBytes,
            trashedCount: succeededCount,
            clientBreakdown: clientBreakdown,
            sampleItemNames: sampleItemNames,
            kind: .devCache
        )

        do {
            try historyStore.append(record)
            return nil
        } catch {
            let message = error.localizedDescription
            CoreLogger.shared.warning(
                "写入开发工具缓存清理历史失败",
                metadata: ["error": .string(String(describing: error))]
            )
            return message
        }
    }
}
