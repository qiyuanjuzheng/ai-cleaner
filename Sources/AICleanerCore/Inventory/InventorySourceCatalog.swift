#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Merges built-in and active plugin inventory declarations and enforces the three validation gates
/// (structure, naming/format, and location/on-disk node kind) before any inventory scanner reads disk.
public enum InventorySourceCatalog {
    /// Standalone shared skills library client ID (`{home}/.agents/skills`). Never disabled by `disabledBuiltInIDs`.
    public static let sharedLibraryClientID = "agents"

    private struct BuiltInInventoryEntry: Decodable {
        let clientId: String
        let platform: String
        let kind: InventorySourceKind
        let root: String
        let relativePath: String
        let format: MCPConfigFormat?
        let servers: [String]?
    }

    private struct CandidateSource {
        let clientID: String
        let kind: InventorySourceKind
        let rawPath: String
        let format: MCPConfigFormat?
        let servers: [String]?
        let trust: InventoryTrustTier
    }

    private static let blockedMCPFilenames: Set<String> = [
        "auth.json",
        "credentials.json",
        "oauth_creds.json",
        "google_accounts.json",
        "token.json",
        "tokens.json",
        "secrets.json",
        "secret.json",
        ".env",
        ".netrc",
        ".npmrc",
        ".pypirc",
        "cookies",
        "local state",
        "login data",
        "login data for account",
        "id_rsa",
        "id_ed25519"
    ]

    private static let blockedMCPPrefixes = [".env.", "auth.json."]

    private static let blockedMCPExtensions = [
        ".db", ".sqlite", ".sqlite3", ".db-wal", ".db-shm", ".db-journal", ".env"
    ]

    /// Resolves and validates all built-in and active plugin inventory sources for `platform`.
    public static func resolve(
        platform: any PlatformAdapter,
        safetyGuard: SafetyGuard,
        disabledBuiltInIDs: Set<String> = [],
        plugins: [InstalledPluginSnapshot] = []
    ) -> (accepted: [ResolvedInventorySource], rejected: [RejectedInventorySource]) {
        var candidates: [CandidateSource] = []

        // 1. Built-in sources for the current platform (including shared "agents" library).
        let builtInEntries = decodeBuiltInEntries()
        for entry in builtInEntries where entry.platform == platform.platform.rawValue {
            if entry.clientId != sharedLibraryClientID && disabledBuiltInIDs.contains(entry.clientId) {
                continue
            }
            candidates.append(
                CandidateSource(
                    clientID: entry.clientId,
                    kind: entry.kind,
                    rawPath: "{\(entry.root)}/\(entry.relativePath)",
                    format: entry.format,
                    servers: entry.servers,
                    trust: .builtIn
                )
            )
        }

        // 2. Active, enabled plugin sources.
        for plugin in plugins where plugin.enabled && plugin.status == .active {
            let effectiveClientID: String
            switch plugin.kind {
            case .client:
                effectiveClientID = plugin.id
            case .extension:
                effectiveClientID = plugin.extendsClientID ?? plugin.id
                if effectiveClientID != sharedLibraryClientID && disabledBuiltInIDs.contains(effectiveClientID) {
                    continue
                }
            }

            let trust: InventoryTrustTier = (plugin.tampered || plugin.trustTier == .localUnverified)
                ? .localUnverified
                : .officialRegistry

            for declared in plugin.inventorySources {
                candidates.append(
                    CandidateSource(
                        clientID: effectiveClientID,
                        kind: declared.kind,
                        rawPath: declared.path,
                        format: declared.format,
                        servers: declared.servers,
                        trust: trust
                    )
                )
            }
        }

        var accepted: [ResolvedInventorySource] = []
        var rejected: [RejectedInventorySource] = []
        var seenKeys: Set<String> = []
        var seenCanonicalKeys: Set<String> = []

        for candidate in candidates {
            switch validate(candidate, platform: platform, safetyGuard: safetyGuard) {
            case let .failure(rejection):
                rejected.append(rejection)
            case let .success(resolvedURL):
                let normalizedPath = PlatformPath.normalize(resolvedURL)
                let comparisonKey = PlatformPath.comparisonKey(
                    normalizedPath,
                    caseInsensitive: platform.pathsAreCaseInsensitive
                )
                let dedupeKey = "\(candidate.kind.rawValue)|\(comparisonKey)"
                guard !seenKeys.contains(dedupeKey) else {
                    continue
                }

                var canonicalDedupeKey: String?
                if (try? platform.identity(at: resolvedURL)) != nil {
                    let canonicalPath = PlatformPath.normalize(platform.resolveSymlinks(at: resolvedURL))
                    let canonicalKey = PlatformPath.comparisonKey(
                        canonicalPath,
                        caseInsensitive: platform.pathsAreCaseInsensitive
                    )
                    let key = "\(candidate.kind.rawValue)|\(canonicalKey)"
                    if seenCanonicalKeys.contains(key) {
                        continue
                    }
                    canonicalDedupeKey = key
                }

                seenKeys.insert(dedupeKey)
                if let canonicalDedupeKey {
                    seenCanonicalKeys.insert(canonicalDedupeKey)
                }

                let sourceID = CoreSHA256.hexDigest(
                    of: Data("inventory-source|\(candidate.clientID)|\(candidate.kind.rawValue)|\(comparisonKey)".utf8)
                )
                accepted.append(
                    ResolvedInventorySource(
                        sourceID: sourceID,
                        clientID: candidate.clientID,
                        kind: candidate.kind,
                        url: resolvedURL,
                        format: candidate.format,
                        servers: candidate.servers ?? [],
                        trust: candidate.trust,
                        allowsCleanup: candidate.trust.allowsCleanup
                    )
                )
            }
        }

        return (accepted: accepted, rejected: rejected)
    }

