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

final class GeneratedWorkspaceArtifactsScannerTests: XCTestCase {
    // MARK: - 固定装置

    /// 构造与内置 multica-task-artifacts 同构的 taskWorkspaces 规则。
    private func makeRule(
        // 与内置目录一致：ScanRule.path 是相对 home 的路径（`{home}` 占位符在生成期已被拆解），通配段由扫描器枚举匹配
        path: String = "multica_workspaces_*",
        taskMetaFile: String? = ".gc_meta.json",
        taskLockFile: String? = ".task_lock",
        workdirName: String? = "workdir"
    ) -> ScanRule {
        ScanRule(
            id: "fixture-task-artifacts",
            displayName: "任务工作区构建产物",
            path: path,
            category: .cache,
            mode: .taskWorkspaces,
            recommendation: .reviewSuggested,
            explanation: "已结束任务工作区内的构建产物，删除后可重新生成。",
            taskMetaFile: taskMetaFile,
            taskLockFile: taskLockFile,
            workdirName: workdirName,
            artifactDirNames: ["node_modules", "target", ".build", "DerivedData", ".gradle", ".next", ".turbo", "Pods"],
            prunedDirNames: [".git"],
            maxSearchDepth: 6
        )
    }

    private func makeScanner(rule: ScanRule, homeDirectory: URL) -> GeneratedWorkspaceArtifactsScanner {
        GeneratedWorkspaceArtifactsScanner(
            rule: rule, homeDirectory: homeDirectory, sizer: DirectorySizer()
        )
    }

    private func scanItems(rule: ScanRule, homeDirectory: URL) -> [CleanableItem] {
        makeScanner(rule: rule, homeDirectory: homeDirectory)
            .scanItems(clientID: "fixture", clientName: "Fixture",
                       excludedMatcher: ExcludedItemMatcher(), isCancelled: { false })
    }

    /// 在假 Home 下构造一个代理平台任务目录并写入标记文件，返回任务目录 URL。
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

        // 工作区根模式之外的同名产物不认领
        _ = try sandbox.createFile(relativeToHome: "somewhere-else/node_modules/m.js", byteCount: 5)

        let rule = makeRule()
        let items = scanItems(rule: rule, homeDirectory: sandbox.homeURL)

