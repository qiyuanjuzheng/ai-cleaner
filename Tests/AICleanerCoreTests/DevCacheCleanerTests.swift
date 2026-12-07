import XCTest
@testable import AICleanerCore

private final class MutableProcessLister: RunningProcessListing, @unchecked Sendable {
    private let lock = NSLock()
    private var _executables: [String]

    init(_ executables: [String] = []) {
        self._executables = executables
    }

    var executables: [String] {
        get { lock.withLock { _executables } }
        set { lock.withLock { _executables = newValue } }
    }

    func runningExecutables() -> [String] {
        executables
    }
}

private struct RecordedInvocation: Sendable {
    let executable: URL
    let arguments: [String]
    let environment: [String: String]
    let timeout: TimeInterval
    let outputLimit: Int
}

private final class SpyProcessLauncher: ProcessLaunching, @unchecked Sendable {
    private let lock = NSLock()
    private var _invocations: [RecordedInvocation] = []
    private let handler: @Sendable (RecordedInvocation) -> ProcessRunResult?

    init(handler: @escaping @Sendable (RecordedInvocation) -> ProcessRunResult?) {
        self.handler = handler
    }

    var invocations: [RecordedInvocation] {
        lock.withLock { _invocations }
    }

    func run(
        executable: URL,
        arguments: [String],
        environment: [String: String],
        timeout: TimeInterval,
        outputLimit: Int
    ) -> ProcessRunResult? {
        let invocation = RecordedInvocation(
            executable: executable,
            arguments: arguments,
            environment: environment,
            timeout: timeout,
            outputLimit: outputLimit
        )
        lock.withLock { _invocations.append(invocation) }
        return handler(invocation)
    }
}

private final class SpyTrashPerformer: TrashPerforming, @unchecked Sendable {
    private let lock = NSLock()
    private var _trashedURLs: [URL] = []
    private let trashRoot: URL

    init(trashRoot: URL) {
        self.trashRoot = trashRoot
    }

    var trashedURLs: [URL] {
        lock.withLock { _trashedURLs }
    }

    func trashItem(at url: URL) throws -> URL? {
        lock.withLock { _trashedURLs.append(url) }
        try FileManager.default.createDirectory(at: trashRoot, withIntermediateDirectories: true)
        let dest = trashRoot.appendingPathComponent("\(UUID().uuidString)-\(url.lastPathComponent)")
        try FileManager.default.moveItem(at: url, to: dest)
        return dest
    }
}

final class DevCacheCleanerTests: XCTestCase {
    private func makeTempRoot(_ name: String) throws -> URL {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("devcache-cleaner-\(name)-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }

    private func writeBytes(_ count: Int, to url: URL) throws {
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try Data(repeating: 0x5A, count: count).write(to: url)
    }

    private func makeFakeExecutable(named name: String, in directory: URL) throws -> URL {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let executable = directory.appendingPathComponent(name, isDirectory: false)
        try Data("#!/bin/sh\nexit 0\n".utf8).write(to: executable)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: executable.path)
        return executable
    }

    private func makeEnvironment(
        home: URL,
        envOverrides: [String: String] = [:],
        processLister: MutableProcessLister = MutableProcessLister(),
        launcher: any ProcessLaunching = SpyProcessLauncher { _ in nil },
        executableSearchDirectories: [URL] = []
    ) -> (
        platform: SandboxPlatformAdapter,
        scanner: DevCacheScanner,
        cleaner: DevCacheCleaner,
        trashSpy: SpyTrashPerformer,
        historyStore: CleanupHistoryStore,
        repoRootStore: RepoRootStore,
        protectionStore: ProjectProtectionStore
    ) {
        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: home,
            environmentOverrides: envOverrides
        )
        let safetyGuard = SafetyGuard(platform: platform, homeDirectory: home)
        let sizer = DirectorySizer(platform: platform)
        let repoRootStore = RepoRootStore(
            storageURL: home.appendingPathComponent(".aicleaner/repo-roots.json"),
            safetyGuard: safetyGuard
        )
        let protectionStore = ProjectProtectionStore(
            storageURL: home.appendingPathComponent(".aicleaner/protected-projects.json")
        )
        let historyStore = CleanupHistoryStore(
            storageURL: home.appendingPathComponent(".aicleaner/cleanup-history.json")
        )
        let trashSpy = SpyTrashPerformer(
            trashRoot: home.appendingPathComponent(".aicleaner-test-trash", isDirectory: true)
        )
        let scanner = DevCacheScanner(
            platform: platform,
            safetyGuard: safetyGuard,
            sizer: sizer,
            repoRootStore: repoRootStore,
            projectProtectionStore: protectionStore,
            processLister: processLister,
            launcher: launcher,
            executableSearchDirectories: executableSearchDirectories
        )
        let cleaner = DevCacheCleaner(
            platform: platform,
            scanner: scanner,
            safetyGuard: safetyGuard,
            trashPerformer: trashSpy,
            sizer: sizer,
            launcher: launcher,
            processLister: processLister,
            projectProtectionStore: protectionStore,
            historyStore: historyStore,
            executableSearchDirectories: executableSearchDirectories
        )
        return (platform, scanner, cleaner, trashSpy, historyStore, repoRootStore, protectionStore)
    }

