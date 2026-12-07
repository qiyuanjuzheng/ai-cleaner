import XCTest
@testable import AICleanerCore

private struct ScannerStubProcessLister: RunningProcessListing {
    let executables: [String]

    func runningExecutables() -> [String] {
        executables
    }
}

private struct ScannerStubLauncher: ProcessLaunching {
    func run(
        executable: URL,
        arguments: [String],
        environment: [String: String],
        timeout: TimeInterval,
        outputLimit: Int
    ) -> ProcessRunResult? {
        nil
    }
}

final class DevCacheScannerTests: XCTestCase {
    private func makeTempRoot(_ name: String) throws -> URL {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("devcache-scanner-\(name)-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }

    private func writeBytes(_ count: Int, to url: URL) throws {
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try Data(repeating: 0x41, count: count).write(to: url)
    }

    private func makeFakeExecutable(named name: String, in directory: URL) throws -> URL {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let executable = directory.appendingPathComponent(name, isDirectory: false)
        try Data("#!/bin/sh\nexit 0\n".utf8).write(to: executable)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: executable.path)
        return executable
    }

    private func makeScanner(
        home: URL,
        environment: [String: String] = [:],
        runningExecutables: [String] = [],
        executableSearchDirectories: [URL] = [],
        repoRootStore: RepoRootStore? = nil,
        projectProtectionStore: ProjectProtectionStore? = nil
    ) -> DevCacheScanner {
        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: home,
            environmentOverrides: environment
        )
        let safetyGuard = SafetyGuard(platform: platform, homeDirectory: home)
        let resolvedRepoRootStore = repoRootStore ?? RepoRootStore(
            storageURL: home.appendingPathComponent(".aicleaner/repo-roots.json"),
            safetyGuard: safetyGuard
        )
        let resolvedProtectionStore = projectProtectionStore ?? ProjectProtectionStore(
            storageURL: home.appendingPathComponent(".aicleaner/protected-projects.json")
        )
        return DevCacheScanner(
            platform: platform,
            safetyGuard: safetyGuard,
            sizer: DirectorySizer(platform: platform),
            repoRootStore: resolvedRepoRootStore,
            projectProtectionStore: resolvedProtectionStore,
            processLister: ScannerStubProcessLister(executables: runningExecutables),
            launcher: ScannerStubLauncher(),
            executableSearchDirectories: executableSearchDirectories
        )
    }

    func testEnvPathPointingToHomeOrEtcIsMarkedProtected() throws {
        let home = try makeTempRoot("env-protected")
        defer { try? FileManager.default.removeItem(at: home) }

        let scanner = makeScanner(
            home: home,
            environment: [
                "UV_CACHE_DIR": home.path,
                "PIP_CACHE_DIR": "/etc",
                "YARN_CACHE_FOLDER": "../unsafe-relative",
            ]
        )

        let scanned = scanner.scan()
        let byID = Dictionary(uniqueKeysWithValues: scanned.snapshot.items.map { ($0.id, $0) })

        let uv = try XCTUnwrap(byID["devcache:uv:cache"])
        XCTAssertEqual(uv.status, .protected)
        XCTAssertEqual(uv.statusReason, "envPathProtected")
        XCTAssertEqual(uv.sizeBytes, 0)

        let pip = try XCTUnwrap(byID["devcache:pip:cache"])
        XCTAssertEqual(pip.status, .protected)
        XCTAssertEqual(pip.statusReason, "envPathProtected")
        XCTAssertEqual(pip.sizeBytes, 0)

        let yarn = try XCTUnwrap(byID["devcache:yarn:cache"])
        XCTAssertEqual(yarn.status, .protected)
        XCTAssertEqual(yarn.statusReason, "envPathProtected")
        XCTAssertEqual(yarn.sizeBytes, 0)
    }

    func testCliPruneToolWithoutExecutableIsMarkedCliUnavailable() throws {
        let home = try makeTempRoot("cli-unavailable")
        defer { try? FileManager.default.removeItem(at: home) }

        let uvCache = home.appendingPathComponent("Library/Caches/uv/wheel.bin")
        try writeBytes(2048, to: uvCache)

        let scanner = makeScanner(
            home: home,
            executableSearchDirectories: []
        )

        let scanned = scanner.scan()
        let uv = try XCTUnwrap(scanned.snapshot.items.first(where: { $0.id == "devcache:uv:cache" }))

        XCTAssertEqual(uv.status, .cliUnavailable)
        XCTAssertEqual(uv.statusReason, "cliNotFound")
        XCTAssertGreaterThan(uv.sizeBytes, 0)
        XCTAssertTrue(uv.sizeIsEstimate)
        XCTAssertNil(scanned.entriesByID[uv.id]?.resolvedExecutable)
    }

