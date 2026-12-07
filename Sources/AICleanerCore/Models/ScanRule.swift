#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 规则的扫描粒度
public enum ScanTargetMode: String, Codable, Hashable, Sendable {
    /// 将目标目录作为一个整体条目展示与移入废纸篓（适合应用缓存、GPUCache、Crashpad 等）
    case directory
    /// 展开目标目录的一级子项逐条展示与勾选（适合离散日志目录、扁平会话目录与用户自定义目录）
    case children
    /// 按「项目/工作区目录 → 单条会话文件或会话子目录」两层结构展开（如 Claude Code ~/.claude/projects、Pi ~/.pi/agent/sessions）
    case projectSessions
    /// 递归枚举嵌套日期/层级目录中的单条会话文件（如 Codex ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl）
    case recursiveFiles
    /// 按标记文件与受控层级展开隔离任务沙箱与 Git worktree 目录（如 Multica ~/multica_workspaces*、Codex/Cursor worktrees）
    case taskWorkspaces
}

/// 规则适用的安全校验档位
public enum RuleSafetyProfile: String, Codable, Hashable, Sendable {
    /// 默认严格策略：保护凭据、核心配置、主数据库及代码仓目录
    case standard
    /// 已通过 marker 校验的隔离任务沙箱策略：保留系统硬保护与锁/重解析点校验，放行代码仓内部文件与指向外部配置的软链本身
    case ephemeralWorkspace
    /// 仅由仓库内 worktree 扫描器使用，保留常规保护并精确放行根目录的 Git 指针。
    case repoWorktree
    /// 仅用于「技能与 MCP」盘点清理：放行已校验 skills 根下、目标已不存在的悬空符号链接本身（macOS / Linux）。
    /// 不跟随链接；Windows 上仍走重解析点保护拒绝。真实目录在该档位下按 `.standard` 原规则处理。
    case skillMount
    /// 仅用于「技能与 MCP」重复 Skill 副本清理：仅对已校验 `skillMountRoots` 的直接子目录生效。
    /// 保留全部硬保护（凭据、`.env`、私钥、主数据库、锁、越界符号链接、Windows 重解析点/隐藏文件），
    /// 仅跳过面向普通缓存扫描的软保护文件名（如 `.github/ISSUE_TEMPLATE/config.yml`、`references/memory.md`）。
    case skillCopy
    /// 仅用于开发者工具缓存与已校验 Cargo `target/` 目录清理：
    /// 保留目标根 `validateTarget` 校验、不可穿透符号链接/Windows 重解析点/隐藏系统文件、特殊系统节点、跨挂载卷、
    /// 系统凭据目录（`.ssh`/`.gnupg`/`keychains`）、`.sock` 与活跃文件锁等硬安全护栏；
    /// 仅在遍历后代时豁免面向 AI 客户端用户数据的启发式拦截（`.git`、`commands`/`hooks`/`plugins`、
    /// `config.toml`/`settings.json`、`*.db`、`password`/`secret` 关键词、`.pem`/`.key`、`.env` 等）。
    case devCache
}

/// 声明式会话提示词与工具结果标题抽取配置（由 `rules/*.json` 驱动，避免在核心代码中硬编码客户端提示词模板）
public struct PromptExtractionRule: Codable, Hashable, Sendable {
    /// 需要剥离的系统包装提示词开头前缀
    public let boilerplatePrefixes: [String]
    /// 单行键值型标题标记（例如 `"Title:"`、`"Autopilot title:"`）
    public let inlineMarkers: [String]
    /// 块级用户内容标记（例如 `"User message:"`、`"Trigger comment:"`）
    public let blockMarkers: [String]
    /// 从工具返回 JSON 中提取标题的字段名（例如 `["title"]`）
    public let toolResultTitleFields: [String]
    /// 判定工具返回 JSON 属于任务/工单元数据的上下文特征键（例如 `["identifier", "issue_number", "workspace_id"]`）
    public let toolResultContextKeys: [String]

