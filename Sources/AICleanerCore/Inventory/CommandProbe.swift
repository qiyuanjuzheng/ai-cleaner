#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif
import Dispatch

public enum CommandProbeOutcome: Sendable, Equatable {
    case found
    case foundOutsidePath
    case notFound
    case unavailable
}

/// 只读命令存在性探测。唯一允许 spawn 的是 `/usr/bin/env which <cmd>`（POSIX）或 `%SystemRoot%\System32\where.exe <cmd>`（Windows），
/// 固定 argv、绝不经 shell。`which` 没找到时查硬编码候选目录白名单（只做 `identity(at:)`，不执行任何文件）。
public enum CommandProbe {
    public static let probeTimeout: TimeInterval = 5
    public static let outputLimit = 4 * 1024
    public static let maxConcurrency = 8
    public static let defaultBudget: TimeInterval = 10

    private static let defaultPOSIXPath = "/usr/bin:/bin:/usr/sbin:/sbin"
    private static let defaultWindowsPathext = ".COM;.EXE;.BAT;.CMD"
    private static let windowsPathext = [".COM", ".EXE", ".BAT", ".CMD"]

    static func probeEnvironment(for platform: any PlatformAdapter) -> [String: String] {
        switch platform.platform {
        case .macos, .linux:
            let path = platform.environmentVariable("PATH").flatMap { $0.isEmpty ? nil : $0 } ?? defaultPOSIXPath
            return ["PATH": path, "LANG": "en_US.UTF-8"]
        case .windows:
            var env: [String: String] = [
                "SystemRoot": platform.environmentVariable("SystemRoot").flatMap { $0.isEmpty ? nil : $0 } ?? "C:\\Windows",
                "PATHEXT": platform.environmentVariable("PATHEXT").flatMap { $0.isEmpty ? nil : $0 } ?? defaultWindowsPathext,
            ]
            for key in ["COMSPEC", "PATH", "TEMP", "TMP", "USERPROFILE"] {
                if let value = platform.environmentVariable(key), !value.isEmpty {
                    env[key] = value
                }
            }
            return env
        }
    }

    public static func isValidCommandName(_ command: String) -> Bool {
        let bytes = Array(command.utf8)
        guard !bytes.isEmpty, bytes.count <= 128 else { return false }
        guard command != ".", command != "..", bytes[0] != UInt8(ascii: "-") else { return false }
        for byte in bytes {
            let isAlphaNum = (byte >= UInt8(ascii: "A") && byte <= UInt8(ascii: "Z"))
                || (byte >= UInt8(ascii: "a") && byte <= UInt8(ascii: "z"))
                || (byte >= UInt8(ascii: "0") && byte <= UInt8(ascii: "9"))
            let isAllowedPunct = byte == UInt8(ascii: ".")
                || byte == UInt8(ascii: "_")
                || byte == UInt8(ascii: "+")
                || byte == UInt8(ascii: "@")
                || byte == UInt8(ascii: "-")
            if !isAlphaNum && !isAllowedPunct {
                return false
            }
        }
        return true
    }

    public static func probe(
        command: String,
        platform: any PlatformAdapter,
        launcher: any ProcessLaunching,
        timeout: TimeInterval = probeTimeout
    ) -> CommandProbeOutcome {
        guard Self.isValidCommandName(command) else {
            return .notFound
        }

        let executable: URL
        let arguments: [String]
        switch platform.platform {
        case .windows:
            let systemRoot = platform.environmentVariable("SystemRoot") ?? "C:\\Windows"
            executable = URL(fileURLWithPath: systemRoot + "\\System32\\where.exe")
            arguments = [command]
        case .macos, .linux:
            executable = URL(fileURLWithPath: "/usr/bin/env")
            arguments = ["which", "--", command]
        }

        guard let result = launcher.run(
            executable: executable,
            arguments: arguments,
            environment: probeEnvironment(for: platform),
            timeout: timeout,
            outputLimit: outputLimit
        ) else {
            return .unavailable
        }
        if result.timedOut { return .unavailable }
        if result.succeeded, !result.standardOutput.trimmedWhitespaceAndNewlines().isEmpty {
            return .found
        }
        return existsInCandidateDirectories(command, platform: platform) ? .foundOutsidePath : .notFound
    }

