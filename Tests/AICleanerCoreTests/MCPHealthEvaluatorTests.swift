import XCTest
@testable import AICleanerCore

private final class EvaluatorStubLauncher: ProcessLaunching, @unchecked Sendable {
    private let lock = NSLock()
    private(set) var spawned: [String] = []
    let outcomes: [String: ProcessRunResult]

    init(_ outcomes: [String: ProcessRunResult]) {
        self.outcomes = outcomes
    }

    func run(executable: URL, arguments: [String], environment: [String: String], timeout: TimeInterval, outputLimit: Int) -> ProcessRunResult? {
        let command = arguments.last ?? ""
        lock.lock()
        spawned.append(command)
        lock.unlock()
        return outcomes[command] ?? ProcessRunResult(exitCode: 1)
    }
}

final class MCPHealthEvaluatorTests: XCTestCase {
    private var sandbox: TestSandbox!
    private var platform: SandboxPlatformAdapter!

    override func setUpWithError() throws {
        sandbox = try TestSandbox()
        platform = SandboxPlatformAdapter(wrapping: HostPlatformAdapter.shared, platform: .macos, homeDirectory: sandbox.homeURL)
    }

    override func tearDown() {
        sandbox.cleanup()
        sandbox = nil
        platform = nil
    }

    private let found = ProcessRunResult(exitCode: 0, standardOutput: "/usr/local/bin/x")

    private func entry(
        _ name: String,
        command: String? = nil,
        args: [String] = [],
        url: String? = nil,
        transport: MCPTransport = .stdio,
        reason: String? = nil
    ) -> MCPServerEntry {
        MCPServerEntry(
            entryID: name, sourceID: "s", clientID: "c", name: name, transport: transport,
            command: command, args: args, url: url, scope: "user", configPath: "/tmp/x",
            status: .unknown, statusReason: reason
        )
    }

