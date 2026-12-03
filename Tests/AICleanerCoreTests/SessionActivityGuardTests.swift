import AICleanerCore
import Foundation
import XCTest

/// 活跃会话守卫核心契约端到端测试：
/// 覆盖验收标准的扫描分层（活跃目录默认保护、历史目录可清理）、
/// 默认拦截、用户显式覆盖、清理记录守卫统计与插件「不建议清理」软建议语义。
final class SessionActivityGuardTests: XCTestCase {
    private let completionMarker = ".completed.json"
    private var sandbox: TestSandbox!

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "SessionGuardTests")
    }

    override func tearDown() {
        sandbox?.cleanup()
        sandbox = nil
    }

    // MARK: - Helpers

    /// 构造带受管标记的任务目录（可附加完成标记，并统一指定目录与全部后代的修改时间——
    /// 扫描量取的 modifiedAt 取目录及其后代中最晚者，须全部回溯才能模拟历史目录）
    @discardableResult
    private func makeTaskDirectory(
        _ relativePath: String,
        marker: String = ".task_lock",
        completedMarker: Bool = false,
        modifiedAt: Date? = nil
    ) throws -> URL {
        let taskURL = try sandbox.createDirectory(relativeToHome: relativePath)
        try Data().write(to: taskURL.appendingPathComponent(marker))
        try Data(repeating: 0x41, count: 128).write(to: taskURL.appendingPathComponent("payload.bin"))
        if completedMarker {
            try "{}".write(to: taskURL.appendingPathComponent(completionMarker), atomically: true, encoding: .utf8)
        }
        if let modifiedAt {
            let fileManager = FileManager.default
            let childURLs = try fileManager.contentsOfDirectory(at: taskURL, includingPropertiesForKeys: nil)
            for childURL in childURLs {
                try fileManager.setAttributes([.modificationDate: modifiedAt], ofItemAtPath: childURL.path)
            }
            try fileManager.setAttributes([.modificationDate: modifiedAt], ofItemAtPath: taskURL.path)
        }
        return taskURL.standardizedFileURL
    }

    private func makePlatform(activeLockNames: Set<String> = []) -> SandboxPlatformAdapter {
        SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: HostPlatformAdapter.shared.platform,
            homeDirectory: sandbox.homeURL,
            activeLockOverride: { lockURL in activeLockNames.contains(lockURL.lastPathComponent) }
        )
    }

    /// 单规则 taskWorkspaces profile（对应内置 client pack 编译产物形态）
    private func makeTaskWorkspaceProfile() -> AIClientProfile {
        AIClientProfile(
            id: "testclient",
            name: "TestClient",
            symbolName: "terminal",
            accentToken: "testclient",
            description: "TestClient",
            protectedSummary: "Protected",
            rules: [
                ScanRule(
                    id: "testclient-task-workspaces",
                    displayName: "任务工作区",
                    path: "multica_workspaces*",
                    category: .sessions,
                    mode: .taskWorkspaces,
                    recommendation: .reviewSuggested,
                    explanation: "任务沙箱",
                    safetyProfile: .ephemeralWorkspace,
                    workspaceMaxDepth: 2,
                    excludeDirNames: [".task_roots"],
                    anyMarkers: [".task_lock", completionMarker],
                    lockFiles: [".task_lock"],
                    workspaceCompletion: WorkspaceCompletionRule(markerFile: completionMarker, titleKeys: [])
                )
            ]
        )
    }

    private func makeMoveTrashPerformer() -> MoveTrashPerformer {
        MoveTrashPerformer(trashDir: sandbox.homeURL.appendingPathComponent("fake-trash", isDirectory: true))
    }

    // MARK: - 验收 2：混布活跃/历史目录，扫描仅把历史目录纳入可清理清单

    func testMixedActiveAndCompletedWorkspacesOnlyCompletedAreCleanable() throws {
        let now = Date()
        _ = try makeTaskDirectory(
            "multica_workspaces/demo/task-active",
            modifiedAt: now.addingTimeInterval(-3600)
        )
        _ = try makeTaskDirectory(
            "multica_workspaces/demo/task-completed",
            completedMarker: true,
            modifiedAt: now.addingTimeInterval(-48 * 3600)
        )
        // 无标记目录：不构成任务工作区候选，守卫与清单都不应涉及
        _ = try sandbox.createDirectory(relativeToHome: "multica_workspaces/demo/plain-old")

        let platform = makePlatform()
        let detector = MarkerRecencyActivityDetector(
            platform: platform,
            managedMarkerNames: [".task_lock"],
            activeWindowHours: 24
        )
        let engine = ScanEngine(
            homeDirectory: sandbox.homeURL,
            builtInProfiles: [makeTaskWorkspaceProfile()],
            systemTempRoot: nil,
            now: now,
            sessionActivityGuards: ["testclient": detector],
            platform: platform
        )
        let report = engine.scan()
        let summary = try XCTUnwrap(report.clientSummaries.first)

        // 历史任务目录：留在可清理清单，附「已完成」指引
        XCTAssertEqual(summary.items.map(\.fileName), ["task-completed"])
        let completedItem = try XCTUnwrap(summary.items.first)
        XCTAssertFalse(completedItem.isGuardedActiveSession)
        XCTAssertNil(completedItem.sessionActivityGuardReasons)
        XCTAssertEqual(completedItem.safetyNoteMessage?.key, "core.workspace.completed")
        XCTAssertEqual(completedItem.category, .sessions)
        XCTAssertTrue(completedItem.isCleanable)

        // 活跃任务目录：被守卫判定排除出可清理清单，归入受保护展示（置灰），保留覆盖入口
        XCTAssertEqual(summary.protectedItems.map(\.fileName), ["task-active"])
        let guardedItem = try XCTUnwrap(summary.protectedItems.first)
        XCTAssertTrue(guardedItem.isGuardedActiveSession)
        XCTAssertEqual(guardedItem.sessionActivityGuardReasons?.map(\.key), [SessionActivityReasonKey.recentActivityWindow])
        XCTAssertEqual(guardedItem.category, .protectedData)
        XCTAssertEqual(guardedItem.recommendation, .notRecommended)
        XCTAssertNil(guardedItem.hardProtectionReason, "不得设置硬保护：必须保留「我了解风险，仍要清理」的覆盖入口")
        XCTAssertTrue(guardedItem.requiresIndividualSelection)
        XCTAssertEqual(guardedItem.safetyNoteMessage?.key, "core.sessionGuard.protectedItemNote")

        // 守卫不改变历史目录的可清理判定，也不把无标记目录牵连进来
        XCTAssertFalse(summary.items.contains { $0.fileName == "task-active" })
        XCTAssertFalse(summary.items.contains { $0.fileName == "plain-old" })
        XCTAssertFalse(summary.protectedItems.contains { $0.fileName == "plain-old" })
    }

    // MARK: - 验收 1 + 4：默认拦截活跃目录，守卫生效情况写入清理结果

    func testGuardedActiveSessionBlockedByDefaultAndCountedInResult() throws {
        let now = Date()
        _ = try makeTaskDirectory("multica_workspaces/demo/task-active", modifiedAt: now.addingTimeInterval(-600))
        let (guardedItem, activeURL) = try scanSingleGuardedItem(now: now)

        let cleaner = TrashCleaner(platform: makePlatform(), performer: makeMoveTrashPerformer())
        let result = cleaner.trash(items: [guardedItem])

        XCTAssertTrue(result.trashedItems.isEmpty, "未确认风险覆盖前，活跃会话目录不得被清理")
        XCTAssertEqual(result.skippedProtectedItems.count, 1)
        XCTAssertEqual(result.skippedProtectedItems.first?.reasonMessage?.key, "safety.sessionGuard.guardedBlocked")
        // 守卫生效情况写入清理结果：本次保护了 1 个目录
        XCTAssertEqual(result.sessionGuard.guardedActiveSessionCount, 1)
        XCTAssertEqual(result.sessionGuard.overriddenActiveSessionCount, 0)
        XCTAssertEqual(result.sessionGuard.guardedActiveSessionNames, [guardedItem.preferredDisplayTitle])
        // 目录原样保留
        XCTAssertTrue(FileManager.default.fileExists(atPath: activeURL.path))
    }

    // MARK: - 验收 6：用户显式覆盖可清理活跃目录，清理记录标注「含用户显式覆盖」

    func testExplicitOverrideAllowsGuardedActiveSessionAndMarksHistoryRecord() throws {
        let now = Date()
        _ = try makeTaskDirectory("multica_workspaces/demo/task-active", modifiedAt: now.addingTimeInterval(-600))
        let (guardedItem, activeURL) = try scanSingleGuardedItem(now: now)

        // 扫描后目录内容继续变化（活跃会话的常态），只放行内容变化、不豁免身份复核
        try Data(repeating: 0x42, count: 32).write(to: activeURL.appendingPathComponent("new-output.log"))

        let snapshot = try XCTUnwrap(guardedItem.cleanupSnapshot, "扫描必须为守卫条目捕获清理快照")
        let cleaner = TrashCleaner(platform: makePlatform(), performer: makeMoveTrashPerformer())
        let result = cleaner.trash(
            items: [guardedItem],
            allowNotRecommendedOverride: true,
            scannedSnapshots: [guardedItem.id: snapshot]
        )

        XCTAssertEqual(result.trashedCount, 1, "用户显式覆盖后清理应完成，不得硬阻断")
        XCTAssertTrue(result.failedItems.isEmpty)
        XCTAssertEqual(result.sessionGuard.overriddenActiveSessionCount, 1)
        XCTAssertEqual(result.sessionGuard.overriddenActiveSessionNames, [guardedItem.preferredDisplayTitle])
        XCTAssertEqual(result.sessionGuard.guardedActiveSessionCount, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: activeURL.path))

        // 清理记录标注「含用户显式覆盖」
        let record = try XCTUnwrap(CleanupHistoryRecord.from(result: result))
        let sessionGuard = try XCTUnwrap(record.sessionGuard)
        XCTAssertEqual(sessionGuard.overriddenActiveSessionCount, 1)
        XCTAssertEqual(sessionGuard.guardedActiveSessionCount, 0)
    }

    func testExplicitOverrideRejectsReplacedGuardedActiveSessionRoot() throws {
        let now = Date()
        let activeURL = try makeTaskDirectory("multica_workspaces/demo/task-active", modifiedAt: now.addingTimeInterval(-600))
        let (guardedItem, _) = try scanSingleGuardedItem(now: now)

        // 路径上已被替换成另一个目录（根身份变化）：即使显式覆盖也必须拦截
        try FileManager.default.removeItem(at: activeURL)
        _ = try makeTaskDirectory("multica_workspaces/demo/task-active", modifiedAt: now.addingTimeInterval(-600))

        let snapshot = try XCTUnwrap(guardedItem.cleanupSnapshot)
        let cleaner = TrashCleaner(platform: makePlatform(), performer: makeMoveTrashPerformer())
        let result = cleaner.trash(
            items: [guardedItem],
            allowNotRecommendedOverride: true,
            scannedSnapshots: [guardedItem.id: snapshot]
        )

        XCTAssertTrue(result.trashedItems.isEmpty)
        XCTAssertEqual(result.failedItems.first?.reasonMessage?.key, "core.cleanup.itemReplaced")
        XCTAssertEqual(result.sessionGuard.overriddenActiveSessionCount, 0)
    }

    // MARK: - 验收 4：进程锁复核拦截计入守卫统计

    func testRunningLockRecheckCountedInSessionGuardSummary() throws {
        let now = Date()
        _ = try makeTaskDirectory(
            "multica_workspaces/demo/task-completed",
            completedMarker: true,
            modifiedAt: now.addingTimeInterval(-48 * 3600)
        )
        // 扫描时锁未被进程持有（目录仍在可清理清单）；清理前复核时锁已被持有
        let scanPlatform = makePlatform()
        let detector = MarkerRecencyActivityDetector(
            platform: scanPlatform,
            managedMarkerNames: [".task_lock"],
            activeWindowHours: 24
        )
        let engine = ScanEngine(
            homeDirectory: sandbox.homeURL,
            builtInProfiles: [makeTaskWorkspaceProfile()],
            systemTempRoot: nil,
            now: now,
            sessionActivityGuards: ["testclient": detector],
            platform: scanPlatform
        )
        let report = engine.scan()
        let completedItem = try XCTUnwrap(report.clientSummaries.first?.items.first)

        // 清理前复核发现锁被进程持有 → 拦截并计入统计
        let trashPlatform = makePlatform(activeLockNames: [".task_lock"])
        let cleaner = TrashCleaner(platform: trashPlatform, performer: makeMoveTrashPerformer())
        let result = cleaner.trash(items: [completedItem])

        XCTAssertTrue(result.trashedItems.isEmpty)
        XCTAssertEqual(result.skippedProtectedItems.first?.reasonMessage?.key, "safety.workspace.activeTaskLock")
        XCTAssertEqual(result.sessionGuard.runningLockBlockedCount, 1)
    }

    // MARK: - 验收 5：插件「不建议清理」仅为软建议，无硬阻断

    func testPluginNotRecommendedRuleStaysAdvisoryWithoutHardBlock() throws {
        let now = Date()
        // 插件 client pack 的会话子目录规则：recommendation notRecommended 只是建议语义
        let profile = AIClientProfile(
            id: "pluginclient",
            name: "PluginClient",
            symbolName: "terminal",
            accentToken: "pluginclient",
            description: "PluginClient",
            protectedSummary: "Protected",
            rules: [
                ScanRule(
                    id: "pluginclient-sessions",
                    displayName: "插件会话",
                    path: ".pluginclient/sessions",
                    category: .sessions,
                    mode: .children,
                    recommendation: .notRecommended,
                    explanation: "插件标记为不建议清理"
                )
            ]
        )
        let sessionURL = try sandbox.createDirectory(relativeToHome: ".pluginclient/sessions/live-session")
        try Data(repeating: 0x41, count: 64).write(to: sessionURL.appendingPathComponent("transcript.jsonl"))
        try FileManager.default.setAttributes(
            [.modificationDate: now.addingTimeInterval(-300)],
            ofItemAtPath: sessionURL.path
        )

        let platform = makePlatform()
        let engine = ScanEngine(
            homeDirectory: sandbox.homeURL,
            builtInProfiles: [profile],
            systemTempRoot: nil,
            now: now,
            platform: platform
        )
        let report = engine.scan()
        let summary = try XCTUnwrap(report.clientSummaries.first)
        // 软建议语义：插件「不建议清理」规则以置灰受保护条目呈现（默认不勾选 + 提示文案），
        // 不设硬保护原因，也不被活跃会话守卫接管
        XCTAssertEqual(summary.items.count, 0)
        let item = try XCTUnwrap(summary.protectedItems.first)
        XCTAssertEqual(item.ruleID, "pluginclient-sessions")
        XCTAssertEqual(item.recommendation, .notRecommended)
        XCTAssertEqual(item.category, .protectedData)
        XCTAssertNil(item.hardProtectionReason, "插件软建议不得携带硬保护：必须保留用户显式覆盖入口")
        XCTAssertNotNil(item.cleanupSnapshot, "无硬保护的建议条目必须保留快照以支持覆盖路径")
        XCTAssertFalse(item.isGuardedActiveSession)

        // 默认拦截路径：未确认风险时跳过（提示，而非硬阻断报错）
        let cleaner = TrashCleaner(platform: platform, performer: makeMoveTrashPerformer())
        let defaultResult = cleaner.trash(items: [item])
        XCTAssertTrue(defaultResult.trashedItems.isEmpty)
        XCTAssertEqual(defaultResult.skippedProtectedItems.first?.reasonMessage?.key, "core.cleanup.notRecommendedBlocked")
        XCTAssertEqual(defaultResult.sessionGuard.guardedActiveSessionCount, 0, "插件软建议与活跃会话守卫无关")

        // 用户手动选择并确认风险后：清理完成，无硬阻断
        let snapshot = try XCTUnwrap(item.cleanupSnapshot)
        let overrideResult = cleaner.trash(
            items: [item],
            allowNotRecommendedOverride: true,
            scannedSnapshots: [item.id: snapshot]
        )
        XCTAssertEqual(overrideResult.trashedCount, 1)
        XCTAssertTrue(overrideResult.failedItems.isEmpty)
    }

    // MARK: - children 会话目录同样接入守卫

    func testChildrenSessionRuleConsultsSessionActivityGuard() throws {
        let now = Date()
        let sessionURL = try sandbox.createDirectory(relativeToHome: ".pluginclient/sessions/live-session")
        try Data(repeating: 0x41, count: 64).write(to: sessionURL.appendingPathComponent("transcript.jsonl"))
        try Data().write(to: sessionURL.appendingPathComponent(".session_lock"))
        try FileManager.default.setAttributes(
            [.modificationDate: now.addingTimeInterval(-300)],
            ofItemAtPath: sessionURL.path
        )
        // 无受管标记的普通会话目录：守卫不介入
        let plainURL = try sandbox.createDirectory(relativeToHome: ".pluginclient/sessions/plain-session")
        try Data(repeating: 0x41, count: 64).write(to: plainURL.appendingPathComponent("transcript.jsonl"))
        try FileManager.default.setAttributes(
            [.modificationDate: now.addingTimeInterval(-300)],
            ofItemAtPath: plainURL.path
        )

        let profile = AIClientProfile(
            id: "pluginclient",
            name: "PluginClient",
            symbolName: "terminal",
            accentToken: "pluginclient",
            description: "PluginClient",
            protectedSummary: "Protected",
            rules: [
                ScanRule(
                    id: "pluginclient-sessions",
                    displayName: "插件会话",
                    path: ".pluginclient/sessions",
                    category: .sessions,
                    mode: .children,
                    recommendation: .reviewSuggested,
                    explanation: "插件会话"
                )
            ]
        )

        let platform = makePlatform()
        let detector = MarkerRecencyActivityDetector(
            platform: platform,
            managedMarkerNames: [".session_lock"],
            activeWindowHours: 24
        )
        let engine = ScanEngine(
            homeDirectory: sandbox.homeURL,
            builtInProfiles: [profile],
            systemTempRoot: nil,
            now: now,
            sessionActivityGuards: ["pluginclient": detector],
            platform: platform
        )
        let report = engine.scan()
        let summary = try XCTUnwrap(report.clientSummaries.first)

        XCTAssertEqual(summary.items.map(\.fileName), ["plain-session"])
        XCTAssertEqual(summary.protectedItems.map(\.fileName), ["live-session"])
        let guardedItem = try XCTUnwrap(summary.protectedItems.first)
        XCTAssertTrue(guardedItem.isGuardedActiveSession)
        XCTAssertEqual(guardedItem.sessionActivityGuardReasons?.map(\.key), [SessionActivityReasonKey.recentActivityWindow])
    }

    // MARK: - Shared

    /// 单活跃任务目录场景：扫描后返回守卫判定的受保护条目及其磁盘路径
    private func scanSingleGuardedItem(now: Date) throws -> (CleanableItem, URL) {
        let platform = makePlatform()
        let detector = MarkerRecencyActivityDetector(
            platform: platform,
            managedMarkerNames: [".task_lock"],
            activeWindowHours: 24
        )
        let engine = ScanEngine(
            homeDirectory: sandbox.homeURL,
            builtInProfiles: [makeTaskWorkspaceProfile()],
            systemTempRoot: nil,
            now: now,
            sessionActivityGuards: ["testclient": detector],
            platform: platform
        )
        let report = engine.scan()
        let guardedItem = try XCTUnwrap(report.clientSummaries.first?.protectedItems.first)
        let activeURL = sandbox.homeURL
            .appendingPathComponent("multica_workspaces/demo/task-active", isDirectory: true)
            .standardizedFileURL
        return (guardedItem, activeURL)
    }
}

/// 测试用移入废纸篓执行器：把条目移动到沙箱内的假废纸篓目录
final class MoveTrashPerformer: TrashPerforming, @unchecked Sendable {
    let trashDir: URL

    init(trashDir: URL) {
        self.trashDir = trashDir
    }

    func trashItem(at url: URL) throws -> URL? {
        try FileManager.default.createDirectory(at: trashDir, withIntermediateDirectories: true)
        let dest = trashDir.appendingPathComponent("\(UUID().uuidString)-\(url.lastPathComponent)")
        try FileManager.default.moveItem(at: url, to: dest)
        return dest
    }
}
