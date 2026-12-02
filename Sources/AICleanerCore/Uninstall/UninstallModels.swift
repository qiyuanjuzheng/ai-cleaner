#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 卸载计划条目的类型。
public enum UninstallEntryKind: String, Codable, Hashable, Sendable {
    case appBundle
    case binary
    case package
    case residue
    case data
}

/// 卸载计划中的单个条目：要么是一个文件系统目标，要么是一个包管理器步骤。
public struct UninstallEntry: Identifiable, Hashable, Sendable {
    public let id: String
    public let kind: UninstallEntryKind
    public let tier: UninstallTier
    public let displayName: String
    /// 文件类条目的目标路径；包管理器条目为 `nil`。
    public let url: URL?
    public let sizeBytes: Int64
    public let fileCount: Int
    public let isDirectory: Bool
    /// 包管理器条目的固定卸载步骤。
    public let packageStep: PackageUninstallStep?
    /// 预览时记录的根节点身份，执行前用于确认目标没有被替换。
    let identityToken: FileIdentityToken?

    public var isPackage: Bool { packageStep != nil }
}

/// 根节点身份（卷 + inode + 类型 + 大小 + 创建/变更锚点），用于发现预览到执行之间目标被替换。
struct FileIdentityToken: Hashable, Sendable {
    let volumeID: UInt64
    let fileID: UInt64
    let fileIDHigh: UInt64
    let kind: FileKind
    let size: Int64
    let creationAnchor: FileTimestamp?

    init(_ identity: FileIdentity) {
        volumeID = identity.volumeID
        fileID = identity.fileID
        fileIDHigh = identity.fileIDHigh
        kind = identity.kind
        size = identity.size
        creationAnchor = identity.createdTimestamp ?? identity.changedTimestamp
    }
}

/// 被安全策略或存在性检查排除、不会进入计划的条目（用于透明展示）。
public struct UninstallSkippedEntry: Hashable, Sendable {
    public let displayName: String
    public let path: String
    public let reason: String
    public let reasonMessage: LocalizedMessage?

    public init(displayName: String, path: String, reason: String, reasonMessage: LocalizedMessage? = nil) {
        self.displayName = displayName
        self.path = path
        self.reason = reason
        self.reasonMessage = reasonMessage
    }
}

/// 阻止卸载继续的原因。
public enum UninstallBlocker: Hashable, Sendable {
    /// 客户端仍在运行；`process` 为命中的进程可执行路径或名称。
    case running(process: String)
    /// 计划中没有任何可卸载内容。
    case nothingToUninstall
    /// 项目保护设置无法读取（失败关闭，防止误删受保护项目）。
    case protectionUnreadable

    public var message: String {
        switch self {
        case let .running(process):
            return "客户端仍在运行（\(process)），请先退出后再卸载"
        case .nothingToUninstall:
            return "未发现可卸载的内容"
        case .protectionUnreadable:
            return "无法读取项目保护设置，请检查设置后重试"
        }
    }
}

/// 一次卸载预览的完整计划。
public struct UninstallPlan: Sendable {
    public let clientID: String
    public let clientName: String
    public let includeUserData: Bool
    public let includeCredentials: Bool
    public let entries: [UninstallEntry]
    public let skipped: [UninstallSkippedEntry]
    public let blockers: [UninstallBlocker]
    public let warnings: [String]
    public let warningMessages: [LocalizedMessage]
    /// 执行前再次检测运行中进程所需的匹配信息。
    let runningCheck: RunningCheck

    public var totalBytes: Int64 { entries.reduce(0) { $0 + $1.sizeBytes } }
    public var isExecutable: Bool { blockers.isEmpty && !entries.isEmpty }

    public func entries(in tier: UninstallTier) -> [UninstallEntry] {
        entries.filter { $0.tier == tier }
    }

    public func bytes(in tier: UninstallTier) -> Int64 {
        entries(in: tier).reduce(0) { $0 + $1.sizeBytes }
    }
}

