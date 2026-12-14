#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Resolved candidate specification produced by `DevCacheCatalog` prior to scanning and safety evaluation.
public struct DevCacheCandidateSpec: Identifiable, Hashable, Sendable {
    public let id: String
    public let toolID: DevCacheToolID
    public let toolName: String
    public let subLabelKey: String?
    public let projectName: String?
    public let projectRootURL: URL?
    public let ecosystem: DevCacheEcosystem
    public let scope: DevCacheScope
    public let cacheURL: URL
    public let actionKind: DevCacheActionKind
    public let executableName: String?
    public let pruneArguments: [String]
    public let processNames: [String]
    public let preservedEnvKeys: [String]
    /// Raw environment override or probed path string before URL normalization, preserved so
    /// `DevCacheScanner` can reject relative paths or `..` traversal segments.
    public let rawEnvPath: String?

    public var commandPreview: String? {
        guard actionKind == .cliPrune, let executableName, !pruneArguments.isEmpty else {
            return nil
        }
        return ([executableName] + pruneArguments).joined(separator: " ")
    }

    public init(
        id: String,
        toolID: DevCacheToolID,
        toolName: String,
        subLabelKey: String? = nil,
        projectName: String? = nil,
        projectRootURL: URL? = nil,
        ecosystem: DevCacheEcosystem,
        scope: DevCacheScope,
        cacheURL: URL,
        actionKind: DevCacheActionKind,
        executableName: String? = nil,
        pruneArguments: [String] = [],
        processNames: [String] = [],
        preservedEnvKeys: [String] = [],
        rawEnvPath: String? = nil
    ) {
        self.id = id
        self.toolID = toolID
        self.toolName = toolName
        self.subLabelKey = subLabelKey
        self.projectName = projectName
        self.projectRootURL = projectRootURL
        self.ecosystem = ecosystem
        self.scope = scope
        self.cacheURL = cacheURL
        self.actionKind = actionKind
        self.executableName = executableName
        self.pruneArguments = pruneArguments
        self.processNames = processNames
        self.preservedEnvKeys = preservedEnvKeys
        self.rawEnvPath = rawEnvPath
    }
}

/// Static catalog for the 8 built-in global developer tool caches and bounded Cargo `target/` discovery.
public enum DevCacheCatalog {
    public static let cargoTargetMaxDepth = 4
    private static let pnpmProbeTimeout: TimeInterval = 5
    private static let pnpmProbeOutputLimit = 4096

    private static let skippedDirectoryNames: Set<String> = [
        "node_modules",
        "target",
        "dist",
        "build",
        "Pods",
        "DerivedData",
        "venv",
        "__pycache__",
    ]

