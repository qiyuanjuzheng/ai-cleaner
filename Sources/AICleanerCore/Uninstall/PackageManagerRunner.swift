import Foundation

// MARK: - 进程启动抽象

/// 单次外部进程执行结果。
public struct ProcessRunResult: Sendable, Equatable {
    public let exitCode: Int32
    public let standardOutput: String
    public let standardError: String
    public let timedOut: Bool

    public init(exitCode: Int32, standardOutput: String = "", standardError: String = "", timedOut: Bool = false) {
        self.exitCode = exitCode
        self.standardOutput = standardOutput
        self.standardError = standardError
        self.timedOut = timedOut
    }

    public var succeeded: Bool { exitCode == 0 && !timedOut }
}

/// 外部进程启动器。生产实现使用 `Foundation.Process`，测试注入替身以验证 argv 与环境。
public protocol ProcessLaunching: Sendable {
    /// 以 argv 直接启动可执行文件（绝不经过 shell）。无法启动时返回 `nil`。
    func run(
        executable: URL,
        arguments: [String],
        environment: [String: String],
        timeout: TimeInterval,
        outputLimit: Int
    ) -> ProcessRunResult?
}

public struct SystemProcessLauncher: ProcessLaunching {
    public init() {}

    public func run(
        executable: URL,
        arguments: [String],
        environment: [String: String],
        timeout: TimeInterval,
        outputLimit: Int
    ) -> ProcessRunResult? {
        let process = Process()
        process.executableURL = executable
        process.arguments = arguments
        process.environment = environment
        process.standardInput = FileHandle.nullDevice

        let stdout = Pipe()
        let stderr = Pipe()
        process.standardOutput = stdout
        process.standardError = stderr

        let outBuffer = CoreLock(initialState: Data())
        let errBuffer = CoreLock(initialState: Data())
        func attach(_ pipe: Pipe, _ buffer: CoreLock<Data>) -> DispatchSemaphore {
            let drained = DispatchSemaphore(value: 0)
            pipe.fileHandleForReading.readabilityHandler = { handle in
                let chunk = handle.availableData
                if chunk.isEmpty {
                    handle.readabilityHandler = nil
                    drained.signal()
                    return
                }
                buffer.withLock { data in
                    if data.count < outputLimit { data.append(chunk.prefix(outputLimit - data.count)) }
                }
            }
            return drained
        }
        let stdoutDrained = attach(stdout, outBuffer)
        let stderrDrained = attach(stderr, errBuffer)

        let finished = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in finished.signal() }
        do {
            try process.run()
        } catch {
            stdout.fileHandleForReading.readabilityHandler = nil
            stderr.fileHandleForReading.readabilityHandler = nil
            return nil
        }

        var timedOut = false
        if finished.wait(timeout: .now() + timeout) == .timedOut {
            timedOut = true
            process.terminate()
            if finished.wait(timeout: .now() + 3) == .timedOut {
                #if !os(Windows)
                kill(process.processIdentifier, SIGKILL)
                #endif
                _ = finished.wait(timeout: .now() + 2)
            }
        }
        // 后代进程可能仍持有管道写端，所以两根管道共享一个有界的 EOF 等待时间。
        let drainDeadline = DispatchTime.now() + .milliseconds(50)
        _ = stdoutDrained.wait(timeout: drainDeadline)
        _ = stderrDrained.wait(timeout: drainDeadline)
        stdout.fileHandleForReading.readabilityHandler = nil
        stderr.fileHandleForReading.readabilityHandler = nil

        func text(_ buffer: CoreLock<Data>) -> String {
            String(decoding: buffer.withLock { $0 }, as: UTF8.self)
        }
        return ProcessRunResult(
            exitCode: timedOut ? -1 : process.terminationStatus,
            standardOutput: text(outBuffer),
            standardError: text(errBuffer),
            timedOut: timedOut
        )
    }
}

// MARK: - 运行进程检测

