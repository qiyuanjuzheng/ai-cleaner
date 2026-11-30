#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif
@testable import AICleanerCore
import XCTest

final class MulticaWorkspaceArtifactsScannerTests: XCTestCase {
    // MARK: - 固定装置

    /// 在假 Home 下构造一个 Multica 任务目录并写入标记文件，返回任务目录 URL。
    @discardableResult
    private func makeTask(
        in sandbox: TestSandbox,
        workspace: String,
        task: String,
        completedAt: String? = "2026-11-29T10:00:00.123456Z",
        withLockFile: Bool = true,
        createWorkdir: Bool = true
    ) throws -> URL {
        let taskURL = try sandbox.createDirectory(relativeToHome: "multica_workspaces_api.example.com/\(workspace)/\(task)")
        if let completedAt {
            let meta = ["kind": "chat", "task_id": "01ARZ3NDEKTSV4RRFFQ69G5FAV", "completed_at": completedAt]
            let data = try JSONSerialization.data(withJSONObject: meta)
            try data.write(to: taskURL.appendingPathComponent(".gc_meta.json"))
        }
        if withLockFile {
            _ = try sandbox.createFile(relativeToHome: "multica_workspaces_api.example.com/\(workspace)/\(task)/.task_lock", byteCount: 0)
        }
        if createWorkdir {
            _ = try sandbox.createDirectory(relativeToHome: "multica_workspaces_api.example.com/\(workspace)/\(task)/workdir")
        }
        return taskURL
    }

    private func makeScanner(homeDirectory: URL) -> MulticaWorkspaceArtifactsScanner {
        MulticaWorkspaceArtifactsScanner(homeDirectory: homeDirectory)
    }

    // MARK: - 已结束任务产物认领