    /// Resolves all applicable global cache candidates for the given platform.
    public static func resolveGlobalCandidates(
        platform: any PlatformAdapter,
        launcher: any ProcessLaunching = SystemProcessLauncher(),
        executableSearchDirectories: [URL]? = nil
    ) -> [DevCacheCandidateSpec] {
        var specs: [DevCacheCandidateSpec] = []

        // 1. uv (cliPrune)
        let uvResolved = resolveUvCacheURL(platform: platform)
        specs.append(
            DevCacheCandidateSpec(
                id: "devcache:uv:cache",
                toolID: .uv,
                toolName: "uv",
                ecosystem: .python,
                scope: .globalCache,
                cacheURL: uvResolved.url,
                actionKind: .cliPrune,
                executableName: "uv",
                pruneArguments: ["cache", "prune"],
                processNames: ["uv"],
                preservedEnvKeys: ["UV_CACHE_DIR", "XDG_CACHE_HOME", "LOCALAPPDATA"],
                rawEnvPath: uvResolved.rawEnvPath
            )
        )

        // 2. pnpm (cliPrune)
        let pnpmResolved = resolvePnpmStoreURL(
            platform: platform,
            launcher: launcher,
            executableSearchDirectories: executableSearchDirectories
        )
        specs.append(
            DevCacheCandidateSpec(
                id: "devcache:pnpm:store",
                toolID: .pnpm,
                toolName: "pnpm",
                ecosystem: .javascript,
                scope: .globalCache,
                cacheURL: pnpmResolved.url,
                actionKind: .cliPrune,
                executableName: "pnpm",
                pruneArguments: ["store", "prune"],
                processNames: ["pnpm"],
                preservedEnvKeys: ["PNPM_STORE_DIR", "PNPM_HOME", "XDG_DATA_HOME", "LOCALAPPDATA"],
                rawEnvPath: pnpmResolved.rawEnvPath
            )
        )

        // 3. Homebrew (cliPrune, POSIX only)
        if platform.platform != .windows {
            let brewResolved = resolveHomebrewCacheURL(platform: platform)
            specs.append(
                DevCacheCandidateSpec(
                    id: "devcache:homebrew:cache",
                    toolID: .homebrew,
                    toolName: "Homebrew",
                    ecosystem: .system,
                    scope: .globalCache,
                    cacheURL: brewResolved.url,
                    actionKind: .cliPrune,
                    executableName: "brew",
                    pruneArguments: ["cleanup", "--prune=7"],
                    processNames: ["brew"],
                    preservedEnvKeys: ["HOMEBREW_CACHE", "XDG_CACHE_HOME"],
                    rawEnvPath: brewResolved.rawEnvPath
                )
            )
        }

        // 4. pip (trashDirectory)
        let pipResolved = resolvePipCacheURL(platform: platform)
        specs.append(
            DevCacheCandidateSpec(
                id: "devcache:pip:cache",
                toolID: .pip,
                toolName: "pip",
                ecosystem: .python,
                scope: .globalCache,
                cacheURL: pipResolved.url,
                actionKind: .trashDirectory,
                processNames: ["pip", "pip3"],
                rawEnvPath: pipResolved.rawEnvPath
            )
        )

        // 5. npm (trashDirectory: _cacache, _npx, _logs — never ~/.npmrc or global installs)
        specs.append(contentsOf: resolveNpmCandidates(platform: platform))

        // 6. Yarn (trashDirectory)
        let yarnResolved = resolveYarnCacheURL(platform: platform)
        specs.append(
            DevCacheCandidateSpec(
                id: "devcache:yarn:cache",
                toolID: .yarn,
                toolName: "Yarn",
                ecosystem: .javascript,
                scope: .globalCache,
                cacheURL: yarnResolved.url,
                actionKind: .trashDirectory,
                processNames: ["yarn"],
                rawEnvPath: yarnResolved.rawEnvPath
            )
        )

        // 7. Bun (trashDirectory — never ~/.bun/bin)
        let bunResolved = resolveBunCacheURL(platform: platform)
        specs.append(
            DevCacheCandidateSpec(
                id: "devcache:bun:cache",
                toolID: .bun,
                toolName: "Bun",
                ecosystem: .javascript,
                scope: .globalCache,
                cacheURL: bunResolved.url,
                actionKind: .trashDirectory,
                processNames: ["bun"],
                rawEnvPath: bunResolved.rawEnvPath
            )
        )

        // 8. Cargo global caches (trashDirectory — never bin/, credentials*, config.toml, .crates*)
        specs.append(contentsOf: resolveCargoGlobalCandidates(platform: platform))

        return specs
    }

