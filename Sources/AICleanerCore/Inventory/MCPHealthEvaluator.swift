#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 按 §4.1 给 MCP server 条目填只读健康判定。绝不 spawn MCP server 进程；唯一的子进程由 `CommandProbe` 负责。
public enum MCPHealthEvaluator {
    public static let totalBudget: TimeInterval = 10

    enum LauncherKind: Equatable {
        case npx, uvx, bunx, runtime, other
    }

    public static func evaluate(
        entries: [MCPServerEntry],
        platform: any PlatformAdapter,
        launcher: any ProcessLaunching,
        budget: TimeInterval = totalBudget
    ) -> [MCPServerEntry] {
        var commandsToProbe: Set<String> = []
        for entry in entries where needsProbe(entry) {
            if let command = entry.command { commandsToProbe.insert(command) }
        }
        let probeResults = CommandProbe.probeAll(commands: commandsToProbe, platform: platform, launcher: launcher, budget: budget)
        let home = platform.homeDirectory
        let needsNpxCache = entries.contains {
            $0.statusReason != "disabled" && $0.transport == .stdio && launcherKind(for: $0.command) == .npx
        }
        let cachedNpxHashDirs: [URL]? = needsNpxCache
            ? (try? platform.contentsOfDirectory(at: home.appendingPathComponent(".npm/_npx", isDirectory: true))) ?? []
            : nil
        return entries.map {
            reify($0, probeResults: probeResults, home: home, platform: platform, cachedNpxHashDirs: cachedNpxHashDirs)
        }
    }

    private static func needsProbe(_ entry: MCPServerEntry) -> Bool {
        guard entry.statusReason != "disabled", entry.transport == .stdio, let command = entry.command else { return false }
        if command.hasPrefix("/") || command.hasPrefix("~") || command.hasPrefix("./") || command.hasPrefix("../") { return false }
        if command.contains("$") || isWindowsAbsolute(command) { return false }
        return true
    }

    private static func reify(
        _ e: MCPServerEntry,
        probeResults: [String: CommandProbeOutcome],
        home: URL,
        platform: any PlatformAdapter,
        cachedNpxHashDirs: [URL]?
    ) -> MCPServerEntry {
        if e.statusReason == "disabled" { return e }

        switch e.transport {
        case .http, .sse:
            return replacing(e, status: .unknown, reason: "remoteTransport")
        case .unknown:
            return e
        case .stdio:
            break
        }

        guard let command = e.command else {
            return replacing(e, status: .unknown, reason: "probeUnavailable")
        }

        var effectiveCommand = command
        if command.hasPrefix("~") {
            guard let expanded = resolveTilde(command, home: home) else {
                return replacing(e, status: .unknown, reason: "relativeCommand")
            }
            effectiveCommand = expanded
        }

        if effectiveCommand.hasPrefix("/") || isWindowsAbsolute(effectiveCommand) {
            if isRegularFile(effectiveCommand, platform: platform) {
                return replacing(e, status: .ok, reason: nil)
            }
            return replacing(e, status: .broken, reason: "commandPathMissing")
        }

        if effectiveCommand.hasPrefix("./") || effectiveCommand.hasPrefix("../") || effectiveCommand.contains("$") {
            return replacing(e, status: .unknown, reason: "relativeCommand")
        }

        var outsidePath = false
        switch probeResults[command] {
        case .found:
            break
        case .foundOutsidePath:
            outsidePath = true
        case .notFound:
            return replacing(e, status: .broken, reason: "commandNotFound")
        case .unavailable:
            return replacing(e, status: .unknown, reason: "probeUnavailable")
        case nil:
            return replacing(e, status: .unknown, reason: "probeTimeout")
        }

        let kind = launcherKind(for: effectiveCommand)
        let status: MCPHealthStatus
        let reason: String?
        switch kind {
        case .runtime, .other:
            status = .ok
            reason = outsidePath ? "commandFoundOutsidePath" : nil
        case .npx:
            if let package = packageName(fromArgs: e.args) {
                if npxCacheContains(package, home: home, platform: platform, preloadedHashes: cachedNpxHashDirs) {
                    status = .ok
                    reason = "packageCached"
                } else {
                    status = .warn
                    reason = "packageNotCached"
                }
            } else {
                status = .ok
                reason = outsidePath ? "commandFoundOutsidePath" : nil
            }
        case .uvx, .bunx:
            if weakCacheNonEmpty(kind, home: home, platform: platform) {
                status = .ok
                reason = "launcherCacheReady"
            } else {
                status = .warn
                reason = "launcherCacheOnly"
            }
        }
        return replacing(e, status: status, reason: reason, outsidePath: outsidePath)
    }

