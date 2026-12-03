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
        let credential = try fixture.addWorktree(".claude/worktrees/with-auth", branch: "with-auth")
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
            safetyProfile: .ephemeralWorkspace, excludeDirNames: ["task", "locked", "orphan", "with-auth", "excluded"],
            anyMarkers: [".git"], worktreeSubpath: "."
        ), excluded: [ExcludedItemRecord(path: excluded.path, displayName: "excluded", clientID: "claude-code",
                                        clientName: "Claude Code", category: .sessions, isDirectory: true)])
        let discovered = report.allItems.filter { $0.sourceBadgeKey == "repoWorktree" && $0.clientID == "claude-code" }
        XCTAssertEqual(discovered.map(\.fileName), ["task"])
        let generic = try XCTUnwrap(report.allItems.first { $0.fileName == "manual" })
        XCTAssertEqual(generic.clientID, "_generic-worktrees")
        let item = try XCTUnwrap(discovered.first)
        XCTAssertEqual(item.clientID, "claude-code")
        XCTAssertEqual(item.recommendation, .reviewSuggested)
        XCTAssertTrue(item.requiresIndividualSelection)
        XCTAssertEqual(item.worktreeSubpath, ".")
        XCTAssertEqual(Set(ScanItemFilter(search: "Repo Worktree").applying(to: report.allItems).map(\.id)),
                       [item.id, generic.id])
        XCTAssertEqual(item.safetyNoteMessage?.key, "core.workspace.repoWorktree")
        XCTAssertEqual(report.allItems.filter { $0.fileName == "already-listed" }.count, 1)
        XCTAssertGreaterThanOrEqual(report.skippedProtectedCount, 1)
        XCTAssertEqual(report.allDisplayedItems.first { $0.fileName == "with-auth" }?.hardProtectionMessage?.key,
                       "core.workspace.protectedContents")
    }

    func testConfiguredRootFindsGenericAndProtectedRegisteredWorktrees() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }
        _ = try fixture.addWorktree(".worktrees/local", branch: "generic-local")
        _ = try fixture.addWorktree("../other/.worktrees/external", branch: "generic-external")
        _ = try fixture.addWorktree("../other/manual", branch: "manual-external")
        let protected = try fixture.addWorktree(".claude/worktrees/protected", branch: "has-env")
        try Data("test".utf8).write(to: protected.appendingPathComponent(".env"))
        let root = RepoRoot(displayName: "Repos", path: PlatformPath.normalize(fixture.repo.deletingLastPathComponent()))
        let report = fixture.scan(repoRoots: [root])
        let items = Dictionary(uniqueKeysWithValues: report.allDisplayedItems.map { ($0.fileName, $0) })
        XCTAssertEqual(items["local"]?.clientID, "_generic-worktrees")
        XCTAssertEqual(items["local"]?.isBulkSelectable, false)
        XCTAssertEqual(items["external"]?.hardProtectionMessage?.key, "core.workspace.externalReadOnly")
        XCTAssertEqual(items["protected"]?.clientID, "claude-code")
        XCTAssertEqual(items["protected"]?.hardProtectionMessage?.key, "core.workspace.protectedContents")
        XCTAssertGreaterThan(items["protected"]?.sizeBytes ?? 0, 0)
        XCTAssertEqual(items["manual"]?.clientID, "_generic-worktrees")
        XCTAssertEqual(items["manual"]?.hardProtectionMessage?.key, "core.workspace.externalReadOnly")
        XCTAssertGreaterThan(items["manual"]?.sizeBytes ?? 0, 0)
        XCTAssertEqual(report.detectedBuiltInClientsCount, 1)
    }

    func testAllowsRebuildableDependencyCheckoutsGitWhileBlockingRealNestedReposWithRealSize() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }
        let swiftWorktree = try fixture.addWorktree(".worktrees/swift-feature", branch: "swift-feature")
        let depGit = swiftWorktree.appendingPathComponent(".build/checkouts/swift-log/.git", isDirectory: true)
        try FileManager.default.createDirectory(at: depGit, withIntermediateDirectories: true)
        try Data("ref: refs/heads/main\n".utf8).write(to: depGit.appendingPathComponent("HEAD"))
        try Data(repeating: 0x61, count: 4096).write(to: swiftWorktree.appendingPathComponent("payload.bin"))

        let nestedWorktree = try fixture.addWorktree(".worktrees/with-nested-repo", branch: "nested-repo")
        let nestedGit = nestedWorktree.appendingPathComponent("subrepo/.git", isDirectory: true)
        try FileManager.default.createDirectory(at: nestedGit, withIntermediateDirectories: true)
        try Data("ref: refs/heads/main\n".utf8).write(to: nestedGit.appendingPathComponent("HEAD"))
        try Data(repeating: 0x62, count: 2048).write(to: nestedWorktree.appendingPathComponent("payload.bin"))

        let root = RepoRoot(displayName: "Repos", path: PlatformPath.normalize(fixture.repo.deletingLastPathComponent()))
        let report = fixture.scan(repoRoots: [root])
        let items = Dictionary(uniqueKeysWithValues: report.allDisplayedItems.map { ($0.fileName, $0) })

        let cleanableSwift = try XCTUnwrap(items["swift-feature"])
        XCTAssertNil(cleanableSwift.hardProtectionReason)
        XCTAssertGreaterThanOrEqual(cleanableSwift.sizeBytes, 4096)

        let blockedNested = try XCTUnwrap(items["with-nested-repo"])
        XCTAssertEqual(blockedNested.hardProtectionMessage?.key, "core.workspace.protectedContents")
        XCTAssertGreaterThanOrEqual(blockedNested.sizeBytes, 2048)
    }

    func testIgnoresBuildAndDependencyArtifactHeuristicsWhileKeepingSystemAndSourceProtection() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }

        let buildWorktree = try fixture.addWorktree(".worktrees/with-build-artifacts", branch: "build-artifacts")
        let allowedArtifactFiles = [
            ".build/arm64-apple-macosx/debug/index/store/v5/records/AM/KeychainCore.h-1RKKQWJBJXMAM",
            ".build/checkouts/Sparkle/Tests/Resources/test-pubkey.pem",
            "apps/desktop/node_modules/jsdom/lib/jsdom/living/webstorage/index.js",
            "apps/desktop/node_modules/caniuse-lite/data/features/passwordrules.js",
            "apps/desktop/src-tauri/target/debug/deps/liboauth2.rlib",
            "apps/desktop/src-tauri/target/debug/build/dep/.git/HEAD",
            "apps/desktop/dist/credential-helper.js"
        ]
        for relative in allowedArtifactFiles {
            let fileURL = buildWorktree.appendingPathComponent(relative)
            try FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("artifact".utf8).write(to: fileURL)
        }

        let sshInBuildWorktree = try fixture.addWorktree(".worktrees/with-ssh-in-build", branch: "ssh-in-build")
        let sshFile = sshInBuildWorktree.appendingPathComponent(".build/.ssh/id_rsa")
        try FileManager.default.createDirectory(at: sshFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("key".utf8).write(to: sshFile)

        let sockInDepsWorktree = try fixture.addWorktree(".worktrees/with-sock-in-deps", branch: "sock-in-deps")
        let sockFile = sockInDepsWorktree.appendingPathComponent("node_modules/agent.sock")
        try FileManager.default.createDirectory(at: sockFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("sock".utf8).write(to: sockFile)

        let sourceSecretWorktree = try fixture.addWorktree(".worktrees/with-source-env", branch: "source-env")
        let sourceEnv = sourceSecretWorktree.appendingPathComponent("apps/desktop/.env")
        try FileManager.default.createDirectory(at: sourceEnv.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("TOKEN=1".utf8).write(to: sourceEnv)

        let root = RepoRoot(displayName: "Repos", path: PlatformPath.normalize(fixture.repo.deletingLastPathComponent()))
        let report = fixture.scan(repoRoots: [root])
        let items = Dictionary(uniqueKeysWithValues: report.allDisplayedItems.map { ($0.fileName, $0) })

        let cleanableBuild = try XCTUnwrap(items["with-build-artifacts"])
        XCTAssertNil(cleanableBuild.hardProtectionReason)
        XCTAssertTrue(cleanableBuild.isCleanable)

        XCTAssertEqual(items["with-ssh-in-build"]?.hardProtectionMessage?.key, "core.workspace.protectedContents")
        XCTAssertEqual(items["with-sock-in-deps"]?.hardProtectionMessage?.key, "core.workspace.protectedContents")
        XCTAssertEqual(items["with-source-env"]?.hardProtectionMessage?.key, "core.workspace.protectedContents")

        // Verify trash-time recursive validation agrees with scan-time inspection.
        let trash = RecordingTrash(root: try fixture.sandbox.createDirectory(relativeToHome: "trash"))
        let result = TrashCleaner(platform: fixture.platform, performer: trash).trash(items: [cleanableBuild])
        XCTAssertEqual(result.trashedCount, 1)
        XCTAssertTrue(result.failedItems.isEmpty)
        XCTAssertTrue(result.skippedProtectedItems.isEmpty)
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

    func testRepoRootStoreValidatesPersistsDeduplicatesAndBlocksSensitiveOrCloudDirs() throws {
        let sandbox = try TestSandbox(prefix: "RepoRootStoreTests")
        defer { sandbox.cleanup() }
        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: HostPlatformAdapter.shared.platform,
            homeDirectory: sandbox.homeURL
        )
        let storageURL = sandbox.homeURL.appendingPathComponent("repo-roots.json")
        let store = RepoRootStore(platform: platform, storageURL: storageURL)

        let workspace = try sandbox.createDirectory(relativeToHome: "workspace")
        let docsCode = try sandbox.createDirectory(relativeToHome: "Documents/code")
        let exactDocs = sandbox.homeURL.appendingPathComponent("Documents", isDirectory: true)
        let codexDocs = try sandbox.createDirectory(relativeToHome: "Documents/Codex")
        let sshDir = try sandbox.createDirectory(relativeToHome: ".ssh")
        let awsDir = try sandbox.createDirectory(relativeToHome: ".aws")
        let oneDriveCode = try sandbox.createDirectory(relativeToHome: "OneDrive/code")
        let iCloudDir = try sandbox.createDirectory(relativeToHome: "Library/Mobile Documents/com~apple~CloudDocs/code")
        let regularFile = try sandbox.createFile(relativeToHome: "workspace/notes.txt", byteCount: 16)
        let missingDir = sandbox.homeURL.appendingPathComponent("does-not-exist", isDirectory: true)

        XCTAssertEqual(store.validate(url: URL(fileURLWithPath: "/", isDirectory: true)).localizedReason?.key, "safety.repoRoot.systemDir")
        XCTAssertEqual(store.validate(url: sandbox.homeURL).localizedReason?.key, "safety.repoRoot.homeDir")
        #if os(Windows)
        XCTAssertEqual(store.validate(url: exactDocs).localizedReason?.key, "safety.platform.systemOrSyncProtected")
        XCTAssertEqual(store.validate(url: codexDocs).localizedReason?.key, "safety.platform.systemOrSyncProtected")
        XCTAssertEqual(store.validate(url: docsCode).localizedReason?.key, "safety.platform.systemOrSyncProtected")
        let additionalRoot = try sandbox.createDirectory(relativeToHome: "code")
        #else
        XCTAssertEqual(store.validate(url: exactDocs).localizedReason?.key, "safety.repoRoot.topLevelUserDir")
        XCTAssertEqual(store.validate(url: codexDocs).localizedReason?.key, "safety.repoRoot.builtInClientDir")
        let additionalRoot = docsCode
        #endif
        XCTAssertEqual(store.validate(url: awsDir).localizedReason?.key, "safety.repoRoot.sensitiveUserDir")
        XCTAssertFalse(store.validate(url: sshDir).isAllowed)
        let oneDriveDecision = store.validate(url: oneDriveCode)
        XCTAssertFalse(oneDriveDecision.isAllowed)
        #if os(Windows)
        XCTAssertEqual(oneDriveDecision.localizedReason?.key, "safety.windows.oneDrive")
        #else
        XCTAssertEqual(oneDriveDecision.localizedReason?.key, "safety.repoRoot.cloudSyncProtected")
        #endif
        XCTAssertFalse(store.validate(url: iCloudDir).isAllowed)
        XCTAssertFalse(store.validate(url: regularFile).isAllowed)
        XCTAssertFalse(store.validate(url: missingDir).isAllowed)
        #if !os(Windows)
        let link = try sandbox.createSymlink(relativeToHome: "workspace-link", destination: workspace)
        XCTAssertFalse(store.validate(url: link).isAllowed)
        #endif

        XCTAssertTrue(store.validate(url: workspace).isAllowed)
        XCTAssertTrue(store.validate(url: additionalRoot).isAllowed)

        let addedWorkspace = try store.add(url: workspace)
        let addedCode = try store.add(url: additionalRoot, displayName: "Code")
        XCTAssertEqual(addedWorkspace.displayName, "workspace")
        XCTAssertEqual(addedCode.displayName, "Code")
        XCTAssertEqual(try store.loadChecked().count, 2)

        // Duplicate canonical path is rejected
        let dupDecision = store.validate(url: workspace)
        XCTAssertFalse(dupDecision.isAllowed)
        XCTAssertEqual(dupDecision.localizedReason?.key, "core.repoRoot.duplicate")
        XCTAssertThrowsError(try store.add(url: workspace)) { error in
            guard case RepoRootError.duplicatePath = error else {
                return XCTFail("Expected duplicatePath, got \(error)")
            }
        }

        let remaining = try store.remove(id: addedWorkspace.id)
        XCTAssertEqual(remaining.map(\.id), [addedCode.id])
        XCTAssertEqual(try store.loadChecked().map(\.id), [addedCode.id])
    }

    func testRepoRootsRespectDocumentsPolicyDepthAndPruningWithoutSessions() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }

        // 1. A configured Documents subtree is allowed on macOS and Linux, and protected on Windows.
        let docsCodeRoot = try fixture.sandbox.createDirectory(relativeToHome: "Documents/code")
        let docsRepo = try fixture.initExtraRepo(relativeToHome: "Documents/code/app-one")
        _ = try fixture.addWorktree(in: docsRepo, ".claude/worktrees/feature-docs", branch: "feat-docs")

        // 2. Repo at depth 4 under ~/workspace (should be discovered) vs depth 5 (should be skipped)
        let workspaceRoot = try fixture.sandbox.createDirectory(relativeToHome: "workspace")
        let depth4Repo = try fixture.initExtraRepo(relativeToHome: "workspace/a/b/c/depth4-repo")
        _ = try fixture.addWorktree(in: depth4Repo, ".claude/worktrees/d4-task", branch: "d4-task")
        let depth5Repo = try fixture.initExtraRepo(relativeToHome: "workspace/a/b/c/d/depth5-repo")
        _ = try fixture.addWorktree(in: depth5Repo, ".claude/worktrees/d5-task", branch: "d5-task")

        // 3. Repo inside node_modules under ~/workspace (should be skipped by crawl ignore list)
        let ignoredRepo = try fixture.initExtraRepo(relativeToHome: "workspace/node_modules/vendor-repo")
        _ = try fixture.addWorktree(in: ignoredRepo, ".claude/worktrees/vendor-task", branch: "vendor-task")

        // Zero sessions written — discovery depends solely on repoRoots.
        let roots = [
            RepoRoot(displayName: "Docs Code", path: PlatformPath.normalize(docsCodeRoot)),
            RepoRoot(displayName: "Workspace", path: PlatformPath.normalize(workspaceRoot))
        ]
        let report = fixture.scan(repoRoots: roots)
        let discovered = report.allItems.filter { $0.sourceBadgeKey == "repoWorktree" }
        #if os(Windows)
        XCTAssertEqual(Set(discovered.map(\.fileName)), ["d4-task"])
        #else
        XCTAssertEqual(Set(discovered.map(\.fileName)), ["feature-docs", "d4-task"])
        #endif
    }

    func testWildcardWorktreeSubpathDetectsNestedMulticaWorktreeAndPrunesOnTrash() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }

        // Simulate Multica layout: ~/multica_workspaces/proj-1/task-1/workdir/demo/.git
        let taskDir = try fixture.sandbox.createDirectory(relativeToHome: "multica_workspaces/proj-1/task-1")
        try Data("{}".utf8).write(to: taskDir.appendingPathComponent(".gc_meta.json"))
        let nestedWT = taskDir.appendingPathComponent("workdir/demo", isDirectory: true)
        try FileManager.default.createDirectory(at: nestedWT.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fixture.git(["worktree", "add", "-b", "multica-nested", PlatformPath.fileSystemPath(for: nestedWT)])
        // Add an uncommitted file so dirty detection is exercised too
        try Data("wip".utf8).write(to: nestedWT.appendingPathComponent("dirty.txt"))

        let multicaRule = ScanRule(
            id: "multica-task-workspaces",
            displayName: "Multica Workspaces",
            path: "multica_workspaces",
            category: .sessions,
            mode: .taskWorkspaces,
            recommendation: .reviewSuggested,
            explanation: "Multica",
            safetyProfile: .ephemeralWorkspace,
            workspaceMaxDepth: 2,
            anyMarkers: [".gc_meta.json"],
            worktreeSubpath: "workdir/*"
        )
        let multica = AIClientProfile(
            id: "multica", name: "Multica", symbolName: "square.stack.3d.up.fill", accentToken: "multica",
            description: "Multica", protectedSummary: "Protected", rules: [multicaRule]
        )
        let report = ScanEngine(
            homeDirectory: fixture.sandbox.homeURL,
            builtInProfiles: [multica],
            systemTempRoot: nil,
            platform: fixture.platform
        ).scan()

        let item = try XCTUnwrap(report.allItems.first { $0.clientID == "multica" })
        XCTAssertEqual(item.worktreeSubpath, "workdir/demo")
        XCTAssertEqual(item.projectEvidence, .reported(PlatformPath.normalize(fixture.repo)))
        XCTAssertEqual(item.safetyNoteMessage?.key, "core.workspace.uncommittedChanges")

        // Trashing the task workspace succeeds and prunes the worktree registration from the main repo
        let trash = RecordingTrash(root: try fixture.sandbox.createDirectory(relativeToHome: "trash"))
        let result = TrashCleaner(platform: fixture.platform, performer: trash).trash(items: [item])
        XCTAssertEqual(result.trashedCount, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: taskDir.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: fixture.repo.appendingPathComponent(".git/worktrees/demo").path))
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
        try addWorktree(in: repo, relativePath, branch: branch)
    }

    func addWorktree(in targetRepo: URL, _ relativePath: String, branch: String) throws -> URL {
        let url = targetRepo.appendingPathComponent(relativePath, isDirectory: true).standardizedFileURL
        try gitCommand(["worktree", "add", "-b", branch, PlatformPath.fileSystemPath(for: url)], in: targetRepo)
        return url
    }

    func initExtraRepo(relativeToHome path: String) throws -> URL {
        let target = try sandbox.createDirectory(relativeToHome: path)
        try gitCommand(["init", "-b", "main"], in: target)
        try sandbox.createFile(relativeToHome: "\(path)/README.md", byteCount: 32)
        try gitCommand(["add", "README.md"], in: target)
        try gitCommand(["commit", "-m", "initial"], in: target)
        return target
    }

    func writeCodexSession(cwd: URL) throws {
        let dir = try sandbox.createDirectory(relativeToHome: ".codex/sessions/2026/12/02")
        let record = ["type": "session_meta", "payload": ["id": UUID().uuidString, "cwd": PlatformPath.fileSystemPath(for: cwd)]] as [String: Any]
        try JSONSerialization.data(withJSONObject: record).write(to: dir.appendingPathComponent("rollout-2026-12-02.jsonl"))
    }

    func scan(
        extraRule: ScanRule? = nil,
        excluded: [ExcludedItemRecord] = [],
        repoRoots: [RepoRoot] = []
    ) -> ScanReport {
        var rules = [ScanRule(id: "codex-sessions", displayName: "Codex sessions", path: ".codex/sessions",
                              category: .sessions, mode: .recursiveFiles, explanation: "Sessions", allowedFileSuffixes: [".jsonl"])]
        if let extraRule { rules.append(extraRule) }
        let codex = AIClientProfile(id: "codex", name: "Codex", symbolName: "terminal", accentToken: "codex",
                                    description: "Codex", protectedSummary: "Protected", rules: rules)
        let claude = AIClientProfile(id: "claude-code", name: "Claude Code", symbolName: "terminal", accentToken: "claude",
                                     description: "Claude", protectedSummary: "Protected", rules: [],
                                     repoWorktreePaths: [".claude/worktrees"])
        return ScanEngine(homeDirectory: sandbox.homeURL, builtInProfiles: [codex, claude],
                          systemTempRoot: nil, platform: platform).scan(repoRoots: repoRoots, excludedItems: excluded)
    }

    func git(_ arguments: [String]) throws { try gitCommand(arguments, in: repo) }

    private func gitCommand(_ arguments: [String], in targetRepo: URL? = nil) throws {
        let workingRepo = targetRepo ?? repo
        let env = ProcessInfo.processInfo.environment.merging([
            "GIT_AUTHOR_NAME": "Test", "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test", "GIT_COMMITTER_EMAIL": "test@example.com", "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": PlatformPath.fileSystemPath(for: sandbox.homeURL.appendingPathComponent("gitconfig"))
        ]) { _, new in new }
        let result = try XCTUnwrap(SystemProcessLauncher().run(executable: executable,
            arguments: ["-C", PlatformPath.fileSystemPath(for: workingRepo)] + arguments, environment: env, timeout: 15, outputLimit: 4096))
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