    func testAbsoluteCommandExistsAndMissing() throws {
        let bin = try sandbox.createFile(relativeToHome: "bin/tool", byteCount: 4)
        let symlinkBin = try sandbox.createSymlink(relativeToHome: "bin/tool-link", destination: bin)
        let danglingBin = try sandbox.createSymlink(
            relativeToHome: "bin/dangling-link",
            destination: sandbox.homeURL.appendingPathComponent("bin/no-such-target")
        )
        let launcher = EvaluatorStubLauncher([:])
        let out = MCPHealthEvaluator.evaluate(
            entries: [
                entry("a", command: bin.path),
                entry("b", command: sandbox.homeURL.appendingPathComponent("nope").path),
                entry("c", command: symlinkBin.path),
                entry("d", command: danglingBin.path),
            ],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(out[0].status, .ok)
        XCTAssertNil(out[0].statusReason)
        XCTAssertNil(out[0].statusReasonMessage)
        XCTAssertEqual(out[1].status, .broken)
        XCTAssertEqual(out[1].statusReason, "commandPathMissing")
        XCTAssertEqual(out[1].statusReasonMessage?.key, "inventory.reason.commandPathMissing")
        XCTAssertEqual(out[2].status, .ok, "指向常规文件的有效符号链接（如 Homebrew）应判 ok")
        XCTAssertNil(out[2].statusReason)
        XCTAssertEqual(out[3].status, .broken, "悬空符号链接应判 broken")
        XCTAssertEqual(out[3].statusReason, "commandPathMissing")
        XCTAssertTrue(launcher.spawned.isEmpty, "绝对路径不 spawn")
    }

    func testNpxCacheRejectsPathTraversalPackageNames() throws {
        _ = try sandbox.createDirectory(relativeToHome: ".npm/_npx/h1/node_modules")
        _ = try sandbox.createDirectory(relativeToHome: ".npm/escape-target")
        XCTAssertFalse(MCPHealthEvaluator.isSafeNpmPackageName("../../../escape-target"))
        XCTAssertFalse(MCPHealthEvaluator.isSafeNpmPackageName("/etc/passwd"))
        XCTAssertFalse(MCPHealthEvaluator.isSafeNpmPackageName("a/b"))
        XCTAssertTrue(MCPHealthEvaluator.isSafeNpmPackageName("@scope/pkg"))
        XCTAssertTrue(MCPHealthEvaluator.isSafeNpmPackageName("chrome-devtools-mcp"))

        let launcher = EvaluatorStubLauncher(["npx": found])
        let out = MCPHealthEvaluator.evaluate(
            entries: [entry("trav", command: "npx", args: ["-y", "../../escape-target"])],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(out[0].status, .warn)
        XCTAssertEqual(out[0].statusReason, "packageNotCached")
    }

    func testTildeExpandsAndRelativeIsUnknown() {
        let out = MCPHealthEvaluator.evaluate(
            entries: [
                entry("a", command: "~/definitely-missing-bin"),
                entry("b", command: "./rel/tool"),
                entry("c", command: "$HOME/bin/x"),
                entry("d", command: "~otheruser/bin/x"),
            ],
            platform: platform, launcher: EvaluatorStubLauncher([:])
        )
        XCTAssertEqual(out[0].status, .broken)
        XCTAssertEqual(out[0].statusReason, "commandPathMissing")
        XCTAssertEqual(out[1].status, .unknown)
        XCTAssertEqual(out[1].statusReason, "relativeCommand")
        XCTAssertEqual(out[2].status, .unknown)
        XCTAssertEqual(out[2].statusReason, "relativeCommand")
        XCTAssertEqual(out[3].status, .unknown)
        XCTAssertEqual(out[3].statusReason, "relativeCommand")
    }

    func testDisabledAndRemoteAreUnknownWithoutProbing() {
        let launcher = EvaluatorStubLauncher([:])
        let out = MCPHealthEvaluator.evaluate(
            entries: [entry("d", command: "npx", reason: "disabled"), entry("r", url: "https://h/mcp", transport: .http), entry("s", url: "https://h/sse", transport: .sse), entry("u", transport: .unknown)],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(out[0].status, .unknown)
        XCTAssertEqual(out[0].statusReason, "disabled")
        XCTAssertNil(out[0].statusReasonMessage, "disabled 由 Reader 标记，Evaluator 不改写")
        XCTAssertEqual(out[1].statusReason, "remoteTransport")
        XCTAssertEqual(out[2].statusReason, "remoteTransport")
        XCTAssertEqual(out[3].status, .unknown)
        XCTAssertNil(out[3].statusReason)
        XCTAssertTrue(launcher.spawned.isEmpty)
    }

    func testBareCommandNotFoundUnavailableTimeout() {
        let launcher = EvaluatorStubLauncher([
            "definitely-missing-cmd-zz": ProcessRunResult(exitCode: 1),
            "definitely-timeout-cmd-zz": ProcessRunResult(exitCode: -1, timedOut: true),
        ])
        let out = MCPHealthEvaluator.evaluate(
            entries: [entry("a", command: "definitely-missing-cmd-zz"), entry("b", command: "definitely-timeout-cmd-zz"), entry("c", command: "definitely-unlisted-cmd-zz")],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(out[0].status, .broken)
        XCTAssertEqual(out[0].statusReason, "commandNotFound")
        XCTAssertEqual(out[1].status, .unknown)
        XCTAssertEqual(out[1].statusReason, "probeUnavailable")
        XCTAssertEqual(out[2].status, .broken)
        XCTAssertEqual(out[2].statusReason, "commandNotFound")
    }

    func testOverBudgetCommandsBecomeProbeTimeout() {
        final class SlowLauncher: ProcessLaunching, @unchecked Sendable {
            func run(executable: URL, arguments: [String], environment: [String: String], timeout: TimeInterval, outputLimit: Int) -> ProcessRunResult? {
                Thread.sleep(forTimeInterval: 1.5)
                return ProcessRunResult(exitCode: 0, standardOutput: "/x")
            }
        }
        let entries = (1...9).map { entry("s\($0)", command: "slow-cmd-\($0)") }
        let out = MCPHealthEvaluator.evaluate(entries: entries, platform: platform, launcher: SlowLauncher(), budget: 0.5)
        XCTAssertTrue(out.allSatisfy { $0.status == .unknown && $0.statusReason == "probeTimeout" })
        Thread.sleep(forTimeInterval: 1.6)   // 等 worker 结束再清理沙箱
    }

    func testNpxCacheHitAndMiss() throws {
        _ = try sandbox.createDirectory(relativeToHome: ".npm/_npx/h1/node_modules/chrome-devtools-mcp")
        _ = try sandbox.createDirectory(relativeToHome: ".npm/_npx/h2/node_modules/@scope/pkg")
        let launcher = EvaluatorStubLauncher(["npx": found])
        let out = MCPHealthEvaluator.evaluate(
            entries: [
                entry("hit", command: "npx", args: ["chrome-devtools-mcp@latest"]),
                entry("scoped", command: "npx", args: ["-y", "@scope/pkg@1.0.0"]),
                entry("miss", command: "npx", args: ["never-installed-pkg"]),
            ],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(out[0].status, .ok)
        XCTAssertEqual(out[0].statusReason, "packageCached")
        XCTAssertEqual(out[1].status, .ok)
        XCTAssertEqual(out[1].statusReason, "packageCached")
        XCTAssertEqual(out[2].status, .warn)
        XCTAssertEqual(out[2].statusReason, "packageNotCached")
        XCTAssertEqual(launcher.spawned, ["npx"], "三个 server 共用一次 which")
    }

    func testUvxBunxWeakSignal() throws {
        let launcher = EvaluatorStubLauncher(["uvx": found, "bunx": found])
        let entries = [entry("u", command: "uvx", args: ["pkg"]), entry("bx", command: "bunx", args: ["pkg"])]
        let empty = MCPHealthEvaluator.evaluate(entries: entries, platform: platform, launcher: launcher)
        XCTAssertEqual(empty[0].status, .warn)
        XCTAssertEqual(empty[0].statusReason, "launcherCacheOnly")
        XCTAssertEqual(empty[0].statusReasonMessage, LocalizedMessage(key: "inventory.reason.launcherCacheOnly", params: ["launcher": .string("uvx")]))
        XCTAssertEqual(empty[1].statusReason, "launcherCacheOnly")
        XCTAssertEqual(empty[1].statusReasonMessage, LocalizedMessage(key: "inventory.reason.launcherCacheOnly", params: ["launcher": .string("bunx")]))
        _ = try sandbox.createFile(relativeToHome: ".cache/uv/archive-v0/abc", byteCount: 1)
        _ = try sandbox.createFile(relativeToHome: ".bun/install/cache/xyz.npm", byteCount: 1)
        let ready = MCPHealthEvaluator.evaluate(entries: entries, platform: platform, launcher: launcher)
        XCTAssertEqual(ready[0].status, .ok)
        XCTAssertEqual(ready[0].statusReason, "launcherCacheReady")
        XCTAssertEqual(ready[0].statusReasonMessage, LocalizedMessage(key: "inventory.reason.launcherCacheReady", params: ["launcher": .string("uvx")]))
        XCTAssertEqual(ready[1].statusReason, "launcherCacheReady")
        XCTAssertEqual(ready[1].statusReasonMessage, LocalizedMessage(key: "inventory.reason.launcherCacheReady", params: ["launcher": .string("bunx")]))
    }

    func testRuntimeAndNoPackageArgsAreOk() {
        let out = MCPHealthEvaluator.evaluate(
            entries: [entry("n", command: "node", args: ["/x.js"]), entry("np", command: "npx", args: ["-y"])],
            platform: platform, launcher: EvaluatorStubLauncher(["node": found, "npx": found])
        )
        XCTAssertEqual(out[0].status, .ok)
        XCTAssertNil(out[0].statusReason)
        XCTAssertEqual(out[1].status, .ok)
        XCTAssertNil(out[1].statusReason)
    }

    func testFoundOutsidePathFlagAndReason() throws {
        // 在沙箱 home 的候选目录里造 npx 与 outside-tool，保证不依赖宿主机是否安装了这些命令。
        _ = try sandbox.createFile(relativeToHome: ".local/bin/npx", byteCount: 1)
        _ = try sandbox.createFile(relativeToHome: ".local/bin/outside-tool", byteCount: 1)
        _ = try sandbox.createDirectory(relativeToHome: ".npm/_npx/h9/node_modules/some-pkg")
        let launcher = EvaluatorStubLauncher(["outside-tool": ProcessRunResult(exitCode: 1), "npx": ProcessRunResult(exitCode: 1)])
        let out = MCPHealthEvaluator.evaluate(
            entries: [entry("o", command: "outside-tool", args: ["/x.js"]), entry("n", command: "npx", args: ["some-pkg"])],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(out[0].status, .ok)
        XCTAssertEqual(out[0].statusReason, "commandFoundOutsidePath")
        XCTAssertTrue(out[0].commandOutsidePath)
        XCTAssertEqual(out[1].status, .ok)
        XCTAssertEqual(out[1].statusReason, "packageCached", "缓存结论优先于 outsidePath")
        XCTAssertTrue(out[1].commandOutsidePath)
    }

    func testPackageNameExtraction() {
        XCTAssertEqual(MCPHealthEvaluator.packageName(fromArgs: ["-y", "chrome-devtools-mcp@latest"]), "chrome-devtools-mcp")
        XCTAssertEqual(MCPHealthEvaluator.packageName(fromArgs: ["-p", "ignored", "@scope/pkg@1.2.3"]), "@scope/pkg")
        XCTAssertEqual(MCPHealthEvaluator.packageName(fromArgs: ["--package", "x", "target@2.0.0"]), "target")
        XCTAssertEqual(MCPHealthEvaluator.packageName(fromArgs: ["-y"]), nil)
        XCTAssertEqual(MCPHealthEvaluator.packageName(fromArgs: ["--quiet", "pkg"]), "pkg")
        XCTAssertEqual(MCPHealthEvaluator.packageName(fromArgs: ["@scope/pkg"]), "@scope/pkg")
        XCTAssertEqual(MCPHealthEvaluator.packageName(fromArgs: []), nil)
    }

    func testLauncherKind() {
        XCTAssertEqual(MCPHealthEvaluator.launcherKind(for: "npx"), .npx)
        XCTAssertEqual(MCPHealthEvaluator.launcherKind(for: "uvx"), .uvx)
        XCTAssertEqual(MCPHealthEvaluator.launcherKind(for: "bunx"), .bunx)
        XCTAssertEqual(MCPHealthEvaluator.launcherKind(for: "python3"), .runtime)
        XCTAssertEqual(MCPHealthEvaluator.launcherKind(for: "node"), .runtime)
        XCTAssertEqual(MCPHealthEvaluator.launcherKind(for: "some-binary"), .other)
        XCTAssertEqual(MCPHealthEvaluator.launcherKind(for: nil), .other)
    }

    func testWindowsAbsolutePaths() {
        XCTAssertTrue(MCPHealthEvaluator.isWindowsAbsolute("C:\\Users\\x\\tool.exe"))
        XCTAssertTrue(MCPHealthEvaluator.isWindowsAbsolute("D:/bin/tool"))
        XCTAssertFalse(MCPHealthEvaluator.isWindowsAbsolute("npx"))
        XCTAssertFalse(MCPHealthEvaluator.isWindowsAbsolute("./rel"))
        XCTAssertFalse(MCPHealthEvaluator.isWindowsAbsolute("C:tool"))
    }
}
