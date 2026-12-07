import XCTest
@testable import AICleanerCore

private struct StubPlatformAdapter: PlatformAdapter {
    let platform: PlatformKind
    let homeDirectory: URL
    let environment: [String: String]
    let currentPrincipal: Principal = .uid(501)
    let selfIdentifiers: [String] = []
    let identityOverride: (@Sendable (URL) -> FileIdentity?)?
    var pathsAreCaseInsensitive: Bool { platform != .linux }

    init(
        platform: PlatformKind,
        homeDirectory: URL,
        environment: [String: String],
        identityOverride: (@Sendable (URL) -> FileIdentity?)? = nil
    ) {
        self.platform = platform
        self.homeDirectory = homeDirectory
        self.environment = environment
        self.identityOverride = identityOverride
    }

    func resolve(_ placeholder: PathPlaceholder) -> URL? {
        switch (platform, placeholder) {
        case (_, .home):
            return homeDirectory
        case (_, .tmp):
            return homeDirectory.appendingPathComponent("tmp", isDirectory: true)
        case (.macos, .appSupport):
            return homeDirectory.appendingPathComponent("Library/Application Support", isDirectory: true)
        case (.macos, .caches):
            return homeDirectory.appendingPathComponent("Library/Caches", isDirectory: true)
        case (.macos, .logs):
            return homeDirectory.appendingPathComponent("Library/Logs", isDirectory: true)
        case (.macos, .applications):
            return homeDirectory.appendingPathComponent("Applications", isDirectory: true)
        case (.windows, .appData):
            if let path = environment["APPDATA"], !path.isEmpty {
                return URL(fileURLWithPath: path, isDirectory: true)
            }
            return homeDirectory.appendingPathComponent("AppData/Roaming", isDirectory: true)
        case (.windows, .localAppData):
            if let path = environment["LOCALAPPDATA"], !path.isEmpty {
                return URL(fileURLWithPath: path, isDirectory: true)
            }
            return homeDirectory.appendingPathComponent("AppData/Local", isDirectory: true)
        case (.linux, .xdgConfig):
            if let path = environment["XDG_CONFIG_HOME"], PlatformPath.isAbsolute(path) {
                return URL(fileURLWithPath: path, isDirectory: true)
            }
            return homeDirectory.appendingPathComponent(".config", isDirectory: true)
        case (.linux, .xdgCache):
            if let path = environment["XDG_CACHE_HOME"], PlatformPath.isAbsolute(path) {
                return URL(fileURLWithPath: path, isDirectory: true)
            }
            return homeDirectory.appendingPathComponent(".cache", isDirectory: true)
        case (.linux, .xdgData):
            if let path = environment["XDG_DATA_HOME"], PlatformPath.isAbsolute(path) {
                return URL(fileURLWithPath: path, isDirectory: true)
            }
            return homeDirectory.appendingPathComponent(".local/share", isDirectory: true)
        default:
            return nil
        }
    }

    func userDataDirectory() -> URL {
        homeDirectory.appendingPathComponent(".aicleaner", isDirectory: true)
    }

    func temporaryRoots() -> TemporaryRoots {
        TemporaryRoots(shared: nil, user: homeDirectory.appendingPathComponent("tmp", isDirectory: true))
    }

    func identity(at url: URL) throws -> FileIdentity {
        if let custom = identityOverride?(url) {
            return custom
        }
        throw PlatformFileError.notFound(url.path)
    }

    func diskCapacity(for url: URL) -> DiskCapacity? { nil }

    func moveToTrash(_ url: URL) throws -> TrashOutcome {
        .trashed(location: nil)
    }

    func environmentVariable(_ name: String) -> String? {
        environment[name]
    }
}

private struct StubLauncher: ProcessLaunching {
    let handler: (@Sendable (URL, [String], [String: String]) -> ProcessRunResult?)?

    init(handler: (@Sendable (URL, [String], [String: String]) -> ProcessRunResult?)? = nil) {
        self.handler = handler
    }