    /// Bounded BFS discovery of Cargo `target/` build directories under configured repository roots.
    public static func discoverCargoTargets(
        in repoRoots: [URL],
        platform: any PlatformAdapter
    ) -> [DevCacheCandidateSpec] {
        var discovered: [DevCacheCandidateSpec] = []
        var seenTargetKeys: Set<String> = []
        var visitedDirKeys: Set<String> = []

        for root in repoRoots {
            guard let rootIdentity = try? platform.identity(at: root),
                  rootIdentity.kind == .directory else {
                continue
            }

            var queue: [(url: URL, depth: Int)] = [(root.standardizedFileURL, 0)]
            var head = 0

            while head < queue.count {
                let (currentURL, depth) = queue[head]
                head += 1

                let dirKey = PlatformPath.comparisonKey(
                    PlatformPath.normalize(currentURL),
                    caseInsensitive: platform.pathsAreCaseInsensitive
                )
                guard visitedDirKeys.insert(dirKey).inserted else { continue }

                // Check if this directory is a Cargo project with a verified real `target/` directory.
                if let spec = makeCargoTargetSpecIfValid(projectDir: currentURL, platform: platform) {
                    let targetKey = PlatformPath.comparisonKey(
                        PlatformPath.normalize(spec.cacheURL),
                        caseInsensitive: platform.pathsAreCaseInsensitive
                    )
                    if seenTargetKeys.insert(targetKey).inserted {
                        discovered.append(spec)
                    }
                }

                guard depth < cargoTargetMaxDepth else { continue }
                guard let children = try? platform.contentsOfDirectory(at: currentURL) else { continue }

                for child in children {
                    let name = child.lastPathComponent
                    if name.isEmpty || name.hasPrefix(".") || skippedDirectoryNames.contains(name) {
                        continue
                    }
                    // Never traverse symlinks or Windows reparse points.
                    guard let childIdentity = try? platform.identity(at: child),
                          childIdentity.kind == .directory else {
                        continue
                    }
                    queue.append((child.standardizedFileURL, depth + 1))
                }
            }
        }

        return discovered.sorted { lhs, rhs in
            PlatformPath.normalize(lhs.cacheURL) < PlatformPath.normalize(rhs.cacheURL)
        }
    }

    // MARK: - Cargo Target Validation

    private static func makeCargoTargetSpecIfValid(
        projectDir: URL,
        platform: any PlatformAdapter
    ) -> DevCacheCandidateSpec? {
        let cargoTomlURL = projectDir.appendingPathComponent("Cargo.toml", isDirectory: false)
        guard let tomlIdentity = try? platform.identity(at: cargoTomlURL),
              tomlIdentity.kind == .regular else {
            return nil
        }

        let targetURL = projectDir.appendingPathComponent("target", isDirectory: true)
        guard let targetIdentity = try? platform.identity(at: targetURL),
              targetIdentity.kind == .directory else {
            return nil
        }

        guard hasCargoTargetMarker(at: targetURL, platform: platform) else {
            return nil
        }

        let normalizedTarget = PlatformPath.normalize(targetURL)
        let digestPrefix = CoreSHA256.hexDigest(of: Data(normalizedTarget.utf8)).prefix(16)
        let projectName = PlatformPath.lastPathComponent(PlatformPath.normalize(projectDir))

        return DevCacheCandidateSpec(
            id: "devcache:cargo-target:\(digestPrefix)",
            toolID: .cargoTarget,
            toolName: "Cargo target",
            projectName: projectName,
            projectRootURL: projectDir.standardizedFileURL,
            ecosystem: .rust,
            scope: .projectBuild,
            cacheURL: targetURL.standardizedFileURL,
            actionKind: .trashDirectory,
            processNames: ["cargo", "rustc", "rust-analyzer"]
        )
    }

    private static func hasCargoTargetMarker(at targetURL: URL, platform: any PlatformAdapter) -> Bool {
        let fileMarkers = ["CACHEDIR.TAG", ".rustc_info.json"]
        for marker in fileMarkers {
            let url = targetURL.appendingPathComponent(marker, isDirectory: false)
            if let identity = try? platform.identity(at: url), identity.kind == .regular {
                return true
            }
        }
        let dirMarkers = ["debug", "release"]
        for marker in dirMarkers {
            let url = targetURL.appendingPathComponent(marker, isDirectory: true)
            if let identity = try? platform.identity(at: url), identity.kind == .directory {
                return true
            }
        }
        return false
    }