    public init(
        boilerplatePrefixes: [String] = [],
        inlineMarkers: [String] = [],
        blockMarkers: [String] = [],
        toolResultTitleFields: [String] = [],
        toolResultContextKeys: [String] = []
    ) {
        self.boilerplatePrefixes = boilerplatePrefixes
        self.inlineMarkers = inlineMarkers
        self.blockMarkers = blockMarkers
        self.toolResultTitleFields = toolResultTitleFields
        self.toolResultContextKeys = toolResultContextKeys
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.boilerplatePrefixes = try container.decodeIfPresent([String].self, forKey: .boilerplatePrefixes) ?? []
        self.inlineMarkers = try container.decodeIfPresent([String].self, forKey: .inlineMarkers) ?? []
        self.blockMarkers = try container.decodeIfPresent([String].self, forKey: .blockMarkers) ?? []
        self.toolResultTitleFields = try container.decodeIfPresent([String].self, forKey: .toolResultTitleFields) ?? []
        self.toolResultContextKeys = try container.decodeIfPresent([String].self, forKey: .toolResultContextKeys) ?? []
    }
}

/// 内置任务工作区的完成标记及可选 JSON 标题字段，字段按优先级排列。
public struct WorkspaceCompletionRule: Codable, Hashable, Sendable {
    public let markerFile: String
    public let titleKeys: [String]

    public init(markerFile: String, titleKeys: [String]) {
        self.markerFile = markerFile
        self.titleKeys = titleKeys
    }
}

