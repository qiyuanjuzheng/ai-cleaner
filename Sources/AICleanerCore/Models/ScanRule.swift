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
    /// 代理平台生成的任务工作区（`path` 为含 `*` 通配段的工作区根模式）：
    /// 以标记文件识别任务目录，跳过运行中任务，只认领工具链自有的构建产物目录
    case taskWorkspaces
}

/// 单条可扫描目录规则
public struct ScanRule: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let displayName: String
    /// 相对于用户主目录的路径（如 `.claude/debug`），或绝对路径（自定义目录）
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
    /// 仅 `taskWorkspaces` 模式：任务目录元数据标记文件（如 `.gc_meta.json`），存在且可解析才算已结束
    public let taskMetaFile: String?
    /// 仅 `taskWorkspaces` 模式：元数据中「任务完成时间」的键名（如 `completed_at`）
    public let completedAtKey: String?
    /// 仅 `taskWorkspaces` 模式：任务活跃锁文件（如 `.task_lock`），被 flock 持有则整目录跳过
    public let taskLockFile: String?
    /// 仅 `taskWorkspaces` 模式：任务目录内实际存放检出的子目录名（如 `workdir`），为空则搜索任务目录本身
    public let workdirName: String?
    /// 仅 `taskWorkspaces` 模式：认领的工具链自有产物目录名（必填，如 `node_modules`/`target`/`.build`）
    public let artifactDirNames: [String]
    /// 仅 `taskWorkspaces` 模式：搜索产物时不深入的目录名（默认 `.git`）
    public let prunedDirNames: [String]
    /// 仅 `taskWorkspaces` 模式：任务目录发现与产物搜索的最大深度（默认 6）
    public let maxSearchDepth: Int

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
        taskMetaFile: String? = nil,
        completedAtKey: String? = nil,
        taskLockFile: String? = nil,
        workdirName: String? = nil,
        artifactDirNames: [String] = [],
        prunedDirNames: [String] = [".git"],
        maxSearchDepth: Int = 6
    ) {
        self.id = id
        self.displayName = displayName
        self.path = path
        self.category = category
        self.mode = mode
        self.recommendation = recommendation ?? Self.defaultRecommendation(for: category)
        self.explanation = explanation
        self.allowedFileSuffixes = allowedFileSuffixes
        self.isSessionArchive = isSessionArchive
        self.taskMetaFile = taskMetaFile
        self.completedAtKey = completedAtKey
        self.taskLockFile = taskLockFile
        self.workdirName = workdirName
        self.artifactDirNames = artifactDirNames
        self.prunedDirNames = prunedDirNames
        self.maxSearchDepth = maxSearchDepth
    }

    /// 基于给定的用户主目录解析实际文件系统路径
    public func resolveURL(homeDirectory: URL) -> URL {
        if PlatformPath.isAbsolute(path) {
            return URL(fileURLWithPath: path).standardizedFileURL
        }
        if path.hasPrefix("~/") {
            let suffix = String(path.dropFirst(2))
            return homeDirectory.appendingPathComponent(suffix).standardizedFileURL
        }
        return homeDirectory.appendingPathComponent(path).standardizedFileURL
    }
}

extension ScanRule {
    private enum CodingKeys: String, CodingKey {
        case id, displayName, path, category, mode, recommendation, explanation
        case allowedFileSuffixes, isSessionArchive
        case taskMetaFile, completedAtKey, taskLockFile, workdirName
        case artifactDirNames, prunedDirNames, maxSearchDepth
    }

    /// 手写解码：旧版本规则数据缺少 taskWorkspaces 相关字段时按默认值兜底。
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        displayName = try container.decode(String.self, forKey: .displayName)
        path = try container.decode(String.self, forKey: .path)
        category = try container.decode(ScanCategory.self, forKey: .category)
        mode = try container.decode(ScanTargetMode.self, forKey: .mode)
        recommendation = try container.decodeIfPresent(CleanupRecommendation.self, forKey: .recommendation)
            ?? Self.defaultRecommendation(for: category)
        explanation = try container.decode(String.self, forKey: .explanation)
        allowedFileSuffixes = try container.decodeIfPresent([String].self, forKey: .allowedFileSuffixes) ?? []
        isSessionArchive = try container.decodeIfPresent(Bool.self, forKey: .isSessionArchive)
        taskMetaFile = try container.decodeIfPresent(String.self, forKey: .taskMetaFile)
        completedAtKey = try container.decodeIfPresent(String.self, forKey: .completedAtKey)
        taskLockFile = try container.decodeIfPresent(String.self, forKey: .taskLockFile)
        workdirName = try container.decodeIfPresent(String.self, forKey: .workdirName)
        artifactDirNames = try container.decodeIfPresent([String].self, forKey: .artifactDirNames) ?? []
        prunedDirNames = try container.decodeIfPresent([String].self, forKey: .prunedDirNames) ?? [".git"]
        maxSearchDepth = try container.decodeIfPresent(Int.self, forKey: .maxSearchDepth) ?? 6
    }

    static func defaultRecommendation(for category: ScanCategory) -> CleanupRecommendation {
        switch category {
        case .cache, .temporary, .logs: .recommended
        case .sessions, .custom: .reviewSuggested
        case .protectedData: .notRecommended
        }
    }
}
