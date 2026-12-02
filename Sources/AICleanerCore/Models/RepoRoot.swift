#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 用户显式配置的只读代码扫描根目录（仅用于浅层发现 Git 仓库及其内部的 AI Worktree，绝不清理目录或源码本身）。
public struct RepoRoot: Identifiable, Codable, Hashable, Sendable {
    public let id: UUID
    public let displayName: String
    /// 规范化后的目录绝对路径
    public let path: String
    public let addedAt: Date

    public var url: URL {
        URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
    }

    public init(
        id: UUID = UUID(),
        displayName: String,
        path: String,
        addedAt: Date = Date()
    ) {
        self.id = id
        self.displayName = displayName
        self.path = PlatformPath.normalize(path)
        self.addedAt = addedAt
    }
}