    // MARK: - Three-Gate Validation

    private enum ValidationResult {
        case success(URL)
        case failure(RejectedInventorySource)
    }

    private static func validate(
        _ candidate: CandidateSource,
        platform: any PlatformAdapter,
        safetyGuard: SafetyGuard
    ) -> ValidationResult {
        // Gate 1: Structure (placeholder, relative path safety, no wildcards)
        guard (4...260).contains(candidate.rawPath.count),
              let parsed = parsePlaceholderPath(candidate.rawPath) else {
            return .failure(
                makeRejection(
                    candidate,
                    reason: "盘点路径格式无效：\(candidate.rawPath)",
                    key: "inventory.source.rejected.invalidStructure"
                )
            )
        }

        guard allowedRoots(for: platform.platform).contains(parsed.root),
              let placeholder = PathPlaceholder(rawValue: parsed.root) else {
            return .failure(
                makeRejection(
                    candidate,
                    reason: "当前平台不支持路径占位符「{\(parsed.root)}」：\(candidate.rawPath)",
                    key: "inventory.source.rejected.unsupportedPlaceholder",
                    extraParams: ["placeholder": .string(parsed.root)]
                )
            )
        }

        guard !parsed.relativePath.contains("*"),
              isSafeRelativePath(parsed.relativePath, platform: platform.platform) else {
            return .failure(
                makeRejection(
                    candidate,
                    reason: "盘点相对路径不安全或包含通配符：\(candidate.rawPath)",
                    key: "inventory.source.rejected.unsafeRelativePath"
                )
            )
        }

        guard let baseURL = platform.resolve(placeholder) else {
            return .failure(
                makeRejection(
                    candidate,
                    reason: "无法解析路径占位符「{\(parsed.root)}」：\(candidate.rawPath)",
                    key: "inventory.source.rejected.unresolvablePlaceholder",
                    extraParams: ["placeholder": .string(parsed.root)]
                )
            )
        }

        // Gate 2: Naming & Format
        let components = parsed.relativePath.split(separator: "/").map(String.init)
        guard let lastComponentRaw = components.last, !lastComponentRaw.isEmpty else {
            return .failure(
                makeRejection(
                    candidate,
                    reason: "盘点路径缺少末级名称：\(candidate.rawPath)",
                    key: "inventory.source.rejected.invalidStructure"
                )
            )
        }
        let lastComponent = lastComponentRaw.lowercased()

        switch candidate.kind {
        case .skillsRoot:
            guard candidate.format == nil, (candidate.servers ?? []).isEmpty else {
                return .failure(
                    makeRejection(
                        candidate,
                        reason: "skillsRoot 源不得包含 format 或 servers 字段：\(candidate.rawPath)",
                        key: "inventory.source.rejected.invalidSkillsRootDeclaration"
                    )
                )
            }
            guard lastComponent == "skills" else {
                return .failure(
                    makeRejection(
                        candidate,
                        reason: "skillsRoot 末级目录名必须为 skills：\(candidate.rawPath)",
                        key: "inventory.source.rejected.invalidSkillsRootName"
                    )
                )
            }

        case .mcpConfig:
            guard let format = candidate.format,
                  let servers = candidate.servers,
                  (1...8).contains(servers.count),
                  servers.allSatisfy(isValidMCPServersPath) else {
                return .failure(
                    makeRejection(
                        candidate,
                        reason: "mcpConfig 缺少有效的 format 或 servers 声明：\(candidate.rawPath)",
                        key: "inventory.source.rejected.invalidMCPDeclaration"
                    )
                )
            }
            guard !isBlockedMCPFilename(lastComponent) else {
                return .failure(
                    makeRejection(
                        candidate,
                        reason: "mcpConfig 命中凭据或数据库文件名黑名单：\(candidate.rawPath)",
                        key: "inventory.source.rejected.blockedFilename"
                    )
                )
            }
            guard matchesMCPExtension(lastComponent, format: format) else {
                return .failure(
                    makeRejection(
                        candidate,
                        reason: "mcpConfig 文件扩展名与格式「\(format.rawValue)」不匹配：\(candidate.rawPath)",
                        key: "inventory.source.rejected.extensionMismatch",
                        extraParams: ["format": .string(format.rawValue)]
                    )
                )
            }
        }

        // Construct resolved URL from baseURL + validated relative components.
        var resolvedURL = baseURL
        for (index, component) in components.enumerated() {
            let isLast = index == components.count - 1
            let isDir = isLast ? (candidate.kind == .skillsRoot) : true
            resolvedURL = resolvedURL.appendingPathComponent(component, isDirectory: isDir)
        }
        resolvedURL = resolvedURL.standardizedFileURL

        // Gate 3: Location (SafetyGuard.validateBuiltInContainer — explicitly NOT validateEntry)
        // & On-disk node kind check (reject symlinks, reparse points, special nodes, wrong kind).
        let locationDecision = safetyGuard.validateBuiltInContainer(resolvedURL)
        if !locationDecision.isAllowed {
            let reason = locationDecision.blockReason ?? "盘点路径位于受保护目录：\(candidate.rawPath)"
            let message = locationDecision.localizedReason ?? LocalizedMessage(
                key: "inventory.source.rejected.unsafeLocation",
                params: ["path": .string(candidate.rawPath)]
            )
            return .failure(
                RejectedInventorySource(
                    clientID: candidate.clientID,
                    kind: candidate.kind,
                    rawPath: candidate.rawPath,
                    reason: reason,
                    reasonMessage: message
                )
            )
        }

        if let identity = try? platform.identity(at: resolvedURL) {
            if identity.kind.isLinkOrReparsePoint || identity.kind.isSpecialNode {
                return .failure(
                    makeRejection(
                        candidate,
                        reason: "盘点路径是符号链接、重解析点或特殊节点，已拒绝：\(candidate.rawPath)",
                        key: "inventory.source.rejected.symlinkOrSpecial"
                    )
                )
            }
            switch candidate.kind {
            case .skillsRoot where identity.kind != .directory:
                return .failure(
                    makeRejection(
                        candidate,
                        reason: "skillsRoot 路径不是目录：\(candidate.rawPath)",
                        key: "inventory.source.rejected.notDirectory"
                    )
                )
            case .mcpConfig where identity.kind != .regular:
                return .failure(
                    makeRejection(
                        candidate,
                        reason: "mcpConfig 路径不是常规文件：\(candidate.rawPath)",
                        key: "inventory.source.rejected.notRegularFile"
                    )
                )
            default:
                break
            }
        }

        return .success(resolvedURL)
    }