    // MARK: - Global Tool Path Resolvers

    private static func nonEmptyEnv(_ key: String, platform: any PlatformAdapter) -> String? {
        guard let value = platform.environmentVariable(key)?.trimmedWhitespaceAndNewlines(),
              !value.isEmpty else {
            return nil
        }
        return value
    }

    private static func localAppDataURL(platform: any PlatformAdapter) -> URL {
        if let raw = nonEmptyEnv("LOCALAPPDATA", platform: platform) {
            return URL(fileURLWithPath: raw, isDirectory: true)
        }
        if let resolved = platform.resolve(.localAppData) {
            return resolved
        }
        return platform.homeDirectory.appendingPathComponent("AppData/Local", isDirectory: true)
    }

    private static func xdgCacheURL(platform: any PlatformAdapter) -> URL {
        if let raw = nonEmptyEnv("XDG_CACHE_HOME", platform: platform), PlatformPath.isAbsolute(raw) {
            return URL(fileURLWithPath: raw, isDirectory: true)
        }
        if let resolved = platform.resolve(.xdgCache) {
            return resolved
        }
        return platform.homeDirectory.appendingPathComponent(".cache", isDirectory: true)
    }

    private static func xdgDataURL(platform: any PlatformAdapter) -> URL {
        if let raw = nonEmptyEnv("XDG_DATA_HOME", platform: platform), PlatformPath.isAbsolute(raw) {
            return URL(fileURLWithPath: raw, isDirectory: true)
        }
        if let resolved = platform.resolve(.xdgData) {
            return resolved
        }
        return platform.homeDirectory.appendingPathComponent(".local/share", isDirectory: true)
    }

    private static func macOSCachesURL(platform: any PlatformAdapter) -> URL {
        platform.resolve(.caches)
            ?? platform.homeDirectory.appendingPathComponent("Library/Caches", isDirectory: true)
    }

    private static func sharedCacheRootOverride(platform: any PlatformAdapter) -> String? {
        switch platform.platform {
        case .macos:
            return nil
        case .linux:
            guard let raw = nonEmptyEnv("XDG_CACHE_HOME", platform: platform), PlatformPath.isAbsolute(raw),
                  PlatformPath.normalize(raw) != PlatformPath.normalize(platform.homeDirectory.appendingPathComponent(".cache")) else {
                return nil
            }
            return raw
        case .windows:
            guard let raw = nonEmptyEnv("LOCALAPPDATA", platform: platform),
                  PlatformPath.normalize(raw).lowercased() != PlatformPath.normalize(
                    platform.homeDirectory.appendingPathComponent("AppData/Local")
                  ).lowercased() else { return nil }
            return raw
        }
    }

    private static func resolveUvCacheURL(platform: any PlatformAdapter) -> (url: URL, rawEnvPath: String?) {
        if let override = nonEmptyEnv("UV_CACHE_DIR", platform: platform) {
            return (URL(fileURLWithPath: override, isDirectory: true), override)
        }
        let url: URL
        switch platform.platform {
        case .macos:
            url = macOSCachesURL(platform: platform).appendingPathComponent("uv", isDirectory: true)
        case .linux:
            url = xdgCacheURL(platform: platform).appendingPathComponent("uv", isDirectory: true)
        case .windows:
            url = localAppDataURL(platform: platform).appendingPathComponent("uv/cache", isDirectory: true)
        }
        return (url, nil)
    }

