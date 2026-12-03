#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 成功移入废纸篓的条目记录
public struct TrashedItemRecord: Identifiable, Hashable, Sendable {
    public var id: String { item.id }
    public let item: CleanableItem
    public let resultingTrashURL: URL?
    public let trashedBytes: Int64

    public init(item: CleanableItem, resultingTrashURL: URL?, trashedBytes: Int64? = nil) {
        self.item = item
        self.resultingTrashURL = resultingTrashURL
        self.trashedBytes = max(0, trashedBytes ?? item.sizeBytes)
    }
}

/// 清理失败或被安全策略拦截的条目记录
public struct CleanupFailure: Identifiable, Hashable, Sendable {
    public var id: String { item.id }
    public let item: CleanableItem
    public let reason: String
    public let reasonMessage: LocalizedMessage?

    public init(item: CleanableItem, reason: String, reasonMessage: LocalizedMessage? = nil) {
        self.item = item
        self.reason = reason
        self.reasonMessage = reasonMessage
    }
}

/// 单次「移入废纸篓」操作的执行反馈
public struct CleanupResult: Sendable {
    public let trashedItems: [TrashedItemRecord]
    public let skippedProtectedItems: [CleanupFailure]
    public let failedItems: [CleanupFailure]
    public let freedBytes: Int64
    public let completedAt: Date
    /// 活跃会话守卫的生效情况（本次保护了多少目录、是否含用户显式覆盖），供清理记录复盘
    public let sessionGuard: SessionGuardSummary

    public var trashedCount: Int { trashedItems.count }
    public var hasFailures: Bool { !failedItems.isEmpty || !skippedProtectedItems.isEmpty }

    public init(
        trashedItems: [TrashedItemRecord],
        skippedProtectedItems: [CleanupFailure],
        failedItems: [CleanupFailure],
        freedBytes: Int64,
        completedAt: Date = Date(),
        sessionGuard: SessionGuardSummary = .none
    ) {
        self.trashedItems = trashedItems
        self.skippedProtectedItems = skippedProtectedItems
        self.failedItems = failedItems
        self.freedBytes = freedBytes
        self.completedAt = completedAt
        self.sessionGuard = sessionGuard
    }
}
