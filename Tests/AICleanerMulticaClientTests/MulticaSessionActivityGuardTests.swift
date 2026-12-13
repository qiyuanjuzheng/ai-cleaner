import AICleanerCore
import Foundation
import XCTest

import AICleanerMulticaClient

/// Multica 内置 client 模块活跃会话守卫判定测试：
/// 覆盖身份标记、活跃窗口、守护进程登记表反查与完成标记的组合语义。
final class MulticaSessionActivityGuardTests: XCTestCase {
    private var sandbox: TestSandbox!

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "MulticaGuardTests")
    }

    override func tearDown() {
        sandbox?.cleanup()
        sandbox = nil
    }

    // MARK: - Helpers

    /// 构造一个带 Multica 受管标记的任务目录，可指定目录修改时间
    @discardableResult
    private func makeTaskDirectory(
        _ relativePath: String,
        modifiedAt: Date? = nil,
        markers: Set<String> = [".task_lock", ".managed_env.json"],
        completionMarker: Bool = false
    ) throws -> URL {
        let taskURL = try sandbox.createDirectory(relativeToHome: relativePath)
        for marker in markers {
            let markerURL = taskURL.appendingPathComponent(marker)
            try Data().write(to: markerURL)
        }
        if completionMarker {
            try Data().write(to: taskURL.appendingPathComponent(".gc_meta.json"))
        }
        if let modifiedAt {
            try FileManager.default.setAttributes([.modificationDate: modifiedAt], ofItemAtPath: taskURL.path)
        }
        return taskURL.standardizedFileURL
    }

    /// 在沙箱 Home 下写入守护进程任务登记表条目，登记指定任务目录
    private func registerTaskDirectory(relativePath: String) throws {
        let entryURL = try sandbox.createFile(
            relativeToHome: "multica_workspaces/.task_roots/abc123def456/root.json",
            byteCount: 0
        )
        let payload: [String: String] = [
            "workspace_id": "ws-0001",
            "task_id": "task-0001",
            "relative_path": relativePath
        ]
        let data = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
        try data.write(to: entryURL)
    }

    private func makeGuard() -> MulticaSessionActivityGuard {
        MulticaSessionActivityGuard(
            platform: SandboxPlatformAdapter(
                wrapping: HostPlatformAdapter.shared,
                platform: HostPlatformAdapter.shared.platform,
                homeDirectory: sandbox.homeURL
            ),
            homeDirectory: sandbox.homeURL
        )
    }

    // MARK: - Verdict semantics

    func testFreshManagedDirectoryInsideWindowJudgedActiveByRecentActivity() throws {
        let now = Date()
        let taskURL = try makeTaskDirectory("multica_workspaces/demo/task-fresh", modifiedAt: now.addingTimeInterval(-3600))

        let verdict = makeGuard().evaluateActivity(of: taskURL, modifiedAt: now.addingTimeInterval(-3600), referenceNow: now)

        XCTAssertTrue(verdict.isActive)
        XCTAssertEqual(
            verdict.reasons.map(\.key),
            [SessionActivityReasonKey.recentActivityWindow],
            "窗口内目录只有活跃窗口一个判活信号"
        )
    }

    func testOldRegisteredDirectoryWithoutCompletionMarkerJudgedActiveByRegistry() throws {
        let now = Date()
        let stale = now.addingTimeInterval(-48 * 3600)
        let taskURL = try makeTaskDirectory("multica_workspaces/demo/task-running", modifiedAt: stale)
        try registerTaskDirectory(relativePath: "demo/task-running")

        let verdict = makeGuard().evaluateActivity(of: taskURL, modifiedAt: stale, referenceNow: now)

        XCTAssertTrue(verdict.isActive, "登记表仍登记为进行中任务（无完成标记）时应判活")
        XCTAssertEqual(
            verdict.reasons.map(\.key),
            [SessionActivityReasonKey.ownershipRegistryActive],
            "窗口外目录只有登记表一个判活信号"
        )
    }

    func testOldRegisteredDirectoryWithCompletionMarkerJudgedInactive() throws {
        let now = Date()
        let stale = now.addingTimeInterval(-48 * 3600)
        let taskURL = try makeTaskDirectory(
            "multica_workspaces/demo/task-completed",
            modifiedAt: stale,
            completionMarker: true
        )
        try registerTaskDirectory(relativePath: "demo/task-completed")

        let verdict = makeGuard().evaluateActivity(of: taskURL, modifiedAt: stale, referenceNow: now)

        XCTAssertFalse(verdict.isActive, "完成标记说明登记表条目只是注销滞后残留，不应判活")
    }

    func testOldUnregisteredDirectoryJudgedInactive() throws {
        let now = Date()
        let stale = now.addingTimeInterval(-48 * 3600)
        let taskURL = try makeTaskDirectory("multica_workspaces/demo/task-history", modifiedAt: stale)

        let verdict = makeGuard().evaluateActivity(of: taskURL, modifiedAt: stale, referenceNow: now)

        XCTAssertFalse(verdict.isActive, "窗口外且未登记的历史任务目录应可清理")
    }

    func testUnmarkedDirectoryIsNeverJudgedActiveEvenWhenFresh() throws {
        let now = Date()
        let fresh = now.addingTimeInterval(-60)
        let unmarkedURL = try sandbox.createDirectory(relativeToHome: "multica_workspaces/demo/plain-dir")
        try FileManager.default.setAttributes([.modificationDate: fresh], ofItemAtPath: unmarkedURL.path)

        let verdict = makeGuard().evaluateActivity(of: unmarkedURL, modifiedAt: fresh, referenceNow: now)

        XCTAssertFalse(verdict.isActive, "身份判定不通过（无受管标记）时即使目录很新也不归守卫管辖")
    }

    func testBothSignalsCombineIntoActiveVerdict() throws {
        let now = Date()
        let taskURL = try makeTaskDirectory("multica_workspaces/demo/task-both", modifiedAt: now)
        try registerTaskDirectory(relativePath: "demo/task-both")

        let verdict = makeGuard().evaluateActivity(of: taskURL, modifiedAt: now, referenceNow: now)

        XCTAssertTrue(verdict.isActive)
        XCTAssertEqual(
            Set(verdict.reasons.map(\.key)),
            [SessionActivityReasonKey.recentActivityWindow, SessionActivityReasonKey.ownershipRegistryActive]
        )
    }

    func testRegistryLookupHandlesNestedWorkspaceRootsAndStaleEntries() throws {
        let now = Date()
        let stale = now.addingTimeInterval(-72 * 3600)
        // 带域后缀的 workspace 根与另一份独立登记表都应被反查到
        let guardedURL = try makeTaskDirectory(
            "multica_workspaces_desktop-api.multica.ai/demo/task-hosted",
            modifiedAt: stale
        )
        let entryURL = try sandbox.createFile(
            relativeToHome: "multica_workspaces_desktop-api.multica.ai/.task_roots/hash-2/root.json",
            byteCount: 0
        )
        try JSONSerialization.data(withJSONObject: [
            "relative_path": "demo/task-hosted"
        ], options: [.sortedKeys]).write(to: entryURL)

        // 非任务目录出现在登记表 path 中也不影响其他目录判定
        let unrelatedURL = try makeTaskDirectory("multica_workspaces/demo/task-other", modifiedAt: stale)

        let guardInstance = makeGuard()
        XCTAssertTrue(guardInstance.evaluateActivity(of: guardedURL, modifiedAt: stale, referenceNow: now).isActive)
        XCTAssertFalse(guardInstance.evaluateActivity(of: unrelatedURL, modifiedAt: stale, referenceNow: now).isActive)
    }

    func testMalformedRegistryEntriesAreIgnored() throws {
        let now = Date()
        let stale = now.addingTimeInterval(-48 * 3600)
        let taskURL = try makeTaskDirectory("multica_workspaces/demo/task-kept", modifiedAt: stale)
        _ = try sandbox.createFile(
            relativeToHome: "multica_workspaces/.task_roots/broken/root.json",
            byteCount: 0
        )
        try "not-json".write(
            to: sandbox.homeURL.appendingPathComponent("multica_workspaces/.task_roots/broken/root.json"),
            atomically: true,
            encoding: .utf8
        )

        let verdict = makeGuard().evaluateActivity(of: taskURL, modifiedAt: stale, referenceNow: now)

        XCTAssertFalse(verdict.isActive, "损坏的登记表条目必须被忽略，绝不能误判活")
    }

    func testRegistryIgnoresSymlinkedEntryAndPathTraversal() throws {
        let now = Date()
        let stale = now.addingTimeInterval(-48 * 3600)
        let targetTaskURL = try makeTaskDirectory("multica_workspaces/demo/task-symlink-test", modifiedAt: stale)
        let outsideTaskURL = try makeTaskDirectory("outside_task", modifiedAt: stale)

        // 1) root.json is a symlink pointing to an external payload
        let externalPayload = try sandbox.createFile(relativeToHome: "external-root.json", byteCount: 0)
        try JSONSerialization.data(
            withJSONObject: ["relative_path": "demo/task-symlink-test"],
            options: [.sortedKeys]
        ).write(to: externalPayload)
        let symlinkEntryDir = try sandbox.createDirectory(relativeToHome: "multica_workspaces/.task_roots/symlink-entry")
        try FileManager.default.createSymbolicLink(
            at: symlinkEntryDir.appendingPathComponent("root.json"),
            withDestinationURL: externalPayload
        )

        // 2) root.json attempts path traversal outside workspaceRoot
        let traversalEntryURL = try sandbox.createFile(
            relativeToHome: "multica_workspaces/.task_roots/traversal-entry/root.json",
            byteCount: 0
        )
        try JSONSerialization.data(
            withJSONObject: ["relative_path": "../outside_task"],
            options: [.sortedKeys]
        ).write(to: traversalEntryURL)

        let guardInstance = makeGuard()
        XCTAssertFalse(
            guardInstance.evaluateActivity(of: targetTaskURL, modifiedAt: stale, referenceNow: now).isActive,
            "符号链接 root.json 必须被忽略"
        )
        XCTAssertFalse(
            guardInstance.evaluateActivity(of: outsideTaskURL, modifiedAt: stale, referenceNow: now).isActive,
            "带 ../ 越界路径的登记条目必须被忽略"
        )
    }

    func testGuardClientIDMatchesBuiltInProfile() {
        let profiles = BuiltInClientRules.profiles(for: HostPlatformAdapter.shared)
        XCTAssertTrue(profiles.contains { $0.id == MulticaSessionActivityGuard.clientID })
    }
}