    private static func resolvePnpmStoreURL(
        platform: any PlatformAdapter,
        launcher: any ProcessLaunching,
        executableSearchDirectories: [URL]? = nil
    ) -> (url: URL, rawEnvPath: String?) {
        if let override = nonEmptyEnv("PNPM_STORE_DIR", platform: platform) {
            return (URL(fileURLWithPath: override, isDirectory: true), override)
        }
        if let probed = probePnpmStorePath(
            platform: platform,
            launcher: launcher,
            executableSearchDirectories: executableSearchDirectories
        ) {
            return probed
        }
        let url: URL
        switch platform.platform {
        case .macos:
            url = platform.homeDirectory.appendingPathComponent("Library/pnpm/store", isDirectory: true)
        case .linux:
            url = xdgDataURL(platform: platform).appendingPathComponent("pnpm/store", isDirectory: true)
        case .windows:
            url = localAppDataURL(platform: platform).appendingPathComponent("pnpm/store", isDirectory: true)
        }
        return (url, nil)
    }

    private static func probePnpmStorePath(
        platform: any PlatformAdapter,
        launcher: any ProcessLaunching,
        executableSearchDirectories: [URL]? = nil
    ) -> (url: URL, rawEnvPath: String)? {
        let runner = PackageManagerRunner(
            platform: platform,
            launcher: launcher,
            searchDirectories: executableSearchDirectories
        )
        guard let command = runner.resolveCommand(.pnpm) else {
            return nil
        }
        var env = runner.environment(for: command.executable)
        if let pnpmHome = nonEmptyEnv("PNPM_HOME", platform: platform) {
            env["PNPM_HOME"] = pnpmHome
        }
        if let xdgData = nonEmptyEnv("XDG_DATA_HOME", platform: platform) {
            env["XDG_DATA_HOME"] = xdgData
        }
        guard let result = launcher.run(
            executable: command.executable,
            arguments: command.leadingArguments + ["store", "path"],
            environment: env,
            timeout: pnpmProbeTimeout,
            outputLimit: pnpmProbeOutputLimit
        ), result.succeeded else {
            return nil
        }
        let line = result.standardOutput
            .split(whereSeparator: \.isNewline)
            .map { String($0).trimmedWhitespaceAndNewlines() }
            .first(where: { !$0.isEmpty })
        guard let line, PlatformPath.isAbsolute(line) else {
            return nil
        }
        return (URL(fileURLWithPath: line, isDirectory: true), line)
    }

    private static func resolveHomebrewCacheURL(platform: any PlatformAdapter) -> (url: URL, rawEnvPath: String?) {
        if let override = nonEmptyEnv("HOMEBREW_CACHE", platform: platform) {
            return (URL(fileURLWithPath: override, isDirectory: true), override)
        }
        let url: URL
        switch platform.platform {
        case .macos:
            url = macOSCachesURL(platform: platform).appendingPathComponent("Homebrew", isDirectory: true)
        case .linux:
            url = xdgCacheURL(platform: platform).appendingPathComponent("Homebrew", isDirectory: true)
        case .windows:
            url = localAppDataURL(platform: platform).appendingPathComponent("Homebrew", isDirectory: true)
        }
        return (url, nil)
    }

    private static func resolvePipCacheURL(platform: any PlatformAdapter) -> (url: URL, rawEnvPath: String?) {
        if let override = nonEmptyEnv("PIP_CACHE_DIR", platform: platform) {
            return (URL(fileURLWithPath: override, isDirectory: true), override)
        }
        let url: URL
        switch platform.platform {
        case .macos:
            url = macOSCachesURL(platform: platform).appendingPathComponent("pip", isDirectory: true)
        case .linux:
            url = xdgCacheURL(platform: platform).appendingPathComponent("pip", isDirectory: true)
        case .windows:
            url = localAppDataURL(platform: platform).appendingPathComponent("pip/Cache", isDirectory: true)
        }
        return (url, sharedCacheRootOverride(platform: platform))
    }