    func run(
        executable: URL,
        arguments: [String],
        environment: [String: String],
        timeout: TimeInterval,
        outputLimit: Int
    ) -> ProcessRunResult? {
        handler?(executable, arguments, environment)
    }
}

final class DevCacheCatalogTests: XCTestCase {
    func testMacOSDefaultGlobalPathsAndActions() {
        let home = URL(fileURLWithPath: "/Users/tester", isDirectory: true)
        let platform = StubPlatformAdapter(platform: .macos, homeDirectory: home, environment: [:])
        let candidates = DevCacheCatalog.resolveGlobalCandidates(platform: platform, launcher: StubLauncher())

        let byID = Dictionary(uniqueKeysWithValues: candidates.map { ($0.id, $0) })
        XCTAssertEqual(byID["devcache:uv:cache"]?.cacheURL.path, "/Users/tester/Library/Caches/uv")
        XCTAssertEqual(byID["devcache:uv:cache"]?.actionKind, .cliPrune)
        XCTAssertEqual(byID["devcache:uv:cache"]?.pruneArguments, ["cache", "prune"])

        XCTAssertEqual(byID["devcache:pnpm:store"]?.cacheURL.path, "/Users/tester/Library/pnpm/store")
        XCTAssertEqual(byID["devcache:pnpm:store"]?.pruneArguments, ["store", "prune"])

        XCTAssertEqual(byID["devcache:homebrew:cache"]?.cacheURL.path, "/Users/tester/Library/Caches/Homebrew")
        XCTAssertEqual(byID["devcache:homebrew:cache"]?.pruneArguments, ["cleanup", "--prune=7"])

        XCTAssertEqual(byID["devcache:pip:cache"]?.cacheURL.path, "/Users/tester/Library/Caches/pip")
        XCTAssertEqual(byID["devcache:pip:cache"]?.actionKind, .trashDirectory)

        XCTAssertEqual(byID["devcache:npm:_cacache"]?.cacheURL.path, "/Users/tester/.npm/_cacache")
        XCTAssertEqual(byID["devcache:npm:_cacache"]?.actionKind, .trashDirectory)
        XCTAssertEqual(byID["devcache:npm:_npx"]?.cacheURL.path, "/Users/tester/.npm/_npx")
        XCTAssertEqual(byID["devcache:npm:_logs"]?.cacheURL.path, "/Users/tester/.npm/_logs")

        XCTAssertEqual(byID["devcache:yarn:cache"]?.cacheURL.path, "/Users/tester/Library/Caches/Yarn")
        XCTAssertEqual(byID["devcache:bun:cache"]?.cacheURL.path, "/Users/tester/.bun/install/cache")

        XCTAssertEqual(byID["devcache:cargo:registry-cache"]?.cacheURL.path, "/Users/tester/.cargo/registry/cache")
        XCTAssertEqual(byID["devcache:cargo:registry-src"]?.cacheURL.path, "/Users/tester/.cargo/registry/src")
        XCTAssertEqual(byID["devcache:cargo:git-db"]?.cacheURL.path, "/Users/tester/.cargo/git/db")
        XCTAssertEqual(byID["devcache:cargo:git-checkouts"]?.cacheURL.path, "/Users/tester/.cargo/git/checkouts")
    }

