#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

public enum ScanItemAge: String, CaseIterable, Codable, Sendable {
    case all, olderThan7Days, olderThan30Days, olderThan90Days

    public func cutoffDate(relativeTo now: Date = Date(), calendar: Calendar = .current) -> Date? {
        let days: Int
        switch self {
        case .all: return nil
        case .olderThan7Days: days = 7
        case .olderThan30Days: days = 30
        case .olderThan90Days: days = 90
        }
        return calendar.date(byAdding: .day, value: -days, to: now)
    }
}

public enum ScanItemSort: String, CaseIterable, Codable, Sendable {
    case sizeDescending = "sizeDesc"
    case sizeAscending = "sizeAsc"
    case modifiedDescending = "modifiedDesc"
    case modifiedAscending = "modifiedAsc"
    case nameAscending = "nameAsc"

    public func sorting(_ items: [CleanableItem]) -> [CleanableItem] {
        switch self {
        case .sizeDescending:
            return items.sorted { lhs, rhs in
                if lhs.sizeBytes != rhs.sizeBytes { return lhs.sizeBytes > rhs.sizeBytes }
                return lhs.modifiedAt > rhs.modifiedAt
            }
        case .sizeAscending:
            return items.sorted { lhs, rhs in
                if lhs.sizeBytes != rhs.sizeBytes { return lhs.sizeBytes < rhs.sizeBytes }
                return lhs.modifiedAt < rhs.modifiedAt
            }
        case .modifiedDescending:
            return items.sorted { lhs, rhs in
                if lhs.modifiedAt != rhs.modifiedAt { return lhs.modifiedAt > rhs.modifiedAt }
                return lhs.sizeBytes > rhs.sizeBytes
            }
        case .modifiedAscending:
            return items.sorted { lhs, rhs in
                if lhs.modifiedAt != rhs.modifiedAt { return lhs.modifiedAt < rhs.modifiedAt }
                return lhs.sizeBytes > rhs.sizeBytes
            }
        case .nameAscending:
            return items.indices.map { index in
                (index: index, key: CoreTextCompare.NaturalSortKey(items[index].preferredDisplayTitle))
            }.sorted { lhs, rhs in
                CoreTextCompare.naturalAscending(lhs.key, rhs.key)
            }.map { items[$0.index] }
        }
    }
}

public struct ScanItemFilter: Sendable {
    public let search: String
    public let category: ScanCategory?
    public let recommendation: CleanupRecommendation?
    public let age: ScanItemAge
    /// Optional localized search match hints supplied by the frontend for non-Chinese locales.
    public let matchingRuleIDs: Set<String>
    public let matchingClientIDs: Set<String>
    public let matchingCategories: Set<ScanCategory>
    public let matchingRecommendations: Set<CleanupRecommendation>
    public let matchRecentlyModified: Bool

    public init(
        search: String = "",
        category: ScanCategory? = nil,
        recommendation: CleanupRecommendation? = nil,
        age: ScanItemAge = .all,
        matchingRuleIDs: Set<String> = [],
        matchingClientIDs: Set<String> = [],
        matchingCategories: Set<ScanCategory> = [],
        matchingRecommendations: Set<CleanupRecommendation> = [],
        matchRecentlyModified: Bool = false
    ) {
        self.search = search.trimmedWhitespaceAndNewlines().lowercased()
        self.category = category
        self.recommendation = recommendation
        self.age = age
        self.matchingRuleIDs = matchingRuleIDs
        self.matchingClientIDs = matchingClientIDs
        self.matchingCategories = matchingCategories
        self.matchingRecommendations = matchingRecommendations
        self.matchRecentlyModified = matchRecentlyModified
    }

    /// Filtering preserves input order, including when the caller caches a sorted list.
    public func applying(
        to items: [CleanableItem],
        now: Date = Date(),
        calendar: Calendar = .current,
        modificationDate: (CleanableItem) -> Date? = { $0.isCleanable ? $0.modifiedAt : nil },
        searchIndex: (String) -> String? = { _ in nil }
    ) -> [CleanableItem] {
        let cutoff = age.cutoffDate(relativeTo: now, calendar: calendar)
        guard !search.isEmpty || category != nil || recommendation != nil || cutoff != nil else { return items }
        return items.filter { item in
            if let recommendation, item.recommendation != recommendation { return false }
            if let category, item.category != category { return false }
            if let cutoff {
                guard let date = modificationDate(item), date < cutoff else { return false }
            }
            if search.isEmpty { return true }
            if (searchIndex(item.id) ?? Self.searchableText(for: item)).contains(search) {
                return true
            }
            if matchingRuleIDs.contains(item.ruleID) { return true }
            if matchingClientIDs.contains(item.clientID) { return true }
            if matchingCategories.contains(item.category) { return true }
            if matchingRecommendations.contains(item.recommendation) { return true }
            if matchRecentlyModified && item.isRecentlyModified { return true }
            return false
        }
    }

