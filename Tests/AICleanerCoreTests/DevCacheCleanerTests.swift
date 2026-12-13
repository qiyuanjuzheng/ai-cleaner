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
        platformKind: PlatformKind = .macos,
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
            platform: platformKind,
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

    func testCustomCacheLayoutIsRecheckedBeforeCleanup() throws {
        let home = try makeTempRoot("custom-cache-layout")
        defer { try? FileManager.default.removeItem(at: home) }
        let cache = home.appendingPathComponent("custom-pip", isDirectory: true)
        try writeBytes(128, to: cache.appendingPathComponent("http-v2/response.body"))
        let env = makeEnvironment(home: home, envOverrides: ["PIP_CACHE_DIR": cache.path])
        let scanned = env.scanner.scan()
        let itemID = "devcache:pip:cache"
        XCTAssertEqual(scanned.entriesByID[itemID]?.item.status, .ready)

        let notes = cache.appendingPathComponent("notes.txt")
        try writeBytes(32, to: notes)
        let preview = try env.cleaner.preview(snapshot: scanned, itemIDs: [itemID])
        XCTAssertEqual(preview.blockedItems.first?.statusReason, "unverifiedCacheLayout")
        let (result, _) = try env.cleaner.execute(snapshot: scanned, itemIDs: [itemID])
        XCTAssertEqual(result.results.first?.statusReason, "unverifiedCacheLayout")
        XCTAssertEqual(result.blockedCount, 1)
        XCTAssertTrue(env.trashSpy.trashedURLs.isEmpty)
        XCTAssertTrue(FileManager.default.fileExists(atPath: notes.path))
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

    func testExecuteCliPruneWindowsBuildsWhitelistedEnvironment() throws {
        let home = try makeTempRoot("cli-prune-windows-env")
        defer { try? FileManager.default.removeItem(at: home) }

        let binDir = home.appendingPathComponent("win-bin", isDirectory: true)
        let uvExec = try makeFakeExecutable(named: "uv.exe", in: binDir)
        let uvCacheDir = home.appendingPathComponent("AppData/Local/uv/cache", isDirectory: true)
        try writeBytes(1600, to: uvCacheDir.appendingPathComponent("wheel.whl"))

        let launcher = SpyProcessLauncher { _ in
            ProcessRunResult(exitCode: 0, standardOutput: "Pruned")
        }

        let env = makeEnvironment(
            home: home,
            platformKind: .windows,
            envOverrides: [
                "UV_CACHE_DIR": uvCacheDir.path,
                "USERPROFILE": home.path,
                "LOCALAPPDATA": home.appendingPathComponent("AppData/Local").path,
                "APPDATA": home.appendingPathComponent("AppData/Roaming").path,
                "SystemRoot": "C:\\Windows",
                "PATHEXT": ".COM;.EXE;.BAT;.CMD",
                "TEMP": home.appendingPathComponent("Temp").path,
                "TMP": home.appendingPathComponent("Temp").path,
                "COMSPEC": "C:\\Windows\\System32\\cmd.exe",
                "AWS_SECRET_ACCESS_KEY": "must-not-leak-on-windows",
            ],
            launcher: launcher,
            executableSearchDirectories: [binDir]
        )

        let scanned = env.scanner.scan()
        let uvItem = try XCTUnwrap(scanned.snapshot.items.first(where: { $0.id == "devcache:uv:cache" }))
        XCTAssertEqual(uvItem.status, .ready)

        let (result, _) = try env.cleaner.execute(snapshot: scanned, itemIDs: ["devcache:uv:cache"])
        XCTAssertEqual(result.succeededCount, 1)

        let call = try XCTUnwrap(launcher.invocations.first)
        XCTAssertEqual(call.executable.path, uvExec.path)
        XCTAssertEqual(call.arguments, ["cache", "prune"])

        let pathValue = try XCTUnwrap(call.environment["PATH"])
        XCTAssertTrue(pathValue.contains(";"), "Windows PATH should be joined with ';'")
        XCTAssertTrue(pathValue.contains("C:\\Windows\\System32"))
        XCTAssertTrue(pathValue.contains("C:\\Windows"))
        XCTAssertFalse(pathValue.contains("/usr/bin"))

        XCTAssertEqual(call.environment["SystemRoot"], "C:\\Windows")
        XCTAssertEqual(call.environment["USERPROFILE"], home.path)
        XCTAssertEqual(call.environment["LOCALAPPDATA"], home.appendingPathComponent("AppData/Local").path)
        XCTAssertEqual(call.environment["APPDATA"], home.appendingPathComponent("AppData/Roaming").path)
        XCTAssertEqual(call.environment["PATHEXT"], ".COM;.EXE;.BAT;.CMD")
        XCTAssertEqual(call.environment["TEMP"], home.appendingPathComponent("Temp").path)
        XCTAssertEqual(call.environment["TMP"], home.appendingPathComponent("Temp").path)
        XCTAssertEqual(call.environment["COMSPEC"], "C:\\Windows\\System32\\cmd.exe")
        XCTAssertEqual(call.environment["LANG"], "en_US.UTF-8")
        XCTAssertEqual(call.environment["UV_CACHE_DIR"], uvCacheDir.path)
        XCTAssertNil(call.environment["AWS_SECRET_ACCESS_KEY"])
    }

    func testExecuteCliPruneNonZeroExitAndMissingDirBeforePrune() throws {
        let home = try makeTempRoot("cli-prune-nonzero-missing")
        defer { try? FileManager.default.removeItem(at: home) }

        let binDir = home.appendingPathComponent("trusted-bin", isDirectory: true)
        _ = try makeFakeExecutable(named: "uv", in: binDir)
        let uvCacheDir = home.appendingPathComponent("Library/Caches/uv", isDirectory: true)
        try writeBytes(2048, to: uvCacheDir.appendingPathComponent("pkg.whl"))

        // 1. Non-zero exit code -> .failed with statusReason == "commandFailed"
        let failLauncher = SpyProcessLauncher { _ in
            ProcessRunResult(exitCode: 2, standardError: "cache locked")
        }
        let failEnv = makeEnvironment(
            home: home,
            launcher: failLauncher,
            executableSearchDirectories: [binDir]
        )
        let scannedFail = failEnv.scanner.scan()
        let (failResult, _) = try failEnv.cleaner.execute(snapshot: scannedFail, itemIDs: ["devcache:uv:cache"])

        XCTAssertEqual(failResult.succeededCount, 0)
        XCTAssertEqual(failResult.failedCount, 1)
        XCTAssertEqual(failResult.totalFreedBytes, 0)
        let failedItem = try XCTUnwrap(failResult.results.first)
        XCTAssertEqual(failedItem.status, .failed)
        XCTAssertEqual(failedItem.statusReason, "commandFailed")
        XCTAssertEqual(failedItem.freedBytes, 0)
        XCTAssertEqual(failedItem.commandOutputSummary, "cache locked")
        XCTAssertTrue(failEnv.historyStore.load().isEmpty)

        // 2. Cache dir removed externally before execute -> beforeBytes == 0, freedBytes == 0
        let okLauncher = SpyProcessLauncher { _ in
            ProcessRunResult(exitCode: 0, standardOutput: "Nothing to prune")
        }
        let missingEnv = makeEnvironment(
            home: home,
            launcher: okLauncher,
            executableSearchDirectories: [binDir]
        )
        let scannedMissing = missingEnv.scanner.scan()
        try FileManager.default.removeItem(at: uvCacheDir)

        let (missingResult, _) = try missingEnv.cleaner.execute(snapshot: scannedMissing, itemIDs: ["devcache:uv:cache"])
        XCTAssertEqual(missingResult.succeededCount, 1)
        XCTAssertEqual(missingResult.totalFreedBytes, 0)
        let missingItem = try XCTUnwrap(missingResult.results.first)
        XCTAssertEqual(missingItem.status, .succeeded)
        XCTAssertEqual(missingItem.beforeBytes, 0)
        XCTAssertEqual(missingItem.afterBytes, 0)
        XCTAssertEqual(missingItem.freedBytes, 0)
    }

    func testExecuteTrashDirectoryCleansRealWorldCargoTargetAndGlobalCaches() throws {
        let home = try makeTempRoot("real-world-clean")
        defer { try? FileManager.default.removeItem(at: home) }

        let workspaceRoot = home.appendingPathComponent("workspace", isDirectory: true)
        let projectDir = workspaceRoot.appendingPathComponent("tauri-app", isDirectory: true)
        let targetDir = projectDir.appendingPathComponent("target", isDirectory: true)
        try FileManager.default.createDirectory(at: projectDir, withIntermediateDirectories: true)
        try "[package]\nname = \"tauri-app\"\n".write(
            to: projectDir.appendingPathComponent("Cargo.toml"),
            atomically: true,
            encoding: .utf8
        )
        try writeBytes(2048, to: targetDir.appendingPathComponent("debug/build/out/autogenerated/commands/foo.rs"))
        try writeBytes(0, to: targetDir.appendingPathComponent(".cargo-lock"))
        try writeBytes(512, to: targetDir.appendingPathComponent("debug/deps/passwords.rs"))
        try writeBytes(256, to: targetDir.appendingPathComponent("debug/tls/cert.pem"))
        try writeBytes(128, to: targetDir.appendingPathComponent("debug/config.toml"))
        let targetBytes: Int64 = 2048 + 0 + 512 + 256 + 128

        let cargoSrcDir = home.appendingPathComponent(".cargo/registry/src", isDirectory: true)
        try writeBytes(300, to: cargoSrcDir.appendingPathComponent("crate-a/.git/config"))
        try writeBytes(200, to: cargoSrcDir.appendingPathComponent("crate-a/settings.json"))
        try writeBytes(100, to: cargoSrcDir.appendingPathComponent("crate-a/hooks/build.rs"))
        let cargoSrcBytes: Int64 = 600

        let npmNpxDir = home.appendingPathComponent(".npm/_npx", isDirectory: true)
        try writeBytes(400, to: npmNpxDir.appendingPathComponent("hash/node_modules/pkg/plugins/p.js"))
        try writeBytes(150, to: npmNpxDir.appendingPathComponent("hash/node_modules/pkg/.env"))
        try writeBytes(50, to: npmNpxDir.appendingPathComponent("hash/node_modules/pkg/cache.db"))
        let npmNpxBytes: Int64 = 600

        let env = makeEnvironment(home: home)
        _ = try env.repoRootStore.add(url: workspaceRoot)

        let scanned = env.scanner.scan()
        let cargoTargetItem = try XCTUnwrap(scanned.snapshot.items.first(where: { $0.toolID == .cargoTarget }))
        let cargoSrcItem = try XCTUnwrap(scanned.snapshot.items.first(where: { $0.id == "devcache:cargo:registry-src" }))
        let npmNpxItem = try XCTUnwrap(scanned.snapshot.items.first(where: { $0.id == "devcache:npm:_npx" }))

        XCTAssertEqual(cargoTargetItem.status, .ready)
        XCTAssertEqual(cargoTargetItem.sizeBytes, targetBytes)
        XCTAssertEqual(cargoSrcItem.status, .ready)
        XCTAssertEqual(cargoSrcItem.sizeBytes, cargoSrcBytes)
        XCTAssertEqual(npmNpxItem.status, .ready)
        XCTAssertEqual(npmNpxItem.sizeBytes, npmNpxBytes)

        let ids = [cargoTargetItem.id, cargoSrcItem.id, npmNpxItem.id]
        let expectedTotal = targetBytes + cargoSrcBytes + npmNpxBytes

        let preview = try env.cleaner.preview(snapshot: scanned, itemIDs: ids)
        XCTAssertEqual(preview.executableItems.count, 3)
        XCTAssertTrue(preview.blockedItems.isEmpty)
        XCTAssertEqual(preview.trashBytes, expectedTotal)

        let (result, _) = try env.cleaner.execute(snapshot: scanned, itemIDs: ids)
        XCTAssertEqual(result.succeededCount, 3)
        XCTAssertEqual(result.blockedCount, 0)
        XCTAssertEqual(result.failedCount, 0)
        XCTAssertEqual(result.totalFreedBytes, expectedTotal)
        XCTAssertEqual(env.trashSpy.trashedURLs.count, 3)
        XCTAssertFalse(FileManager.default.fileExists(atPath: targetDir.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: cargoSrcDir.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: npmNpxDir.path))

        let history = env.historyStore.load()
        XCTAssertEqual(history.count, 1)
        XCTAssertEqual(history[0].kind, .devCache)
        XCTAssertEqual(history[0].freedBytes, expectedTotal)
        XCTAssertEqual(history[0].trashedCount, 3)
    }

    func testPreviewAndExecuteBlockHardProtectedDescendantPlantedAfterScan() throws {
        let home = try makeTempRoot("hard-protected-after-scan")
        defer { try? FileManager.default.removeItem(at: home) }

        let pipDir = home.appendingPathComponent("Library/Caches/pip", isDirectory: true)
        try writeBytes(1024, to: pipDir.appendingPathComponent("http/wheel.whl"))

        let env = makeEnvironment(home: home)
        let scanned = env.scanner.scan()
        let pipItem = try XCTUnwrap(scanned.snapshot.items.first(where: { $0.id == "devcache:pip:cache" }))
        XCTAssertEqual(pipItem.status, .ready)

        // Plant hard-protected .ssh directory after scan
        try writeBytes(64, to: pipDir.appendingPathComponent(".ssh/id_rsa"))

        let preview = try env.cleaner.preview(snapshot: scanned, itemIDs: ["devcache:pip:cache"])
        XCTAssertTrue(preview.executableItems.isEmpty)
        XCTAssertEqual(preview.blockedItems.count, 1)
        XCTAssertEqual(preview.blockedItems.first?.statusReason, "envPathProtected")

        let (result, _) = try env.cleaner.execute(snapshot: scanned, itemIDs: ["devcache:pip:cache"])
        XCTAssertEqual(result.succeededCount, 0)
        XCTAssertEqual(result.blockedCount, 1)
        XCTAssertEqual(result.results.first?.statusReason, "envPathProtected")
        XCTAssertTrue(env.trashSpy.trashedURLs.isEmpty)
        XCTAssertTrue(FileManager.default.fileExists(atPath: pipDir.path))
    }

    func testScannerPreviewAndExecuteRespectExcludedItemStore() throws {
        let home = try makeTempRoot("excluded-devcache")
        defer { try? FileManager.default.removeItem(at: home) }

        let pipDir = home.appendingPathComponent("Library/Caches/pip", isDirectory: true)
        try writeBytes(1024, to: pipDir.appendingPathComponent("http/wheel.whl"))

        let exclusionStore = ExcludedItemStore(storageURL: home.appendingPathComponent("excluded-items.json"))
        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: home
        )
        let safetyGuard = SafetyGuard(platform: platform, homeDirectory: home)
        let trashSpy = SpyTrashPerformer(trashRoot: home.appendingPathComponent("MockTrash", isDirectory: true))
        let scanner = DevCacheScanner(
            platform: platform,
            safetyGuard: safetyGuard,
            repoRootStore: RepoRootStore(platform: platform, storageURL: home.appendingPathComponent("repo-roots.json"), safetyGuard: safetyGuard),
            projectProtectionStore: ProjectProtectionStore(storageURL: home.appendingPathComponent("protected.json")),
            excludedItemStore: exclusionStore,
            processLister: MutableProcessLister()
        )
        let cleaner = DevCacheCleaner(
            platform: platform,
            scanner: scanner,
            safetyGuard: safetyGuard,
            trashPerformer: trashSpy,
            processLister: MutableProcessLister(),
            projectProtectionStore: ProjectProtectionStore(storageURL: home.appendingPathComponent("protected.json")),
            excludedItemStore: exclusionStore,
            historyStore: CleanupHistoryStore(storageURL: home.appendingPathComponent("history.json"))
        )

        // 1. Scan before exclusion -> ready
        let scannedBefore = scanner.scan()
        let beforeItem = try XCTUnwrap(scannedBefore.snapshot.items.first(where: { $0.id == "devcache:pip:cache" }))
        XCTAssertEqual(beforeItem.status, .ready)

        // 2. Add to exclusions after scan -> preview & execute must both block
        try exclusionStore.add(ExcludedItemRecord(
            path: pipDir.path,
            displayName: "pip",
            clientID: "devcache",
            clientName: "DevCache",
            category: .cache,
            isDirectory: true
        ))

        let preview = try cleaner.preview(snapshot: scannedBefore, itemIDs: ["devcache:pip:cache"])
        XCTAssertTrue(preview.executableItems.isEmpty)
        XCTAssertEqual(preview.blockedItems.first?.statusReason, "excluded")

        let (result, refreshed) = try cleaner.execute(snapshot: scannedBefore, itemIDs: ["devcache:pip:cache"])
        XCTAssertEqual(result.succeededCount, 0)
        XCTAssertEqual(result.blockedCount, 1)
        XCTAssertEqual(result.results.first?.statusReason, "excluded")
        XCTAssertTrue(trashSpy.trashedURLs.isEmpty)
        XCTAssertTrue(FileManager.default.fileExists(atPath: pipDir.path))
        XCTAssertEqual(refreshed.snapshot.items.first(where: { $0.id == "devcache:pip:cache" })?.statusReason, "excluded")
    }
}