    func testLinuxDefaultAndXDGPaths() {
        let home = URL(fileURLWithPath: "/home/tester", isDirectory: true)
        let platform = StubPlatformAdapter(
            platform: .linux,
            homeDirectory: home,
            environment: [
                "XDG_CACHE_HOME": "/var/cache/tester",
                "XDG_DATA_HOME": "/var/share/tester",
            ]
        )
        let candidates = DevCacheCatalog.resolveGlobalCandidates(platform: platform, launcher: StubLauncher())
        let byID = Dictionary(uniqueKeysWithValues: candidates.map { ($0.id, $0) })

        XCTAssertEqual(byID["devcache:uv:cache"]?.cacheURL.path, "/var/cache/tester/uv")
        XCTAssertEqual(byID["devcache:pnpm:store"]?.cacheURL.path, "/var/share/tester/pnpm/store")
        XCTAssertEqual(byID["devcache:homebrew:cache"]?.cacheURL.path, "/var/cache/tester/Homebrew")
        XCTAssertEqual(byID["devcache:pip:cache"]?.cacheURL.path, "/var/cache/tester/pip")
        XCTAssertEqual(byID["devcache:yarn:cache"]?.cacheURL.path, "/var/cache/tester/yarn")
        XCTAssertEqual(byID["devcache:bun:cache"]?.cacheURL.path, "/home/tester/.bun/install/cache")
    }

    func testWindowsSkipsHomebrewAndUsesLocalAppData() {
        let home = URL(fileURLWithPath: "/tmp/win-home", isDirectory: true)
        let local = home.appendingPathComponent("AppData/Local", isDirectory: true)
        let platform = StubPlatformAdapter(
            platform: .windows,
            homeDirectory: home,
            environment: ["LOCALAPPDATA": local.path]
        )
        let candidates = DevCacheCatalog.resolveGlobalCandidates(platform: platform, launcher: StubLauncher())
        XCTAssertFalse(candidates.contains(where: { $0.toolID == .homebrew }))
        XCTAssertTrue(candidates.contains(where: { $0.id == "devcache:uv:cache" && $0.cacheURL.path.hasSuffix("uv/cache") }))
        XCTAssertTrue(candidates.contains(where: { $0.id == "devcache:pnpm:store" && $0.cacheURL.path.hasSuffix("pnpm/store") }))
        XCTAssertTrue(candidates.contains(where: { $0.id == "devcache:pip:cache" && $0.cacheURL.path.hasSuffix("pip/Cache") }))
        XCTAssertTrue(candidates.contains(where: { $0.id == "devcache:npm:_cacache" && $0.cacheURL.path.hasSuffix("npm-cache/_cacache") }))
        XCTAssertTrue(candidates.contains(where: { $0.id == "devcache:yarn:cache" && $0.cacheURL.path.hasSuffix("Yarn/Cache") }))
    }

    func testEnvironmentOverridesTakePrecedence() {
        let home = URL(fileURLWithPath: "/Users/tester", isDirectory: true)
        let platform = StubPlatformAdapter(
            platform: .macos,
            homeDirectory: home,
            environment: [
                "UV_CACHE_DIR": "/custom/uv-cache",
                "PNPM_STORE_DIR": "/custom/pnpm-store",
                "HOMEBREW_CACHE": "/custom/brew-cache",
                "PIP_CACHE_DIR": "/custom/pip-cache",
                "NPM_CONFIG_CACHE": "/custom/npm-cache",
                "YARN_CACHE_FOLDER": "/custom/yarn-cache",
                "BUN_INSTALL_CACHE_DIR": "/custom/bun-cache",
                "CARGO_HOME": "/custom/cargo",
            ]
        )
        let candidates = DevCacheCatalog.resolveGlobalCandidates(platform: platform, launcher: StubLauncher())
        let byID = Dictionary(uniqueKeysWithValues: candidates.map { ($0.id, $0) })
        XCTAssertEqual(byID["devcache:uv:cache"]?.cacheURL.path, "/custom/uv-cache")
        XCTAssertEqual(byID["devcache:uv:cache"]?.rawEnvPath, "/custom/uv-cache")
        XCTAssertEqual(byID["devcache:pnpm:store"]?.cacheURL.path, "/custom/pnpm-store")
        XCTAssertEqual(byID["devcache:homebrew:cache"]?.cacheURL.path, "/custom/brew-cache")
        XCTAssertEqual(byID["devcache:pip:cache"]?.cacheURL.path, "/custom/pip-cache")
        XCTAssertEqual(byID["devcache:npm:_cacache"]?.cacheURL.path, "/custom/npm-cache/_cacache")
        XCTAssertEqual(byID["devcache:npm:_cacache"]?.rawEnvPath, "/custom/npm-cache")
        XCTAssertEqual(byID["devcache:yarn:cache"]?.cacheURL.path, "/custom/yarn-cache")
        XCTAssertEqual(byID["devcache:bun:cache"]?.cacheURL.path, "/custom/bun-cache")
        XCTAssertEqual(byID["devcache:cargo:registry-cache"]?.cacheURL.path, "/custom/cargo/registry/cache")
        XCTAssertEqual(byID["devcache:cargo:git-checkouts"]?.cacheURL.path, "/custom/cargo/git/checkouts")
    }