    func testClaimsArtifactsOnlyInFinishedTasks() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }

        let finished = try makeTask(in: sandbox, workspace: "ai-cleaner-e6d4d93c2628", task: "task-09d5897b8ac1")
        _ = try sandbox.createFile(relativeToHome: "multica_workspaces_api.example.com/ai-cleaner-e6d4d93c2628/task-09d5897b8ac1/workdir/apps/desktop/src-tauri/target/lib.rlib", byteCount: 100)
        _ = try sandbox.createFile(relativeToHome: "multica_workspaces_api.example.com/ai-cleaner-e6d4d93c2628/task-09d5897b8ac1/workdir/node_modules/pkg/index.js", byteCount: 50)
        _ = try sandbox.createFile(relativeToHome: "multica_workspaces_api.example.com/ai-cleaner-e6d4d93c2628/task-09d5897b8ac1/workdir/Sources/main.swift", byteCount: 10)

        // 活跃任务：锁被其他进程持有，即使有 gc_meta 也整目录跳过
        let active = try makeTask(in: sandbox, workspace: "ai-cleaner-e6d4d93c2628", task: "task-ffffffffffff")
        _ = try sandbox.createFile(relativeToHome: "multica_workspaces_api.example.com/ai-cleaner-e6d4d93c2628/task-ffffffffffff/workdir/target/bin", byteCount: 200)
        let lockFD = try self.holdLock(at: active.appendingPathComponent(".task_lock"))
        defer { releaseLock(lockFD) }

        // 缺 completed_at 的未知状态任务：保守跳过
        try makeTask(in: sandbox, workspace: "ai-cleaner-e6d4d93c2628", task: "task-111111111111", completedAt: nil)
        _ = try sandbox.createFile(relativeToHome: "multica_workspaces_api.example.com/ai-cleaner-e6d4d93c2628/task-111111111111/workdir/target/o", byteCount: 30)

        // multica_workspaces 之外的同名产物不认领
        _ = try sandbox.createFile(relativeToHome: "somewhere-else/node_modules/m.js", byteCount: 5)

        let scanner = makeScanner(homeDirectory: sandbox.homeURL)
        let items = scanner.scanItems(excludedMatcher: ExcludedItemMatcher(), isCancelled: { false })

        let paths = Set(items.map(\.url.path))
        XCTAssertEqual(paths.count, 2)
        XCTAssertTrue(paths.contains(finished.appendingPathComponent("workdir/apps/desktop/src-tauri/target").path))
        XCTAssertTrue(paths.contains(finished.appendingPathComponent("workdir/node_modules").path))
        for item in items {
            XCTAssertEqual(item.clientID, "multica")
            XCTAssertEqual(item.ruleID, MulticaWorkspaceArtifactsScanner.ruleID)
            XCTAssertEqual(item.category, .cache)
            XCTAssertEqual(item.recommendation, .reviewSuggested)
            XCTAssertTrue(item.isDirectory)
            XCTAssertGreaterThan(item.sizeBytes, 0)
        }
        // 展示名是 workdir 内的相对路径
        XCTAssertEqual(items.first { $0.fileName == "target" }?.displayName, "apps/desktop/src-tauri/target")
    }

    // MARK: - 活跃锁探测

    #if canImport(Darwin) || canImport(Glibc)
    private func holdLock(at url: URL) throws -> Int32 {
        let fd = open(url.path, O_RDWR)
        XCTAssertGreaterThanOrEqual(fd, 0)
        XCTAssertEqual(flock(fd, LOCK_EX), 0)
        return fd
    }

    private func releaseLock(_ fd: Int32) {
        guard fd >= 0 else { return }
        flock(fd, LOCK_UN)
        close(fd)
    }
    #endif

    func testProbeTaskLockReportsFreeForMissingFile() {
        let url = URL(fileURLWithPath: "/nonexistent/.task_lock-\(UUID().uuidString)")
        #if canImport(Darwin) || canImport(Glibc)
        XCTAssertEqual(MulticaWorkspaceArtifactsScanner.probeTaskLock(at: url), .free)
        #else
        XCTAssertEqual(MulticaWorkspaceArtifactsScanner.probeTaskLock(at: url), .unsupported)
        #endif
    }

    // MARK: - 深度、剪枝与符号链接

    func testDepthLimitPrunedDirectoriesAndSymlinks() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }
        try makeTask(in: sandbox, workspace: "wuchu-cf562abaf62c", task: "wuch-4-66d0ef8f3a3e")

        // 深度 6 以内可认领（workdir=0，p1..p5=1..5，node_modules=6）
        _ = try sandbox.createFile(relativeToHome: "multica_workspaces_api.example.com/wuchu-cf562abaf62c/wuch-4-66d0ef8f3a3e/workdir/p1/p2/p3/p4/p5/node_modules/i.js", byteCount: 4)
        // 深度超限：p1..p6=1..6，node_modules=7，不认领
        _ = try sandbox.createFile(relativeToHome: "multica_workspaces_api.example.com/wuchu-cf562abaf62c/wuch-4-66d0ef8f3a3e/workdir/p1/p2/p3/p4/p5/p6/node_modules/i.js", byteCount: 4)
        // .git 内不搜索
        _ = try sandbox.createFile(relativeToHome: "multica_workspaces_api.example.com/wuchu-cf562abaf62c/wuch-4-66d0ef8f3a3e/workdir/repo/.git/hooks/node_modules/i.js", byteCount: 4)
        // 符号链接目录不认领也不深入
        _ = try sandbox.createSymlink(
            relativeToHome: "multica_workspaces_api.example.com/wuchu-cf562abaf62c/wuch-4-66d0ef8f3a3e/workdir/link-target",
            destination: try sandbox.createDirectory(relativeToHome: "outside-real-target")
        )

        let workdir = sandbox.homeURL
            .appendingPathComponent("multica_workspaces_api.example.com/wuchu-cf562abaf62c/wuch-4-66d0ef8f3a3e/workdir")
        let scanner = makeScanner(homeDirectory: sandbox.homeURL)
        let found = Set(scanner.artifactDirectories(under: workdir, isCancelled: { false }).map(\.path))
        XCTAssertEqual(found, [workdir.appendingPathComponent("p1/p2/p3/p4/p5/node_modules").path])
    }

    func testCompletedAtParsesFractionalAndPlainISO8601() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }
        let dir = try sandbox.createDirectory(relativeToHome: "meta-probe")
        let metaURL = dir.appendingPathComponent(".gc_meta.json")
        try Data(#"{"completed_at":"2026-11-22T15:52:46.594693Z"}"#.utf8).write(to: metaURL)
        let expected = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true)
            .parse("2026-11-22T15:52:46.594693Z")
        XCTAssertEqual(
            MulticaWorkspaceArtifactsScanner.completedAt(ofGcMetaAt: metaURL, fileManager: .default),
            expected
        )
        try Data(#"{"completed_at":"2026-11-22T15:52:46Z"}"#.utf8).write(to: metaURL)
        XCTAssertNotNil(MulticaWorkspaceArtifactsScanner.completedAt(ofGcMetaAt: metaURL, fileManager: .default))
        try Data(#"{"completed_at":"garbage"}"#.utf8).write(to: metaURL)
        XCTAssertNil(MulticaWorkspaceArtifactsScanner.completedAt(ofGcMetaAt: metaURL, fileManager: .default))
    }

    // MARK: - ScanEngine 集成

    func testScanEngineSurfacesArtifactsUnderMulticaClient() throws {
        let sandbox = try TestSandbox(prefix: "AICleanerCoreTests-Engine")
        defer { sandbox.cleanup() }
        let task = try makeTask(in: sandbox, workspace: "ai-duanju-571da21e1c40", task: "task-80503cd0b61c")
        _ = try sandbox.createFile(relativeToHome: "multica_workspaces_api.example.com/ai-duanju-571da21e1c40/task-80503cd0b61c/workdir/.build/checkouts/pkg/s.swift", byteCount: 64)

        let engine = ScanEngine(
            homeDirectory: sandbox.homeURL,
            systemTempRoot: nil,
            userTempRoot: nil
        )
        let report = engine.scan()
        let artifacts = report.allItems.filter { $0.ruleID == MulticaWorkspaceArtifactsScanner.ruleID }
        XCTAssertEqual(artifacts.map(\.url.path), [task.appendingPathComponent("workdir/.build").path])
        XCTAssertEqual(artifacts.first?.clientName, "Multica")
        XCTAssertTrue(report.clientSummaries.contains { $0.profile.id == "multica" })
    }
}
