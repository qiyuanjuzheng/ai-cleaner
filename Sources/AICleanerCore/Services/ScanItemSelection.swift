public struct SafeBucketSummary: Equatable, Sendable {
    public let category: ScanCategory
    public let itemCount: Int
    public let totalBytes: Int64
    public let clientIDs: [String]

    public init(category: ScanCategory, itemCount: Int, totalBytes: Int64, clientIDs: [String]) {
        self.category = category
        self.itemCount = itemCount
        self.totalBytes = totalBytes
        self.clientIDs = clientIDs
    }
}

public enum ScanItemSelection {
    public enum Toggle: Equatable, Sendable {
        case blocked, select, deselect, confirmRisk
    }

    public static func toggle(_ item: CleanableItem, isSelected: Bool) -> Toggle {
        guard item.hardProtectionReason == nil else { return .blocked }
        if isSelected { return .deselect }
        return item.isCleanable ? .select : .confirmRisk
    }

    public static func selecting(
        _ items: [CleanableItem],
        from selectedIDs: Set<String>,
        recommendation: CleanupRecommendation? = nil
    ) -> Set<String> {
        selectedIDs.union(items.lazy.filter {
            $0.isBulkSelectable && (recommendation == nil || $0.recommendation == recommendation)
        }.map(\.id))
    }

    /// Deselecting a visible section also clears items that were selected individually.
    public static func deselecting(
        _ items: [CleanableItem],
        from selectedIDs: Set<String>,
        recommendation: CleanupRecommendation? = nil
    ) -> Set<String> {
        selectedIDs.subtracting(items.lazy.filter {
            recommendation == nil || $0.recommendation == recommendation
        }.map(\.id))
    }

    public static func inverting(_ items: [CleanableItem], from selectedIDs: Set<String>) -> Set<String> {
        selectedIDs.symmetricDifference(items.lazy.filter(\.isBulkSelectable).map(\.id))
    }

    public static func fullySelectedSections(
        in items: [CleanableItem],
        selectedIDs: Set<String>
    ) -> Set<CleanupRecommendation> {
        guard !selectedIDs.isEmpty else { return [] }
        var seen: Set<CleanupRecommendation> = []
        var incomplete: Set<CleanupRecommendation> = []
        for item in items where item.isBulkSelectable {
            seen.insert(item.recommendation)
            if !selectedIDs.contains(item.id) { incomplete.insert(item.recommendation) }
        }
        return seen.subtracting(incomplete)
    }

    public static let safeBucketDisplayOrder: [ScanCategory] = [
        .cache, .logs, .temporary, .custom, .sessions, .protectedData
    ]

    public static func isSafeOneClickEligible(_ item: CleanableItem) -> Bool {
        item.recommendation == .recommended && item.isBulkSelectable && item.hardProtectionReason == nil
    }

    public static func safeBuckets(in items: [CleanableItem]) -> [SafeBucketSummary] {
        var byCategory: [ScanCategory: (count: Int, bytes: Int64, clientBytes: [String: Int64])] = [:]
        for item in items where isSafeOneClickEligible(item) {
            var entry = byCategory[item.category] ?? (0, 0, [:])
            entry.count += 1
            entry.bytes += item.sizeBytes
            entry.clientBytes[item.clientID, default: 0] += item.sizeBytes
            byCategory[item.category] = entry
        }
        return safeBucketDisplayOrder.compactMap { category in
            guard let entry = byCategory[category], entry.count > 0 else { return nil }
            let sortedClients = entry.clientBytes.sorted { lhs, rhs in
                if lhs.value != rhs.value { return lhs.value > rhs.value }
                return lhs.key < rhs.key
            }.map(\.key)
            return SafeBucketSummary(
                category: category,
                itemCount: entry.count,
                totalBytes: entry.bytes,
                clientIDs: sortedClients
            )
        }
    }

    public static func preservedSessionCount(in items: [CleanableItem]) -> Int {
        items.reduce(into: 0) { count, item in
            if item.category == .sessions && !isSafeOneClickEligible(item) {
                count += 1
            }
        }
    }

    public static func selectingSafeBuckets(
        _ items: [CleanableItem],
        categories: Set<ScanCategory>
    ) -> Set<String> {
        guard !categories.isEmpty else { return [] }
        return Set(items.lazy.filter {
            isSafeOneClickEligible($0) && categories.contains($0.category)
        }.map(\.id))
    }
}

public struct CleanupSelectionSummary: Sendable {
    public struct ClientGroup: Identifiable, Sendable {
        public let id: String
        public let clientName: String
        public let items: [CleanableItem]
        public let totalBytes: Int64
    }

    public let items: [CleanableItem]
    public let totalBytes: Int64
    public let riskItems: [CleanableItem]
    public let riskBytes: Int64
    public let hasReviewSuggested: Bool
    public let clientGroups: [ClientGroup]

    public init(selectedIDs: Set<String>, itemsByID: [String: CleanableItem]) {
        let resolved = selectedIDs.compactMap { itemsByID[$0] }
            .filter { $0.hardProtectionReason == nil }
            .sorted { lhs, rhs in
                let lhsIsRisk = !lhs.isCleanable
                let rhsIsRisk = !rhs.isCleanable
                if lhsIsRisk != rhsIsRisk { return lhsIsRisk }
                if lhs.clientName != rhs.clientName {
                    return CoreTextCompare.caseInsensitiveAscending(lhs.clientName, rhs.clientName)
                }
                if lhs.sizeBytes != rhs.sizeBytes { return lhs.sizeBytes > rhs.sizeBytes }
                return lhs.id < rhs.id
            }

        var totalBytes: Int64 = 0
        var riskItems: [CleanableItem] = []
        var riskBytes: Int64 = 0
        var hasReviewSuggested = false
        var byClient: [String: (name: String, items: [CleanableItem], bytes: Int64)] = [:]
        for item in resolved {
            totalBytes += item.sizeBytes
            if !item.isCleanable {
                riskItems.append(item)
                riskBytes += item.sizeBytes
            }
            if item.recommendation == .reviewSuggested {
                hasReviewSuggested = true
            }
            byClient[item.clientID, default: (item.clientName, [], 0)].items.append(item)
            byClient[item.clientID, default: (item.clientName, [], 0)].bytes += item.sizeBytes
        }

        self.items = resolved
        self.totalBytes = totalBytes
        self.riskItems = riskItems
        self.riskBytes = riskBytes
        self.hasReviewSuggested = hasReviewSuggested
        self.clientGroups = byClient.map { clientID, client in
            ClientGroup(id: clientID, clientName: client.name, items: client.items, totalBytes: client.bytes)
        }.sorted { lhs, rhs in
            if lhs.totalBytes != rhs.totalBytes { return lhs.totalBytes > rhs.totalBytes }
            return lhs.id < rhs.id
        }
    }
}
