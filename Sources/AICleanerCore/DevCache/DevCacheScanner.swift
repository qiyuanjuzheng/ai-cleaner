#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif
import Dispatch

/// Resolved scan entry bundling the public scan item with server-side execution metadata.
public struct DevCacheResolvedEntry: Sendable {
    public let item: DevCacheScanItem
    public let candidate: DevCacheCandidateSpec
    public let resolvedExecutable: URL?
    public let fileSnapshot: FileCleanupSnapshot?

    public init(
        item: DevCacheScanItem,
        candidate: DevCacheCandidateSpec,
        resolvedExecutable: URL? = nil,
        fileSnapshot: FileCleanupSnapshot? = nil
    ) {
        self.item = item
        self.candidate = candidate
        self.resolvedExecutable = resolvedExecutable
        self.fileSnapshot = fileSnapshot
    }
}

/// Complete developer cache scan output combining the public `DevCacheSnapshot` with
/// server-side resolved entries used for preview, execution, and path resolution.
public struct DevCacheScannedSnapshot: Sendable {
    public let snapshot: DevCacheSnapshot
    public let entriesByID: [String: DevCacheResolvedEntry]

    public init(
        snapshot: DevCacheSnapshot,
        entriesByID: [String: DevCacheResolvedEntry]
    ) {
        self.snapshot = snapshot
        self.entriesByID = entriesByID
    }
}

/// Scans global developer tool caches and Cargo `target/` project build artifacts with
/// `SafetyGuard` validation, owner-verified CLI probing, running-process checks, and
/// `ProjectProtectionStore` enforcement.
public struct DevCacheScanner: Sendable {
    public let platform: any PlatformAdapter
    public let safetyGuard: SafetyGuard
    public let sizer: DirectorySizer
    public let repoRootStore: RepoRootStore
    public let projectProtectionStore: ProjectProtectionStore
    public let excludedItemStore: ExcludedItemStore?
    public let processLister: any RunningProcessListing
    public let launcher: any ProcessLaunching
    public let executableSearchDirectories: [URL]?

    public init(
        platform: any PlatformAdapter = HostPlatformAdapter.shared,
        safetyGuard: SafetyGuard? = nil,
        sizer: DirectorySizer? = nil,
        repoRootStore: RepoRootStore? = nil,
        projectProtectionStore: ProjectProtectionStore? = nil,
        excludedItemStore: ExcludedItemStore? = nil,
        processLister: (any RunningProcessListing)? = nil,
        launcher: any ProcessLaunching = SystemProcessLauncher(),
        executableSearchDirectories: [URL]? = nil
    ) {
        let resolvedGuard = safetyGuard ?? SafetyGuard(platform: platform)
        self.platform = platform
        self.safetyGuard = resolvedGuard
        self.sizer = sizer ?? DirectorySizer(platform: platform)
        self.repoRootStore = repoRootStore ?? RepoRootStore(platform: platform, safetyGuard: resolvedGuard)
        self.projectProtectionStore = projectProtectionStore ?? ProjectProtectionStore(platform: platform)
        self.excludedItemStore = excludedItemStore
        self.processLister = processLister ?? SystemRunningProcessLister(platform: platform.platform, launcher: launcher)
        self.launcher = launcher
        self.executableSearchDirectories = executableSearchDirectories
    }

    /// Scans all applicable global developer caches and Cargo `target/` directories under
    /// configured repository roots.
    public func scan(
        now: Date = Date(),
        isCancelled: @escaping @Sendable () -> Bool = { Task.isCancelled }
    ) -> DevCacheScannedSnapshot {
        let globalCandidates = DevCacheCatalog.resolveGlobalCandidates(
            platform: platform,
            launcher: launcher,
            executableSearchDirectories: executableSearchDirectories
        )
        let repoRoots = repoRootStore.load()
        let repoRootURLs = repoRoots.map { URL(fileURLWithPath: $0.path, isDirectory: true) }
        let cargoTargetCandidates = DevCacheCatalog.discoverCargoTargets(in: repoRootURLs, platform: platform)
        let candidates = globalCandidates + cargoTargetCandidates

        let runningExecutables = processLister.runningExecutables()

        // Fail-closed: if the protection store cannot be read, treat all project build targets as protected.
        let protectedPathVariants: [String]
        let projectProtectionUnreadable: Bool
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
            protectedPathVariants = variants
            projectProtectionUnreadable = false
        } catch {
            protectedPathVariants = []
            projectProtectionUnreadable = true
        }

