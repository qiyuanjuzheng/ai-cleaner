import Foundation
import XCTest
@testable import AICleanerCore

final class ScanItemQueryTests: XCTestCase {
    func testAgeFilterExcludesProtectedItemsAndTheCutoffItself() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let cutoff = now.addingTimeInterval(-7 * 86_400)
        let oldSession = makeItem("old", bytes: 30, date: cutoff.addingTimeInterval(-1), category: .sessions)
        let atCutoff = makeItem("boundary", bytes: 20, date: cutoff, category: .sessions)
        let protected = makeItem("protected", bytes: 100, date: oldSession.modifiedAt,
                                 category: .sessions, recommendation: .notRecommended)
        let filter = ScanItemFilter(category: .sessions, age: .olderThan7Days)

        XCTAssertEqual(filter.applying(to: [atCutoff, oldSession, protected], now: now, calendar: calendar).map(\.id),
                       [oldSession.id])
    }

    func testSearchMatchesSessionTitleAndProjectName() {
        let session = makeItem("5dc90fbb-5bea-4ad0-8362-24c8fa7c7276", bytes: 20, category: .sessions,
                               title: "Review Parser", project: "Desktop Core")
        let other = makeItem("unrelated", bytes: 10, category: .sessions)
        XCTAssertEqual(ScanItemFilter(search: "  review PARSER  ").applying(to: [other, session]).map(\.id), [session.id])
        XCTAssertEqual(ScanItemFilter(search: "desktop CORE").applying(to: [other, session]).map(\.id), [session.id])
    }

    func testSortAndGroupsPreserveNaturalOrderAndByteTotals() {
        let log10 = makeItem("log10", bytes: 30)
        let log2 = makeItem("Log2", bytes: 20)
        let risk = makeItem("protected", bytes: 90, recommendation: .notRecommended)
        let sorted = ScanItemSort.nameAscending.sorting([log10, risk, log2])
        let buckets = ScanItemBuckets(items: sorted)

        XCTAssertEqual(buckets.sections.map(\.recommendation), [.recommended, .notRecommended])
        XCTAssertEqual(buckets.sections[0].items.map(\.id), [log2.id, log10.id])
        XCTAssertEqual(buckets.sections.map(\.totalBytes), [50, 90])
        XCTAssertEqual(buckets.maximumBytes, 90)
    }

    func testNameSortUsesSessionTitlesAndPreservesNaturalOrder() {
        let upper = makeItem("upper", bytes: 1, category: .sessions, title: "Épisode2")
        let lower = makeItem("lower", bytes: 1, category: .sessions, title: "épisode2")
        let duplicate = makeItem("duplicate", bytes: 1, category: .sessions, title: "épisode2")
        let padded = makeItem("padded", bytes: 1, category: .sessions, title: "épisode02")
        let ten = makeItem("ten", bytes: 1, category: .sessions, title: "épisode10")
        let chinese = makeItem("chinese", bytes: 1, category: .sessions, title: "会话1")
        let input = [chinese, ten, padded, duplicate, lower, upper]

        XCTAssertEqual(ScanItemSort.nameAscending.sorting(input).map(\.id),
                       [upper, duplicate, lower, padded, ten, chinese].map(\.id))
    }

    func testBulkActionsSkipItemsThatRequireIndividualSelection() {
        let oldSession = makeItem("old session", bytes: 40, category: .sessions, recommendation: .reviewSuggested)
        let recentTemp = makeItem("recent temp", bytes: 30, category: .temporary,
                                  recommendation: .reviewSuggested, individual: true)
        let unattributed = makeItem("unknown temp", bytes: 20, category: .temporary,
                                     recommendation: .reviewSuggested, individual: true)
        let risk = makeItem("plugin", bytes: 60, recommendation: .notRecommended)
        let items = [oldSession, recentTemp, unattributed, risk]
        let selected = ScanItemSelection.selecting(items, from: [risk.id])

        XCTAssertEqual(selected, [oldSession.id, risk.id])
        XCTAssertEqual(ScanItemSelection.inverting(items, from: selected), [risk.id])
        XCTAssertEqual(ScanItemSelection.fullySelectedSections(in: items, selectedIDs: selected), [.reviewSuggested])
        XCTAssertEqual(ScanItemSelection.deselecting(items, from: selected, recommendation: .reviewSuggested), [risk.id])
    }

    func testManualSelectionAndSummaryRespectHardProtection() {
        let regular = makeItem("cache", bytes: 50)
        let plugin = makeItem("plugin", bytes: 20, recommendation: .notRecommended)
        let protected = makeItem("credentials", bytes: 200, protection: "locked")
        let items = [regular, plugin, protected]
        let summary = CleanupSelectionSummary(
            selectedIDs: [regular.id, plugin.id, protected.id, "stale"],
            itemsByID: Dictionary(uniqueKeysWithValues: items.map { ($0.id, $0) })
        )

        XCTAssertEqual(ScanItemSelection.toggle(regular, isSelected: false), .select)
        XCTAssertEqual(ScanItemSelection.toggle(plugin, isSelected: false), .confirmRisk)
        XCTAssertEqual(ScanItemSelection.toggle(plugin, isSelected: true), .deselect)
        XCTAssertEqual(ScanItemSelection.toggle(protected, isSelected: false), .blocked)
        XCTAssertEqual(summary.items.map(\.id), [plugin.id, regular.id])
        XCTAssertEqual(summary.totalBytes, 70)
        XCTAssertEqual(summary.riskBytes, 20)
        XCTAssertEqual(summary.clientGroups.map(\.totalBytes), [70])
    }

    func testProjectBucketsPreserveSortOrderPlaceUnidentifiedLastAndTrackBulkCounts() {
        let projectA = "/Users/test/work/alpha"
        let projectB = "/Users/test/other/alpha"
        let s1 = makeSession("s1", bytes: 50, evidence: .reported(projectA), sessionID: "1")
        let s2 = makeSession("s2", bytes: 100, evidence: .reported(projectB), sessionID: "2")
        let s3 = makeSession("s3", bytes: 30, evidence: .reported(projectA), sessionID: "3", individual: true)
        let s4 = makeSession("s4", bytes: 200, evidence: nil, sessionID: "4")
        let s5 = makeSession("s5", bytes: 40, evidence: .reported(projectA), sessionID: "5", protection: "locked")

        let all = [s1, s2, s3, s4, s5]
        let catalog = ProjectSessionCatalog(items: all)
        let sorted = ScanItemSort.sizeDescending.sorting(all)
        let buckets = ScanItemProjectBuckets(items: sorted, catalog: catalog)

        // s4 is largest but unidentified, so it must be placed last.
        // Between identified projects, s2 (100B) appears before s1 (50B), so projectB comes first.
        XCTAssertEqual(buckets.sections.map(\.project), [
            .workspace(projectB),
            .workspace(projectA),
            .unidentified,
        ])
        XCTAssertEqual(buckets.sections[0].items.map(\.id), [s2.id])
        XCTAssertEqual(buckets.sections[0].totalBytes, 100)
        XCTAssertEqual(buckets.sections[0].bulkSelectableCount, 1)
        XCTAssertEqual(buckets.sections[0].individualOnlyCount, 0)

        XCTAssertEqual(buckets.sections[1].items.map(\.id), [s1.id, s5.id, s3.id])
        XCTAssertEqual(buckets.sections[1].totalBytes, 120)
        XCTAssertEqual(buckets.sections[1].bulkSelectableCount, 1)
        XCTAssertEqual(buckets.sections[1].individualOnlyCount, 1)

        XCTAssertEqual(buckets.sections[2].items.map(\.id), [s4.id])
        XCTAssertEqual(buckets.sections[2].totalBytes, 200)
        XCTAssertEqual(buckets.sections[2].bulkSelectableCount, 1)
    }

    func testSearchMatchesLocalizedHintsAcrossRulesCategoriesRecommendationsAndRecentFlag() {
        let cacheItem = makeItem("应用网络缓存", bytes: 40, category: .cache, recommendation: .recommended)
        let logItem = makeItem("崩溃日志", bytes: 20, category: .logs, recommendation: .reviewSuggested)
        let recentItem = CleanableItem(
            clientID: "other-ai-temp", clientName: "其他 AI 工具临时文件", ruleID: "temp-recent",
            displayName: "tmp-item", fileName: "tmp-item",
            url: FileManager.default.temporaryDirectory.appendingPathComponent("tmp-item"),
            category: .temporary, recommendation: .reviewSuggested, safetyNote: "",
            sizeBytes: 10, fileCount: 1, modifiedAt: Date(), isDirectory: false, isRecentlyModified: true
        )

        let byRule = ScanItemFilter(search: "network cache", matchingRuleIDs: ["fixtures"])
        XCTAssertEqual(byRule.applying(to: [cacheItem, recentItem]).map(\.id), [cacheItem.id])

        let byClient = ScanItemFilter(search: "other ai temp", matchingClientIDs: ["other-ai-temp"])
        XCTAssertEqual(byClient.applying(to: [cacheItem, recentItem]).map(\.id), [recentItem.id])

        let byCategory = ScanItemFilter(search: "logs", matchingCategories: [.logs])
        XCTAssertEqual(byCategory.applying(to: [cacheItem, logItem]).map(\.id), [logItem.id])

        let byRec = ScanItemFilter(search: "review", matchingRecommendations: [.reviewSuggested])
        XCTAssertEqual(byRec.applying(to: [cacheItem, logItem]).map(\.id), [logItem.id])

        let byRecent = ScanItemFilter(search: "recently modified", matchRecentlyModified: true)
        XCTAssertEqual(byRecent.applying(to: [cacheItem, recentItem]).map(\.id), [recentItem.id])
    }

    func testSafeBucketsSortClientIDsByTotalBytesDescendingWithDeterministicTieBreaking() {
        let items = [
            makeItem("c-cache", bytes: 50, category: .cache, clientID: "client-c", clientName: "Client C"),
            makeItem("b-cache", bytes: 200, category: .cache, clientID: "client-b", clientName: "Client B"),
            makeItem("z-cache-1", bytes: 100, category: .cache, clientID: "client-z", clientName: "Client Z"),
            makeItem("a-cache", bytes: 200, category: .cache, clientID: "client-a", clientName: "Client A"),
            makeItem("z-cache-2", bytes: 250, category: .cache, clientID: "client-z", clientName: "Client Z"),
        ]

        let buckets = ScanItemSelection.safeBuckets(in: items)
        XCTAssertEqual(buckets, [
            SafeBucketSummary(
                category: .cache,
                itemCount: 5,
                totalBytes: 800,
                clientIDs: ["client-z", "client-a", "client-b", "client-c"]
            ),
        ])
    }

    func testSafeBucketsAndSelectionExcludeNonBulkSelectableAndHardProtectedRecommendedItems() {
        let eligibleCache = makeItem("eligible-cache", bytes: 120, category: .cache, recommendation: .recommended)
        let individualCache = makeItem(
            "individual-cache",
            bytes: 300,
            category: .cache,
            recommendation: .recommended,
            individual: true
        )
        let protectedCache = makeItem(
            "protected-cache",
            bytes: 500,
            category: .cache,
            recommendation: .recommended,
            protection: "locked"
        )
        let eligibleLog = makeItem("eligible-log", bytes: 80, category: .logs, recommendation: .recommended)
        let reviewLog = makeItem("review-log", bytes: 90, category: .logs, recommendation: .reviewSuggested)
        let riskLog = makeItem("risk-log", bytes: 110, category: .logs, recommendation: .notRecommended)
        let items = [eligibleCache, individualCache, protectedCache, eligibleLog, reviewLog, riskLog]

        XCTAssertTrue(ScanItemSelection.isSafeOneClickEligible(eligibleCache))
        XCTAssertFalse(individualCache.isBulkSelectable)
        XCTAssertFalse(ScanItemSelection.isSafeOneClickEligible(individualCache))
        XCTAssertFalse(ScanItemSelection.isSafeOneClickEligible(protectedCache))
        XCTAssertFalse(ScanItemSelection.isSafeOneClickEligible(reviewLog))
        XCTAssertFalse(ScanItemSelection.isSafeOneClickEligible(riskLog))

        let buckets = ScanItemSelection.safeBuckets(in: items)
        XCTAssertEqual(buckets, [
            SafeBucketSummary(category: .cache, itemCount: 1, totalBytes: 120, clientIDs: ["codex"]),
            SafeBucketSummary(category: .logs, itemCount: 1, totalBytes: 80, clientIDs: ["codex"]),
        ])

        let selected = ScanItemSelection.selectingSafeBuckets(items, categories: [.cache, .logs])
        XCTAssertEqual(selected, [eligibleCache.id, eligibleLog.id])
    }

    private func makeSession(
        _ name: String,
        bytes: Int64,
        evidence: SessionProjectEvidence?,
        sessionID: String,
        individual: Bool = false,
        protection: String? = nil
    ) -> CleanableItem {
        CleanableItem(
            clientID: "codex", clientName: "Codex", ruleID: "sessions", displayName: name,
            fileName: "\(name).jsonl", url: FileManager.default.temporaryDirectory.appendingPathComponent("\(name).jsonl"),
            category: .sessions, recommendation: .reviewSuggested, safetyNote: "", sizeBytes: bytes,
            fileCount: 1, modifiedAt: Date(timeIntervalSince1970: 1_790_000_000), isDirectory: false, hardProtectionReason: protection, requiresIndividualSelection: individual,
            exactSessionID: sessionID, projectEvidence: evidence
        )
    }

    private func makeItem(
        _ name: String,
        bytes: Int64,
        date: Date = Date(timeIntervalSince1970: 1_790_000_000),
        category: ScanCategory = .cache,
        recommendation: CleanupRecommendation = .recommended,
        individual: Bool = false,
        protection: String? = nil,
        title: String? = nil,
        project: String? = nil,
        clientID: String = "codex",
        clientName: String = "Codex"
    ) -> CleanableItem {
        CleanableItem(
            clientID: clientID, clientName: clientName, ruleID: "fixtures", displayName: name,
            fileName: name, url: FileManager.default.temporaryDirectory.appendingPathComponent(name),
            category: category, recommendation: recommendation, safetyNote: "", sizeBytes: bytes,
            fileCount: 1, modifiedAt: date, isDirectory: false,
            hardProtectionReason: protection, requiresIndividualSelection: individual,
            sessionTitle: title, sessionProjectName: project
        )
    }

    /// `.custom` 现仅用于合成条目（技能与 MCP 清理、卸载的应用层级），不再代表「用户手动添加的自定义扫描目录」。
    func testCustomCategoryCopyNoLongerDescribesUserAddedDirectories() {
        for copy in [ScanCategory.custom.displayName, ScanCategory.custom.safetyDescription] {
            XCTAssertFalse(copy.contains("自定义"), "custom 分类文案仍提及已移除的自定义目录功能：\(copy)")
        }
        XCTAssertFalse(ScanCategory.custom.safetyDescription.isEmpty)
    }
}