    func testPreviewRejectsEmptyOrUnknownItemIDs() throws {
        let home = try makeTempRoot("invalid-ids")
        defer { try? FileManager.default.removeItem(at: home) }

        try writeBytes(1024, to: home.appendingPathComponent("Library/Caches/pip/pkg.whl"))
        let env = makeEnvironment(home: home)
        let scanned = env.scanner.scan()

        XCTAssertThrowsError(try env.cleaner.preview(snapshot: scanned, itemIDs: [])) { error in
            XCTAssertEqual(error as? DevCacheCleanerError, .invalidItemIDs([]))
        }

        XCTAssertThrowsError(
            try env.cleaner.preview(snapshot: scanned, itemIDs: ["devcache:pip:cache", "devcache:nonexistent:item"])
        ) { error in
            XCTAssertEqual(error as? DevCacheCleanerError, .invalidItemIDs(["devcache:nonexistent:item"]))
        }
    }

    func testPreviewReverifiesRunningProcessLive() throws {
        let home = try makeTempRoot("live-process")
        defer { try? FileManager.default.removeItem(at: home) }

        let binDir = home.appendingPathComponent("trusted-bin", isDirectory: true)
        _ = try makeFakeExecutable(named: "pnpm", in: binDir)
        try writeBytes(4096, to: home.appendingPathComponent("Library/pnpm/store/v3/file.bin"))

        let processLister = MutableProcessLister([])
        let env = makeEnvironment(
            home: home,
            processLister: processLister,
            executableSearchDirectories: [binDir]
        )

        let scanned = env.scanner.scan()
        let pnpmItem = try XCTUnwrap(scanned.snapshot.items.first(where: { $0.id == "devcache:pnpm:store" }))
        XCTAssertEqual(pnpmItem.status, .ready)

        // pnpm starts running after scan
        processLister.executables = ["/opt/homebrew/bin/pnpm"]

        let preview = try env.cleaner.preview(snapshot: scanned, itemIDs: ["devcache:pnpm:store"])
        XCTAssertTrue(preview.executableItems.isEmpty)
        XCTAssertEqual(preview.blockedItems.count, 1)
        XCTAssertEqual(preview.blockedItems.first?.id, "devcache:pnpm:store")
        XCTAssertEqual(preview.blockedItems.first?.blocked, true)
        XCTAssertEqual(preview.blockedItems.first?.statusReason, "processRunning")
        XCTAssertEqual(preview.pruneTotalBytes, 0)
        XCTAssertEqual(preview.trashBytes, 0)
    }