    func testRawEnvPathPreservesRelativeAndTraversalOverrides() {
        let home = URL(fileURLWithPath: "/Users/tester", isDirectory: true)
        let platform = StubPlatformAdapter(
            platform: .macos,
            homeDirectory: home,
            environment: ["UV_CACHE_DIR": "../unsafe-relative"]
        )
        let candidates = DevCacheCatalog.resolveGlobalCandidates(platform: platform, launcher: StubLauncher())
        let uv = candidates.first(where: { $0.id == "devcache:uv:cache" })
        XCTAssertEqual(uv?.rawEnvPath, "../unsafe-relative")
    }

    func testNpmCustomCacheDirRejectsConfigDirAndSplitsSubdirs() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("devcache-npm-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }

        // 1. Existing dir containing .npmrc must NOT become a single-entry trash target.
        let withNpmrc = root.appendingPathComponent("with-npmrc", isDirectory: true)
        try FileManager.default.createDirectory(at: withNpmrc, withIntermediateDirectories: true)
        try "registry=https://registry.npmjs.org/\n".write(
            to: withNpmrc.appendingPathComponent(".npmrc"),
            atomically: true,
            encoding: .utf8
        )
        let platformWithNpmrc = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: root,
            environmentOverrides: ["NPM_CONFIG_CACHE": withNpmrc.path]
        )
        let npmrcCandidates = DevCacheCatalog.resolveGlobalCandidates(platform: platformWithNpmrc, launcher: StubLauncher())
            .filter { $0.toolID == .npm }
        XCTAssertNil(npmrcCandidates.first(where: { $0.id == "devcache:npm:cache" }))
        XCTAssertEqual(Set(npmrcCandidates.map(\.id)), ["devcache:npm:_cacache", "devcache:npm:_npx", "devcache:npm:_logs"])

