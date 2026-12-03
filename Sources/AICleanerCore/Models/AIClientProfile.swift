#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// `/tmp` 与系统用户临时目录顶层条目的命名匹配规则（大小写不敏感）
public enum TempSignatureMatcher: Codable, Hashable, Sendable {
    case exact(String)
    case prefix(String)
    case prefixAndSuffix(String, String)

    /// 规范化为小写后的匹配检查（调用方传入的 `lowerName` 应已小写化）
    public func matches(lowercasedName lowerName: String) -> Bool {
        switch self {
        case let .exact(expected):
            return lowerName == expected.lowercased()
        case let .prefix(prefix):
            return lowerName.hasPrefix(prefix.lowercased())
        case let .prefixAndSuffix(prefix, suffix):
            return lowerName.hasPrefix(prefix.lowercased()) && lowerName.hasSuffix(suffix.lowercased())
        }
    }

    /// 特异性排序权重（值越大越优先匹配，确保如 `claude-desktop` 始终优先于 `claude-`）
    public var specificityRank: (Int, Int) {
        switch self {
        case let .exact(expected):
            return (3, expected.count)
        case let .prefixAndSuffix(prefix, suffix):
            return (2, prefix.count + suffix.count)
        case let .prefix(prefix):
            return (1, prefix.count)
        }
    }

    /// 面向 UI 展示的简明通配符形式（如 `opencode`、`codex-*`、`pi-bash-*.log`）
    public var displayPattern: String {
        switch self {
        case let .exact(expected):
            return expected
        case let .prefix(prefix):
            return "\(prefix)*"
        case let .prefixAndSuffix(prefix, suffix):
            return "\(prefix)*\(suffix)"
        }
    }

    private enum CodingKeys: String, CodingKey {
        case exact, prefix, suffix
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let exact = try container.decodeIfPresent(String.self, forKey: .exact)
        let prefix = try container.decodeIfPresent(String.self, forKey: .prefix)
        let suffix = try container.decodeIfPresent(String.self, forKey: .suffix)

        if let exact, prefix == nil, suffix == nil {
            self = .exact(exact.lowercased())
        } else if let prefix, exact == nil {
            if let suffix {
                self = .prefixAndSuffix(prefix.lowercased(), suffix.lowercased())
            } else {
                self = .prefix(prefix.lowercased())
            }
        } else {
            throw DecodingError.dataCorrupted(
                DecodingError.Context(
                    codingPath: decoder.codingPath,
                    debugDescription: "TempSignatureMatcher must specify either 'exact' or 'prefix' (with optional 'suffix')"
                )
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .exact(expected):
            try container.encode(expected, forKey: .exact)
        case let .prefix(prefix):
            try container.encode(prefix, forKey: .prefix)
        case let .prefixAndSuffix(prefix, suffix):
            try container.encode(prefix, forKey: .prefix)
            try container.encode(suffix, forKey: .suffix)
        }
    }
}

/// AI 客户端（或自定义目录 / 系统临时目录分组）的规则配置画像
public struct AIClientProfile: Identifiable, Codable, Hashable, Sendable {
    public enum ProfileKind: String, Codable, Hashable, Sendable {
        case builtInClient
        case otherAITemp
        case unattributedTemp
        case customDirectory
        case genericWorktrees
    }

    public let id: String
    public let name: String
    public let symbolName: String
    public let accentToken: String
    public let description: String
    /// 明确告知用户该客户端哪些关键数据被保护排除
    public let protectedSummary: String
    public let rules: [ScanRule]
    public let tempSignatures: [TempSignatureMatcher]
    public let isCustom: Bool
    public let customDirectoryID: UUID?
    public let kind: ProfileKind
    /// Repository-relative containers for this client's registered Git worktrees.
    public let repoWorktreePaths: [String]
    public let projectSpaceHints: [ProjectSpaceHint]
    public let tempLockMarkers: [String]
    let sessionIndexAdapter: String?