    func testExecuteCliPruneInvokesFixedArgvComputesBeforeAfterDeltaAndRecordsHistory() throws {
        let home = try makeTempRoot("cli-prune-ok")
        defer { try? FileManager.default.removeItem(at: home) }

        let binDir = home.appendingPathComponent("trusted-bin", isDirectory: true)
        let uvExec = try makeFakeExecutable(named: "uv", in: binDir)
        let customUvCache = home.appendingPathComponent("custom-uv-cache", isDirectory: true)
        let keepFile = customUvCache.appendingPathComponent("keep.bin")
        let pruneFile = customUvCache.appendingPathComponent("prune.bin")
        try writeBytes(2000, to: keepFile)
        try writeBytes(3000, to: pruneFile)

        let launcher = SpyProcessLauncher { _ in
            try? FileManager.default.removeItem(at: pruneFile)
            return ProcessRunResult(exitCode: 0, standardOutput: "Removed 1 file (3000 bytes)\n")
        }

        let env = makeEnvironment(
            home: home,
            envOverrides: [
                "UV_CACHE_DIR": customUvCache.path,
                "AWS_SECRET_ACCESS_KEY": "must-not-leak",
            ],
            launcher: launcher,
            executableSearchDirectories: [binDir]
        )

        let scanned = env.scanner.scan()
        let uvItem = try XCTUnwrap(scanned.snapshot.items.first(where: { $0.id == "devcache:uv:cache" }))
        XCTAssertEqual(uvItem.status, .ready)
        XCTAssertEqual(uvItem.sizeBytes, 5000)

        let (result, refreshed) = try env.cleaner.execute(snapshot: scanned, itemIDs: ["devcache:uv:cache"])

        XCTAssertEqual(launcher.invocations.count, 1)
        let call = try XCTUnwrap(launcher.invocations.first)
        XCTAssertEqual(call.executable.path, uvExec.path)
        XCTAssertEqual(call.arguments, ["cache", "prune"])
        XCTAssertEqual(call.timeout, 120)
        XCTAssertEqual(call.outputLimit, 64 * 1024)
        XCTAssertEqual(call.environment["UV_CACHE_DIR"], customUvCache.path)
        XCTAssertEqual(call.environment["HOME"], PlatformPath.normalize(home))
        XCTAssertNotNil(call.environment["PATH"])
        XCTAssertEqual(call.environment["LANG"], "en_US.UTF-8")
        XCTAssertNil(call.environment["AWS_SECRET_ACCESS_KEY"])

        XCTAssertEqual(result.succeededCount, 1)
        XCTAssertEqual(result.blockedCount, 0)
        XCTAssertEqual(result.failedCount, 0)
        XCTAssertEqual(result.totalFreedBytes, 3000)

        let itemResult = try XCTUnwrap(result.results.first)
        XCTAssertEqual(itemResult.status, .succeeded)
        XCTAssertEqual(itemResult.beforeBytes, 5000)
        XCTAssertEqual(itemResult.afterBytes, 2000)
        XCTAssertEqual(itemResult.freedBytes, 3000)
        XCTAssertNil(itemResult.statusReason)

        // Refreshed snapshot reflects remaining size
        let refreshedUv = try XCTUnwrap(refreshed.snapshot.items.first(where: { $0.id == "devcache:uv:cache" }))
        XCTAssertEqual(refreshedUv.sizeBytes, 2000)

        // History recorded with .devCache kind
        let history = env.historyStore.load()
        XCTAssertEqual(history.count, 1)
        XCTAssertEqual(history[0].kind, .devCache)
        XCTAssertEqual(history[0].freedBytes, 3000)
        XCTAssertEqual(history[0].trashedCount, 1)
    }