    private static func resolveNpmCandidates(platform: any PlatformAdapter) -> [DevCacheCandidateSpec] {
        let customOverride = nonEmptyEnv("npm_config_cache", platform: platform)
            ?? nonEmptyEnv("NPM_CONFIG_CACHE", platform: platform)
        let subdirs = ["_cacache", "_npx", "_logs"]
        let rootURL: URL
        if let customOverride {
            rootURL = URL(fileURLWithPath: customOverride, isDirectory: true)
        } else {
            switch platform.platform {
            case .macos, .linux:
                rootURL = platform.homeDirectory.appendingPathComponent(".npm", isDirectory: true)
            case .windows:
                rootURL = localAppDataURL(platform: platform).appendingPathComponent("npm-cache", isDirectory: true)
            }
        }

        let rawEnvPath = customOverride ?? (platform.platform == .windows ? sharedCacheRootOverride(platform: platform) : nil)
        return subdirs.map { sub in
            DevCacheCandidateSpec(
                id: "devcache:npm:\(sub)",
                toolID: .npm,
                toolName: "npm",
                subLabelKey: sub,
                ecosystem: .javascript,
                scope: .globalCache,
                cacheURL: rootURL.appendingPathComponent(sub, isDirectory: true),
                actionKind: .trashDirectory,
                processNames: ["npm"],
                rawEnvPath: rawEnvPath
            )
        }
    }

    private static func resolveYarnCacheURL(platform: any PlatformAdapter) -> (url: URL, rawEnvPath: String?) {
        if let override = nonEmptyEnv("YARN_CACHE_FOLDER", platform: platform) {
            return (URL(fileURLWithPath: override, isDirectory: true), override)
        }
        let url: URL
        switch platform.platform {
        case .macos:
            url = macOSCachesURL(platform: platform).appendingPathComponent("Yarn", isDirectory: true)
        case .linux:
            url = xdgCacheURL(platform: platform).appendingPathComponent("yarn", isDirectory: true)
        case .windows:
            url = localAppDataURL(platform: platform).appendingPathComponent("Yarn/Cache", isDirectory: true)
        }
        return (url, sharedCacheRootOverride(platform: platform))
    }

    private static func resolveBunCacheURL(platform: any PlatformAdapter) -> (url: URL, rawEnvPath: String?) {
        if let override = nonEmptyEnv("BUN_INSTALL_CACHE_DIR", platform: platform) {
            return (URL(fileURLWithPath: override, isDirectory: true), override)
        }
        return (platform.homeDirectory.appendingPathComponent(".bun/install/cache", isDirectory: true), nil)
    }

    private static func resolveCargoGlobalCandidates(platform: any PlatformAdapter) -> [DevCacheCandidateSpec] {
        let customOverride = nonEmptyEnv("CARGO_HOME", platform: platform)
        let cargoHome: URL
        if let customOverride {
            cargoHome = URL(fileURLWithPath: customOverride, isDirectory: true)
        } else {
            cargoHome = platform.homeDirectory.appendingPathComponent(".cargo", isDirectory: true)
        }

        let subEntries: [(idSuffix: String, relPath: String)] = [
            ("registry-cache", "registry/cache"),
            ("registry-src", "registry/src"),
            ("git-db", "git/db"),
            ("git-checkouts", "git/checkouts"),
        ]

        return subEntries.map { entry in
            DevCacheCandidateSpec(
                id: "devcache:cargo:\(entry.idSuffix)",
                toolID: .cargo,
                toolName: "Cargo",
                subLabelKey: entry.idSuffix,
                ecosystem: .rust,
                scope: .globalCache,
                cacheURL: cargoHome.appendingPathComponent(entry.relPath, isDirectory: true),
                actionKind: .trashDirectory,
                processNames: ["cargo", "rustc", "rust-analyzer"],
                rawEnvPath: customOverride
            )
        }
    }