    /// 按命令名去重、并发上限 `maxConcurrency`、总预算 `budget`。超预算的命令不出现在结果里。
    public static func probeAll(commands: Set<String>, platform: any PlatformAdapter, launcher: any ProcessLaunching, budget: TimeInterval = defaultBudget) -> [String: CommandProbeOutcome] {
        let sorted = commands.sorted()
        guard !sorted.isEmpty else { return [:] }

        let results = CoreLock<[String: CommandProbeOutcome]>(initialState: [:])
        let iterator = CoreLock(initialState: sorted.makeIterator())
        let group = DispatchGroup()
        let deadline = Date().addingTimeInterval(budget)

        let workerCount = min(maxConcurrency, sorted.count)
        for _ in 0..<workerCount {
            group.enter()
            DispatchQueue.global(qos: .utility).async {
                defer { group.leave() }
                while true {
                    let remaining = deadline.timeIntervalSinceNow
                    guard remaining > 0 else { return }
                    guard let command = iterator.withLock({ $0.next() }) else { return }
                    let outcome = probe(
                        command: command,
                        platform: platform,
                        launcher: launcher,
                        timeout: min(probeTimeout, remaining)
                    )
                    results.withLock { $0[command] = outcome }
                }
            }
        }
        _ = group.wait(timeout: .now() + budget)
        return results.withLock { $0 }
    }

    /// 硬编码候选目录（§4.2）。`~` 用 `platform.homeDirectory` 展开。
    public static func candidateDirectories(for platform: any PlatformAdapter) -> [URL] {
        let home = platform.homeDirectory
        func expand(_ raw: String) -> URL {
            if raw.hasPrefix("~/") {
                return home.appendingPathComponent(String(raw.dropFirst(2)), isDirectory: true)
            }
            return URL(fileURLWithPath: raw, isDirectory: true)
        }
        switch platform.platform {
        case .macos:
            return ["/opt/homebrew/bin", "/usr/local/bin", "~/.cargo/bin", "~/.local/bin", "~/.npm-global/bin", "~/.bun/bin", "~/go/bin", "/opt/local/bin"].map(expand)
        case .linux:
            return ["/usr/local/bin", "/usr/bin", "~/.local/bin", "~/.cargo/bin", "~/.npm-global/bin", "~/.bun/bin", "~/go/bin", "/snap/bin"].map(expand)
        case .windows:
            var dirs: [URL] = []
            if let appData = platform.environmentVariable("APPDATA") {
                dirs.append(URL(fileURLWithPath: appData + "\\npm", isDirectory: true))
            }
            if let localAppData = platform.environmentVariable("LOCALAPPDATA") {
                dirs.append(URL(fileURLWithPath: localAppData + "\\Programs", isDirectory: true))
                dirs.append(URL(fileURLWithPath: localAppData + "\\Microsoft\\WindowsApps", isDirectory: true))
            }
            dirs.append(home.appendingPathComponent(".cargo/bin", isDirectory: true))
            dirs.append(home.appendingPathComponent(".bun/bin", isDirectory: true))
            return dirs
        }
    }

    static func existsInCandidateDirectories(_ command: String, platform: any PlatformAdapter) -> Bool {
        let names: [String]
        if platform.platform == .windows {
            let lower = command.lowercased()
            let hasKnownExt = windowsPathext.contains { lower.hasSuffix($0.lowercased()) }
            names = hasKnownExt ? [command] : [command] + windowsPathext.map { command + $0.lowercased() }
        } else {
            names = [command]
        }
        for directory in candidateDirectories(for: platform) {
            for name in names {
                let candidate = directory.appendingPathComponent(name, isDirectory: false)
                if isRegularExecutableFile(at: candidate, platform: platform) {
                    return true
                }
            }
        }
        return false
    }

    /// 检查路径是否为常规文件，或指向常规文件的有效符号链接（如 Homebrew `/opt/homebrew/bin/npx -> ../Cellar/...`）。
    /// 拒绝目录、悬空链接与特殊节点，且绝不执行目标文件。
    static func isRegularExecutableFile(at url: URL, platform: any PlatformAdapter) -> Bool {
        guard let identity = try? platform.identity(at: url) else { return false }
        if identity.kind == .regular { return true }
        if identity.kind == .symlink {
            let resolved = platform.resolveSymlinks(at: url)
            guard let targetIdentity = try? platform.identity(at: resolved) else { return false }
            return targetIdentity.kind == .regular
        }
        return false
    }
}