/// 列出当前运行进程的可执行路径或进程名，用于卸载前阻断「仍在运行」的客户端。
public protocol RunningProcessListing: Sendable {
    func runningExecutables() -> [String]
}

public struct SystemRunningProcessLister: RunningProcessListing {
    private let launcher: any ProcessLaunching
    private let platform: PlatformKind

    public init(platform: PlatformKind = HostPlatformAdapter.shared.platform, launcher: any ProcessLaunching = SystemProcessLauncher()) {
        self.platform = platform
        self.launcher = launcher
    }

    public func runningExecutables() -> [String] {
        switch platform {
        case .macos:
            return lines(from: "/bin/ps", ["-axo", "comm="])
        case .linux:
            return lines(from: "/bin/ps", ["-eo", "comm="])
        case .windows:
            let root = ProcessInfo.processInfo.environment["SystemRoot"] ?? "C:\\Windows"
            return lines(from: root + "\\System32\\tasklist.exe", ["/FO", "CSV", "/NH"]).compactMap { line in
                // "Image Name","PID",...
                guard line.hasPrefix("\""), let end = line.dropFirst().firstIndex(of: "\"") else { return nil }
                return String(line[line.index(after: line.startIndex)..<end])
            }
        }
    }

    private func lines(from executable: String, _ arguments: [String]) -> [String] {
        let environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8"]
        guard let result = launcher.run(
            executable: URL(fileURLWithPath: executable), arguments: arguments,
            environment: environment, timeout: 10, outputLimit: 4_000_000
        ), result.succeeded else { return [] }
        return result.standardOutput.split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
    }
}

/// 运行中检测的匹配规则（纯函数，便于单元测试）。
public enum RunningProcessMatcher {
    /// 返回命中的进程描述；`appURLs` 按 `.app`/安装目录前缀匹配，`processNames` 按可执行文件名精确匹配。
    /// 当 `excludedAppURLs` 非空时，属于其他客户端应用目录内的进程不会被 `processNames` 误命中；
    /// 当 `appURLs` 为空（纯 CLI 客户端）时，位于 macOS `.app/Contents/` 内的 GUI 进程也不会被 `processNames` 误命中。
    public static func firstMatch(
        in executables: [String],
        appURLs: [URL],
        processNames: [String],
        caseInsensitive: Bool,
        excludedAppURLs: [URL] = []
    ) -> String? {
        func fold(_ value: String) -> String { caseInsensitive ? value.lowercased() : value }
        let appPrefixes = appURLs.map { fold(PlatformPath.normalize($0)) + "/" }
        let excludedPrefixes = excludedAppURLs.map { fold(PlatformPath.normalize($0)) + "/" }
        let names = Set(processNames.map(fold))
        for executable in executables {
            let normalized = fold(PlatformPath.normalize(executable))
            if appPrefixes.contains(where: { normalized.hasPrefix($0) }) { return executable }
            if excludedPrefixes.contains(where: { normalized.hasPrefix($0) }) { continue }
            if appURLs.isEmpty && normalized.lowercased().contains(".app/contents/") { continue }
            var name = normalized.split(separator: "/").last.map(String.init) ?? normalized
            if name.hasSuffix(".exe") { name.removeLast(4) }
            if names.contains(name) { return executable }
        }
        return nil
    }
}

// MARK: - 包管理器

/// 包管理器检测结果。
public enum PackageInstallState: Equatable, Sendable {
    case installed
    case notInstalled
    /// 找不到管理器可执行文件或检测命令无法运行：不生成卸载步骤。
    case unavailable
}

/// 已解析为绝对路径的包管理器卸载步骤（仅用于展示与执行，不接受任何外部输入）。
public struct PackageUninstallStep: Hashable, Sendable {
    public let manager: PackageManagerKind
    public let name: String
    public let brewKind: BrewPackageKind?
    public let executable: URL
    public let arguments: [String]