        let paths = Set(items.map(\.url.path))
        XCTAssertEqual(paths.count, 2)
        XCTAssertTrue(paths.contains(finished.appendingPathComponent("workdir/apps/desktop/src-tauri/target").path))
        XCTAssertTrue(paths.contains(finished.appendingPathComponent("workdir/node_modules").path))
        for item in items {
            XCTAssertEqual(item.clientID, "fixture")
            XCTAssertEqual(item.ruleID, "fixture-task-artifacts")
            XCTAssertEqual(item.category, .cache)
            XCTAssertEqual(item.recommendation, .reviewSuggested)
            XCTAssertTrue(item.isDirectory)
            XCTAssertGreaterThan(item.sizeBytes, 0)
            XCTAssertTrue(item.safetyNote.hasPrefix("ai-cleaner · task-09d5897b8ac1："))
        }
        // 展示名是搜索根内的相对路径
        XCTAssertEqual(items.first { $0.fileName == "target" }?.displayName, "apps/desktop/src-tauri/target")
    }

    // MARK: - 仅声明锁文件（无元数据）的平台形态

    func testLockOnlyPlatformIdentifiesTasksByLockFile() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }
        let rule = makeRule(taskMetaFile: nil, workdirName: nil)
        let task = try sandbox.createDirectory(relativeToHome: "multica_workspaces_api.example.com/w1/task-aaaaaaaaaaaa")
        _ = try sandbox.createFile(relativeToHome: "multica_workspaces_api.example.com/w1/task-aaaaaaaaaaaa/.task_lock", byteCount: 0)
        _ = try sandbox.createFile(relativeToHome: "multica_workspaces_api.example.com/w1/task-aaaaaaaaaaaa/node_modules/i.js", byteCount: 20)
        // 无锁文件的普通目录不视为任务
        try sandbox.createDirectory(relativeToHome: "multica_workspaces_api.example.com/w1/plain-dir")
        _ = try sandbox.createFile(relativeToHome: "multica_workspaces_api.example.com/w1/plain-dir/node_modules/i.js", byteCount: 20)

        let items = scanItems(rule: rule, homeDirectory: sandbox.homeURL)
        XCTAssertEqual(items.map(\.url.path), [task.appendingPathComponent("node_modules").path])
        XCTAssertEqual(items.first?.displayName, "node_modules")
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
        XCTAssertEqual(GeneratedWorkspaceArtifactsScanner.probeTaskLock(at: url), .free)
        #else
        XCTAssertEqual(GeneratedWorkspaceArtifactsScanner.probeTaskLock(at: url), .unsupported)
        #endif
    }

    // MARK: - 通配与深度、剪枝、符号链接

    func testWildcardMatch() {
        XCTAssertTrue(GeneratedWorkspaceArtifactsScanner.wildcardMatch("multica_workspaces_api.example.com", pattern: "multica_workspaces_*"))
        XCTAssertTrue(GeneratedWorkspaceArtifactsScanner.wildcardMatch("multica_workspaces_", pattern: "multica_workspaces_*"))
        XCTAssertFalse(GeneratedWorkspaceArtifactsScanner.wildcardMatch("not_workspaces_api", pattern: "multica_workspaces_*"))
        XCTAssertTrue(GeneratedWorkspaceArtifactsScanner.wildcardMatch("anything", pattern: "*"))
        XCTAssertEqual(GeneratedWorkspaceArtifactsScanner.wildcardMatch("literal", pattern: "literal"), true)
        XCTAssertFalse(GeneratedWorkspaceArtifactsScanner.wildcardMatch("other", pattern: "literal"))
    }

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
        let scanner = makeScanner(rule: makeRule(), homeDirectory: sandbox.homeURL)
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
            GeneratedWorkspaceArtifactsScanner.completedAt(ofMetaAt: metaURL, key: "completed_at", fileManager: .default),
            expected
        )
        try Data(#"{"completed_at":"2026-11-22T15:52:46Z"}"#.utf8).write(to: metaURL)
        XCTAssertNotNil(GeneratedWorkspaceArtifactsScanner.completedAt(ofMetaAt: metaURL, key: "completed_at", fileManager: .default))
        try Data(#"{"completed_at":"garbage"}"#.utf8).write(to: metaURL)
        XCTAssertNil(GeneratedWorkspaceArtifactsScanner.completedAt(ofMetaAt: metaURL, key: "completed_at", fileManager: .default))
        // 自定义键名
        try Data(#"{"finishedAt":"2026-11-22T15:52:46Z"}"#.utf8).write(to: metaURL)
        XCTAssertNotNil(GeneratedWorkspaceArtifactsScanner.completedAt(ofMetaAt: metaURL, key: "finishedAt", fileManager: .default))
        XCTAssertNil(GeneratedWorkspaceArtifactsScanner.completedAt(ofMetaAt: metaURL, key: "completed_at", fileManager: .default))
    }

    // MARK: - ScanEngine 集成（内置规则数据端到端）

    func testScanEngineSurfacesArtifactsUnderMulticaClient() throws {
        let sandbox = try TestSandbox(prefix: "AICleanerCoreTests-Engine")
        defer { sandbox.cleanup() }
        // 内置规则必须包含 taskWorkspaces 模式的 multica-task-artifacts（generator+catalog 端到端）
        let rule = try XCTUnwrap(
            BuiltInClientRules.profile(forID: "multica").rules.first { $0.id == "multica-task-artifacts" }
        )
        XCTAssertEqual(rule.mode, .taskWorkspaces)
        XCTAssertEqual(rule.taskMetaFile, ".gc_meta.json")
        XCTAssertEqual(rule.taskLockFile, ".task_lock")
        XCTAssertEqual(rule.workdirName, "workdir")
        XCTAssertFalse(rule.artifactDirNames.isEmpty)
        XCTAssertEqual(rule.maxSearchDepth, 6)

        let task = try makeTask(in: sandbox, workspace: "ai-duanju-571da21e1c40", task: "task-80503cd0b61c")
        _ = try sandbox.createFile(relativeToHome: "multica_workspaces_api.example.com/ai-duanju-571da21e1c40/task-80503cd0b61c/workdir/.build/checkouts/pkg/s.swift", byteCount: 64)

        let engine = ScanEngine(
            homeDirectory: sandbox.homeURL,
            systemTempRoot: nil,
            userTempRoot: nil
        )
        let report = engine.scan()
        let artifacts = report.allItems.filter { $0.ruleID == "multica-task-artifacts" }
        XCTAssertEqual(artifacts.map(\.url.path), [task.appendingPathComponent("workdir/.build").path])
        XCTAssertEqual(artifacts.first?.clientName, "Multica")
        XCTAssertTrue(report.clientSummaries.contains { $0.profile.id == "multica" })
    }
}