        // Fail-closed: if the exclusion store cannot be read, treat all cache targets as excluded.
        let excludedMatcher: ExcludedItemMatcher?
        let exclusionsUnreadable: Bool
        if let excludedItemStore {
            do {
                let records = try excludedItemStore.loadChecked()
                excludedMatcher = ExcludedItemMatcher(records: records, caseInsensitive: platform.pathsAreCaseInsensitive)
                exclusionsUnreadable = false
            } catch {
                excludedMatcher = nil
                exclusionsUnreadable = true
            }
        } else {
            excludedMatcher = nil
            exclusionsUnreadable = false
        }

        let searchDirs = Self.trustedSearchDirectories(platform: platform, override: executableSearchDirectories)
        let resultsLock = CoreLock(initialState: [DevCacheResolvedEntry?](repeating: nil, count: candidates.count))

        if !candidates.isEmpty {
            let workerCount = ScanEngine.boundedScanConcurrency(for: candidates.count)
            let nextIndex = CoreLock(initialState: 0)
            DispatchQueue.concurrentPerform(iterations: workerCount) { _ in
                while !isCancelled() {
                    let index: Int? = nextIndex.withLock { cursor in
                        guard cursor < candidates.count else { return nil }
                        let current = cursor
                        cursor += 1
                        return current
                    }
                    guard let index else { break }
                    let candidate = candidates[index]
                    let entry = evaluateCandidate(
                        candidate,
                        runningExecutables: runningExecutables,
                        protectedPathVariants: protectedPathVariants,
                        projectProtectionUnreadable: projectProtectionUnreadable,
                        excludedMatcher: excludedMatcher,
                        exclusionsUnreadable: exclusionsUnreadable,
                        searchDirectories: searchDirs,
                        isCancelled: isCancelled
                    )
                    resultsLock.withLock { state in
                        state[index] = entry
                    }
                }
            }
        }

        let resolvedEntries = resultsLock.withLock { $0 }.compactMap { $0 }
        let items = resolvedEntries.map(\.item)
        var entriesByID: [String: DevCacheResolvedEntry] = [:]
        entriesByID.reserveCapacity(resolvedEntries.count)
        for entry in resolvedEntries {
            entriesByID[entry.item.id] = entry
        }

        var totalBytes: Int64 = 0
        var readyTrashBytes: Int64 = 0
        var readyPruneTotalBytes: Int64 = 0
        for item in items {
            totalBytes += item.sizeBytes
            if item.status == .ready {
                switch item.actionKind {
                case .trashDirectory:
                    readyTrashBytes += item.sizeBytes
                case .cliPrune:
                    readyPruneTotalBytes += item.sizeBytes
                }
            }
        }

        let snapshot = DevCacheSnapshot(
            snapshotID: UUID().uuidString,
            scannedAt: now,
            items: items,
            totalBytes: totalBytes,
            readyTrashBytes: readyTrashBytes,
            readyPruneTotalBytes: readyPruneTotalBytes,
            configuredRepoRootCount: repoRoots.count
        )