    private static func replacing(_ e: MCPServerEntry, status: MCPHealthStatus, reason: String?, outsidePath: Bool = false) -> MCPServerEntry {
        let statusReasonMessage: LocalizedMessage? = reason.map { key in
            let params: [String: LocalizedParam]? =
                (key == "launcherCacheOnly" || key == "launcherCacheReady")
                ? ["launcher": .string(e.command ?? "")]
                : nil
            return LocalizedMessage(key: "inventory.reason.\(key)", params: params)
        }
        return MCPServerEntry(
            entryID: e.entryID,
            sourceID: e.sourceID,
            clientID: e.clientID,
            name: e.name,
            transport: e.transport,
            command: e.command,
            args: e.args,
            url: e.url,
            envKeys: e.envKeys,
            headerKeys: e.headerKeys,
            scope: e.scope,
            projectPath: e.projectPath,
            configPath: e.configPath,
            status: status,
            statusReason: reason,
            statusReasonMessage: statusReasonMessage,
            commandOutsidePath: outsidePath
        )
    }

    private static func isRegularFile(_ path: String, platform: any PlatformAdapter) -> Bool {
        CommandProbe.isRegularExecutableFile(at: URL(fileURLWithPath: path), platform: platform)
    }

    static func resolveTilde(_ command: String, home: URL) -> String? {
        if command == "~" { return PlatformPath.fileSystemPath(for: home) }
        guard command.hasPrefix("~/") else { return nil }
        return PlatformPath.fileSystemPath(for: home.appendingPathComponent(String(command.dropFirst(2))))
    }

    /// `C:\...` 或 `D:/...`；`C:tool`（驱动器相对路径）不算。
    static func isWindowsAbsolute(_ s: String) -> Bool {
        guard s.count >= 3, let first = s.first, first.isLetter else { return false }
        let index = s.index(after: s.startIndex)
        guard s[index] == ":" else { return false }
        let separator = s[s.index(after: index)]
        return separator == "\\" || separator == "/"
    }

    static func launcherKind(for command: String?) -> LauncherKind {
        guard let command else { return .other }
        let name = PlatformPath.lastPathComponent(command).lowercased()
        switch name {
        case "npx": return .npx
        case "uvx": return .uvx
        case "bunx": return .bunx
        case "node", "python", "python3", "uv", "deno", "bun": return .runtime
        default: return .other
        }
    }

    /// 跳过无值开关与带值开关（及其值），取首个非开关参数；剥 `@version`，保留 `@scope/`。
    static func packageName(fromArgs args: [String]) -> String? {
        let flagsWithValue: Set<String> = ["-p", "--package", "--packages", "-c", "--call", "--from"]
        var skipNext = false
        for arg in args {
            if skipNext {
                skipNext = false
                continue
            }
            if arg == "--" { continue }
            if arg.hasPrefix("-") {
                if flagsWithValue.contains(arg) { skipNext = true }
                continue
            }
            return stripVersion(arg)
        }
        return nil
    }

    private static func stripVersion(_ spec: String) -> String {
        if let slash = spec.lastIndex(of: "/") {
            // scoped：只剥离 `/` 之后、非起始位置的 `@`
            if let at = spec[slash...].dropFirst().firstIndex(of: "@") {
                return String(spec[..<at])
            }
            return spec
        }
        if let at = spec.firstIndex(of: "@"), at != spec.startIndex {
            return String(spec[..<at])
        }
        return spec
    }

    static func npxCacheContains(
        _ packageName: String,
        home: URL,
        platform: any PlatformAdapter,
        preloadedHashes: [URL]? = nil
    ) -> Bool {
        guard isSafeNpmPackageName(packageName) else { return false }
        let hashes: [URL]
        if let preloadedHashes {
            hashes = preloadedHashes
        } else {
            let npxRoot = home.appendingPathComponent(".npm/_npx", isDirectory: true)
            guard let listed = try? platform.contentsOfDirectory(at: npxRoot) else { return false }
            hashes = listed
        }
        for hash in hashes {
            let candidate = hash
                .appendingPathComponent("node_modules", isDirectory: true)
                .appendingPathComponent(packageName, isDirectory: true)
            if let identity = try? platform.identity(at: candidate), identity.kind == .directory {
                return true
            }
        }
        return false
    }

    /// 校验 npm 包名，防止不可信 `args` 中的 `..`、绝对路径或反斜杠跳出 `node_modules`。
    static func isSafeNpmPackageName(_ name: String) -> Bool {
        guard !name.isEmpty, !name.hasPrefix("/"), !name.hasSuffix("/"),
              !name.contains("\\"), !name.contains("\0") else {
            return false
        }
        let segments = name.split(separator: "/", omittingEmptySubsequences: false)
        guard segments.count == 1 || segments.count == 2 else { return false }
        for segment in segments {
            guard !segment.isEmpty, segment != ".", segment != ".." else { return false }
        }
        if segments.count == 2 {
            return segments[0].hasPrefix("@") && segments[0].count > 1
        }
        return true
    }

    static func weakCacheNonEmpty(_ kind: LauncherKind, home: URL, platform: any PlatformAdapter) -> Bool {
        let directory: URL
        switch kind {
        case .uvx: directory = home.appendingPathComponent(".cache/uv/archive-v0", isDirectory: true)
        case .bunx: directory = home.appendingPathComponent(".bun/install/cache", isDirectory: true)
        case .npx, .runtime, .other: return false
        }
        guard let entries = try? platform.contentsOfDirectory(at: directory) else { return false }
        return !entries.isEmpty
    }
}