    public init(
        id: String,
        name: String,
        symbolName: String,
        accentToken: String,
        description: String,
        protectedSummary: String,
        rules: [ScanRule],
        tempSignatures: [TempSignatureMatcher] = [],
        isCustom: Bool = false,
        customDirectoryID: UUID? = nil,
        kind: ProfileKind? = nil,
        repoWorktreePaths: [String] = [],
        projectSpaceHints: [ProjectSpaceHint] = [],
        tempLockMarkers: [String] = [],
        sessionIndexAdapter: String? = nil
    ) {
        self.id = id
        self.name = name
        self.symbolName = symbolName
        self.accentToken = accentToken
        self.description = description
        self.protectedSummary = protectedSummary
        self.rules = rules
        self.tempSignatures = tempSignatures
        self.isCustom = isCustom
        self.customDirectoryID = customDirectoryID
        self.kind = kind ?? (isCustom ? .customDirectory : .builtInClient)
        self.repoWorktreePaths = repoWorktreePaths
        self.projectSpaceHints = projectSpaceHints
        self.tempLockMarkers = tempLockMarkers
        self.sessionIndexAdapter = sessionIndexAdapter
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, symbolName, accentToken, description, protectedSummary, rules, tempSignatures, isCustom, customDirectoryID, kind
        case repoWorktreePaths, projectSpaceHints, tempLockMarkers, sessionIndexAdapter
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try container.decode(String.self, forKey: .id)
        self.name = try container.decode(String.self, forKey: .name)
        self.symbolName = try container.decode(String.self, forKey: .symbolName)
        self.accentToken = try container.decode(String.self, forKey: .accentToken)
        self.description = try container.decode(String.self, forKey: .description)
        self.protectedSummary = try container.decode(String.self, forKey: .protectedSummary)
        self.rules = try container.decode([ScanRule].self, forKey: .rules)
        self.tempSignatures = try container.decodeIfPresent([TempSignatureMatcher].self, forKey: .tempSignatures) ?? []
        let isCustom = try container.decode(Bool.self, forKey: .isCustom)
        self.isCustom = isCustom
        self.customDirectoryID = try container.decodeIfPresent(UUID.self, forKey: .customDirectoryID)
        self.kind = try container.decodeIfPresent(ProfileKind.self, forKey: .kind)
            ?? (isCustom ? .customDirectory : .builtInClient)
        self.sessionIndexAdapter = try container.decodeIfPresent(String.self, forKey: .sessionIndexAdapter)
        self.tempLockMarkers = try container.decodeIfPresent([String].self, forKey: .tempLockMarkers) ?? []
        self.projectSpaceHints = try container.decodeIfPresent([ProjectSpaceHint].self, forKey: .projectSpaceHints) ?? []
        self.repoWorktreePaths = try container.decodeIfPresent([String].self, forKey: .repoWorktreePaths) ?? []
    }
}

/// 用户自定义的扫描目录配置
public struct CustomScanDirectory: Identifiable, Codable, Hashable, Sendable {
    public let id: UUID
    public var displayName: String
    public var path: String
    public var category: ScanCategory
    public var mode: ScanTargetMode
    public var createdAt: Date

    public init(
        id: UUID = UUID(),
        displayName: String,
        path: String,
        category: ScanCategory = .custom,
        mode: ScanTargetMode = .children,
        createdAt: Date = Date()
    ) {
        self.id = id
        self.displayName = displayName
        self.path = PlatformPath.normalize(path)
        self.category = category
        self.mode = mode
        self.createdAt = createdAt
    }

    public func toClientProfile() -> AIClientProfile {
        let rule = ScanRule(
            id: "custom-rule-\(id.uuidString)",
            displayName: displayName,
            path: path,
            category: category,
            mode: mode,
            explanation: category.safetyDescription
        )
        return AIClientProfile(
            id: "custom-\(id.uuidString)",
            name: displayName,
            symbolName: "folder.badge.plus",
            accentToken: "custom",
            description: "用户自定义扫描目录：\(path)",
            protectedSummary: "已启用安全防护，自动跳过登录凭据、私钥、核心配置与主数据库文件。",
            rules: [rule],
            isCustom: true,
            customDirectoryID: id
        )
    }
}
