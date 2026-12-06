import XCTest
@testable import AICleanerCore

private final class RecordingLauncher: ProcessLaunching, @unchecked Sendable {
    struct Call: Equatable {
        let executable: String
        let arguments: [String]
        let environment: [String: String]
    }

    private let lock = NSLock()
    private(set) var calls: [Call] = []
    var results: [String: ProcessRunResult] = [:]      // key = arguments.last
    var nilCommands: Set<String> = []                   // 模拟 process.run() 抛错 → 返回 nil
    var delay: TimeInterval = 0                         // 模拟慢命令

    func run(executable: URL, arguments: [String], environment: [String: String], timeout: TimeInterval, outputLimit: Int) -> ProcessRunResult? {
        lock.lock()
        calls.append(Call(executable: executable.path, arguments: arguments, environment: environment))
        lock.unlock()
        let command = arguments.last ?? ""
        if delay > 0 { Thread.sleep(forTimeInterval: delay) }
        if nilCommands.contains(command) { return nil }
        return results[command] ?? ProcessRunResult(exitCode: 1)
    }
}

final class CommandProbeTests: XCTestCase {
    private var sandbox: TestSandbox!
    private var platform: SandboxPlatformAdapter!

    override func setUpWithError() throws {
        sandbox = try TestSandbox()
        platform = SandboxPlatformAdapter(wrapping: HostPlatformAdapter.shared, platform: .macos, homeDirectory: sandbox.homeURL)
    }

    override func tearDown() {
        // testProbeAllDropsCommandsExceedingBudget 的 worker 可能仍在 Thread.sleep，等它们结束再清理沙箱。
        Thread.sleep(forTimeInterval: 1.6)
        sandbox.cleanup()
        sandbox = nil
        platform = nil
    }