    /// 用于界面展示的命令行（仅展示，从不交给 shell 执行）。
    public var commandLine: String {
        ([manager.rawValue] + arguments).joined(separator: " ")
    }
}

public struct PackageStepOutcome: Hashable, Sendable {
    public let success: Bool
    public let message: String
    public let messageDetail: LocalizedMessage?

    public init(success: Bool, message: String, messageDetail: LocalizedMessage? = nil) {
        self.success = success
        self.message = message
        self.messageDetail = messageDetail
    }
}

/// 受控的包管理器执行器：封闭的管理器枚举 + 固定 argv 模板 + 严格包名校验。
///
/// 安全约束：
/// - 绝不经过 shell，参数以数组直接传给 `Process`；
/// - 包名只来自规则，并按 `isValidPackageName` 校验；
/// - 可执行文件只在固定目录中查找，且必须归当前用户或 root 所有；
/// - 不使用 sudo，stdin 为空，环境变量仅保留白名单；
/// - 设置超时并截断输出。
public struct PackageManagerRunner: Sendable {
    public static let detectionTimeout: TimeInterval = 20
    public static let uninstallTimeout: TimeInterval = 60
    static let outputLimit = 64 * 1024

    private let platform: any PlatformAdapter
    private let launcher: any ProcessLaunching
    private let searchDirectoriesOverride: [URL]?

    public init(
        platform: any PlatformAdapter,
        launcher: any ProcessLaunching = SystemProcessLauncher(),
        searchDirectories: [URL]? = nil
    ) {
        self.platform = platform
        self.launcher = launcher
        self.searchDirectoriesOverride = searchDirectories
    }

    // MARK: Validation

    /// 只允许 `[@a-z0-9][a-z0-9._/-]*`，最多一个 `/`（且必须是 `@scope/name`），禁止 `..`。
    public static func isValidPackageName(_ name: String) -> Bool {
        guard !name.isEmpty, name.count <= 128, let first = name.unicodeScalars.first else { return false }
        func isLowerAlnum(_ scalar: Unicode.Scalar) -> Bool {
            (scalar >= "a" && scalar <= "z") || (scalar >= "0" && scalar <= "9")
        }
        guard first == "@" || isLowerAlnum(first) else { return false }
        for scalar in name.unicodeScalars {
            guard isLowerAlnum(scalar) || scalar == "@" || scalar == "." || scalar == "_" || scalar == "-" || scalar == "/" else {
                return false
            }
        }
        if name.contains("..") { return false }
        if name.filter({ $0 == "@" }).count > 1 { return false }
        if name.contains("@"), !name.hasPrefix("@") { return false }
        let slashes = name.filter { $0 == "/" }.count
        if slashes > 1 { return false }
        if slashes == 1 {
            guard name.hasPrefix("@") else { return false }
            let parts = name.split(separator: "/", omittingEmptySubsequences: false)
            return parts.count == 2 && parts[0].count > 1 && !parts[1].isEmpty
        }
        return !name.hasPrefix("@")
    }

    // MARK: Command templates (closed set)

    static func detectArguments(for package: InstallPackageSpec) -> [String] {
        let name = package.name
        switch package.manager {
        case .npm: return ["ls", "-g", "--depth=0", "--json", name]
        case .pnpm: return ["ls", "-g", "--depth=0", "--json"]
        case .yarn: return ["global", "list", "--depth=0"]
        case .bun: return ["pm", "ls", "-g"]
        case .brew: return ["list", "--\(package.brewKind?.rawValue ?? "formula")", "--versions", name]
        case .pipx: return ["list", "--short"]
        case .uv: return ["tool", "list"]
        }
    }

    static func uninstallArguments(for package: InstallPackageSpec) -> [String] {
        let name = package.name
        switch package.manager {
        case .npm: return ["uninstall", "-g", name]
        case .pnpm: return ["remove", "-g", name]
        case .yarn: return ["global", "remove", name]
        case .bun: return ["remove", "-g", name]
        case .brew: return ["uninstall", "--\(package.brewKind?.rawValue ?? "formula")", name]
        case .pipx: return ["uninstall", name]
        case .uv: return ["tool", "uninstall", name]
        }
    }