    /// A path override identifies a location, so verify the disposable layout before moving anything there to Trash.
    static func hasVerifiedCustomTrashLayout(_ candidate: DevCacheCandidateSpec, platform: any PlatformAdapter) -> Bool {
        guard candidate.actionKind == .trashDirectory, candidate.rawEnvPath != nil else { return true }
        let root = candidate.cacheURL
        guard (try? platform.identity(at: root))?.kind == .directory,
              let entries = try? platform.contentsOfDirectory(at: root) else { return false }
        if entries.isEmpty { return true }

        switch candidate.toolID {
        case .pip:
            let cacheDirectories: Set<String> = ["http", "http-v2", "wheels", "selfcheck"]
            return entries.contains { cacheDirectories.contains($0.lastPathComponent) } && entries.allSatisfy { entry in
                let name = entry.lastPathComponent
                let kind = (try? platform.identity(at: entry))?.kind
                return cacheDirectories.contains(name) ? kind == .directory : name == "CACHEDIR.TAG" && kind == .regular
            }
        case .npm:
            return entries.allSatisfy { entry in
                let name = entry.lastPathComponent
                let kind = (try? platform.identity(at: entry))?.kind
                switch root.lastPathComponent {
                case "_cacache":
                    return kind == .directory && ["content-v2", "index-v5", "tmp"].contains(name)
                case "_npx":
                    return kind == .directory
                        && isLowerHex16(name)
                        && (try? platform.identity(at: entry.appendingPathComponent("package.json")))?.kind == .regular
                case "_logs":
                    return kind == .regular && isNpmDebugLogName(name)
                default:
                    return false
                }
            }
        case .yarn:
            // Yarn Classic stores npm package copies under v6/npm-…/node_modules.
            let versionedCache = root.appendingPathComponent("v6", isDirectory: true)
            if entries.count == 1, entries[0].lastPathComponent == "v6",
               (try? platform.identity(at: versionedCache))?.kind == .directory,
               let packages = try? platform.contentsOfDirectory(at: versionedCache) {
                return isYarnClassicCache(packages, platform: platform)
            }
            return isYarnClassicCache(entries, platform: platform) || entries.allSatisfy { entry in
                let name = entry.lastPathComponent
                return isYarnBerryArchiveName(name)
                    && (try? platform.identity(at: entry))?.kind == .regular
            }
        case .bun:
            // A Bun package copy is versioned and includes its package manifest.
            var hasPackage = false
            for entry in entries {
                let kind = (try? platform.identity(at: entry))?.kind
                if kind == .regular, entry.pathExtension == "npm" { continue }
                guard kind == .directory,
                      isBunPackageDirectoryName(entry.lastPathComponent),
                      (try? platform.identity(at: entry.appendingPathComponent("package.json")))?.kind == .regular else {
                    return false
                }
                hasPackage = true
            }
            return hasPackage
        case .cargo:
            let parent = root.deletingLastPathComponent()
            guard (try? platform.identity(at: parent))?.kind == .directory else { return false }
            let tag = parent.appendingPathComponent("CACHEDIR.TAG")
            guard let reader = platform.openReadOnlyRegularFile(at: tag) else { return false }
            defer { reader.close() }
            let signature = Data("Signature: 8a477f597d28d172789f06886806bc55".utf8)
            return reader.read(upToCount: signature.count) == signature
        case .uv, .pnpm, .homebrew, .cargoTarget:
            return false
        }
    }

    private static func isYarnClassicCache(_ entries: [URL], platform: any PlatformAdapter) -> Bool {
        entries.contains { $0.lastPathComponent.hasPrefix("npm-") } && entries.allSatisfy { entry in
            guard (try? platform.identity(at: entry))?.kind == .directory else { return false }
            if entry.lastPathComponent == ".tmp" { return true }
            return entry.lastPathComponent.hasPrefix("npm-")
                && (try? platform.identity(at: entry.appendingPathComponent("node_modules")))?.kind == .directory
        }
    }

    private static func isLowerHex16(_ name: String) -> Bool {
        name.utf8.count == 16 && name.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
    }

