#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 单次清理中按客户端统计的移入明细
public struct ClientCleanupDelta: Identifiable, Codable, Hashable, Sendable {
    public var id: String { clientID }
    public let clientID: String
    public let clientName: String
    public let freedBytes: Int64
    public let itemCount: Int

    public init(
        clientID: String,
        clientName: String,
        freedBytes: Int64,
        itemCount: Int
    ) {
        self.clientID = clientID
        self.clientName = clientName
        self.freedBytes = freedBytes
        self.itemCount = itemCount
    }
}

/// 单次清理中按类别统计的移入明细
public struct CategoryCleanupDelta: Identifiable, Codable, Hashable, Sendable {
    public var id: String { category.rawValue }
    public let category: ScanCategory
    public let freedBytes: Int64
    public let itemCount: Int

    public init(
        category: ScanCategory,
        freedBytes: Int64,
        itemCount: Int
    ) {
        self.category = category
        self.freedBytes = freedBytes
        self.itemCount = itemCount
    }
}

/// 历史记录对应的操作类型（旧记录缺省视为普通清理）。
public enum CleanupOperationKind: String, Codable, Hashable, Sendable {
    case cleanup
    case uninstall
    case devCache
}

/// 单次成功移入系统废纸篓的历史清理记录
public struct CleanupHistoryRecord: Identifiable, Codable, Hashable, Sendable {
    public let id: UUID
    public let timestamp: Date
    public let freedBytes: Int64
    public let trashedCount: Int
    public let clientBreakdown: [ClientCleanupDelta]
    public let categoryBreakdown: [CategoryCleanupDelta]
    public let sampleItemNames: [String]
    public let kind: CleanupOperationKind?
    /// 活跃会话守卫的生效情况（本次保护了多少目录、是否含用户显式覆盖）；旧记录缺省为 `nil`
    public let sessionGuard: SessionGuardSummary?

    public init(
        id: UUID = UUID(),
        timestamp: Date = Date(),
        freedBytes: Int64,
        trashedCount: Int,
        clientBreakdown: [ClientCleanupDelta] = [],
        categoryBreakdown: [CategoryCleanupDelta] = [],
        sampleItemNames: [String] = [],
        kind: CleanupOperationKind? = nil,
        sessionGuard: SessionGuardSummary? = nil
    ) {
        self.id = id
        self.timestamp = timestamp
        self.freedBytes = max(0, freedBytes)
        self.trashedCount = max(0, trashedCount)
        self.clientBreakdown = clientBreakdown
        self.categoryBreakdown = categoryBreakdown
        self.sampleItemNames = sampleItemNames
        self.kind = kind
        self.sessionGuard = sessionGuard
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try container.decode(UUID.self, forKey: .id)
        self.timestamp = try container.decode(Date.self, forKey: .timestamp)
        self.freedBytes = max(0, try container.decode(Int64.self, forKey: .freedBytes))
        self.trashedCount = max(0, try container.decode(Int.self, forKey: .trashedCount))
        self.clientBreakdown = try container.decode([ClientCleanupDelta].self, forKey: .clientBreakdown)
        self.categoryBreakdown = try container.decode([CategoryCleanupDelta].self, forKey: .categoryBreakdown)
        self.sampleItemNames = try container.decode([String].self, forKey: .sampleItemNames)
        if let rawKind = try container.decodeIfPresent(String.self, forKey: .kind) {
            self.kind = CleanupOperationKind(rawValue: rawKind)
        } else {
            self.kind = nil
        }
        self.sessionGuard = try container.decodeIfPresent(SessionGuardSummary.self, forKey: .sessionGuard)
    }