    func testRunningProcessMarksItemRunningBlocked() throws {
        let home = try makeTempRoot("running-blocked")
        defer { try? FileManager.default.removeItem(at: home) }

        let binDir = home.appendingPathComponent("trusted-bin", isDirectory: true)
        _ = try makeFakeExecutable(named: "uv", in: binDir)

        try writeBytes(1024, to: home.appendingPathComponent("Library/Caches/uv/archive.tar"))
        try writeBytes(4096, to: home.appendingPathComponent(".cargo/registry/cache/crate.crate"))

        let scanner = makeScanner(
            home: home,
            runningExecutables: ["uv", "cargo"],
            executableSearchDirectories: [binDir]
        )

        let scanned = scanner.scan()
        let byID = Dictionary(uniqueKeysWithValues: scanned.snapshot.items.map { ($0.id, $0) })

        let uv = try XCTUnwrap(byID["devcache:uv:cache"])
        XCTAssertEqual(uv.status, .runningBlocked)
        XCTAssertEqual(uv.statusReason, "processRunning")

        let cargoCache = try XCTUnwrap(byID["devcache:cargo:registry-cache"])
        XCTAssertEqual(cargoCache.status, .runningBlocked)
        XCTAssertEqual(cargoCache.statusReason, "processRunning")
    }

    func testProtectedCargoProjectMarksTargetProtected() throws {
        let home = try makeTempRoot("protected-cargo")
        defer { try? FileManager.default.removeItem(at: home) }

        let workspaceRoot = home.appendingPathComponent("workspace", isDirectory: true)
        let protectedProject = workspaceRoot.appendingPathComponent("secret-rust-app", isDirectory: true)
        let targetDir = protectedProject.appendingPathComponent("target", isDirectory: true)
        try FileManager.default.createDirectory(at: protectedProject, withIntermediateDirectories: true)
        try "[package]\nname = \"secret\"\n".write(
            to: protectedProject.appendingPathComponent("Cargo.toml"),
            atomically: true,
            encoding: .utf8
        )
        try writeBytes(8192, to: targetDir.appendingPathComponent("debug/app.bin"))

        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: home
        )
        let safetyGuard = SafetyGuard(platform: platform, homeDirectory: home)
        let repoRootStore = RepoRootStore(
            storageURL: home.appendingPathComponent(".aicleaner/repo-roots.json"),
            safetyGuard: safetyGuard
        )
        _ = try repoRootStore.add(url: workspaceRoot)

        let protectionStore = ProjectProtectionStore(
            storageURL: home.appendingPathComponent(".aicleaner/protected-projects.json")
        )
        try protectionStore.save([PlatformPath.normalize(protectedProject)])

        let scanner = makeScanner(
            home: home,
            repoRootStore: repoRootStore,
            projectProtectionStore: protectionStore
        )