    // MARK: - Helpers

    private static func decodeBuiltInEntries() -> [BuiltInInventoryEntry] {
        let data = Data(EmbeddedBuiltInRules.inventory.utf8)
        return (try? JSONDecoder().decode([BuiltInInventoryEntry].self, from: data)) ?? []
    }

    private static func allowedRoots(for platform: PlatformKind) -> Set<String> {
        switch platform {
        case .macos:
            return ["home", "tmp", "appSupport", "caches", "logs"]
        case .windows:
            return ["home", "tmp", "appData", "localAppData"]
        case .linux:
            return ["home", "tmp", "xdgConfig", "xdgCache", "xdgData"]
        }
    }

    private static func parsePlaceholderPath(_ raw: String) -> (root: String, relativePath: String)? {
        guard raw.hasPrefix("{"), let closeIndex = raw.firstIndex(of: "}") else {
            return nil
        }
        let rootStart = raw.index(after: raw.startIndex)
        let rootSlice = raw[rootStart..<closeIndex]
        guard !rootSlice.isEmpty,
              rootSlice.utf8.allSatisfy({ ($0 >= 0x41 && $0 <= 0x5A) || ($0 >= 0x61 && $0 <= 0x7A) }) else {
            return nil
        }
        let afterBrace = raw.index(after: closeIndex)
        guard afterBrace < raw.endIndex, raw[afterBrace] == "/" else {
            return nil
        }
        let relStart = raw.index(after: afterBrace)
        guard relStart < raw.endIndex else {
            return nil
        }
        return (String(rootSlice), String(raw[relStart...]))
    }

