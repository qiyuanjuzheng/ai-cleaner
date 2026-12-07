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
        platformKind: PlatformKind = .macos,
        environment: [String: String] = [:],
        runningExecutables: [String] = [],
        executableSearchDirectories: [URL] = [],
        repoRootStore: RepoRootStore? = nil,
        projectProtectionStore: ProjectProtectionStore? = nil
    ) -> DevCacheScanner {
        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: platformKind,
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

    func testCustomPipCacheRequiresRecognizedLayout() throws {
        let home = try makeTempRoot("custom-pip-layout")
        defer { try? FileManager.default.removeItem(at: home) }
        let cache = home.appendingPathComponent("custom-cache", isDirectory: true)
        try writeBytes(32, to: cache.appendingPathComponent("http-v2/response.body"))
        let scanner = makeScanner(home: home, environment: ["PIP_CACHE_DIR": cache.path])
        let id = "devcache:pip:cache"
        XCTAssertEqual(scanner.scan().entriesByID[id]?.item.status, .ready)

        try writeBytes(64, to: cache.appendingPathComponent("notes.txt"))
        let mixed = try XCTUnwrap(scanner.scan().entriesByID[id])
        XCTAssertEqual(mixed.item.status, .protected)
        XCTAssertNil(mixed.fileSnapshot)
    }

    func testCustomCachePathsWithKnownToolLayoutsRemainSelectable() throws {
        let home = try makeTempRoot("known-custom-layouts")
        defer { try? FileManager.default.removeItem(at: home) }
        try writeBytes(32, to: home.appendingPathComponent("npm/_cacache/content-v2/sha512/archive"))
        try writeBytes(32, to: home.appendingPathComponent("yarn/v6/npm-example-1.0.0-integrity/node_modules/example/index.js"))
        try FileManager.default.createDirectory(
            at: home.appendingPathComponent("yarn/v6/.tmp"), withIntermediateDirectories: true
        )
        try writeBytes(32, to: home.appendingPathComponent("bun/example@1.0.0/package.json"))
        try writeBytes(32, to: home.appendingPathComponent("cargo/registry/cache/registry/example-1.0.0.crate"))
        try Data("Signature: 8a477f597d28d172789f06886806bc55\n".utf8)
            .write(to: home.appendingPathComponent("cargo/registry/CACHEDIR.TAG"))

        let scanner = makeScanner(home: home, environment: [
            "NPM_CONFIG_CACHE": home.appendingPathComponent("npm").path,
            "YARN_CACHE_FOLDER": home.appendingPathComponent("yarn").path,
            "BUN_INSTALL_CACHE_DIR": home.appendingPathComponent("bun").path,
            "CARGO_HOME": home.appendingPathComponent("cargo").path
        ])
        let scanned = scanner.scan()
        for id in ["devcache:npm:_cacache", "devcache:yarn:cache", "devcache:bun:cache", "devcache:cargo:registry-cache"] {
            XCTAssertEqual(scanned.entriesByID[id]?.item.status, .ready, id)
            XCTAssertNotNil(scanned.entriesByID[id]?.fileSnapshot, id)
        }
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

    func testRealWorldDevCacheDescendantsScanAsReadyWithFullSize() throws {
        let home = try makeTempRoot("real-world-descendants")
        defer { try? FileManager.default.removeItem(at: home) }

        // 1. Cargo target/ with autogenerated/commands, .cargo-lock (0 bytes), passwords.rs, cert.pem, .env, cache.db
        let workspaceRoot = home.appendingPathComponent("workspace", isDirectory: true)
        let rustProject = workspaceRoot.appendingPathComponent("desktop-app", isDirectory: true)
        let targetDir = rustProject.appendingPathComponent("target", isDirectory: true)
        try FileManager.default.createDirectory(at: rustProject, withIntermediateDirectories: true)
        try "[package]\nname = \"desktop-app\"\n".write(
            to: rustProject.appendingPathComponent("Cargo.toml"),
            atomically: true,
            encoding: .utf8
        )
        try writeBytes(2048, to: targetDir.appendingPathComponent("debug/desktop-app.bin"))
        try writeBytes(512, to: targetDir.appendingPathComponent("debug/build/app/out/autogenerated/commands/foo.rs"))
        try writeBytes(0, to: targetDir.appendingPathComponent(".cargo-lock"))
        try writeBytes(256, to: targetDir.appendingPathComponent("debug/deps/passwords.rs"))
        try writeBytes(128, to: targetDir.appendingPathComponent("debug/build/tls/cert.pem"))
        try writeBytes(64, to: targetDir.appendingPathComponent("debug/cache.db"))
        try writeBytes(32, to: targetDir.appendingPathComponent("debug/.env"))
        let expectedTargetBytes: Int64 = 2048 + 512 + 0 + 256 + 128 + 64 + 32

        // 2. ~/.cargo/registry/src with hooks, config.toml, settings.json, passwords.rs
        let cargoSrc = home.appendingPathComponent(".cargo/registry/src", isDirectory: true)
        try writeBytes(400, to: cargoSrc.appendingPathComponent("index.crates.io/openssl/hooks/pre.rs"))
        try writeBytes(150, to: cargoSrc.appendingPathComponent("index.crates.io/serde/config.toml"))
        try writeBytes(100, to: cargoSrc.appendingPathComponent("index.crates.io/dotenv/settings.json"))
        try writeBytes(300, to: cargoSrc.appendingPathComponent("index.crates.io/auth/passwords.rs"))
        let expectedCargoSrcBytes: Int64 = 400 + 150 + 100 + 300

        // 3. ~/.npm/_npx with .git/config, plugins, *.key
        let npmNpx = home.appendingPathComponent(".npm/_npx", isDirectory: true)
        try writeBytes(200, to: npmNpx.appendingPathComponent("abc123/node_modules/pkg/.git/config"))
        try writeBytes(350, to: npmNpx.appendingPathComponent("abc123/node_modules/pkg/plugins/index.js"))
        try writeBytes(180, to: npmNpx.appendingPathComponent("abc123/node_modules/pkg/certs/dev.key"))
        let expectedNpmNpxBytes: Int64 = 200 + 350 + 180

        // 4. ~/.bun/install/cache with extensions, projects
        let bunCache = home.appendingPathComponent(".bun/install/cache", isDirectory: true)
        try writeBytes(220, to: bunCache.appendingPathComponent("pkg@1.0.0/extensions/ext.js"))
        try writeBytes(90, to: bunCache.appendingPathComponent("pkg@1.0.0/projects/demo.json"))
        let expectedBunBytes: Int64 = 220 + 90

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

        let scanner = makeScanner(
            home: home,
            repoRootStore: repoRootStore
        )

        let scanned = scanner.scan()
        let byID = Dictionary(uniqueKeysWithValues: scanned.snapshot.items.map { ($0.id, $0) })

        let cargoTarget = try XCTUnwrap(scanned.snapshot.items.first(where: { $0.toolID == .cargoTarget }))
        XCTAssertEqual(cargoTarget.status, .ready)
        XCTAssertNil(cargoTarget.statusReason)
        XCTAssertEqual(cargoTarget.sizeBytes, expectedTargetBytes)
        XCTAssertNotNil(scanned.entriesByID[cargoTarget.id]?.fileSnapshot)

        let cargoSrcItem = try XCTUnwrap(byID["devcache:cargo:registry-src"])
        XCTAssertEqual(cargoSrcItem.status, .ready)
        XCTAssertNil(cargoSrcItem.statusReason)
        XCTAssertEqual(cargoSrcItem.sizeBytes, expectedCargoSrcBytes)
        XCTAssertNotNil(scanned.entriesByID[cargoSrcItem.id]?.fileSnapshot)

        let npmNpxItem = try XCTUnwrap(byID["devcache:npm:_npx"])
        XCTAssertEqual(npmNpxItem.status, .ready)
        XCTAssertNil(npmNpxItem.statusReason)
        XCTAssertEqual(npmNpxItem.sizeBytes, expectedNpmNpxBytes)
        XCTAssertNotNil(scanned.entriesByID[npmNpxItem.id]?.fileSnapshot)

        let bunItem = try XCTUnwrap(byID["devcache:bun:cache"])
        XCTAssertEqual(bunItem.status, .ready)
        XCTAssertNil(bunItem.statusReason)
        XCTAssertEqual(bunItem.sizeBytes, expectedBunBytes)
        XCTAssertNotNil(scanned.entriesByID[bunItem.id]?.fileSnapshot)

        let expectedTotal = expectedTargetBytes + expectedCargoSrcBytes + expectedNpmNpxBytes + expectedBunBytes
        XCTAssertEqual(scanned.snapshot.readyTrashBytes, expectedTotal)
        XCTAssertEqual(scanned.snapshot.totalBytes, expectedTotal)

        // Non-macOS (Linux) pip & yarn caches are outside ~/Library/Caches/, so .devCache must also exempt them.
        try writeBytes(140, to: home.appendingPathComponent(".cache/pip/wheels/pkg/plugins/hook.py"))
        try writeBytes(160, to: home.appendingPathComponent(".cache/pip/wheels/pkg/config.toml"))
        try writeBytes(180, to: home.appendingPathComponent(".cache/yarn/v6/pkg/.git/config"))
        try writeBytes(120, to: home.appendingPathComponent(".cache/yarn/v6/pkg/settings.json"))
        let linuxScanner = makeScanner(home: home, platformKind: .linux)
        let linuxScanned = linuxScanner.scan()
        let linuxByID = Dictionary(uniqueKeysWithValues: linuxScanned.snapshot.items.map { ($0.id, $0) })
        let linuxPip = try XCTUnwrap(linuxByID["devcache:pip:cache"])
        XCTAssertEqual(linuxPip.status, .ready)
        XCTAssertEqual(linuxPip.sizeBytes, 300)
        let linuxYarn = try XCTUnwrap(linuxByID["devcache:yarn:cache"])
        XCTAssertEqual(linuxYarn.status, .ready)
        XCTAssertEqual(linuxYarn.sizeBytes, 300)
    }

    func testDevCacheStillBlocksHardProtectedDescendantsAndDoesNotTraverseSymlinks() throws {
        let home = try makeTempRoot("hard-invariants")
        defer { try? FileManager.default.removeItem(at: home) }

        // 1. .ssh directory inside cache must still trigger protected status.
        try writeBytes(512, to: home.appendingPathComponent(".cargo/registry/cache/.ssh/id_rsa"))
        // 2. .sock file inside cache must still trigger protected status.
        try writeBytes(16, to: home.appendingPathComponent("Library/Caches/pip/daemon.sock"))
        // 3. Symlink inside cache must never be traversed for sizing.
        let outsideDir = home.appendingPathComponent("outside", isDirectory: true)
        try writeBytes(10_000, to: outsideDir.appendingPathComponent("huge.bin"))
        let cacacheDir = home.appendingPathComponent(".npm/_cacache", isDirectory: true)
        try writeBytes(128, to: cacacheDir.appendingPathComponent("index.dat"))
        try FileManager.default.createSymbolicLink(
            at: cacacheDir.appendingPathComponent("link-out"),
            withDestinationURL: outsideDir
        )

        let scanner = makeScanner(home: home)
        let scanned = scanner.scan()
        let byID = Dictionary(uniqueKeysWithValues: scanned.snapshot.items.map { ($0.id, $0) })

        let cargoCache = try XCTUnwrap(byID["devcache:cargo:registry-cache"])
        XCTAssertEqual(cargoCache.status, .protected)
        XCTAssertEqual(cargoCache.statusReason, "envPathProtected")
        XCTAssertNil(scanned.entriesByID[cargoCache.id]?.fileSnapshot)

        let pipCache = try XCTUnwrap(byID["devcache:pip:cache"])
        XCTAssertEqual(pipCache.status, .protected)
        XCTAssertEqual(pipCache.statusReason, "envPathProtected")
        XCTAssertNil(scanned.entriesByID[pipCache.id]?.fileSnapshot)

        let npmCache = try XCTUnwrap(byID["devcache:npm:_cacache"])
        XCTAssertEqual(npmCache.status, .ready)
        XCTAssertLessThan(npmCache.sizeBytes, 1000)
    }

    func testWindowsResolveTrustedExecutableAcceptsExeAndRejectsCmdOrExtensionless() throws {
        let home = try makeTempRoot("windows-exe-only")
        defer { try? FileManager.default.removeItem(at: home) }

        let binDir = home.appendingPathComponent("win-bin", isDirectory: true)
        _ = try makeFakeExecutable(named: "pnpm.cmd", in: binDir)
        _ = try makeFakeExecutable(named: "uv", in: binDir)

        let localAppData = home.appendingPathComponent("AppData/Local", isDirectory: true)
        try writeBytes(1024, to: localAppData.appendingPathComponent("pnpm/store/pkg.bin"))
        try writeBytes(2048, to: localAppData.appendingPathComponent("uv/cache/wheel.bin"))

        let winPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .windows,
            homeDirectory: home,
            environmentOverrides: ["LOCALAPPDATA": localAppData.path]
        )

        XCTAssertNil(
            DevCacheScanner.resolveTrustedExecutable(
                named: "pnpm",
                platform: winPlatform,
                searchDirectories: [binDir]
            )
        )
        XCTAssertNil(
            DevCacheScanner.resolveTrustedExecutable(
                named: "uv",
                platform: winPlatform,
                searchDirectories: [binDir]
            )
        )

        let uvExe = try makeFakeExecutable(named: "uv.exe", in: binDir)
        XCTAssertEqual(
            DevCacheScanner.resolveTrustedExecutable(
                named: "uv",
                platform: winPlatform,
                searchDirectories: [binDir]
            )?.path,
            uvExe.path
        )

        let scanner = makeScanner(
            home: home,
            platformKind: .windows,
            environment: ["LOCALAPPDATA": localAppData.path],
            executableSearchDirectories: [binDir]
        )
        let scanned = scanner.scan()
        let byID = Dictionary(uniqueKeysWithValues: scanned.snapshot.items.map { ($0.id, $0) })

        let pnpm = try XCTUnwrap(byID["devcache:pnpm:store"])
        XCTAssertEqual(pnpm.status, .cliUnavailable)
        XCTAssertEqual(pnpm.statusReason, "cliNotFound")
        XCTAssertNil(scanned.entriesByID[pnpm.id]?.resolvedExecutable)

        let uv = try XCTUnwrap(byID["devcache:uv:cache"])
        XCTAssertEqual(uv.status, .ready)
        XCTAssertNil(uv.statusReason)
        XCTAssertEqual(scanned.entriesByID[uv.id]?.resolvedExecutable?.path, uvExe.path)
    }
}
