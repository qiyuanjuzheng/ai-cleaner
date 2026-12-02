import AICleanerCore
import Foundation
import XCTest

final class RepoWorktreeScannerTests: XCTestCase {
    func testFindsRegisteredAIWorktreesAcrossClientsAndDeduplicatesExistingItems() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }
        let checkout = try fixture.addWorktree(".claude/worktrees/task", branch: "agent-task")
        let existing = try fixture.addWorktree(".claude/worktrees/already-listed", branch: "listed")
        _ = try fixture.addWorktree(".worktrees/manual", branch: "manual")
        _ = try fixture.addWorktree(".claude/worktrees-extra/near-match", branch: "near-match")
        _ = try fixture.addWorktree("../external/.claude/worktrees/sibling", branch: "external")
        let locked = try fixture.addWorktree(".claude/worktrees/locked", branch: "locked")
        try fixture.git(["worktree", "lock", locked.path])
        let excluded = try fixture.addWorktree(".claude/worktrees/excluded", branch: "excluded")
        let credential = try fixture.addWorktree(".claude/worktrees/credential", branch: "credential")
        try Data("token".utf8).write(to: credential.appendingPathComponent("auth.json"))
        try fixture.sandbox.createFile(relativeToHome: "repos/demo/.claude/worktrees/orphan/README.md", byteCount: 8)
        #if !os(Windows)
        try fixture.sandbox.createSymlink(relativeToHome: "repos/demo/.claude/worktrees/link", destination: checkout)
        #endif
        // Neither the repository nor Claude Code has a top-level scan rule to discover it.
        // Use a session inside an existing linked checkout as the only repository hint.
        try fixture.writeCodexSession(cwd: existing)
        let report = fixture.scan(extraRule: ScanRule(
            id: "existing-worktrees", displayName: "Existing worktrees", path: "repos/demo/.claude/worktrees",
            category: .sessions, mode: .taskWorkspaces, recommendation: .reviewSuggested, explanation: "Test worktree",
            safetyProfile: .ephemeralWorkspace, excludeDirNames: ["task", "locked", "orphan", "credential", "excluded"],
            anyMarkers: [".git"], worktreeSubpath: "."
        ), excluded: [ExcludedItemRecord(path: excluded.path, displayName: "excluded", clientID: "claude-code",
                                        clientName: "Claude Code", category: .sessions, isDirectory: true)])
        let discovered = report.allItems.filter { $0.sourceBadgeKey == "repoWorktree" }
        XCTAssertEqual(discovered.map(\.fileName), ["task"])
        let item = try XCTUnwrap(discovered.first)
        XCTAssertEqual(item.clientID, "claude-code")
        XCTAssertEqual(item.recommendation, .reviewSuggested)
        XCTAssertTrue(item.requiresIndividualSelection)
        XCTAssertEqual(item.worktreeSubpath, ".")
        XCTAssertEqual(ScanItemFilter(search: "Repo Worktree").applying(to: report.allItems).map(\.id), [item.id])
        XCTAssertEqual(item.safetyNoteMessage?.key, "core.workspace.repoWorktree")
        XCTAssertEqual(report.allItems.filter { $0.fileName == "already-listed" }.count, 1)
        XCTAssertGreaterThanOrEqual(report.skippedProtectedCount, 2)
    }

    func testCleanupRechecksProjectProtectionAndOnlyTrashesSelectedRegistration() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }
        let checkout = try fixture.addWorktree(".claude/worktrees/task", branch: "agent-task")
        let stale = try fixture.addWorktree("../unrelated", branch: "unrelated")
        try FileManager.default.moveItem(at: stale, to: stale.deletingLastPathComponent().appendingPathComponent("kept-unrelated"))
        let unrelatedRegistration = fixture.repo.appendingPathComponent(".git/worktrees/unrelated")
        try fixture.writeCodexSession(cwd: fixture.repo)
        let report = fixture.scan()
        let item = try XCTUnwrap(report.allItems.first { $0.sourceBadgeKey == "repoWorktree" })
        let trash = RecordingTrash(root: try fixture.sandbox.createDirectory(relativeToHome: "trash"))
        let cleaner = TrashCleaner(platform: fixture.platform, performer: trash)
        let catalog = ProjectSessionCatalog(items: report.projectItems)
        let protection = ProjectProtectionStore(storageURL: fixture.sandbox.homeURL.appendingPathComponent("protected-projects.json"))
        let project = try XCTUnwrap(catalog.projectID(for: item).workspacePath)
        try protection.save([project])
        XCTAssertFalse(report.applyingProjectProtection(catalog.protection(for: [project], platform: fixture.platform))
            .allDisplayedItems.first { $0.id == item.id }?.isCleanable ?? true)
        let blocked = cleaner.trash(items: [item], projectCatalog: catalog, projectProtectionStore: protection)
        XCTAssertEqual(blocked.skippedProtectedItems.first?.reasonMessage?.key, "core.projectProtected")
        // The stored path may predate this scan and use another OS spelling of the same location.
        try protection.save([PlatformPath.normalize(fixture.repo)])
        let aliasBlocked = cleaner.trash(items: [item], projectCatalog: ProjectSessionCatalog(), projectProtectionStore: protection)
        XCTAssertEqual(aliasBlocked.skippedProtectedItems.first?.reasonMessage?.key, "core.projectProtected")
        XCTAssertTrue(trash.moved.isEmpty)
        try protection.save([])
        let result = cleaner.trash(items: [item], projectCatalog: catalog, projectProtectionStore: protection)
        XCTAssertEqual(result.trashedItems.count, 1)
        XCTAssertEqual(trash.moved.map(\.lastPathComponent), ["task", "task"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: checkout.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: unrelatedRegistration.path))
        let registration = fixture.repo.appendingPathComponent(".git/worktrees/task")
        XCTAssertFalse(FileManager.default.fileExists(atPath: registration.path))
        try trash.restore()
        XCTAssertNotNil(GitWorktreeService(platform: fixture.platform).inspectWorktree(at: checkout, checkDirtyStatus: false))
    }

    func testCleanupRequiresRescanWhenRegistrationChanges() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }
        let checkout = try fixture.addWorktree(".claude/worktrees/task", branch: "agent-task")
        try fixture.writeCodexSession(cwd: fixture.repo)
        let item = try XCTUnwrap(fixture.scan().allItems.first { $0.sourceBadgeKey == "repoWorktree" })
        let registration = fixture.repo.appendingPathComponent(".git/worktrees/task")
        try Data("ref: refs/heads/main\n".utf8).write(to: registration.appendingPathComponent("HEAD"))
        let trash = RecordingTrash(root: try fixture.sandbox.createDirectory(relativeToHome: "trash"))
        let result = TrashCleaner(platform: fixture.platform, performer: trash).trash(items: [item])
        XCTAssertEqual(result.failedItems.first?.reasonMessage?.key, "core.cleanup.itemModified")
        XCTAssertTrue(trash.moved.isEmpty)
        XCTAssertTrue(FileManager.default.fileExists(atPath: checkout.path))
    }
}

