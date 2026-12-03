#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 单次清理中活跃会话守卫的生效情况（写入清理结果与清理记录，便于复盘）：
/// - `guardedActiveSessionCount`：本次被守卫拦截、未清理的活跃会话目录数；
/// - `overriddenActiveSessionCount`：用户显式风险确认后纳入本次清理的活跃会话目录数（记录需标注「含用户显式覆盖」）；
/// - `runningLockBlockedCount`：清理前复核发现仍被进程持有 OS 级锁而跳过的目录数。
public struct SessionGuardSummary: Codable, Hashable, Sendable {
    public let guardedActiveSessionCount: Int
    public let overriddenActiveSessionCount: Int
    public let runningLockBlockedCount: Int
    public let guardedActiveSessionNames: [String]
    public let overriddenActiveSessionNames: [String]

    public init(
        guardedActiveSessionCount: Int = 0,
        overriddenActiveSessionCount: Int = 0,
        runningLockBlockedCount: Int = 0,
        guardedActiveSessionNames: [String] = [],
        overriddenActiveSessionNames: [String] = []
    ) {
        self.guardedActiveSessionCount = max(0, guardedActiveSessionCount)
        self.overriddenActiveSessionCount = max(0, overriddenActiveSessionCount)
        self.runningLockBlockedCount = max(0, runningLockBlockedCount)
        self.guardedActiveSessionNames = guardedActiveSessionNames
        self.overriddenActiveSessionNames = overriddenActiveSessionNames
    }

    public var isEmpty: Bool {
        guardedActiveSessionCount == 0
            && overriddenActiveSessionCount == 0
            && runningLockBlockedCount == 0
    }

    public static let none = SessionGuardSummary()
}