/// 单条可扫描目录规则
public struct ScanRule: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let displayName: String
    /// 相对于用户主目录的路径（如 `.claude/debug` 或 `multica_workspaces*`），或绝对路径（自定义目录）
    public let path: String
    public let category: ScanCategory
    public let mode: ScanTargetMode
    /// 默认清理建议等级（旧会话与归档会话在扫描时归入「按需清理」）
    public let recommendation: CleanupRecommendation
    /// 针对此条规则的中文用途与安全说明
    public let explanation: String
    /// 仅在 `recursiveFiles` 等模式下生效的文件名后缀过滤（为空表示不过滤），例如 `[".jsonl", ".jsonl.zst"]`
    public let allowedFileSuffixes: [String]
    /// 规则指向历史会话归档，即使文件最近修改也标注为已归档历史会话并归入「按需清理」。
    public let isSessionArchive: Bool?
    /// 规则使用的安全校验档位（仅经过 marker 校验的内置 `taskWorkspaces` 规则可启用 `.ephemeralWorkspace`）
    public let safetyProfile: RuleSafetyProfile
    /// `taskWorkspaces` 模式下向下发现任务目录的最大深度（1 或 2）
    public let workspaceMaxDepth: Int
    /// `taskWorkspaces` 模式下显式排除的目录名（如 `.repos`、`.skill-cache`、`.task_roots`）
    public let excludeDirNames: [String]
    /// `taskWorkspaces` 模式下是否跳过以 `.` 开头的隐藏子目录（默认 true）
    public let skipHiddenDirs: Bool
    /// `taskWorkspaces` 模式下认定为有效任务沙箱的标志文件/目录名（命中任意一个即匹配）
    public let anyMarkers: [String]
    /// 任务目录内需用 OS 级锁探测的锁文件名（如 `[".task_lock"]`）
    public let lockFiles: [String]
    /// 任务目录内关联 Git worktree 的相对子路径（如 `"workdir"` 或 `"."`）
    public let worktreeSubpath: String?
    public let workspaceCompletion: WorkspaceCompletionRule?
    /// 可选声明式会话提示词/工具结果标题抽取规则
    public let promptExtraction: PromptExtractionRule?
    public let sessionMetadata: SessionMetadataRule?
    /// 是否允许由 `UninstallPlanner` 纳入卸载清理候选项（扩展插件追加的扫描规则为 `false`，避免扩展插件影响卸载范围）
    public let includeInUninstall: Bool

    public init(
        id: String,
        displayName: String,
        path: String,
        category: ScanCategory,
        mode: ScanTargetMode = .directory,
        recommendation: CleanupRecommendation? = nil,
        explanation: String,
        allowedFileSuffixes: [String] = [],
        isSessionArchive: Bool? = nil,
        safetyProfile: RuleSafetyProfile = .standard,
        workspaceMaxDepth: Int = 2,
        excludeDirNames: [String] = [],
        skipHiddenDirs: Bool = true,
        anyMarkers: [String] = [],
        lockFiles: [String] = [],
        worktreeSubpath: String? = nil,
        workspaceCompletion: WorkspaceCompletionRule? = nil,
        promptExtraction: PromptExtractionRule? = nil,
        sessionMetadata: SessionMetadataRule? = nil,
        includeInUninstall: Bool = true
    ) {
        self.id = id
        self.displayName = displayName
        self.path = path
        self.category = category
        self.mode = mode
        if let recommendation {
            self.recommendation = recommendation
        } else {
            switch category {
            case .cache, .temporary, .logs:
                self.recommendation = .recommended
            case .sessions, .custom:
                self.recommendation = .reviewSuggested
            case .protectedData:
                self.recommendation = .notRecommended
            }
        }
        self.explanation = explanation
        self.allowedFileSuffixes = allowedFileSuffixes
        self.isSessionArchive = isSessionArchive
        self.safetyProfile = safetyProfile
        self.workspaceMaxDepth = min(max(workspaceMaxDepth, 1), 2)
        self.excludeDirNames = excludeDirNames
        self.skipHiddenDirs = skipHiddenDirs
        self.anyMarkers = anyMarkers
        self.lockFiles = lockFiles
        self.worktreeSubpath = worktreeSubpath
        self.workspaceCompletion = workspaceCompletion
        self.promptExtraction = promptExtraction
        self.sessionMetadata = sessionMetadata
        self.includeInUninstall = includeInUninstall
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case displayName
        case path
        case category
        case mode
        case recommendation
        case explanation
        case allowedFileSuffixes
        case isSessionArchive
        case safetyProfile
        case workspaceMaxDepth
        case excludeDirNames
        case skipHiddenDirs
        case anyMarkers
        case lockFiles
        case worktreeSubpath
        case workspaceCompletion
        case promptExtraction
        case sessionMetadata
        case includeInUninstall
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try container.decode(String.self, forKey: .id)
        self.displayName = try container.decode(String.self, forKey: .displayName)
        self.path = try container.decode(String.self, forKey: .path)
        self.category = try container.decode(ScanCategory.self, forKey: .category)
        self.mode = try container.decode(ScanTargetMode.self, forKey: .mode)
        self.recommendation = try container.decode(CleanupRecommendation.self, forKey: .recommendation)
        self.explanation = try container.decode(String.self, forKey: .explanation)
        self.allowedFileSuffixes = try container.decodeIfPresent([String].self, forKey: .allowedFileSuffixes) ?? []
        self.isSessionArchive = try container.decodeIfPresent(Bool.self, forKey: .isSessionArchive)
        self.safetyProfile = try container.decodeIfPresent(RuleSafetyProfile.self, forKey: .safetyProfile) ?? .standard
        self.workspaceMaxDepth = min(max(try container.decodeIfPresent(Int.self, forKey: .workspaceMaxDepth) ?? 2, 1), 2)
        self.excludeDirNames = try container.decodeIfPresent([String].self, forKey: .excludeDirNames) ?? []
        self.skipHiddenDirs = try container.decodeIfPresent(Bool.self, forKey: .skipHiddenDirs) ?? true
        self.anyMarkers = try container.decodeIfPresent([String].self, forKey: .anyMarkers) ?? []
        self.lockFiles = try container.decodeIfPresent([String].self, forKey: .lockFiles) ?? []
        self.worktreeSubpath = try container.decodeIfPresent(String.self, forKey: .worktreeSubpath)
        self.workspaceCompletion = try container.decodeIfPresent(WorkspaceCompletionRule.self, forKey: .workspaceCompletion)
        self.sessionMetadata = try container.decodeIfPresent(SessionMetadataRule.self, forKey: .sessionMetadata)
        self.promptExtraction = try container.decodeIfPresent(PromptExtractionRule.self, forKey: .promptExtraction)
        self.includeInUninstall = try container.decodeIfPresent(Bool.self, forKey: .includeInUninstall) ?? true
    }

    /// 基于给定的用户主目录解析静态代表路径（含受控后缀通配符 `*` 时剥离 `*` 用于静态安全校验）
    public func resolveURL(homeDirectory: URL) -> URL {
        let staticPath = path.replacingOccurrences(of: "*", with: "")
        return Self.resolveLiteralPath(staticPath, homeDirectory: homeDirectory)
    }

    /// 解析规则实际对应的所有磁盘路径：
    /// - 普通静态路径返回单元素数组；
    /// - 含单层受控前缀通配符（如 `multica_workspaces*` 或 `multica_workspaces*/.skill-cache`）时，
    ///   仅枚举父目录下的直接真实子目录（绝不穿透符号链接/重解析点），按前缀匹配并拼接可选子路径。
    public func resolveURLs(homeDirectory: URL, platform: any PlatformAdapter) -> [URL] {
        guard path.contains("*") else {
            return [Self.resolveLiteralPath(path, homeDirectory: homeDirectory)]
        }

        let isAbsolute = PlatformPath.isAbsolute(path)
        let normalizedRaw: String
        let baseURL: URL
        if isAbsolute {
            normalizedRaw = PlatformPath.normalize(path)
            if PlatformPath.hasWindowsDrivePrefix(normalizedRaw) {
                baseURL = URL(fileURLWithPath: String(normalizedRaw.prefix(3)), isDirectory: true)
            } else {
                baseURL = URL(fileURLWithPath: "/", isDirectory: true)
            }
        } else if path.hasPrefix("~/") {
            normalizedRaw = String(path.dropFirst(2))
            baseURL = homeDirectory
        } else {
            normalizedRaw = path
            baseURL = homeDirectory
        }

        let trimmedForSplit: Substring
        if isAbsolute && PlatformPath.hasWindowsDrivePrefix(normalizedRaw) {
            trimmedForSplit = normalizedRaw.dropFirst(3)
        } else {
            trimmedForSplit = normalizedRaw[...]
        }
        let segments = trimmedForSplit.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        let wildcardIndices = segments.indices.filter { segments[$0].contains("*") }
        guard wildcardIndices.count == 1, let wildcardIdx = wildcardIndices.first else {
            return []
        }

        let wildcardSegment = segments[wildcardIdx]
        guard wildcardSegment.hasSuffix("*"),
              wildcardSegment.filter({ $0 == "*" }).count == 1 else {
            return []
        }
        let prefix = String(wildcardSegment.dropLast())
        guard prefix.count >= 3, !prefix.hasPrefix(".") else {
            return []
        }

        var parentURL = baseURL
        for segment in segments[..<wildcardIdx] {
            parentURL = parentURL.appendingPathComponent(segment, isDirectory: true)
        }
        parentURL = parentURL.standardizedFileURL

        guard let children = try? platform.contentsOfDirectory(at: parentURL) else {
            return []
        }

        let suffixSegments = Array(segments[(wildcardIdx + 1)...])
        let caseInsensitive = platform.pathsAreCaseInsensitive
        let comparablePrefix = caseInsensitive ? prefix.lowercased() : prefix

        var matched: [URL] = []
        for childURL in children {
            guard let identity = try? platform.identity(at: childURL),
                  identity.kind == .directory else {
                continue
            }
            let name = childURL.lastPathComponent
            let comparableName = caseInsensitive ? name.lowercased() : name
            guard comparableName.hasPrefix(comparablePrefix) else {
                continue
            }

            if suffixSegments.isEmpty {
                matched.append(childURL.standardizedFileURL)
            } else {
                var candidate = childURL
                for segment in suffixSegments {
                    candidate = candidate.appendingPathComponent(segment)
                }
                let standardized = candidate.standardizedFileURL
                if (try? platform.identity(at: standardized)) != nil {
                    matched.append(standardized)
                }
            }
        }

        return matched.sorted {
            PlatformPath.normalize($0) < PlatformPath.normalize($1)
        }
    }

    private static func resolveLiteralPath(_ literalPath: String, homeDirectory: URL) -> URL {
        if PlatformPath.isAbsolute(literalPath) {
            return URL(fileURLWithPath: literalPath).standardizedFileURL
        }
        if literalPath.hasPrefix("~/") {
            let suffix = String(literalPath.dropFirst(2))
            return homeDirectory.appendingPathComponent(suffix).standardizedFileURL
        }
        return homeDirectory.appendingPathComponent(literalPath).standardizedFileURL
    }
}