private struct Fixture {
    let sandbox: TestSandbox
    let platform: SandboxPlatformAdapter
    let repo: URL
    let executable: URL

    init() throws {
        #if os(Windows)
        let candidates = ["C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Program Files (x86)\\Git\\cmd\\git.exe"]
        #else
        let candidates = ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git", "/bin/git"]
        #endif
        guard let git = candidates.first(where: FileManager.default.isExecutableFile(atPath:)) else {
            throw XCTSkip("Git is required for worktree fixtures")
        }
        executable = URL(fileURLWithPath: git)
        sandbox = try TestSandbox(prefix: "RepoWorktreeScannerTests")
        platform = SandboxPlatformAdapter(wrapping: HostPlatformAdapter.shared,
                                          platform: HostPlatformAdapter.shared.platform, homeDirectory: sandbox.homeURL)
        repo = try sandbox.createDirectory(relativeToHome: "repos/demo")
        try gitCommand(["init", "-b", "main"])
        try sandbox.createFile(relativeToHome: "repos/demo/README.md", byteCount: 64)
        try sandbox.createFile(relativeToHome: "repos/demo/AGENTS.md", byteCount: 32)
        try gitCommand(["add", "README.md", "AGENTS.md"])
        try gitCommand(["commit", "-m", "initial"])
    }

