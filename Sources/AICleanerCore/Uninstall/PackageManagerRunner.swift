#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif
import CPlatformSupport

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

/// 外部进程启动器。生产实现直接通过 `CPlatformSupport`（POSIX `posix_spawn` / Win32 `CreateProcessW`）启动，测试注入替身以验证 argv 与环境。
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
        let executablePath = PlatformPath.fileSystemPath(for: executable)
        let envStrings = environment.map { "\($0.key)=\($0.value)" }
        let timeoutMs: Int64
        if timeout.isNaN || timeout <= 0 {
            timeoutMs = 0
        } else if !timeout.isFinite || timeout >= Double(Int64.max / 1000) {
            timeoutMs = Int64.max
        } else {
            timeoutMs = Int64((timeout * 1000.0).rounded(.up))
        }
        let clampedLimit = max(0, outputLimit)

        var rawResult = aicl_process_result_t()
        Self.withCStringArray(arguments) { argPtrs in
            Self.withCStringArray(envStrings) { envPtrs in
                executablePath.withCString { execCStr in
                    aicl_run_process(
                        execCStr,
                        argPtrs,
                        arguments.count,
                        envPtrs,
                        envStrings.count,
                        timeoutMs,
                        clampedLimit,
                        &rawResult
                    )
                }
            }
        }
        defer { aicl_process_result_free(&rawResult) }

        guard rawResult.launched else { return nil }
        let stdoutText: String
        if let buf = rawResult.stdout_buf, rawResult.stdout_len > 0 {
            stdoutText = String(decoding: UnsafeBufferPointer(start: buf, count: rawResult.stdout_len), as: UTF8.self)
        } else {
            stdoutText = ""
        }
        let stderrText: String
        if let buf = rawResult.stderr_buf, rawResult.stderr_len > 0 {
            stderrText = String(decoding: UnsafeBufferPointer(start: buf, count: rawResult.stderr_len), as: UTF8.self)
        } else {
            stderrText = ""
        }
        return ProcessRunResult(
            exitCode: rawResult.timed_out ? -1 : rawResult.exit_code,
            standardOutput: stdoutText,
            standardError: stderrText,
            timedOut: rawResult.timed_out
        )
    }

    private static func withCStringArray<R>(
        _ strings: [String],
        _ body: (UnsafePointer<UnsafePointer<CChar>?>?) -> R
    ) -> R {
        if strings.isEmpty {
            return body(nil)
        }
        var storage: [ContiguousArray<CChar>] = strings.map { $0.utf8CString }
        var pointers: [UnsafePointer<CChar>?] = Array(repeating: nil, count: storage.count)
        return Self.pinCStringArray(&storage, index: 0, pointers: &pointers, body)
    }

    private static func pinCStringArray<R>(
        _ storage: inout [ContiguousArray<CChar>],
        index: Int,
        pointers: inout [UnsafePointer<CChar>?],
        _ body: (UnsafePointer<UnsafePointer<CChar>?>?) -> R
    ) -> R {
        if index == storage.count {
            return pointers.withUnsafeBufferPointer { buf in
                body(buf.baseAddress)
            }
        }
        return storage[index].withUnsafeBufferPointer { elem in
            pointers[index] = elem.baseAddress
            return pinCStringArray(&storage, index: index + 1, pointers: &pointers, body)
        }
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
            let procEntries = Self.linuxProcExecutables()
            if !procEntries.isEmpty {
                return procEntries
            }
            return Self.extractExecutableTokens(from: lines(from: "/bin/ps", ["-eo", "args="]))
        case .windows:
            let root = HostPlatformAdapter.shared.environmentVariable("SystemRoot")
                ?? HostPlatformAdapter.shared.environmentVariable("WINDIR")
                ?? "C:\\Windows"
            return lines(from: root + "\\System32\\tasklist.exe", ["/FO", "CSV", "/NH"]).compactMap { line in
                // "Image Name","PID",...
                guard line.hasPrefix("\""), let end = line.dropFirst().firstIndex(of: "\"") else { return nil }
                return String(line[line.index(after: line.startIndex)..<end])
            }
        }
    }

    /// Reads full executable paths (`/proc/<pid>/exe`) and untruncated `argv[0]` (`/proc/<pid>/cmdline`)
    /// from a Linux procfs root so names longer than 15 chars (`TASK_COMM_LEN - 1`) and full install paths match.
    static func linuxProcExecutables(procRoot: URL = URL(fileURLWithPath: "/proc", isDirectory: true)) -> [String] {
        let fm = FileManager.default
        let procPath = PlatformPath.fileSystemPath(for: procRoot)
        guard let names = try? fm.contentsOfDirectory(atPath: procPath) else {
            return []
        }

        var results: [String] = []
        for pidName in names {
            guard !pidName.isEmpty, !pidName.hasPrefix("."),
                  pidName.unicodeScalars.allSatisfy({ $0 >= "0" && $0 <= "9" }) else {
                continue
            }
            let entry = procRoot.appendingPathComponent(pidName, isDirectory: true)
            let exeURL = entry.appendingPathComponent("exe")
            if let rawTarget = try? fm.destinationOfSymbolicLink(atPath: PlatformPath.fileSystemPath(for: exeURL)), !rawTarget.isEmpty {
                let cleaned = rawTarget.hasSuffix(" (deleted)")
                    ? String(rawTarget.dropLast(" (deleted)".count))
                    : rawTarget
                if !cleaned.isEmpty {
                    results.append(cleaned)
                }
            }
            let cmdlineURL = entry.appendingPathComponent("cmdline")
            if let data = try? Data(contentsOf: cmdlineURL), !data.isEmpty {
                let firstChunk = data.split(separator: 0, maxSplits: 1, omittingEmptySubsequences: true).first
                if let firstChunk {
                    let argv0 = String(decoding: firstChunk, as: UTF8.self).trimmedWhitespaceAndNewlines()
                    if !argv0.isEmpty {
                        results.append(argv0)
                    }
                }
            }
        }
        return results
    }

    static func extractExecutableTokens(from commandLines: [String]) -> [String] {
        commandLines.compactMap { line in
            let trimmed = line.trimmedWhitespaceAndNewlines()
            guard !trimmed.isEmpty else { return nil }
            if let firstSpace = trimmed.firstIndex(where: \.isWhitespace) {
                return String(trimmed[..<firstSpace])
            }
            return trimmed
        }
    }

    private func lines(from executable: String, _ arguments: [String]) -> [String] {
        let environment: [String: String]
        if platform == .windows {
            let systemRoot = HostPlatformAdapter.shared.environmentVariable("SystemRoot")
                ?? HostPlatformAdapter.shared.environmentVariable("WINDIR")
                ?? "C:\\Windows"
            environment = [
                "PATH": "\(systemRoot)\\System32;\(systemRoot)",
                "SystemRoot": systemRoot,
                "WINDIR": systemRoot,
                "COMSPEC": "\(systemRoot)\\System32\\cmd.exe"
            ]
        } else {
            environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8"]
        }
        guard let result = launcher.run(
            executable: URL(fileURLWithPath: executable), arguments: arguments,
            environment: environment, timeout: 10, outputLimit: 4_000_000
        ), result.succeeded else { return [] }
        return result.standardOutput.split(whereSeparator: \.isNewline)
            .map { String($0).trimmedHorizontalWhitespace() }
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
        let displayedArgs: [String]
        if executable.lastPathComponent.lowercased() == "node.exe",
           let first = arguments.first,
           first.lowercased().hasSuffix(".js") || first.lowercased().hasSuffix(".cjs") || first.lowercased().hasSuffix(".mjs") {
            displayedArgs = Array(arguments.dropFirst())
        } else {
            displayedArgs = arguments
        }
        return ([manager.rawValue] + displayedArgs).joined(separator: " ")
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
        case .npm:
            guard let root = CoreJSONValue.decodeObject(from: Data(output.utf8)),
                  let dependencies = root["dependencies"] as? [String: Any] else {
                return false
            }
            return dependencies[name] != nil
        case .pnpm:
            guard let parsed = try? JSONDecoder().decode(CoreJSONValue.self, from: Data(output.utf8)) else {
                return false
            }
            switch parsed {
            case let .array(list):
                return list.contains { item in
                    guard case let .object(obj) = item,
                          case let .object(dependencies)? = obj["dependencies"] else {
                        return false
                    }
                    return dependencies[name] != nil
                }
            case let .object(root):
                guard case let .object(dependencies)? = root["dependencies"] else {
                    return false
                }
                return dependencies[name] != nil
            default:
                return false
            }
        case .yarn:
            let quotedPrefix = "\"\(name)@"
            return output.split(whereSeparator: \.isNewline).contains { rawLine in
                let line = String(rawLine)
                var searchRange = line.startIndex..<line.endIndex
                while let range = line.firstRange(ofLiteral: quotedPrefix, in: searchRange) {
                    let validStart = range.lowerBound == line.startIndex
                        || line[line.index(before: range.lowerBound)].isWhitespace
                    if validStart {
                        let rest = line[range.upperBound...]
                        if let closingQuote = rest.firstIndex(of: "\""), closingQuote > range.upperBound {
                            return true
                        }
                    }
                    searchRange = range.upperBound..<line.endIndex
                }
                return false
            }
        case .bun:
            let treePrefixes: Set<Character> = Set(" \t├└─│|+\\-")
            let targetPrefix = "\(name)@"
            return output.split(whereSeparator: \.isNewline).contains { rawLine in
                let trimmed = String(rawLine).trimmed(charactersIn: treePrefixes)
                return trimmed.hasPrefix(targetPrefix) && trimmed.count > targetPrefix.count
            }
        case .brew:
            return !output.trimmedWhitespaceAndNewlines().isEmpty
        case .pipx, .uv:
            return output.split(whereSeparator: \.isNewline).contains { line in
                line.split(separator: " ", maxSplits: 1).first.map(String.init) == name
            }
        }
    }

    // MARK: Resolution

    /// 固定的候选 bin 目录（不读取 PATH，避免被环境篡改）。
    func searchDirectories() -> [URL] {
        if let searchDirectoriesOverride { return searchDirectoriesOverride }
        let home = platform.homeDirectory
        if platform.platform == .windows {
            var directories: [URL] = []
            func appendUnique(_ url: URL) {
                let key = PlatformPath.comparisonKey(PlatformPath.normalize(url), caseInsensitive: true)
                if !directories.contains(where: { PlatformPath.comparisonKey(PlatformPath.normalize($0), caseInsensitive: true) == key }) {
                    directories.append(url)
                }
            }
            if let programFiles = platform.environmentVariable("ProgramFiles"), !programFiles.isEmpty {
                appendUnique(URL(fileURLWithPath: programFiles, isDirectory: true).appendingPathComponent("nodejs", isDirectory: true))
            } else {
                appendUnique(URL(fileURLWithPath: "C:\\Program Files\\nodejs", isDirectory: true))
            }
            if let programFilesX86 = platform.environmentVariable("ProgramFiles(x86)"), !programFilesX86.isEmpty {
                appendUnique(URL(fileURLWithPath: programFilesX86, isDirectory: true).appendingPathComponent("Yarn/bin", isDirectory: true))
            }
            if let localAppData = platform.resolve(.localAppData) {
                appendUnique(localAppData.appendingPathComponent("Programs/nodejs", isDirectory: true))
                appendUnique(localAppData.appendingPathComponent("pnpm", isDirectory: true))
                appendUnique(localAppData.appendingPathComponent("Yarn/bin", isDirectory: true))
            }
            if let appData = platform.resolve(.appData) {
                appendUnique(appData.appendingPathComponent("npm", isDirectory: true))
            }
            for relative in [".bun/bin", ".local/bin", ".cargo/bin", ".volta/bin"] {
                appendUnique(home.appendingPathComponent(relative, isDirectory: true))
            }
            return directories
        }
        var directories = [
            "/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin", "/usr/bin"
        ].map { URL(fileURLWithPath: $0, isDirectory: true) }
        directories += [".volta/bin", ".bun/bin", ".local/bin", ".npm-global/bin", ".local/share/pnpm", "Library/pnpm", ".cargo/bin"]
            .map { home.appendingPathComponent($0, isDirectory: true) }
        let nvmVersions = home.appendingPathComponent(".nvm/versions/node", isDirectory: true)
        if let versions = try? platform.contentsOfDirectory(at: nvmVersions) {
            directories += versions
                .sorted { CoreTextCompare.naturalAscending($1.lastPathComponent, $0.lastPathComponent) }
                .map { $0.appendingPathComponent("bin", isDirectory: true) }
        }
        return directories
    }

    /// 在固定目录中解析管理器直接可执行文件，并校验归属（当前用户或 root/Administrators/SYSTEM）。
    public func resolveExecutable(_ manager: PackageManagerKind) -> URL? {
        guard let command = resolveCommand(manager), command.leadingArguments.isEmpty else {
            return nil
        }
        return command.executable
    }

    /// 在固定目录中解析管理器启动命令（Windows 下支持原生 `.exe` 或 `node.exe` + 受信任 JS CLI 入口，绝不经过 shell）。
    func resolveCommand(_ manager: PackageManagerKind) -> (executable: URL, leadingArguments: [String])? {
        let directories = searchDirectories()
        if platform.platform == .windows {
            guard manager != .brew else { return nil }
            for directory in directories {
                let exeCandidate = directory.appendingPathComponent("\(manager.rawValue).exe")
                if isTrustedRegularFile(exeCandidate) {
                    return (exeCandidate, [])
                }
            }
            let scriptRelPaths = Self.windowsScriptRelativePaths(for: manager)
            guard !scriptRelPaths.isEmpty,
                  let nodeExe = resolveWindowsNodeExecutable(in: directories) else {
                return nil
            }
            for directory in directories {
                for relPath in scriptRelPaths {
                    let scriptURL = directory.appendingPathComponent(relPath)
                    if isTrustedRegularFile(scriptURL) {
                        return (nodeExe, [PlatformPath.fileSystemPath(for: scriptURL)])
                    }
                }
            }
            return nil
        }

        for directory in directories {
            let candidate = directory.appendingPathComponent(manager.rawValue)
            if isTrustedRegularFile(candidate) {
                return (candidate, [])
            }
        }
        return nil
    }

    private func isTrustedRegularFile(_ candidate: URL) -> Bool {
        let resolved = platform.resolveSymlinks(at: candidate)
        guard let identity = try? platform.identity(at: resolved),
              identity.kind == .regular,
              Self.isTrustedOwner(identity.owner, current: platform.currentPrincipal) else {
            return false
        }
        return true
    }

    private func resolveWindowsNodeExecutable(in directories: [URL]) -> URL? {
        for directory in directories {
            let candidate = directory.appendingPathComponent("node.exe")
            if isTrustedRegularFile(candidate) {
                return candidate
            }
        }
        return nil
    }

    private static func windowsScriptRelativePaths(for manager: PackageManagerKind) -> [String] {
        switch manager {
        case .npm:
            return ["node_modules/npm/bin/npm-cli.js"]
        case .pnpm:
            return ["node_modules/pnpm/bin/pnpm.cjs", "node_modules/corepack/dist/pnpm.js"]
        case .yarn:
            return ["node_modules/yarn/bin/yarn.js", "node_modules/corepack/dist/yarn.js"]
        case .bun, .brew, .pipx, .uv:
            return []
        }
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
        let suffixes = platform.platform == .windows ? ["", ".exe", ".cmd"] : [""]
        for name in names {
            for directory in directories {
                for suffix in suffixes {
                    if (try? platform.identity(at: directory.appendingPathComponent(name + suffix))) != nil {
                        return true
                    }
                }
            }
        }
        return false
    }

    func environment(for executable: URL) -> [String: String] {
        if platform.platform == .windows {
            let systemRoot = platform.environmentVariable("SystemRoot")
                ?? platform.environmentVariable("WINDIR")
                ?? "C:\\Windows"
            var pathEntries = [PlatformPath.fileSystemPath(for: executable.deletingLastPathComponent())]
            for directory in searchDirectories() {
                let path = PlatformPath.fileSystemPath(for: directory)
                if !pathEntries.contains(where: { $0.lowercased() == path.lowercased() }) {
                    pathEntries.append(path)
                }
            }
            for sysDir in ["\(systemRoot)\\System32", systemRoot] {
                if !pathEntries.contains(where: { $0.lowercased() == sysDir.lowercased() }) {
                    pathEntries.append(sysDir)
                }
            }
            let homePath = PlatformPath.fileSystemPath(for: platform.homeDirectory)
            var env: [String: String] = [
                "PATH": pathEntries.joined(separator: ";"),
                "SystemRoot": systemRoot,
                "WINDIR": systemRoot,
                "USERPROFILE": homePath,
                "HOME": homePath,
                "CI": "1",
                "NONINTERACTIVE": "1",
                "NPM_CONFIG_UPDATE_NOTIFIER": "false",
                "NPM_CONFIG_FUND": "false",
                "NPM_CONFIG_AUDIT": "false"
            ]
            if let appData = platform.resolve(.appData) {
                env["APPDATA"] = PlatformPath.fileSystemPath(for: appData)
            }
            if let localAppData = platform.resolve(.localAppData) {
                env["LOCALAPPDATA"] = PlatformPath.fileSystemPath(for: localAppData)
            }
            let tempPath = PlatformPath.fileSystemPath(for: platform.temporaryRoots().user)
            env["TEMP"] = tempPath
            env["TMP"] = tempPath
            return env
        }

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
        guard Self.isValidPackageName(package.name), let command = resolveCommand(package.manager) else {
            return (.unavailable, nil)
        }
        guard let result = launcher.run(
            executable: command.executable,
            arguments: command.leadingArguments + Self.detectArguments(for: package),
            environment: environment(for: command.executable),
            timeout: Self.detectionTimeout,
            outputLimit: Self.outputLimit
        ), !result.timedOut else {
            return (.unavailable, nil)
        }
        guard result.exitCode == 0, Self.output(result.standardOutput, mentions: package) else {
            return (.notInstalled, nil)
        }
        let step = PackageUninstallStep(
            manager: package.manager,
            name: package.name,
            brewKind: package.brewKind,
            executable: command.executable,
            arguments: command.leadingArguments + Self.uninstallArguments(for: package)
        )
        return (.installed, step)
    }

    /// 执行卸载步骤。步骤只能由 `detect` 产生；这里仍然重新校验包名与参数模板，拒绝任何被篡改的步骤。
    public func uninstall(_ step: PackageUninstallStep) -> PackageStepOutcome {
        let spec = InstallPackageSpec(
            id: "", displayName: "", manager: step.manager, name: step.name,
            brewKind: step.brewKind, processNames: []
        )
        guard Self.isValidPackageName(step.name), isValidUninstallStep(step, spec: spec) else {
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

    private func isValidUninstallStep(_ step: PackageUninstallStep, spec: InstallPackageSpec) -> Bool {
        let expectedArgs = Self.uninstallArguments(for: spec)
        if platform.platform != .windows {
            return step.executable.lastPathComponent == step.manager.rawValue
                && step.arguments == expectedArgs
        }

        let lowerExec = step.executable.lastPathComponent.lowercased()
        if lowerExec == "\(step.manager.rawValue).exe" || lowerExec == step.manager.rawValue {
            return step.arguments == expectedArgs
        }
        if lowerExec == "node.exe",
           step.arguments.count == expectedArgs.count + 1,
           Array(step.arguments.dropFirst()) == expectedArgs {
            let scriptPath = PlatformPath.normalize(step.arguments[0]).lowercased()
            let allowedSuffixes = Self.windowsScriptRelativePaths(for: step.manager).map { "/\($0.lowercased())" }
            guard allowedSuffixes.contains(where: { scriptPath.hasSuffix($0) }) else {
                return false
            }
            return isTrustedRegularFile(URL(fileURLWithPath: step.arguments[0]))
        }
        return false
    }

    static func summarize(_ text: String) -> String {
        let lines = text.split(whereSeparator: \.isNewline)
            .map { String($0).trimmedHorizontalWhitespace() }
            .filter { !$0.isEmpty }
        let tail = lines.suffix(3).joined(separator: " | ")
        return tail.isEmpty ? "无输出" : String(tail.prefix(400))
    }
}