    func testExecuteCliPruneClampsNegativeDeltaAndHandlesTimeout() throws {
        let home = try makeTempRoot("cli-prune-edge")
        defer { try? FileManager.default.removeItem(at: home) }

        let binDir = home.appendingPathComponent("trusted-bin", isDirectory: true)
        _ = try makeFakeExecutable(named: "uv", in: binDir)
        let uvCacheDir = home.appendingPathComponent("Library/Caches/uv", isDirectory: true)
        try writeBytes(1000, to: uvCacheDir.appendingPathComponent("initial.bin"))

        // 1. Timeout case
        let timeoutLauncher = SpyProcessLauncher { _ in
            ProcessRunResult(exitCode: -1, standardError: "timed out", timedOut: true)
        }
        let timeoutEnv = makeEnvironment(
            home: home,
            launcher: timeoutLauncher,
            executableSearchDirectories: [binDir]
        )
        let scannedTimeout = timeoutEnv.scanner.scan()
        let (timeoutResult, _) = try timeoutEnv.cleaner.execute(snapshot: scannedTimeout, itemIDs: ["devcache:uv:cache"])

        XCTAssertEqual(timeoutResult.succeededCount, 0)
        XCTAssertEqual(timeoutResult.failedCount, 1)
        XCTAssertEqual(timeoutResult.totalFreedBytes, 0)
        let timedOutItem = try XCTUnwrap(timeoutResult.results.first)
        XCTAssertEqual(timedOutItem.status, .failed)
        XCTAssertEqual(timedOutItem.statusReason, "commandTimedOut")
        XCTAssertEqual(timedOutItem.freedBytes, 0)
        XCTAssertTrue(timeoutEnv.historyStore.load().isEmpty)

        // 2. Negative delta clamping case (cache grows slightly during prune)
        let growLauncher = SpyProcessLauncher { _ in
            try? Data(repeating: 0x01, count: 500).write(to: uvCacheDir.appendingPathComponent("extra.bin"))
            return ProcessRunResult(exitCode: 0, standardOutput: "Pruned 0 entries")
        }
        let growEnv = makeEnvironment(
            home: home,
            launcher: growLauncher,
            executableSearchDirectories: [binDir]
        )
        let scannedGrow = growEnv.scanner.scan()
        let (growResult, _) = try growEnv.cleaner.execute(snapshot: scannedGrow, itemIDs: ["devcache:uv:cache"])

        XCTAssertEqual(growResult.succeededCount, 1)
        XCTAssertEqual(growResult.totalFreedBytes, 0)
        let grownItem = try XCTUnwrap(growResult.results.first)
        XCTAssertEqual(grownItem.status, .succeeded)
        XCTAssertEqual(grownItem.beforeBytes, 1000)
        XCTAssertEqual(grownItem.afterBytes, 1500)
        XCTAssertEqual(grownItem.freedBytes, 0)
    }