    /// 从单次 `CleanupResult` 构造可持久化记录；若本次未成功移入任何条目则返回 `nil`
    public static func from(
        result: CleanupResult,
        at timestamp: Date? = nil,
        kind: CleanupOperationKind? = nil
    ) -> CleanupHistoryRecord? {
        guard !result.trashedItems.isEmpty else { return nil }

        let items = result.trashedItems

        let byClient = Dictionary(grouping: items, by: \.item.clientID)
        let clientBreakdown: [ClientCleanupDelta] = byClient.compactMap { clientID, grouped in
            guard let first = grouped.first else { return nil }
            let sum = grouped.reduce(Int64(0)) { $0 + $1.trashedBytes }
            return ClientCleanupDelta(
                clientID: clientID,
                clientName: first.item.clientName,
                freedBytes: sum,
                itemCount: grouped.count
            )
        }
        .sorted { lhs, rhs in
            if lhs.freedBytes != rhs.freedBytes {
                return lhs.freedBytes > rhs.freedBytes
            }
            return CoreTextCompare.caseInsensitiveAscending(lhs.clientName, rhs.clientName)
        }

        let byCategory = Dictionary(grouping: items, by: \.item.category)
        let categoryBreakdown: [CategoryCleanupDelta] = byCategory.map { category, grouped in
            let sum = grouped.reduce(Int64(0)) { $0 + $1.trashedBytes }
            return CategoryCleanupDelta(
                category: category,
                freedBytes: sum,
                itemCount: grouped.count
            )
        }
        .sorted { $0.freedBytes > $1.freedBytes }

        let topItemNames = items
            .sorted { $0.trashedBytes > $1.trashedBytes }
            .prefix(3)
            .map(\.item.displayName)

        return CleanupHistoryRecord(
            timestamp: timestamp ?? result.completedAt,
            freedBytes: result.freedBytes,
            trashedCount: result.trashedCount,
            clientBreakdown: clientBreakdown,
            categoryBreakdown: categoryBreakdown,
            sampleItemNames: Array(topItemNames),
            kind: kind,
            sessionGuard: result.sessionGuard.isEmpty ? nil : result.sessionGuard
        )
    }
}

/// 趋势图时间窗口
public enum CleanupTrendRange: String, CaseIterable, Identifiable, Sendable {
    case days7 = "近 7 天"
    case days30 = "近 30 天"
    case days90 = "近 90 天"
    case allTime = "全部"

    public var id: String { rawValue }

    public var daySpan: Int? {
        switch self {
        case .days7: return 7
        case .days30: return 30
        case .days90: return 90
        case .allTime: return nil
        }
    }
}

/// 趋势图指标展示模式
public enum CleanupTrendMetricMode: String, CaseIterable, Identifiable, Sendable {
    case cumulative = "累计"
    case daily = "单日"

    public var id: String { rawValue }

    public func bytes(for point: CleanupTrendPoint) -> Int64 {
        switch self {
        case .cumulative: return point.cumulativeFreedBytes
        case .daily: return point.dailyFreedBytes
        }
    }
}

/// 趋势图单个时间桶（按日或按周聚合）
public struct CleanupTrendPoint: Identifiable, Hashable, Sendable {
    public var id: Date { date }
    public let date: Date
    public let dailyFreedBytes: Int64
    public let cumulativeFreedBytes: Int64
    public let cleanupRuns: Int
    public let trashedCount: Int

    public init(
        date: Date,
        dailyFreedBytes: Int64,
        cumulativeFreedBytes: Int64,
        cleanupRuns: Int,
        trashedCount: Int
    ) {
        self.date = date
        self.dailyFreedBytes = dailyFreedBytes
        self.cumulativeFreedBytes = cumulativeFreedBytes
        self.cleanupRuns = cleanupRuns
        self.trashedCount = trashedCount
    }
}

/// 按客户端汇总已移入废纸篓的大小
public struct ClientSavingsSummary: Identifiable, Hashable, Sendable {
    public var id: String { clientID }
    public let clientID: String
    public let clientName: String
    public let totalFreedBytes: Int64
    public let itemCount: Int
    public let share: Double