        let scanned = scanner.scan()
        let cargoTarget = try XCTUnwrap(scanned.snapshot.items.first(where: { $0.toolID == .cargoTarget }))
        XCTAssertEqual(cargoTarget.scope, .projectBuild)
        XCTAssertEqual(cargoTarget.projectName, "secret-rust-app")
        XCTAssertEqual(cargoTarget.status, .protected)
        XCTAssertEqual(cargoTarget.statusReason, "projectProtected")
        XCTAssertEqual(scanned.snapshot.configuredRepoRootCount, 1)
        XCTAssertEqual(scanned.snapshot.readyTrashBytes, 0)
        XCTAssertNil(scanned.entriesByID[cargoTarget.id]?.fileSnapshot)
    }

    func testCorruptProjectProtectionStoreFailsClosedForCargoTargets() throws {
        let home = try makeTempRoot("corrupt-protection")
        defer { try? FileManager.default.removeItem(at: home) }

        let workspaceRoot = home.appendingPathComponent("workspace", isDirectory: true)
        let project = workspaceRoot.appendingPathComponent("demo-rust", isDirectory: true)
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: true)
        try "[package]\nname = \"demo\"\n".write(
            to: project.appendingPathComponent("Cargo.toml"),
            atomically: true,
            encoding: .utf8
        )
        try writeBytes(1024, to: project.appendingPathComponent("target/release/demo"))

        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: home
        )
        let safetyGuard = SafetyGuard(platform: platform, homeDirectory: home)
        let repoRootStore = RepoRootStore(
            storageURL: home.appendingPathComponent(".aicleaner/repo-roots.json"),
            safetyGuard: safetyGuard
        )
        _ = try repoRootStore.add(url: workspaceRoot)

        let protectionURL = home.appendingPathComponent(".aicleaner/protected-projects.json")
        try FileManager.default.createDirectory(at: protectionURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("{ invalid json".utf8).write(to: protectionURL)
        let protectionStore = ProjectProtectionStore(storageURL: protectionURL)

        let scanner = makeScanner(
            home: home,
            repoRootStore: repoRootStore,
            projectProtectionStore: protectionStore
        )

        let scanned = scanner.scan()
        let cargoTarget = try XCTUnwrap(scanned.snapshot.items.first(where: { $0.toolID == .cargoTarget }))
        XCTAssertEqual(cargoTarget.status, .protected)
        XCTAssertEqual(cargoTarget.statusReason, "projectProtected")
    }

    func testMissingNonInstalledToolIsOmittedAndEmptyInstalledToolIsMarkedEmpty() throws {
        let home = try makeTempRoot("inclusion-and-totals")
        defer { try? FileManager.default.removeItem(at: home) }

        let binDir = home.appendingPathComponent("trusted-bin", isDirectory: true)
        let uvBin = try makeFakeExecutable(named: "uv", in: binDir)
        let pnpmBin = try makeFakeExecutable(named: "pnpm", in: binDir)

        // 1. uv: installed CLI, missing cache dir -> included as .empty (0 bytes)
        // 2. pnpm: installed CLI, non-empty cache dir -> .ready (.cliPrune, 3000 bytes)
        try writeBytes(3000, to: home.appendingPathComponent("Library/pnpm/store/pkg.tgz"))
        // 3. pip: existing empty cache dir -> included as .empty (0 bytes)
        try FileManager.default.createDirectory(
            at: home.appendingPathComponent("Library/Caches/pip"),
            withIntermediateDirectories: true
        )
        // 4. npm _cacache: non-empty trashDirectory -> .ready (1500 bytes)
        try writeBytes(1500, to: home.appendingPathComponent(".npm/_cacache/content.bin"))
        // 5. homebrew / yarn / bun / cargo: missing cache dir and no CLI -> omitted

        let scanner = makeScanner(
            home: home,
            executableSearchDirectories: [binDir]
        )

        let scanned = scanner.scan()
        let byID = Dictionary(uniqueKeysWithValues: scanned.snapshot.items.map { ($0.id, $0) })

        // Omitted missing non-installed tools
        XCTAssertNil(byID["devcache:homebrew:cache"])
        XCTAssertNil(byID["devcache:yarn:cache"])
        XCTAssertNil(byID["devcache:bun:cache"])
        XCTAssertNil(byID["devcache:cargo:registry-cache"])

        // Installed CLI with no cache dir -> .empty
        let uv = try XCTUnwrap(byID["devcache:uv:cache"])
        XCTAssertEqual(uv.status, .empty)
        XCTAssertEqual(uv.sizeBytes, 0)
        XCTAssertTrue(uv.sizeIsEstimate)
        XCTAssertEqual(scanned.entriesByID[uv.id]?.resolvedExecutable?.path, uvBin.path)

        // Existing empty trashDirectory -> .empty
        let pip = try XCTUnwrap(byID["devcache:pip:cache"])
        XCTAssertEqual(pip.status, .empty)
        XCTAssertEqual(pip.sizeBytes, 0)
        XCTAssertFalse(pip.sizeIsEstimate)

        // Ready cliPrune
        let pnpm = try XCTUnwrap(byID["devcache:pnpm:store"])
        XCTAssertEqual(pnpm.status, .ready)
        XCTAssertEqual(pnpm.sizeBytes, 3000)
        XCTAssertTrue(pnpm.sizeIsEstimate)
        XCTAssertEqual(pnpm.commandPreview, "pnpm store prune")
        XCTAssertEqual(scanned.entriesByID[pnpm.id]?.resolvedExecutable?.path, pnpmBin.path)

        // Ready trashDirectory
        let npm = try XCTUnwrap(byID["devcache:npm:_cacache"])
        XCTAssertEqual(npm.status, .ready)
        XCTAssertEqual(npm.sizeBytes, 1500)
        XCTAssertFalse(npm.sizeIsEstimate)
        XCTAssertNotNil(scanned.entriesByID[npm.id]?.fileSnapshot)

        // Accurate totals
        XCTAssertEqual(scanned.snapshot.totalBytes, 4500)
        XCTAssertEqual(scanned.snapshot.readyTrashBytes, 1500)
        XCTAssertEqual(scanned.snapshot.readyPruneTotalBytes, 3000)
        XCTAssertEqual(scanned.snapshot.configuredRepoRootCount, 0)
    }
}