        // 2. Existing dir containing _npx splits into standard subdirs.
        let withNpx = root.appendingPathComponent("with-npx", isDirectory: true)
        try FileManager.default.createDirectory(at: withNpx.appendingPathComponent("_npx"), withIntermediateDirectories: true)
        let platformWithNpx = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: root,
            environmentOverrides: ["NPM_CONFIG_CACHE": withNpx.path]
        )
        let npxCandidates = DevCacheCatalog.resolveGlobalCandidates(platform: platformWithNpx, launcher: StubLauncher())
            .filter { $0.toolID == .npm }
        XCTAssertNil(npxCandidates.first(where: { $0.id == "devcache:npm:cache" }))
        XCTAssertEqual(Set(npxCandidates.map(\.id)), ["devcache:npm:_cacache", "devcache:npm:_npx", "devcache:npm:_logs"])

        // 3. A custom npm cache root is never a whole-directory target.
        let pureCustom = root.appendingPathComponent("pure-custom-cache", isDirectory: true)
        try FileManager.default.createDirectory(at: pureCustom, withIntermediateDirectories: true)
        let platformPure = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: root,
            environmentOverrides: ["NPM_CONFIG_CACHE": pureCustom.path]
        )
        let pureCandidates = DevCacheCatalog.resolveGlobalCandidates(platform: platformPure, launcher: StubLauncher())
            .filter { $0.toolID == .npm }
        XCTAssertEqual(Set(pureCandidates.map(\.id)), ["devcache:npm:_cacache", "devcache:npm:_npx", "devcache:npm:_logs"])
        XCTAssertTrue(pureCandidates.allSatisfy {
            $0.cacheURL.deletingLastPathComponent().standardizedFileURL == pureCustom.standardizedFileURL
        })
    }

    func testPnpmStorePathProbePassesTrustedPathAndArguments() {
        let home = URL(fileURLWithPath: "/Users/tester", isDirectory: true)
        let fakePnpmPath = "/opt/homebrew/bin/pnpm"
        let platform = StubPlatformAdapter(
            platform: .macos,
            homeDirectory: home,
            environment: [:],
            identityOverride: { url in
                guard url.path == fakePnpmPath else { return nil }
                return FileIdentity(
                    kind: .regular,
                    owner: .uid(501),
                    volumeID: 1,
                    fileID: 42,
                    size: 128,
                    modifiedAt: Date(timeIntervalSince1970: 1_700_000_000)
                )
            }
        )

        let captured = CoreLock<(URL, [String], [String: String])?>(initialState: nil)
        let launcher = StubLauncher { executable, arguments, environment in
            captured.withLock { $0 = (executable, arguments, environment) }
            return ProcessRunResult(exitCode: 0, standardOutput: "/probed/pnpm-store\n")
        }

        let candidates = DevCacheCatalog.resolveGlobalCandidates(platform: platform, launcher: launcher)
        let pnpm = candidates.first(where: { $0.id == "devcache:pnpm:store" })
        XCTAssertEqual(pnpm?.cacheURL.path, "/probed/pnpm-store")
        XCTAssertEqual(pnpm?.rawEnvPath, "/probed/pnpm-store")

        let invocation = captured.withLock { $0 }
        XCTAssertEqual(invocation?.0.path, fakePnpmPath)
        XCTAssertEqual(invocation?.1, ["store", "path"])
        let pathEnv = invocation?.2["PATH"] ?? ""
        XCTAssertFalse(pathEnv.isEmpty)
        XCTAssertTrue(pathEnv.split(separator: ":").contains("/opt/homebrew/bin"))
    }

    func testDiscoverCargoTargetsRequiresCargoTomlAndMarkerAndRespectsDepth() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("devcache-cargo-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }

        // Valid Rust project at depth 2
        let validProj = root.appendingPathComponent("apps/rust-app", isDirectory: true)
        let validTarget = validProj.appendingPathComponent("target", isDirectory: true)
        try FileManager.default.createDirectory(at: validTarget.appendingPathComponent("debug"), withIntermediateDirectories: true)
        try "[package]\nname = \"demo\"\n".write(to: validProj.appendingPathComponent("Cargo.toml"), atomically: true, encoding: .utf8)

        // Non-Rust target/ directory (no Cargo.toml) -> must be ignored
        let nonRustTarget = root.appendingPathComponent("java-app/target", isDirectory: true)
        try FileManager.default.createDirectory(at: nonRustTarget, withIntermediateDirectories: true)

        // Cargo.toml with unmarked empty/non-cargo target/ -> must be ignored
        let unmarkedProj = root.appendingPathComponent("unmarked-rust", isDirectory: true)
        try FileManager.default.createDirectory(at: unmarkedProj.appendingPathComponent("target/custom"), withIntermediateDirectories: true)
        try "[package]\nname = \"u\"\n".write(to: unmarkedProj.appendingPathComponent("Cargo.toml"), atomically: true, encoding: .utf8)

        // Too deep project (depth 5) -> must be ignored
        let deepProj = root.appendingPathComponent("a/b/c/d/deep-rust", isDirectory: true)
        try FileManager.default.createDirectory(at: deepProj.appendingPathComponent("target/release"), withIntermediateDirectories: true)
        try "[package]\nname = \"deep\"\n".write(to: deepProj.appendingPathComponent("Cargo.toml"), atomically: true, encoding: .utf8)

        // Hidden dir & node_modules -> must be skipped
        let hiddenProj = root.appendingPathComponent(".hidden/rust-hidden", isDirectory: true)
        try FileManager.default.createDirectory(at: hiddenProj.appendingPathComponent("target/debug"), withIntermediateDirectories: true)
        try "[package]\nname = \"h\"\n".write(to: hiddenProj.appendingPathComponent("Cargo.toml"), atomically: true, encoding: .utf8)

        // Symlinked target -> must be skipped
        let symlinkProj = root.appendingPathComponent("symlink-rust", isDirectory: true)
        try FileManager.default.createDirectory(at: symlinkProj, withIntermediateDirectories: true)
        try "[package]\nname = \"s\"\n".write(to: symlinkProj.appendingPathComponent("Cargo.toml"), atomically: true, encoding: .utf8)
        try FileManager.default.createSymbolicLink(
            at: symlinkProj.appendingPathComponent("target"),
            withDestinationURL: validTarget
        )

        let discovered = DevCacheCatalog.discoverCargoTargets(in: [root], platform: HostPlatformAdapter.shared)
        XCTAssertEqual(discovered.count, 1)
        XCTAssertEqual(discovered.first?.toolID, .cargoTarget)
        XCTAssertEqual(discovered.first?.scope, .projectBuild)
        XCTAssertEqual(discovered.first?.projectName, "rust-app")
        XCTAssertEqual(discovered.first?.cacheURL.standardizedFileURL.path, validTarget.standardizedFileURL.path)
        XCTAssertTrue(discovered.first?.id.hasPrefix("devcache:cargo-target:") == true)
    }

    func testDevCacheScanItemOmitsFileSnapshotFromJSON() throws {
        let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("devcache-snap-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        let snapshot = FileCleanupSnapshot.capture(at: tmpDir, platform: HostPlatformAdapter.shared)
        XCTAssertNotNil(snapshot)

        let item = DevCacheScanItem(
            id: "devcache:pip:cache",
            toolID: .pip,
            toolName: "pip",
            subLabelKey: nil,
            projectName: nil,
            ecosystem: .python,
            scope: .globalCache,
            cachePath: tmpDir.path,
            sizeBytes: 1024,
            sizeIsEstimate: false,
            actionKind: .trashDirectory,
            commandPreview: nil,
            status: .ready,
            statusReason: nil,
            statusMessage: nil,
            fileSnapshot: snapshot
        )
        let data = try JSONEncoder().encode(item)
        let json = String(decoding: data, as: UTF8.self)
        XCTAssertFalse(json.contains("fileSnapshot"))
        let decoded = try JSONDecoder().decode(DevCacheScanItem.self, from: data)
        XCTAssertEqual(decoded.id, item.id)
        XCTAssertNil(decoded.fileSnapshot)
    }

    func testCleanupOperationKindEncodesDevCache() throws {
        let data = try JSONEncoder().encode(CleanupOperationKind.devCache)
        let decoded = try JSONDecoder().decode(CleanupOperationKind.self, from: data)
        XCTAssertEqual(decoded, .devCache)
    }

    func testCleanupHistoryRecordDecodesUnknownFutureKindLeniently() throws {
        let id = UUID()
        let json = """
        {
          "id": "\(id.uuidString)",
          "timestamp": 1700000000,
          "freedBytes": 4096,
          "trashedCount": 2,
          "clientBreakdown": [],
          "categoryBreakdown": [],
          "sampleItemNames": ["demo"],
          "kind": "futureUnknownOperationKind"
        }
        """
        let record = try JSONDecoder().decode(CleanupHistoryRecord.self, from: Data(json.utf8))
        XCTAssertEqual(record.id, id)
        XCTAssertEqual(record.freedBytes, 4096)
        XCTAssertEqual(record.trashedCount, 2)
        XCTAssertNil(record.kind)
    }
}