    /// Matches `-debug-[0-9]+\.log$` without NSString regular expressions.
    private static func isNpmDebugLogName(_ name: String) -> Bool {
        guard name.hasSuffix(".log") else { return false }
        let stem = name.dropLast(4)
        var cursor = stem.endIndex
        var digitCount = 0
        while cursor > stem.startIndex {
            let prev = stem.index(before: cursor)
            let ch = stem[prev]
            if ch >= "0" && ch <= "9" {
                digitCount += 1
                cursor = prev
            } else {
                break
            }
        }
        return digitCount > 0 && stem[..<cursor].hasSuffix("-debug-")
    }

    /// Matches `-npm-[0-9].*-[a-f0-9]{10}(?:-[a-z0-9]+)?\.zip$` without NSString regular expressions.
    private static func isYarnBerryArchiveName(_ name: String) -> Bool {
        guard name.hasSuffix(".zip"), !name.contains("\n") else { return false }
        let stem = String(name.dropLast(4))
        var searchStart = stem.startIndex
        var afterNpmDigit: Substring?
        while let match = stem.firstRange(ofLiteral: "-npm-", in: searchStart..<stem.endIndex) {
            if match.upperBound < stem.endIndex {
                let digitChar = stem[match.upperBound]
                if digitChar >= "0" && digitChar <= "9" {
                    afterNpmDigit = stem[stem.index(after: match.upperBound)...]
                    break
                }
            }
            searchStart = match.upperBound
        }
        guard let tail = afterNpmDigit else { return false }

        func endsWithDashHex10(_ sub: Substring) -> Bool {
            guard sub.utf8.count >= 11 else { return false }
            let suffix = sub.suffix(11)
            guard suffix.first == "-" else { return false }
            return suffix.dropFirst().utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
        }

        if endsWithDashHex10(tail) { return true }
        guard let lastDash = tail.lastIndex(of: "-") else { return false }
        let optionalSuffix = tail[tail.index(after: lastDash)...]
        guard !optionalSuffix.isEmpty,
              optionalSuffix.utf8.allSatisfy({ ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 122) }) else {
            return false
        }
        return endsWithDashHex10(tail[..<lastDash])
    }

    /// Matches `^\S+@[0-9]+\.[0-9]+\.[0-9]+[a-zA-Z0-9@.+_-]*$` without NSString regular expressions.
    private static func isBunPackageDirectoryName(_ name: String) -> Bool {
        guard !name.isEmpty, !name.contains(where: \.isWhitespace) else { return false }
        func consumeDigits(_ s: Substring, from idx: String.Index) -> String.Index? {
            var cursor = idx
            var count = 0
            while cursor < s.endIndex, s[cursor] >= "0" && s[cursor] <= "9" {
                cursor = s.index(after: cursor)
                count += 1
            }
            return count > 0 ? cursor : nil
        }

        var idx = name.index(after: name.startIndex)
        while idx < name.endIndex {
            if name[idx] == "@" {
                let version = name[name.index(after: idx)...]
                if let afterMajor = consumeDigits(version, from: version.startIndex),
                   afterMajor < version.endIndex, version[afterMajor] == ".",
                   let afterMinor = consumeDigits(version, from: version.index(after: afterMajor)),
                   afterMinor < version.endIndex, version[afterMinor] == ".",
                   let afterPatch = consumeDigits(version, from: version.index(after: afterMinor)) {
                    let rest = version[afterPatch...]
                    let validRest = rest.unicodeScalars.allSatisfy { scalar in
                        (scalar >= "a" && scalar <= "z")
                            || (scalar >= "A" && scalar <= "Z")
                            || (scalar >= "0" && scalar <= "9")
                            || scalar == "@" || scalar == "." || scalar == "+" || scalar == "_" || scalar == "-"
                    }
                    if validRest { return true }
                }
            }
            idx = name.index(after: idx)
        }
        return false
    }
}