    private static func isSafeRelativePath(_ relativePath: String, platform: PlatformKind) -> Bool {
        guard !relativePath.isEmpty else { return false }
        let components = relativePath.split(separator: "/", omittingEmptySubsequences: false)
        guard !components.isEmpty else { return false }

        for component in components {
            if component.isEmpty || component == "." || component == ".." {
                return false
            }
            for byte in component.utf8 {
                if byte < 0x20 || byte == 0x7E || byte == 0x5C || byte == 0x7B || byte == 0x7D || byte == 0x3A {
                    // Control chars, '~', '\\', '{', '}', ':'
                    return false
                }
            }
            if platform == .windows {
                if component.hasSuffix(" ") || component.hasSuffix(".") {
                    return false
                }
                for byte in component.utf8 {
                    if byte == 0x2A || byte == 0x3F || byte == 0x3C || byte == 0x3E || byte == 0x7C || byte == 0x22 {
                        // '*', '?', '<', '>', '|', '"'
                        return false
                    }
                }
            }
        }
        return true
    }

    private static func isBlockedMCPFilename(_ lowercasedFilename: String) -> Bool {
        if blockedMCPFilenames.contains(lowercasedFilename) {
            return true
        }
        if blockedMCPPrefixes.contains(where: { lowercasedFilename.hasPrefix($0) }) {
            return true
        }
        return blockedMCPExtensions.contains(where: { lowercasedFilename.hasSuffix($0) })
    }

    private static func matchesMCPExtension(_ lowercasedFilename: String, format: MCPConfigFormat) -> Bool {
        switch format {
        case .json:
            return lowercasedFilename.hasSuffix(".json")
        case .jsonc:
            return lowercasedFilename.hasSuffix(".json") || lowercasedFilename.hasSuffix(".jsonc")
        case .toml:
            return lowercasedFilename.hasSuffix(".toml")
        }
    }

    /// Validates `^[A-Za-z0-9_-]+(\.([A-Za-z0-9_-]+|\*))*$` with at most one `*` wildcard segment.
    private static func isValidMCPServersPath(_ expr: String) -> Bool {
        func isIdentifierByte(_ byte: UInt8) -> Bool {
            (0x30...0x39).contains(byte)
                || (0x41...0x5A).contains(byte)
                || (0x61...0x7A).contains(byte)
                || byte == 0x5F // '_'
                || byte == 0x2D // '-'
        }
        let segments = expr.split(separator: ".", omittingEmptySubsequences: false)
        guard let first = segments.first, !first.isEmpty, first.utf8.allSatisfy(isIdentifierByte) else {
            return false
        }
        var wildcardCount = 0
        for segment in segments.dropFirst() {
            if segment == "*" {
                wildcardCount += 1
                if wildcardCount > 1 {
                    return false
                }
            } else if segment.isEmpty || !segment.utf8.allSatisfy(isIdentifierByte) {
                return false
            }
        }
        return true
    }

    private static func makeRejection(
        _ candidate: CandidateSource,
        reason: String,
        key: String,
        extraParams: [String: LocalizedParam] = [:]
    ) -> RejectedInventorySource {
        var params = extraParams
        params["path"] = .string(candidate.rawPath)
        return RejectedInventorySource(
            clientID: candidate.clientID,
            kind: candidate.kind,
            rawPath: candidate.rawPath,
            reason: reason,
            reasonMessage: LocalizedMessage(key: key, params: params)
        )
    }
}