    func addWorktree(_ relativePath: String, branch: String) throws -> URL {
        let url = repo.appendingPathComponent(relativePath, isDirectory: true).standardizedFileURL
        try git(["worktree", "add", "-b", branch, PlatformPath.fileSystemPath(for: url)])
        return url
    }

    func writeCodexSession(cwd: URL) throws {
        let dir = try sandbox.createDirectory(relativeToHome: ".codex/sessions/2026/12/02")
        let record = ["type": "session_meta", "payload": ["id": UUID().uuidString, "cwd": PlatformPath.fileSystemPath(for: cwd)]] as [String: Any]
        try JSONSerialization.data(withJSONObject: record).write(to: dir.appendingPathComponent("rollout-2026-12-02.jsonl"))
    }

    func scan(extraRule: ScanRule? = nil, excluded: [ExcludedItemRecord] = []) -> ScanReport {
        var rules = [ScanRule(id: "codex-sessions", displayName: "Codex sessions", path: ".codex/sessions",
                              category: .sessions, mode: .recursiveFiles, explanation: "Sessions", allowedFileSuffixes: [".jsonl"])]
        if let extraRule { rules.append(extraRule) }
        let codex = AIClientProfile(id: "codex", name: "Codex", symbolName: "terminal", accentToken: "codex",
                                    description: "Codex", protectedSummary: "Protected", rules: rules)
        let claude = AIClientProfile(id: "claude-code", name: "Claude Code", symbolName: "terminal", accentToken: "claude",
                                     description: "Claude", protectedSummary: "Protected", rules: [],
                                     repoWorktreePaths: [".claude/worktrees"])
        return ScanEngine(homeDirectory: sandbox.homeURL, builtInProfiles: [codex, claude],
                          systemTempRoot: nil, platform: platform).scan(excludedItems: excluded)
    }

    func git(_ arguments: [String]) throws { try gitCommand(arguments) }

    private func gitCommand(_ arguments: [String]) throws {
        let env = ProcessInfo.processInfo.environment.merging([
            "GIT_AUTHOR_NAME": "Test", "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test", "GIT_COMMITTER_EMAIL": "test@example.com", "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": PlatformPath.fileSystemPath(for: sandbox.homeURL.appendingPathComponent("gitconfig"))
        ]) { _, new in new }
        let result = try XCTUnwrap(SystemProcessLauncher().run(executable: executable,
            arguments: ["-C", PlatformPath.fileSystemPath(for: repo)] + arguments, environment: env, timeout: 15, outputLimit: 4096))
        guard result.succeeded else { throw NSError(domain: result.standardError, code: 1) }
    }
}

private final class RecordingTrash: TrashPerforming, @unchecked Sendable {
    let root: URL
    private var entries: [(original: URL, trash: URL)] = []
    var moved: [URL] { entries.map(\.original) }

    init(root: URL) { self.root = root }

    func trashItem(at url: URL) throws -> URL? {
        let destination = root.appendingPathComponent(UUID().uuidString)
        try FileManager.default.moveItem(at: url, to: destination)
        entries.append((url, destination))
        return destination
    }

    func restore() throws {
        for entry in entries.reversed() { try FileManager.default.moveItem(at: entry.trash, to: entry.original) }
    }
}