    func testUsesEnvWhichWithFixedArgvAndNoShell() {
        let posixPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: sandbox.homeURL,
            environmentOverrides: ["PATH": "/custom/bin:/usr/bin"]
        )
        let launcher = RecordingLauncher()
        launcher.results["npx"] = ProcessRunResult(exitCode: 0, standardOutput: "/custom/bin/npx\n")
        XCTAssertEqual(CommandProbe.probe(command: "npx", platform: posixPlatform, launcher: launcher), .found)
        XCTAssertEqual(
            launcher.calls,
            [RecordingLauncher.Call(executable: "/usr/bin/env", arguments: ["which", "npx"], environment: ["PATH": "/custom/bin:/usr/bin", "LANG": "en_US.UTF-8"])]
        )
    }

    func testEmptyPOSIXPathFallsBackToStandardSystemPath() {
        let emptyPathPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .linux,
            homeDirectory: sandbox.homeURL,
            environmentOverrides: ["PATH": ""]
        )
        let launcher = RecordingLauncher()
        launcher.results["npx"] = ProcessRunResult(exitCode: 0, standardOutput: "/usr/bin/npx\n")
        XCTAssertEqual(CommandProbe.probe(command: "npx", platform: emptyPathPlatform, launcher: launcher), .found)
        XCTAssertEqual(
            launcher.calls[0].environment,
            ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8"]
        )
    }

    func testNeverSpawnsAnythingOtherThanEnvWhich() {
        let launcher = RecordingLauncher()
        // 注意：命令名不能含 `/`（含斜杠的输入按契约直接 `.notFound`、不 spawn），
        // 所以这里用不带斜杠的 shell 元字符串来验证「argv 原样透传、绝不经 shell」。
        launcher.results["evil;rm -rf ~"] = ProcessRunResult(exitCode: 0, standardOutput: "/x")
        _ = CommandProbe.probe(command: "evil;rm -rf ~", platform: platform, launcher: launcher)
        XCTAssertEqual(launcher.calls.count, 1)
        XCTAssertEqual(launcher.calls[0].executable, "/usr/bin/env")
        XCTAssertEqual(launcher.calls[0].arguments, ["which", "evil;rm -rf ~"])
    }

    func testWhichFailureFallsBackToCandidateDirectories() throws {
        let launcher = RecordingLauncher()
        launcher.results["mytool"] = ProcessRunResult(exitCode: 1)
        XCTAssertEqual(CommandProbe.probe(command: "mytool", platform: platform, launcher: launcher), .notFound)
        _ = try sandbox.createFile(relativeToHome: ".local/bin/mytool", byteCount: 10)
        XCTAssertEqual(CommandProbe.probe(command: "mytool", platform: platform, launcher: launcher), .foundOutsidePath)
    }

    /// 候选目录允许常规文件或指向常规文件的有效符号链接（如 Homebrew `/opt/homebrew/bin/npx`）；
    /// 同名目录与悬空符号链接必须拒绝。
    func testCandidateDirectoryOnlyCountsRegularFiles() throws {
        let launcher = RecordingLauncher()
        launcher.results["dirtool-zz"] = ProcessRunResult(exitCode: 1)
        launcher.results["linktool-zz"] = ProcessRunResult(exitCode: 1)
        launcher.results["danglingtool-zz"] = ProcessRunResult(exitCode: 1)
        _ = try sandbox.createDirectory(relativeToHome: ".local/bin/dirtool-zz")
        let realTarget = try sandbox.createFile(relativeToHome: "real-target-zz", byteCount: 4)
        _ = try sandbox.createSymlink(relativeToHome: ".local/bin/linktool-zz", destination: realTarget)
        let missingTarget = sandbox.homeURL.appendingPathComponent("missing-target-zz")
        _ = try sandbox.createSymlink(relativeToHome: ".local/bin/danglingtool-zz", destination: missingTarget)
        XCTAssertEqual(CommandProbe.probe(command: "dirtool-zz", platform: platform, launcher: launcher), .notFound)
        XCTAssertEqual(CommandProbe.probe(command: "linktool-zz", platform: platform, launcher: launcher), .foundOutsidePath)
        XCTAssertEqual(CommandProbe.probe(command: "danglingtool-zz", platform: platform, launcher: launcher), .notFound)
    }

    func testWindowsCandidateDirectoryMatchesCommandWithExplicitExtension() throws {
        let windowsPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .windows,
            homeDirectory: sandbox.homeURL
        )
        _ = try sandbox.createFile(relativeToHome: ".cargo/bin/npx.cmd", byteCount: 4)
        XCTAssertTrue(CommandProbe.existsInCandidateDirectories("npx.cmd", platform: windowsPlatform))
        XCTAssertTrue(CommandProbe.existsInCandidateDirectories("npx", platform: windowsPlatform))
    }

    func testLauncherNilOrTimeoutIsUnavailable() {
        let launcher = RecordingLauncher()
        launcher.nilCommands = ["nilcmd"]
        launcher.results["slowcmd"] = ProcessRunResult(exitCode: -1, timedOut: true)
        XCTAssertEqual(CommandProbe.probe(command: "nilcmd", platform: platform, launcher: launcher), .unavailable)
        XCTAssertEqual(CommandProbe.probe(command: "slowcmd", platform: platform, launcher: launcher), .unavailable)
    }

    func testEmptyWhichOutputIsNotFoundEvenOnExitZero() {
        let launcher = RecordingLauncher()
        launcher.results["blank-output-cmd-zz"] = ProcessRunResult(exitCode: 0, standardOutput: "  \n")
        XCTAssertEqual(CommandProbe.probe(command: "blank-output-cmd-zz", platform: platform, launcher: launcher), .notFound)
    }

    func testProbeAllDedupesByCommandAndReturnsCompletedOnly() {
        let launcher = RecordingLauncher()
        launcher.results["a"] = ProcessRunResult(exitCode: 0, standardOutput: "/bin/a")
        launcher.results["b"] = ProcessRunResult(exitCode: 0, standardOutput: "/bin/b")
        let out = CommandProbe.probeAll(commands: ["a", "b", "a"], platform: platform, launcher: launcher)
        XCTAssertEqual(out, ["a": .found, "b": .found])
        XCTAssertEqual(launcher.calls.count, 2)
    }

    func testProbeAllDropsCommandsExceedingBudget() {
        let launcher = RecordingLauncher()
        launcher.delay = 1.5
        launcher.results["s1"] = ProcessRunResult(exitCode: 0, standardOutput: "/bin/s1")
        launcher.results["s2"] = ProcessRunResult(exitCode: 0, standardOutput: "/bin/s2")
        let out = CommandProbe.probeAll(commands: ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"], platform: platform, launcher: launcher, budget: 0.5)
        XCTAssertTrue(out.isEmpty, "预算 0.5 秒内所有 1.5 秒的探测都应超时")
    }

    func testCandidateDirectoriesAreHardcodedAndHomeExpanded() {
        let dirs = CommandProbe.candidateDirectories(for: platform).map(\.path)
        XCTAssertEqual(dirs.first, "/opt/homebrew/bin")
        XCTAssertTrue(dirs.contains(sandbox.homeURL.appendingPathComponent(".cargo/bin").path))
        XCTAssertTrue(dirs.contains("/usr/local/bin"))
        XCTAssertFalse(dirs.contains("/etc"))
    }

    func testWindowsUsesWhereDotExeWithSystemRoot() {
        let windowsPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .windows,
            homeDirectory: sandbox.homeURL,
            environmentOverrides: [
                "SystemRoot": "C:\\Windows",
                "PATHEXT": ".COM;.EXE;.BAT;.CMD;.PS1",
                "PATH": "C:\\Program Files\\nodejs;C:\\Windows\\System32",
            ]
        )
        let launcher = RecordingLauncher()
        launcher.results["npx"] = ProcessRunResult(exitCode: 0, standardOutput: "C:\\Program Files\\nodejs\\npx.cmd\n")
        XCTAssertEqual(CommandProbe.probe(command: "npx", platform: windowsPlatform, launcher: launcher), .found)
        // Windows 绝对路径 `C:\\...` 在 macOS / Linux 宿主上会被 `URL(fileURLWithPath:)` 当作 cwd 相对路径，
        // 所以断言用同一构造方式比较（CI 在三端都跑 `swift test`）；关键是 executable 只由 `SystemRoot` 推导，
        // 不含任何用户输入。
        XCTAssertEqual(launcher.calls[0].executable, URL(fileURLWithPath: "C:\\Windows\\System32\\where.exe").path)
        XCTAssertTrue(launcher.calls[0].executable.replacingOccurrences(of: "\\", with: "/").hasSuffix("System32/where.exe"))
        XCTAssertEqual(launcher.calls[0].arguments, ["npx"])
        XCTAssertEqual(launcher.calls[0].environment["SystemRoot"], "C:\\Windows")
        XCTAssertEqual(launcher.calls[0].environment["PATHEXT"], ".COM;.EXE;.BAT;.CMD;.PS1")
        XCTAssertEqual(launcher.calls[0].environment["PATH"], "C:\\Program Files\\nodejs;C:\\Windows\\System32")
    }

    func testCommandWithPathSeparatorsIsNeverProbed() {
        let launcher = RecordingLauncher()
        XCTAssertEqual(CommandProbe.probe(command: "/bin/sh", platform: platform, launcher: launcher), .notFound)
        XCTAssertEqual(CommandProbe.probe(command: "a\\b", platform: platform, launcher: launcher), .notFound)
        XCTAssertEqual(CommandProbe.probe(command: "", platform: platform, launcher: launcher), .notFound)
        XCTAssertTrue(launcher.calls.isEmpty)
    }
}
