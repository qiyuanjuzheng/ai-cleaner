#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 活跃会话守卫判定的单条原因：
/// - `key` 为跨语言稳定键（如 `recentActivityWindow`），供清理记录聚合与前端本地化；
/// - `detail` 为可选的机器可读补充信息（如窗口小时数、登记表条目路径）；
/// - `message` 为可选的结构化本地化文案，由归属的 client 模块用自身专属措辞提供。
public struct SessionActivityReason: Codable, Hashable, Sendable {
    public let key: String
    public let detail: String?
    public let message: LocalizedMessage?

    public init(key: String, detail: String? = nil, message: LocalizedMessage? = nil) {
        self.key = key
        self.detail = detail
        self.message = message
    }
}

/// 活跃会话守卫的判定结果：`reasons` 非空即表示该目录属于活跃（受保护）会话。
public struct SessionActivityVerdict: Hashable, Sendable {
    public let reasons: [SessionActivityReason]

    public var isActive: Bool { !reasons.isEmpty }

    public init(reasons: [SessionActivityReason]) {
        self.reasons = reasons
    }

    public static let inactive = SessionActivityVerdict(reasons: [])
}

/// 会话活跃守卫契约（核心通用层，不含任何 client 专属知识）：
/// 扫描引擎在把任何 client 会话目录纳入可清理清单前，先向归属的 client 模块查询
/// 「该目录是否属于活跃会话」。判定为活跃的目录默认排除出清理项并置灰展示，
/// 仅在用户显式风险确认（「我了解风险，仍要清理」）后纳入本次清理。
///
/// 判定语义约定：
/// - 守卫先确认目录身份（它确实是受管会话目录，例如携带受管标记文件），再判定活跃性；
/// - 活跃性信号可组合：最近活动窗口、归属登记表仍登记为进行中等；
/// - 实现必须只读，绝不修改目标目录；对无法确认的状态应宁可保守（不判活），
///   因为进程级硬保护（OS 锁）由扫描引擎与清理复核独立兜底。
public protocol SessionActivityGuard: Sendable {
    /// 判定一个会话目录是否属于活跃（受保护）会话。
    /// - Parameters:
    ///   - sessionDirectory: 候选会话目录（已标准化，绝不穿透符号链接）
    ///   - modifiedAt: 目录最近修改时间（由扫描引擎量出，可能为空）
    ///   - referenceNow: 本次扫描的参考时间，保证判定确定性
    func evaluateActivity(
        of sessionDirectory: URL,
        modifiedAt: Date?,
        referenceNow: Date
    ) -> SessionActivityVerdict
}

/// 稳定原因键：核心通用默认探测与各内置 client 模块共用，前端按键本地化。
public enum SessionActivityReasonKey {
    /// 目录最近修改时间落在活跃窗口内
    public static let recentActivityWindow = "recentActivityWindow"
    /// 归属登记表仍将该目录登记为进行中任务
    public static let ownershipRegistryActive = "ownershipRegistryActive"
}

/// 核心通用默认活跃探测实现：受管标记文件（身份）+ 最近活动时间窗口（活跃性）。
/// 供其他内置 agent client 模块以自身专属参数直接复用；
/// 所有 client 专属文件名与阈值都由调用方配置注入，本实现不含 client 专属知识。
public struct MarkerRecencyActivityDetector: SessionActivityGuard {
    /// 活跃窗口小时数（默认 24，设为 0 禁用该信号）
    public let activeWindowHours: Int
    /// 判定「这是受管会话目录」的标记文件/目录名（命中任意一个即视为受管会话目录）
    public let managedMarkerNames: Set<String>

    private let platform: any PlatformAdapter

    public init(
        platform: any PlatformAdapter,
        managedMarkerNames: Set<String>,
        activeWindowHours: Int = 24
    ) {
        self.platform = platform
        self.managedMarkerNames = managedMarkerNames
        self.activeWindowHours = max(0, activeWindowHours)
    }

    public func evaluateActivity(
        of sessionDirectory: URL,
        modifiedAt: Date?,
        referenceNow: Date
    ) -> SessionActivityVerdict {
        // 身份判定：非受管会话目录不属于本守卫的管辖范围
        guard hasManagedMarker(at: sessionDirectory) else { return .inactive }
        guard activeWindowHours > 0 else { return .inactive }
        guard let modifiedAt else { return .inactive }

        let windowStart = referenceNow.addingTimeInterval(-Double(activeWindowHours) * 3600)
        guard modifiedAt >= windowStart else { return .inactive }
        return SessionActivityVerdict(reasons: [
            SessionActivityReason(
                key: SessionActivityReasonKey.recentActivityWindow,
                detail: String(activeWindowHours),
                message: LocalizedMessage(
                    key: "core.sessionGuard.recentActivityWindow",
                    params: ["hours": .int(activeWindowHours)]
                )
            )
        ])
    }

    private func hasManagedMarker(at directoryURL: URL) -> Bool {
        for marker in managedMarkerNames {
            let markerURL = directoryURL.appendingPathComponent(marker)
            guard let identity = try? platform.identity(at: markerURL) else { continue }
            // 只认常规文件或目录本体，绝不穿透符号链接/重解析点
            if identity.kind == .regular || identity.kind == .directory {
                return true
            }
        }
        return false
    }
}