    public static func searchableText(for item: CleanableItem) -> String {
        let fields: [String?] = [
            item.preferredDisplayTitle, item.sessionTitle, item.sessionProjectName, item.displayName,
            item.fileName, item.url.path, item.clientName, item.category.displayName,
            item.recommendation.displayName, item.safetyNote, item.sourceBadge,
            item.isRecentlyModified ? "近期修改" : nil,
            item.sourceBadgeKey == RepoWorktreeScanner.badgeKey ? "repo worktree" : nil
        ]
        return fields.compactMap { $0 }.joined(separator: "\u{1F}").lowercased()
    }
}

public struct ScanItemBuckets: Sendable {
    public struct Section: Identifiable, Sendable {
        public let recommendation: CleanupRecommendation
        public let items: [CleanableItem]
        public let totalBytes: Int64

        public var id: CleanupRecommendation { recommendation }
    }

    public let sections: [Section]
    public let bulkSelectable: [CleanableItem]
    public let maximumBytes: Int64

    /// The items retain their original order within each recommendation section.
    public init(items: [CleanableItem]) {
        var buckets: [CleanupRecommendation: (items: [CleanableItem], bytes: Int64)] = [:]
        var bulkSelectable: [CleanableItem] = []
        bulkSelectable.reserveCapacity(items.count)
        var maximumBytes: Int64 = 0
        for item in items {
            maximumBytes = max(maximumBytes, item.sizeBytes)
            if item.isBulkSelectable { bulkSelectable.append(item) }
            buckets[item.recommendation, default: ([], 0)].items.append(item)
            buckets[item.recommendation, default: ([], 0)].bytes += item.sizeBytes
        }
        self.sections = CleanupRecommendation.allCases.compactMap { recommendation in
            guard let bucket = buckets[recommendation] else { return nil }
            return Section(recommendation: recommendation, items: bucket.items, totalBytes: bucket.bytes)
        }
        self.bulkSelectable = bulkSelectable
        self.maximumBytes = maximumBytes
    }
}

public enum ScanItemGroupBy: String, CaseIterable, Codable, Sendable {
    case recommendation
    case project
}

public struct ScanItemProjectBuckets: Sendable {
    public struct Section: Identifiable, Sendable {
        public let project: SessionProjectID
        public let items: [CleanableItem]
        public let totalBytes: Int64
        public let bulkSelectableCount: Int
        public let individualOnlyCount: Int

        public var id: SessionProjectID { project }
    }

    public let sections: [Section]

    /// Groups items by resolved project identity in order of first appearance under the current sort,
    /// placing `.unidentified` last while preserving each item's relative order within its project group.
    public init(items: [CleanableItem], catalog: ProjectSessionCatalog) {
        var order: [SessionProjectID] = []
        var groups: [SessionProjectID: (items: [CleanableItem], bytes: Int64, bulk: Int, individualOnly: Int)] = [:]
        for item in items {
            let project = catalog.projectID(for: item)
            if project != .unidentified && groups[project] == nil {
                order.append(project)
            }
            var bucket = groups[project] ?? ([], 0, 0, 0)
            bucket.items.append(item)
            bucket.bytes += item.sizeBytes
            if item.isBulkSelectable {
                bucket.bulk += 1
            } else if item.isCleanable && item.requiresIndividualSelection {
                bucket.individualOnly += 1
            }
            groups[project] = bucket
        }
        if groups[.unidentified] != nil {
            order.append(.unidentified)
        }
        self.sections = order.compactMap { project in
            guard let bucket = groups[project] else { return nil }
            return Section(
                project: project,
                items: bucket.items,
                totalBytes: bucket.bytes,
                bulkSelectableCount: bucket.bulk,
                individualOnlyCount: bucket.individualOnly
            )
        }
    }
}