    func testExecuteTrashDirectoryMovesToTrashAndBlocksOnTOCTOUMismatch() throws {
        // Part A: Normal trash case
        let homeA = try makeTempRoot("trash-normal")
        defer { try? FileManager.default.removeItem(at: homeA) }

        let pipDir = homeA.appendingPathComponent("Library/Caches/pip", isDirectory: true)
        try writeBytes(2500, to: pipDir.appendingPathComponent("http/archive.whl"))

        let envA = makeEnvironment(home: homeA)
        let scannedA = envA.scanner.scan()
        let (resultA, _) = try envA.cleaner.execute(snapshot: scannedA, itemIDs: ["devcache:pip:cache"])

        XCTAssertEqual(resultA.succeededCount, 1)
        XCTAssertEqual(resultA.totalFreedBytes, 2500)
        XCTAssertEqual(envA.trashSpy.trashedURLs.count, 1)
        XCTAssertEqual(
            PlatformPath.normalize(envA.trashSpy.trashedURLs[0]),
            PlatformPath.normalize(pipDir)
        )
        XCTAssertFalse(FileManager.default.fileExists(atPath: pipDir.path))

        let historyA = envA.historyStore.load()
        XCTAssertEqual(historyA.count, 1)
        XCTAssertEqual(historyA[0].kind, .devCache)
        XCTAssertEqual(historyA[0].freedBytes, 2500)
        XCTAssertEqual(historyA[0].trashedCount, 1)

        // Part B: TOCTOU mismatch blocks trashing
        let homeB = try makeTempRoot("trash-toctou")
        defer { try? FileManager.default.removeItem(at: homeB) }

        let yarnDir = homeB.appendingPathComponent("Library/Caches/Yarn", isDirectory: true)
        let yarnFile = yarnDir.appendingPathComponent("v6/pkg.tgz")
        try writeBytes(1200, to: yarnFile)

        let envB = makeEnvironment(home: homeB)
        let scannedB = envB.scanner.scan()

        // Mutate cache contents after scan
        try writeBytes(1800, to: yarnFile)

        let (resultB, _) = try envB.cleaner.execute(snapshot: scannedB, itemIDs: ["devcache:yarn:cache"])

        XCTAssertEqual(resultB.succeededCount, 0)
        XCTAssertEqual(resultB.blockedCount, 1)
        XCTAssertEqual(resultB.totalFreedBytes, 0)
        let blockedItem = try XCTUnwrap(resultB.results.first)
        XCTAssertEqual(blockedItem.status, .blocked)
        XCTAssertEqual(blockedItem.statusReason, "snapshotStale")
        XCTAssertTrue(envB.trashSpy.trashedURLs.isEmpty)
        XCTAssertTrue(FileManager.default.fileExists(atPath: yarnFile.path))
        XCTAssertTrue(envB.historyStore.load().isEmpty)
    }

    func testExecuteProjectBuildReverifiesProjectProtection() throws {
        let home = try makeTempRoot("project-protection-live")
        defer { try? FileManager.default.removeItem(at: home) }

        let workspaceRoot = home.appendingPathComponent("workspace", isDirectory: true)
        let projectDir = workspaceRoot.appendingPathComponent("my-crate", isDirectory: true)
        let targetDir = projectDir.appendingPathComponent("target", isDirectory: true)
        try FileManager.default.createDirectory(at: projectDir, withIntermediateDirectories: true)
        try "[package]\nname = \"my-crate\"\n".write(
            to: projectDir.appendingPathComponent("Cargo.toml"),
            atomically: true,
            encoding: .utf8
        )
        try writeBytes(4096, to: targetDir.appendingPathComponent("debug/my-crate"))

        let env = makeEnvironment(home: home)
        _ = try env.repoRootStore.add(url: workspaceRoot)

        let scanned = env.scanner.scan()
        let targetItem = try XCTUnwrap(scanned.snapshot.items.first(where: { $0.toolID == .cargoTarget }))
        XCTAssertEqual(targetItem.status, .ready)

        // Protect the project AFTER scan
        try env.protectionStore.save([PlatformPath.normalize(projectDir)])

        let (result, refreshed) = try env.cleaner.execute(snapshot: scanned, itemIDs: [targetItem.id])

        XCTAssertEqual(result.succeededCount, 0)
        XCTAssertEqual(result.blockedCount, 1)
        XCTAssertEqual(result.totalFreedBytes, 0)
        let itemResult = try XCTUnwrap(result.results.first)
        XCTAssertEqual(itemResult.status, .blocked)
        XCTAssertEqual(itemResult.statusReason, "projectProtected")
        XCTAssertTrue(env.trashSpy.trashedURLs.isEmpty)
        XCTAssertTrue(FileManager.default.fileExists(atPath: targetDir.path))

        // Refreshed snapshot now reflects protected status
        let refreshedTarget = try XCTUnwrap(refreshed.snapshot.items.first(where: { $0.id == targetItem.id }))
        XCTAssertEqual(refreshedTarget.status, .protected)
        XCTAssertEqual(refreshedTarget.statusReason, "projectProtected")
    }
}