    public init(
        clientID: String,
        clientName: String,
        totalFreedBytes: Int64,
        itemCount: Int,
        share: Double
    ) {
        self.clientID = clientID
        self.clientName = clientName
        self.totalFreedBytes = totalFreedBytes
        self.itemCount = itemCount
        self.share = share
    }
}

/// 历史清理空间统计汇总结果（供趋势图与排行榜渲染）
public struct CleanupHistorySummary: Equatable, Sendable {
    public let range: CleanupTrendRange
    public let totalFreedBytes: Int64
    public let rangeFreedBytes: Int64
    public let totalRuns: Int
    public let rangeRuns: Int
    public let totalTrashedItems: Int
    public let rangeTrashedItems: Int
    public let largestSingleRunBytes: Int64
    public let averagePerRunBytes: Int64
    public let usesWeeklyBuckets: Bool
    public let points: [CleanupTrendPoint]
    public let topClients: [ClientSavingsSummary]
    public let recentRecords: [CleanupHistoryRecord]

    public var isEmpty: Bool { totalRuns == 0 }
}

/// 纯函数历史统计与趋势聚合引擎（便于独立单元测试）
public enum CleanupHistoryAnalytics {
    public static func summarize(
        records: [CleanupHistoryRecord],
        range: CleanupTrendRange,
        referenceDate: Date = Date(),
        calendar: Calendar = .current
    ) -> CleanupHistorySummary {
        let sortedAsc = records.sorted { $0.timestamp < $1.timestamp }
        let totalFreedBytes = sortedAsc.reduce(Int64(0)) { $0 + $1.freedBytes }
        let totalRuns = sortedAsc.count
        let totalTrashedItems = sortedAsc.reduce(0) { $0 + $1.trashedCount }
        let largestSingleRunBytes = sortedAsc.map(\.freedBytes).max() ?? 0
        let averagePerRunBytes = totalRuns > 0 ? totalFreedBytes / Int64(totalRuns) : 0

        let todayStart = calendar.startOfDay(for: referenceDate)

        // 计算趋势窗口起止日期
        let windowStart: Date
        if let span = range.daySpan {
            windowStart = calendar.date(byAdding: .day, value: -(span - 1), to: todayStart) ?? todayStart
        } else if let earliest = sortedAsc.first?.timestamp {
            let earliestDay = calendar.startOfDay(for: earliest)
            let minSpanStart = calendar.date(byAdding: .day, value: -6, to: todayStart) ?? todayStart
            windowStart = min(earliestDay, minSpanStart)
        } else {
            windowStart = calendar.date(byAdding: .day, value: -6, to: todayStart) ?? todayStart
        }

        // 统计窗口之前的累计移入基线，确保累计曲线真实连续不归零
        var baselineCumulative: Int64 = 0
        var inRangeRecords: [CleanupHistoryRecord] = []
        for record in sortedAsc {
            let day = calendar.startOfDay(for: record.timestamp)
            if day < windowStart {
                baselineCumulative += record.freedBytes
            } else if day <= todayStart {
                inRangeRecords.append(record)
            } else {
                // 兼容时钟偏差导致的未来时间戳，纳入最新桶统计
                inRangeRecords.append(record)
            }
        }

        let rangeFreedBytes = inRangeRecords.reduce(Int64(0)) { $0 + $1.freedBytes }
        let rangeRuns = inRangeRecords.count
        let rangeTrashedItems = inRangeRecords.reduce(0) { $0 + $1.trashedCount }

        // 按自然日聚合窗口内的清理记录
        var dailyBuckets: [Date: (bytes: Int64, runs: Int, items: Int)] = [:]
        for record in inRangeRecords {
            let rawDay = calendar.startOfDay(for: record.timestamp)
            let day = min(rawDay, todayStart)
            var existing = dailyBuckets[day] ?? (0, 0, 0)
            existing.bytes += record.freedBytes
            existing.runs += 1
            existing.items += record.trashedCount
            dailyBuckets[day] = existing
        }

        // 生成连续日期序列（当「全部」跨度极大超过 180 天时自动按周聚合避免图表点过密）
        let dayDiff = max(0, calendar.dateComponents([.day], from: windowStart, to: todayStart).day ?? 0)
        var points: [CleanupTrendPoint] = []
        var runningCumulative = baselineCumulative

        let usesWeeklyBuckets = range == .allTime && dayDiff > 180
        if usesWeeklyBuckets {
            var cursor = windowStart
            while cursor <= todayStart {
                let nextCursor = calendar.date(byAdding: .day, value: 7, to: cursor) ?? todayStart.addingTimeInterval(7 * 86400)
                var bucketBytes: Int64 = 0
                var bucketRuns = 0
                var bucketItems = 0
                for (day, val) in dailyBuckets where day >= cursor && day < nextCursor {
                    bucketBytes += val.bytes
                    bucketRuns += val.runs
                    bucketItems += val.items
                }
                runningCumulative += bucketBytes
                points.append(
                    CleanupTrendPoint(
                        date: cursor,
                        dailyFreedBytes: bucketBytes,
                        cumulativeFreedBytes: runningCumulative,
                        cleanupRuns: bucketRuns,
                        trashedCount: bucketItems
                    )
                )
                cursor = nextCursor
            }
        } else {
            for offset in 0...dayDiff {
                guard let day = calendar.date(byAdding: .day, value: offset, to: windowStart) else { continue }
                let entry = dailyBuckets[day] ?? (0, 0, 0)
                runningCumulative += entry.bytes
                points.append(
                    CleanupTrendPoint(
                        date: day,
                        dailyFreedBytes: entry.bytes,
                        cumulativeFreedBytes: runningCumulative,
                        cleanupRuns: entry.runs,
                        trashedCount: entry.items
                    )
                )
            }
        }

        // 按客户端汇总当前窗口内的移入排行（窗口内无数据时回退显示历史总排行）
        let rankingSource = inRangeRecords.isEmpty ? sortedAsc : inRangeRecords
        var clientTotals: [String: (name: String, bytes: Int64, items: Int)] = [:]
        for record in rankingSource {
            for delta in record.clientBreakdown {
                var current = clientTotals[delta.clientID] ?? (delta.clientName, 0, 0)
                current.bytes += delta.freedBytes
                current.items += delta.itemCount
                clientTotals[delta.clientID] = current
            }
        }
        let clientSum = max(Int64(1), clientTotals.values.reduce(Int64(0)) { $0 + $1.bytes })
        let topClients: [ClientSavingsSummary] = clientTotals
            .map { clientID, value in
                ClientSavingsSummary(
                    clientID: clientID,
                    clientName: value.name,
                    totalFreedBytes: value.bytes,
                    itemCount: value.items,
                    share: Double(value.bytes) / Double(clientSum)
                )
            }
            .sorted { lhs, rhs in
                if lhs.totalFreedBytes != rhs.totalFreedBytes {
                    return lhs.totalFreedBytes > rhs.totalFreedBytes
                }
                return CoreTextCompare.caseInsensitiveAscending(lhs.clientName, rhs.clientName)
            }

        return CleanupHistorySummary(
            range: range,
            totalFreedBytes: totalFreedBytes,
            rangeFreedBytes: rangeFreedBytes,
            totalRuns: totalRuns,
            rangeRuns: rangeRuns,
            totalTrashedItems: totalTrashedItems,
            rangeTrashedItems: rangeTrashedItems,
            largestSingleRunBytes: largestSingleRunBytes,
            averagePerRunBytes: averagePerRunBytes,
            usesWeeklyBuckets: usesWeeklyBuckets,
            points: points,
            topClients: topClients,
            recentRecords: Array(inRangeRecords.reversed())
        )
    }
}