        return DevCacheScannedSnapshot(snapshot: snapshot, entriesByID: entriesByID)
    }

    // MARK: - Candidate Evaluation

    private func evaluateCandidate(
        _ candidate: DevCacheCandidateSpec,
        runningExecutables: [String],
        protectedPathVariants: [String],
        projectProtectionUnreadable: Bool,
        excludedMatcher: ExcludedItemMatcher?,
        exclusionsUnreadable: Bool,
        searchDirectories: [URL],
        isCancelled: @escaping @Sendable () -> Bool
    ) -> DevCacheResolvedEntry? {
        let sizeIsEstimate = candidate.actionKind == .cliPrune

        // 1. Validate raw environment override path (reject empty, relative, NUL, or `..` traversal).
        if let rawEnvPath = candidate.rawEnvPath, !Self.isSafeRawEnvPath(rawEnvPath) {
            let item = makeItem(
                from: candidate,
                cachePath: rawEnvPath,
                sizeBytes: 0,
                sizeIsEstimate: sizeIsEstimate,
                status: .protected,
                statusReason: "envPathProtected",
                statusMessage: LocalizedMessage(key: "devCache.reason.envPathProtected"),
                fileSnapshot: nil
            )
            return DevCacheResolvedEntry(item: item, candidate: candidate)
        }

        // 2. Validate candidate cacheURL against SafetyGuard (home root, system/privacy roots, symlink escapes).
        let safetyDecision = safetyGuard.validateTarget(candidate.cacheURL, safetyProfile: .devCache)
        if !safetyDecision.isAllowed {
            let item = makeItem(
                from: candidate,
                cachePath: PlatformPath.normalize(candidate.cacheURL),
                sizeBytes: 0,
                sizeIsEstimate: sizeIsEstimate,
                status: .protected,
                statusReason: "envPathProtected",
                statusMessage: safetyDecision.localizedReason ?? LocalizedMessage(key: "devCache.reason.envPathProtected"),
                fileSnapshot: nil
            )
            return DevCacheResolvedEntry(item: item, candidate: candidate)
        }

        // 3. Probe trusted CLI executable for cliPrune tools.
        let resolvedExecutable: URL?
        if candidate.actionKind == .cliPrune, let execName = candidate.executableName {
            resolvedExecutable = Self.resolveTrustedExecutable(
                named: execName,
                platform: platform,
                searchDirectories: searchDirectories
            )
        } else {
            resolvedExecutable = nil
        }

        // 4. Check directory existence and apply Spec §3.1 inclusion rules.
        let cacheIdentity = try? platform.identity(at: candidate.cacheURL)
        let directoryExists = cacheIdentity?.kind == .directory

        if !directoryExists {
            guard candidate.actionKind == .cliPrune, resolvedExecutable != nil else {
                return nil
            }
            let item = makeItem(
                from: candidate,
                cachePath: PlatformPath.normalize(candidate.cacheURL),
                sizeBytes: 0,
                sizeIsEstimate: true,
                status: .empty,
                statusReason: nil,
                statusMessage: nil,
                fileSnapshot: nil
            )
            return DevCacheResolvedEntry(
                item: item,
                candidate: candidate,
                resolvedExecutable: resolvedExecutable,
                fileSnapshot: nil
            )
        }

        guard DevCacheCatalog.hasVerifiedCustomTrashLayout(candidate, platform: platform) else {
            let item = makeItem(
                from: candidate,
                cachePath: PlatformPath.normalize(candidate.cacheURL),
                sizeBytes: 0,
                sizeIsEstimate: false,
                status: .protected,
                statusReason: "unverifiedCacheLayout",
                statusMessage: LocalizedMessage(key: "devCache.reason.unverifiedCacheLayout"),
                fileSnapshot: nil
            )
            return DevCacheResolvedEntry(item: item, candidate: candidate)
        }

        // 5. Inspect directory size (and capture FileCleanupSnapshot for trashDirectory targets).
        let isTrashTarget = candidate.actionKind == .trashDirectory
        let inspection = sizer.inspect(
            url: candidate.cacheURL,
            safetyGuard: isTrashTarget ? safetyGuard : nil,
            safetyProfile: .devCache,
            captureSnapshot: isTrashTarget,
            isCancelled: isCancelled
        )

        let sizeBytes = inspection?.sizeBytes ?? 0
        var fileSnapshot = (isTrashTarget && sizeBytes > 0) ? inspection?.cleanupSnapshot : nil

        // 6. Determine status.
        let status: DevCacheItemStatus
        let statusReason: String?
        let statusMessage: LocalizedMessage?

        if isTrashTarget, inspection?.protectedDescendantReason != nil {
            status = .protected
            statusReason = "envPathProtected"
            statusMessage = LocalizedMessage(key: "devCache.reason.envPathProtected")
            fileSnapshot = nil
        } else if exclusionsUnreadable
            || (excludedMatcher?.blocksCleanup(at: candidate.cacheURL, isDirectory: true) == true) {
            status = .protected
            statusReason = "excluded"
            statusMessage = LocalizedMessage(
                key: exclusionsUnreadable ? "core.cleanup.exclusionStoreReadFailed" : "devCache.reason.excluded"
            )
            fileSnapshot = nil
        } else if candidate.scope == .projectBuild,
                  isProjectProtected(
                      candidate: candidate,
                      protectedPathVariants: protectedPathVariants,
                      unreadable: projectProtectionUnreadable
                  ) {
            status = .protected
            statusReason = "projectProtected"
            statusMessage = LocalizedMessage(key: "devCache.reason.projectProtected")
            fileSnapshot = nil
        } else if sizeBytes == 0 {
            status = .empty
            statusReason = nil
            statusMessage = nil
            fileSnapshot = nil
        } else if RunningProcessMatcher.firstMatch(
            in: runningExecutables,
            appURLs: [],
            processNames: candidate.processNames,
            caseInsensitive: platform.pathsAreCaseInsensitive
        ) != nil {
            status = .runningBlocked
            statusReason = "processRunning"
            statusMessage = LocalizedMessage(key: "devCache.reason.processRunning")
        } else if candidate.actionKind == .cliPrune, resolvedExecutable == nil {
            status = .cliUnavailable
            statusReason = "cliNotFound"
            statusMessage = LocalizedMessage(key: "devCache.reason.cliNotFound")
        } else {
            status = .ready
            statusReason = nil
            statusMessage = nil
        }

        let item = makeItem(
            from: candidate,
            cachePath: PlatformPath.normalize(candidate.cacheURL),
            sizeBytes: sizeBytes,
            sizeIsEstimate: sizeIsEstimate,
            status: status,
            statusReason: statusReason,
            statusMessage: statusMessage,
            fileSnapshot: fileSnapshot
        )

        return DevCacheResolvedEntry(
            item: item,
            candidate: candidate,
            resolvedExecutable: resolvedExecutable,
            fileSnapshot: fileSnapshot
        )
    }

    private func makeItem(
        from candidate: DevCacheCandidateSpec,
        cachePath: String,
        sizeBytes: Int64,
        sizeIsEstimate: Bool,
        status: DevCacheItemStatus,
        statusReason: String?,
        statusMessage: LocalizedMessage?,
        fileSnapshot: FileCleanupSnapshot?
    ) -> DevCacheScanItem {
        DevCacheScanItem(
            id: candidate.id,
            toolID: candidate.toolID,
            toolName: candidate.toolName,
            subLabelKey: candidate.subLabelKey,
            projectName: candidate.projectName,
            ecosystem: candidate.ecosystem,
            scope: candidate.scope,
            cachePath: cachePath,
            sizeBytes: sizeBytes,
            sizeIsEstimate: sizeIsEstimate,
            actionKind: candidate.actionKind,
            commandPreview: candidate.commandPreview,
            status: status,
            statusReason: statusReason,
            statusMessage: statusMessage,
            fileSnapshot: fileSnapshot
        )
    }

    private func isProjectProtected(
        candidate: DevCacheCandidateSpec,
        protectedPathVariants: [String],
        unreadable: Bool
    ) -> Bool {
        if unreadable { return true }
        guard !protectedPathVariants.isEmpty else { return false }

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
            for protectedPath in protectedPathVariants {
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

    // MARK: - Path Safety & Trusted Executable Resolution

    /// Validates that a raw environment path override is non-empty, absolute, free of NUL bytes,
    /// and contains no `..` traversal components.
    public static func isSafeRawEnvPath(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("\0"), PlatformPath.isAbsolute(trimmed) else {
            return false
        }
        let segments = trimmed.split(whereSeparator: { $0 == "/" || $0 == "\\" })
        return !segments.contains("..")
    }

    /// Fixed trusted executable search directories mirroring `PackageManagerRunner`, extended for
    /// `uv`, `pnpm`, and `brew` installation roots without trusting arbitrary `PATH` entries.
    public static func trustedSearchDirectories(
        platform: any PlatformAdapter,
        override: [URL]? = nil
    ) -> [URL] {
        if let override { return override }
        let home = platform.homeDirectory
        var directories: [URL] = []

        if platform.platform == .windows {
            if let pnpmHome = platform.environmentVariable("PNPM_HOME"), isSafeRawEnvPath(pnpmHome) {
                directories.append(URL(fileURLWithPath: pnpmHome, isDirectory: true))
            }
            if let localAppData = platform.environmentVariable("LOCALAPPDATA"), isSafeRawEnvPath(localAppData) {
                directories.append(URL(fileURLWithPath: localAppData, isDirectory: true).appendingPathComponent("pnpm", isDirectory: true))
            } else if let resolved = platform.resolve(.localAppData) {
                directories.append(resolved.appendingPathComponent("pnpm", isDirectory: true))
            }
            directories += [".cargo/bin", ".local/bin", ".volta/bin", ".bun/bin"]
                .map { home.appendingPathComponent($0, isDirectory: true) }
            return directories
        }

        directories += [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/home/linuxbrew/.linuxbrew/bin",
            "/usr/bin",
        ].map { URL(fileURLWithPath: $0, isDirectory: true) }

        if let pnpmHome = platform.environmentVariable("PNPM_HOME"), isSafeRawEnvPath(pnpmHome) {
            directories.append(URL(fileURLWithPath: pnpmHome, isDirectory: true))
        }

        directories += [
            ".local/bin",
            ".cargo/bin",
            ".volta/bin",
            ".bun/bin",
            ".npm-global/bin",
            ".local/share/pnpm",
            "Library/pnpm",
            ".fnm/current/bin",
            ".local/share/fnm/current/bin",
            "Library/Application Support/fnm/current/bin",
        ].map { home.appendingPathComponent($0, isDirectory: true) }

        let nvmVersions = home.appendingPathComponent(".nvm/versions/node", isDirectory: true)
        if let versions = try? platform.contentsOfDirectory(at: nvmVersions) {
            directories += versions
                .sorted { $0.lastPathComponent.compare($1.lastPathComponent, options: .numeric) == .orderedDescending }
                .map { $0.appendingPathComponent("bin", isDirectory: true) }
        }

        return directories
    }

    /// Resolves an executable in trusted search directories and verifies it is a regular file owned
    /// by the current user or root/administrators.
    public static func resolveTrustedExecutable(
        named name: String,
        platform: any PlatformAdapter,
        searchDirectories: [URL]? = nil
    ) -> URL? {
        guard !name.isEmpty, !name.contains("/"), !name.contains("\\"), !name.contains("..") else {
            return nil
        }
        let dirs = trustedSearchDirectories(platform: platform, override: searchDirectories)
        // SystemProcessLauncher executes directly via CreateProcessW without `cmd.exe /c`,
        // so Windows only accepts `.exe` binaries (never `.cmd` / `.bat` shims).
        let candidateNames: [String] = platform.platform == .windows
            ? ["\(name).exe"]
            : [name]

        for directory in dirs {
            for candidateName in candidateNames {
                let candidate = directory.appendingPathComponent(candidateName, isDirectory: false)
                let resolved = platform.resolveSymlinks(at: candidate)
                guard let identity = try? platform.identity(at: resolved),
                      identity.kind == .regular,
                      isTrustedOwner(identity.owner, current: platform.currentPrincipal) else {
                    continue
                }
                return candidate
            }
        }
        return nil
    }

    private static func isTrustedOwner(_ owner: Principal?, current: Principal) -> Bool {
        guard let owner else { return false }
        if owner == current { return true }
        switch owner {
        case .uid(0):
            return true
        case let .sid(sid):
            return sid == "S-1-5-32-544" || sid == "S-1-5-18"
        default:
            return false
        }
    }
}