struct RunningCheck: Sendable {
    let appURLs: [URL]
    let processNames: [String]
    let excludedAppURLs: [URL]

    init(appURLs: [URL], processNames: [String], excludedAppURLs: [URL] = []) {
        self.appURLs = appURLs
        self.processNames = processNames
        self.excludedAppURLs = excludedAppURLs
    }
}

/// 客户端安装状态（`clients.list` 使用；只做廉价的文件系统检查，不启动包管理器）。
public struct ClientInstallStatus: Hashable, Sendable {
    public let installed: Bool
    public let running: Bool

    public init(installed: Bool, running: Bool) {
        self.installed = installed
        self.running = running
    }
}

public struct UninstallFailure: Hashable, Sendable {
    public let entry: UninstallEntry
    public let reason: String
    public let reasonMessage: LocalizedMessage?

    public init(entry: UninstallEntry, reason: String, reasonMessage: LocalizedMessage? = nil) {
        self.entry = entry
        self.reason = reason
        self.reasonMessage = reasonMessage
    }
}

public struct UninstallPackageOutcome: Hashable, Sendable {
    public let entry: UninstallEntry
    public let commandLine: String
    public let success: Bool
    public let message: String
    public let messageDetail: LocalizedMessage?

    public init(entry: UninstallEntry, commandLine: String, success: Bool, message: String, messageDetail: LocalizedMessage? = nil) {
        self.entry = entry
        self.commandLine = commandLine
        self.success = success
        self.message = message
        self.messageDetail = messageDetail
    }
}

/// 一次卸载执行的结果。
public struct UninstallResult: Sendable {
    public let clientID: String
    public let clientName: String
    public let trashed: [TrashedUninstallRecord]
    public let packageOutcomes: [UninstallPackageOutcome]
    public let skipped: [UninstallFailure]
    public let failed: [UninstallFailure]
    public let freedBytes: Int64
    public let completedAt: Date

    public var hasFailures: Bool {
        !failed.isEmpty || !skipped.isEmpty || packageOutcomes.contains { !$0.success }
    }

    public var changedAnything: Bool {
        !trashed.isEmpty || packageOutcomes.contains { $0.success }
    }

    /// 转换为统一的清理结果，复用历史统计（只包含成功移入废纸篓的文件条目）。
    public func asCleanupResult() -> CleanupResult {
        CleanupResult(
            trashedItems: trashed.map { record in
                TrashedItemRecord(item: record.cleanableItem(clientID: clientID, clientName: clientName),
                                  resultingTrashURL: record.resultingTrashURL, trashedBytes: record.trashedBytes)
            },
            skippedProtectedItems: [],
            failedItems: [],
            freedBytes: freedBytes,
            completedAt: completedAt
        )
    }
}

public struct TrashedUninstallRecord: Hashable, Sendable {
    public let entry: UninstallEntry
    public let resultingTrashURL: URL?
    public let trashedBytes: Int64

    func cleanableItem(clientID: String, clientName: String) -> CleanableItem {
        let url = entry.url ?? URL(fileURLWithPath: "/")
        let category: ScanCategory
        switch entry.tier {
        case .app: category = .custom
        case .residual: category = .cache
        case .userData: category = .sessions
        case .credentials: category = .protectedData
        }
        return CleanableItem(
            clientID: clientID,
            clientName: clientName,
            ruleID: "uninstall-\(entry.id)",
            displayName: entry.displayName,
            fileName: PlatformPath.lastPathComponent(PlatformPath.normalize(url)),
            url: url,
            category: category,
            recommendation: .reviewSuggested,
            safetyNote: "卸载 \(clientName) 时移入废纸篓",
            sizeBytes: entry.sizeBytes,
            fileCount: entry.fileCount,
            modifiedAt: Date(),
            isDirectory: entry.isDirectory,
            isCustom: false
        )
    }
}