    static func output(_ output: String, mentions package: InstallPackageSpec) -> Bool {
        let name = package.name
        switch package.manager {
        case .npm, .pnpm:
            return output.contains("\"\(name)\"")
        case .yarn:
            return output.contains("\"\(name)@")
        case .bun:
            return output.contains("\(name)@")
        case .brew:
            return !output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .pipx, .uv:
            return output.split(whereSeparator: \.isNewline).contains { line in
                line.split(separator: " ", maxSplits: 1).first.map(String.init) == name
            }
        }
    }

    // MARK: Resolution

    /// 固定的候选 bin 目录（不读取 PATH，避免被环境篡改）。Windows 一期不支持包管理器执行。
    func searchDirectories() -> [URL] {
        if let searchDirectoriesOverride { return searchDirectoriesOverride }
        guard platform.platform != .windows else { return [] }
        let home = platform.homeDirectory
        var directories = [
            "/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin", "/usr/bin"
        ].map { URL(fileURLWithPath: $0, isDirectory: true) }
        directories += [".volta/bin", ".bun/bin", ".local/bin", ".npm-global/bin", ".local/share/pnpm", "Library/pnpm", ".cargo/bin"]
            .map { home.appendingPathComponent($0, isDirectory: true) }
        let nvmVersions = home.appendingPathComponent(".nvm/versions/node", isDirectory: true)
        if let versions = try? platform.contentsOfDirectory(at: nvmVersions) {
            directories += versions
                .sorted { $0.lastPathComponent.compare($1.lastPathComponent, options: .numeric) == .orderedDescending }
                .map { $0.appendingPathComponent("bin", isDirectory: true) }
        }
        return directories
    }

    /// 在固定目录中解析管理器可执行文件，并校验归属（当前用户或 root）。
    public func resolveExecutable(_ manager: PackageManagerKind) -> URL? {
        for directory in searchDirectories() {
            let candidate = directory.appendingPathComponent(manager.rawValue)
            let resolved = platform.resolveSymlinks(at: candidate)
            guard let identity = try? platform.identity(at: resolved), identity.kind == .regular,
                  Self.isTrustedOwner(identity.owner, current: platform.currentPrincipal) else { continue }
            return candidate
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
            // Windows: BUILTIN\Administrators (S-1-5-32-544) and NT AUTHORITY\SYSTEM (S-1-5-18).
            return sid == "S-1-5-32-544" || sid == "S-1-5-18"
        default:
            return false
        }
    }

    /// 廉价存在性提示：在固定 bin 目录里查找包声明的可执行文件名（不启动任何进程）。
    public func binaryHintExists(named names: [String]) -> Bool {
        let directories = searchDirectories()
        for name in names {
            for directory in directories {
                if (try? platform.identity(at: directory.appendingPathComponent(name))) != nil { return true }
            }
        }
        return false
    }

    func environment(for executable: URL) -> [String: String] {
        var pathEntries = [PlatformPath.normalize(executable.deletingLastPathComponent())]
        for directory in searchDirectories() {
            let path = PlatformPath.normalize(directory)
            if !pathEntries.contains(path) { pathEntries.append(path) }
        }
        pathEntries += ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        return [
            "PATH": pathEntries.joined(separator: ":"),
            "HOME": PlatformPath.normalize(platform.homeDirectory),
            "LANG": "en_US.UTF-8",
            "CI": "1",
            "NONINTERACTIVE": "1",
            "HOMEBREW_NO_AUTO_UPDATE": "1",
            "HOMEBREW_NO_ANALYTICS": "1",
            "HOMEBREW_NO_INSTALL_CLEANUP": "1",
            "HOMEBREW_NO_ENV_HINTS": "1",
            "NPM_CONFIG_UPDATE_NOTIFIER": "false",
            "NPM_CONFIG_FUND": "false",
            "NPM_CONFIG_AUDIT": "false"
        ]
    }

    // MARK: Detect / uninstall

    /// 检测包是否确实由该管理器安装；找不到管理器或命令无法运行时返回 `.unavailable`。
    public func detect(_ package: InstallPackageSpec) -> (state: PackageInstallState, step: PackageUninstallStep?) {
        guard Self.isValidPackageName(package.name), let executable = resolveExecutable(package.manager) else {
            return (.unavailable, nil)
        }
        guard let result = launcher.run(
            executable: executable,
            arguments: Self.detectArguments(for: package),
            environment: environment(for: executable),
            timeout: Self.detectionTimeout,
            outputLimit: Self.outputLimit
        ), !result.timedOut else {
            return (.unavailable, nil)
        }
        guard result.exitCode == 0, Self.output(result.standardOutput, mentions: package) else {
            return (.notInstalled, nil)
        }
        let step = PackageUninstallStep(
            manager: package.manager, name: package.name, brewKind: package.brewKind,
            executable: executable, arguments: Self.uninstallArguments(for: package)
        )
        return (.installed, step)
    }

    /// 执行卸载步骤。步骤只能由 `detect` 产生；这里仍然重新校验包名与参数模板，拒绝任何被篡改的步骤。
    public func uninstall(_ step: PackageUninstallStep) -> PackageStepOutcome {
        let spec = InstallPackageSpec(
            id: "", displayName: "", manager: step.manager, name: step.name,
            brewKind: step.brewKind, processNames: []
        )
        guard Self.isValidPackageName(step.name), step.arguments == Self.uninstallArguments(for: spec),
              step.executable.lastPathComponent == step.manager.rawValue else {
            return PackageStepOutcome(
                success: false,
                message: "卸载命令未通过校验，已拒绝执行",
                messageDetail: LocalizedMessage(key: "core.pkg.commandRejected")
            )
        }
        guard let result = launcher.run(
            executable: step.executable,
            arguments: step.arguments,
            environment: environment(for: step.executable),
            timeout: Self.uninstallTimeout,
            outputLimit: Self.outputLimit
        ) else {
            return PackageStepOutcome(
                success: false,
                message: "无法启动 \(step.manager.rawValue)",
                messageDetail: LocalizedMessage(key: "core.pkg.launchFailed", params: ["manager": .string(step.manager.rawValue)])
            )
        }
        if result.timedOut {
            return PackageStepOutcome(
                success: false,
                message: "\(step.manager.rawValue) 执行超时（\(Int(Self.uninstallTimeout)) 秒），已终止",
                messageDetail: LocalizedMessage(
                    key: "core.pkg.timedOut",
                    params: ["manager": .string(step.manager.rawValue), "seconds": .int(Int(Self.uninstallTimeout))]
                )
            )
        }
        if result.exitCode == 0 {
            return PackageStepOutcome(
                success: true,
                message: "已通过 \(step.manager.rawValue) 卸载 \(step.name)",
                messageDetail: LocalizedMessage(
                    key: "core.pkg.uninstalled",
                    params: ["manager": .string(step.manager.rawValue), "name": .string(step.name)]
                )
            )
        }
        let detail = Self.summarize(result.standardError.isEmpty ? result.standardOutput : result.standardError)
        return PackageStepOutcome(
            success: false,
            message: "\(step.manager.rawValue) 卸载失败（退出码 \(result.exitCode)）：\(detail)",
            messageDetail: LocalizedMessage(
                key: "core.pkg.failed",
                params: [
                    "manager": .string(step.manager.rawValue),
                    "code": .int(Int(result.exitCode)),
                    "detail": .string(detail)
                ]
            )
        )
    }

    static func summarize(_ text: String) -> String {
        let lines = text.split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        let tail = lines.suffix(3).joined(separator: " | ")
        return tail.isEmpty ? "无输出" : String(tail.prefix(400))
    }
}
