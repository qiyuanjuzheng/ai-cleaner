@testable import AICleanerCore
import Foundation
import XCTest

final class ProjectSpaceIndexTests: XCTestCase {
    func testUsesNearestVerifiedLocalRepositoryIdentity() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }
        let main = try fixture.makeRepository("code/app")
        let subdirectory = try fixture.directory("code/app/src")
        let clone = try fixture.makeRepository("clone/app")
        let nested = try fixture.makeRepository("code/app/nested")
        let submodule = try fixture.makeSubmodule(in: main)
        let linked = try fixture.makeLinkedCheckout("other/.worktrees/task", in: main)
        let worktreeSubdirectory = try fixture.directory("other/.worktrees/task/src")
        let entries = [main, subdirectory, clone, nested, submodule, worktreeSubdirectory].enumerated().map {
            fixture.item("sessions/\($0.offset).jsonl", client: "client-\($0.offset)", workspace: $0.element)
        }
        let standalone = fixture.item("other/.worktrees/task", client: "_generic-worktrees", workspace: main,
                                      isDirectory: true, worktreeSubpath: ".")
        let index = fixture.index(entries + [standalone])
        let projects = try entries.map { try XCTUnwrap(index.project(forItemID: $0.id)) }
        XCTAssertEqual(projects[0], projects[1])
        XCTAssertEqual(projects[0], projects[5])
        XCTAssertEqual(Set(projects).count, 4)
        XCTAssertEqual(index.project(forItemID: standalone.id), projects[0])
        XCTAssertEqual(index.kind(forItemID: standalone.id), .worktree)
        let metadata = try XCTUnwrap(index.metadata(for: projects[0]))
        XCTAssertTrue(metadata.displayPath?.hasSuffix("/code/app") == true)
        XCTAssertEqual(Set(metadata.checkoutPaths.map(PlatformPath.lastPathComponent)), [main.lastPathComponent, linked.lastPathComponent])
    }

    func testConservativeFallbackForConflictsAndUnverifiedPaths() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }
        let main = try fixture.makeRepository("code/app")
        let parent = try fixture.directory("plain")
        let child = try fixture.directory("plain/child")
        let inaccessible = fixture.url("code/app/missing")
        let falseCheckout = try fixture.directory("code/app/forged")
        try fixture.write("gitdir: ../.git\n", "code/app/forged/.git")
        let primary = fixture.item("session.jsonl", workspace: main, exactSessionID: "one")
        let uniqueArtifact = fixture.item("task", category: .cache, exactSessionID: "one", isDirectory: true, isArtifact: true)
        let unrelatedCache = fixture.item("client-cache", category: .cache, workspace: main, isDirectory: true)
        let conflict = fixture.item("conflict.jsonl", workspace: main, exactSessionID: "two")
        let conflictingArtifact = fixture.item("conflict-task", workspace: parent, exactSessionID: "two", isArtifact: true)
        let local = fixture.item("local.jsonl", workspace: parent)
        let localChild = fixture.item("local-child.jsonl", workspace: child)
        let missing = fixture.item("unavailable.jsonl", workspace: inaccessible)
        let forged = fixture.item("forged.jsonl", workspace: falseCheckout)
        var entries = [primary, uniqueArtifact, unrelatedCache, conflict, conflictingArtifact, local, localChild, missing, forged]
        #if !os(Windows)
        let alias = try fixture.sandbox.createSymlink(relativeToHome: "plain/link", destination: main)
        let linked = fixture.item("alias.jsonl", workspace: alias)
        entries.append(linked)
        #endif
        let index = fixture.index(entries)
        let project = try XCTUnwrap(index.project(forItemID: primary.id))
        XCTAssertEqual(index.project(forItemID: uniqueArtifact.id), project)
        XCTAssertEqual(index.kind(forItemID: uniqueArtifact.id), .taskWorkspace)
        XCTAssertNil(index.project(forItemID: unrelatedCache.id))
        XCTAssertEqual(index.project(forItemID: conflict.id), .unidentified)
        XCTAssertEqual(index.project(forItemID: conflictingArtifact.id), .unidentified)
        let otherProjects = [local, localChild, missing, forged].compactMap { index.project(forItemID: $0.id) }
        XCTAssertEqual(Set(otherProjects).count, 4)
        XCTAssertFalse(otherProjects.contains(project))
        #if !os(Windows)
        XCTAssertNotEqual(index.project(forItemID: linked.id), project)
        #endif
    }

    func testMeasuresEffectivePathsAndPreservesWorktreeIdentity() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }
        let main = try fixture.makeRepository("code/app")
        let checkout = try fixture.makeLinkedCheckout("code/app/.worktrees/task", in: main)
        let coverage = fixture.item("code/app/.worktrees/task", workspace: main, bytes: 100,
                                    isDirectory: true, individual: true, worktreeSubpath: ".")
        let duplicateDirectory = fixture.item("code/app/.worktrees/task", client: "duplicate", workspace: main,
                                               bytes: 100, isDirectory: true, individual: true)
        let child = fixture.item("code/app/.worktrees/task/file", workspace: checkout, bytes: 15)
        let duplicateChild = fixture.item("code/app/.worktrees/task/file", client: "duplicate", workspace: checkout, bytes: 15)
        let similar = fixture.item("code/app/.worktrees/task-extra", workspace: main, bytes: 25)
        let locked = fixture.item("protected", workspace: main, bytes: 30, protected: true)
        let review = fixture.item("manual", workspace: main, bytes: 5, individual: true)
        let items = [duplicateDirectory, coverage, child, duplicateChild, similar, locked, review]
        let index = fixture.index(items)
        let summary = try XCTUnwrap(index.summaries(items: items).first)
        XCTAssertEqual(summary.identifiedBytes, 160)
        XCTAssertEqual(summary.recommendedBytes, 40)
        let details = index.items(for: summary.id, in: items)
        XCTAssertTrue(details.contains { $0.id == coverage.id })
        XCTAssertFalse(details.contains { $0.id == duplicateDirectory.id })
        XCTAssertEqual(details.filter { $0.url == child.url }.count, 1)
        let filtered = items.filter { $0.url != coverage.url && $0.id != locked.id }
        let updated = try XCTUnwrap(index.summaries(items: filtered).first)
        XCTAssertEqual(updated.identifiedBytes, 45)
        XCTAssertEqual(updated.recommendedBytes, 40)
    }

    func testSubmoduleSubdirectoryMergesWithSubmoduleAndEnforcesBoundaries() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }
        let main = try fixture.makeRepository("code/app")
        let submodule = try fixture.makeSubmodule(in: main)
        let submoduleChild = try fixture.directory("code/app/modules/sub/src")
        let fakeGitDir = try fixture.directory("code/empty-dotgit")
        _ = try fixture.directory("code/empty-dotgit/.git")
        let subRootItem = fixture.item("s1.jsonl", workspace: submodule)
        let subChildItem = fixture.item("s2.jsonl", workspace: submoduleChild)
        let fakeGitItem = fixture.item("s3.jsonl", workspace: fakeGitDir)
        var entries = [subRootItem, subChildItem, fakeGitItem]
        #if !os(Windows)
        let alias = try fixture.sandbox.createSymlink(relativeToHome: "plain/link", destination: main)
        let aliasChild = alias.appendingPathComponent("src")
        _ = try fixture.directory("code/app/src")
        let aliasChildItem = fixture.item("s4.jsonl", workspace: aliasChild)
        entries.append(aliasChildItem)
        #endif
        let mainItem = fixture.item("s0.jsonl", workspace: main)
        entries.append(mainItem)

        let index = fixture.index(entries)
        let subRootProj = try XCTUnwrap(index.project(forItemID: subRootItem.id))
        let subChildProj = try XCTUnwrap(index.project(forItemID: subChildItem.id))
        let mainProj = try XCTUnwrap(index.project(forItemID: mainItem.id))
        XCTAssertEqual(subRootProj, subChildProj)
        XCTAssertNotEqual(subRootProj, mainProj)
        XCTAssertTrue(subRootProj.wireValue.hasPrefix("git:"))
        XCTAssertEqual(index.project(forWireValue: subRootProj.wireValue), subRootProj)
        XCTAssertTrue(index.metadata(for: subRootProj)?.displayPath?.hasSuffix("/code/app/modules/sub") == true)
        let fakeProj = try XCTUnwrap(index.project(forItemID: fakeGitItem.id))
        XCTAssertTrue(fakeProj.wireValue.hasPrefix("workspace:"))
        #if !os(Windows)
        XCTAssertNotEqual(index.project(forItemID: aliasChildItem.id), mainProj)
        #endif
    }

    func testSummariesExcludeReviewSuggestedFromRecommendedAndSortDeterministically() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }
        let repoA = try fixture.makeRepository("code/alpha")
        let repoB = try fixture.makeRepository("code/beta")
        let repoC = try fixture.makeRepository("code/gamma")
        let recItem = fixture.item("a-rec.jsonl", workspace: repoA, recommendation: .recommended, bytes: 20)
        let revItem = fixture.item("a-rev.jsonl", workspace: repoA, recommendation: .reviewSuggested, bytes: 80)
        let bigItem = fixture.item("c-big.jsonl", workspace: repoC, recommendation: .reviewSuggested, bytes: 200)
        let tieItem = fixture.item("b-tie.jsonl", workspace: repoB, recommendation: .recommended, bytes: 100)
        let unknownItem = fixture.item("u.jsonl", workspace: nil, recommendation: .recommended, bytes: 500)
        let items = [recItem, revItem, bigItem, tieItem, unknownItem]

        let index = fixture.index(items)
        XCTAssertEqual(index.project(forItemID: unknownItem.id), .unidentified)
        XCTAssertEqual(index.kind(forItemID: unknownItem.id), .session)
        XCTAssertEqual(index.project(forWireValue: "unidentified"), .unidentified)

        let summaries = index.summaries(items: items)
        XCTAssertEqual(summaries.count, 4)
        // Sorted by identifiedBytes desc (200 -> 100 alpha -> 100 beta), with unidentified last.
        XCTAssertEqual(summaries[0].name, "gamma")
        XCTAssertEqual(summaries[0].identifiedBytes, 200)
        XCTAssertEqual(summaries[0].recommendedBytes, 0)
        XCTAssertEqual(summaries[1].name, "alpha")
        XCTAssertEqual(summaries[1].identifiedBytes, 100)
        XCTAssertEqual(summaries[1].recommendedBytes, 20)
        XCTAssertEqual(summaries[2].name, "beta")
        XCTAssertEqual(summaries[2].identifiedBytes, 100)
        XCTAssertEqual(summaries[2].recommendedBytes, 100)
        XCTAssertEqual(summaries[3].id, .unidentified)
        XCTAssertEqual(summaries[3].identifiedBytes, 500)
    }

    func testScanEngineBuildsAndPreservesProjectSpaceIndexAcrossReportTransforms() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }
        let main = try fixture.makeRepository("code/app")
        let sub = try fixture.directory("code/app/apps/desktop")
        let externalWT = try fixture.makeLinkedCheckout(".cursor/worktrees/task-wt", in: main)
        try fixture.write("payload", ".cursor/worktrees/task-wt/output.txt")

        let codexSession = #"{"type":"session_meta","payload":{"id":"11111111-1111-4111-8111-111111111111","cwd":"\#(main.path)"}}"#
        try fixture.write(codexSession + "\n", ".codex/sessions/2026/01/rollout-11111111-1111-4111-8111-111111111111.jsonl")
        let claudeSession = #"{"type":"user","sessionId":"22222222-2222-4222-8222-222222222222","cwd":"\#(sub.path)","message":{"role":"user","content":"hi"}}"#
        try fixture.write(claudeSession + "\n", ".claude/projects/-code-app/22222222-2222-4222-8222-222222222222.jsonl")

        let profiles = ["codex", "claude-code", "cursor"].map(BuiltInClientRules.profile(forID:))
        let engine = ScanEngine(
            builtInProfiles: profiles, systemTempRoot: nil,
            platform: SandboxPlatformAdapter(wrapping: fixture.platform, homeDirectory: fixture.sandbox.homeURL,
                                             userDataDirectory: fixture.sandbox.rootURL.appendingPathComponent("data"))
        )
        let report = engine.scan()
        let summaries = report.projectSpaceIndex.summaries(items: report.allDisplayedItems)
        let appSummary = try XCTUnwrap(summaries.first { $0.displayPath?.hasSuffix("/code/app") == true })
        let details = report.projectSpaceIndex.items(for: appSummary.id, in: report.allDisplayedItems)
        XCTAssertEqual(Set(details.map(\.clientID)), ["codex", "claude-code", "cursor"])
        XCTAssertTrue(details.contains { $0.url.lastPathComponent == externalWT.lastPathComponent && $0.worktreeSubpath != nil })

        let filtered = report.filtering(excluding: ExcludedItemMatcher(records: []))
        XCTAssertEqual(filtered.projectSpaceIndex.summaries(items: filtered.allDisplayedItems).first?.id, appSummary.id)
    }

    func testConsolidatesMulticaTaskSandboxesAndClassifiesSpaceKinds() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }

        let repo = try fixture.makeRepository("code/app")
        let repoSession = fixture.item("claude/app.jsonl", client: "claude-code", workspace: repo, bytes: 100)
        let repoWorktree = fixture.item("code/app/.worktrees/wt1", client: "_generic-worktrees",
                                        workspace: repo, bytes: 500, isDirectory: true, worktreeSubpath: ".")

        // Multica container with two non-Git task sandboxes -> collapses into ONE project named "ai-cleaner"
        let taskA = try fixture.directory("multica_workspaces_demo/ai-cleaner-e6d4d93c2628/aicl-47-37c75ce224a5")
        let taskB = try fixture.directory("multica_workspaces_demo/ai-cleaner-e6d4d93c2628/aicl-48-111122223333")
        let multicaItemA = fixture.item("multica_workspaces_demo/ai-cleaner-e6d4d93c2628/aicl-47-37c75ce224a5",
                                        client: "multica", workspace: taskA, bytes: 400, isDirectory: true, isArtifact: true)
        let multicaItemB = fixture.item("multica_workspaces_demo/ai-cleaner-e6d4d93c2628/aicl-48-111122223333",
                                        client: "multica", workspace: taskB, bytes: 200, isDirectory: true, isArtifact: true)

        // Codex dated chat directory -> classified as ephemeral
        let codexDir = try fixture.directory("Documents/Codex/2026-07-15/new-chat")
        let codexSession = fixture.item("codex/chat.jsonl", client: "codex", workspace: codexDir, bytes: 80)

        let items = [repoSession, repoWorktree, multicaItemA, multicaItemB, codexSession]
        let index = fixture.index(items)
        let summaries = index.summaries(items: items, platform: fixture.platform)

        XCTAssertEqual(summaries.count, 3)

        let repoSummary = try XCTUnwrap(summaries.first { $0.name == "app" })
        XCTAssertEqual(repoSummary.spaceKind, .gitRepo)
        XCTAssertEqual(repoSummary.sessionCount, 1)
        XCTAssertEqual(repoSummary.worktreeCount, 1)
        XCTAssertEqual(repoSummary.clientIDs, ["_generic-worktrees", "claude-code"])

        let multicaSummary = try XCTUnwrap(summaries.first { $0.name == "ai-cleaner" })
        XCTAssertEqual(multicaSummary.spaceKind, .ephemeral)
        XCTAssertEqual(multicaSummary.identifiedBytes, 600)
        XCTAssertEqual(multicaSummary.taskWorkspaceCount, 2)
        XCTAssertEqual(multicaSummary.clientIDs, ["multica"])

        let codexSummary = try XCTUnwrap(summaries.first { $0.displayPath?.hasSuffix("/new-chat") == true })
        XCTAssertEqual(codexSummary.spaceKind, .ephemeral)
    }

    func testSharedBareRepositoryGroupsOtherClientSessionsWithTaskSandboxes() throws {
        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }

        let project = "multica_workspaces_demo/tools-0123456789"
        let bare = "multica_workspaces_demo/.repos/tools.git"
        let registration = "\(bare)/worktrees/checkout"
        let checkoutPath = "\(project)/task-with-git/workdir"
        try fixture.makeGitDirectory(bare, worktree: nil)
        let checkout = try fixture.directory(checkoutPath)
        try fixture.write("gitdir: \(PlatformPath.normalize(fixture.url(registration)))\n", "\(checkoutPath)/.git")
        try fixture.write("../..\n", "\(registration)/commondir")
        try fixture.write("\(PlatformPath.normalize(checkout))/.git\n", "\(registration)/gitdir")
        let nonGit = try fixture.directory("\(project)/task-without-git")
        let session = fixture.item("sessions/one.jsonl", client: "codex", workspace: checkout)
        let duplicate = fixture.item(checkoutPath, client: "multica", workspace: checkout, isDirectory: true, isArtifact: true)
        let worktree = fixture.item(checkoutPath, client: "_generic-worktrees", workspace: checkout, isDirectory: true, worktreeSubpath: ".")
        let task = fixture.item("\(project)/task-without-git", client: "multica", workspace: nonGit, isDirectory: true, isArtifact: true)
        let entries = [session, duplicate, worktree, task]
        let index = fixture.index(entries)
        guard case .git(let common)? = index.project(forItemID: session.id) else {
            return XCTFail("Expected the validated shared Git repository")
        }
        XCTAssertTrue(common.hasSuffix("/" + bare))
        for item in entries {
            XCTAssertEqual(index.project(forItemID: item.id), .git(common))
        }
        let summary = try XCTUnwrap(index.summaries(items: entries, platform: fixture.platform).first)
        XCTAssertEqual(summary.name, "tools")
        XCTAssertEqual(summary.spaceKind, .ephemeral)
        XCTAssertEqual(summary.worktreeCount, 1)
        XCTAssertEqual(summary.itemCount, 3)
    }

    func testWindowsAndLinuxPathsNormalizeConsolidateAndClassifyCleanly() throws {
        XCTAssertEqual(ProjectSpaceID.git("C:/Users/demo/repo/.git").displayPath, "C:/Users/demo/repo")
        XCTAssertEqual(ProjectSpaceID.git("/home/demo/repo/.git").displayPath, "/home/demo/repo")

        let hint = try XCTUnwrap(
            BuiltInRuleCatalog.projectSpaceHints(for: .windows).first { $0.type == .workspaceContainer }
        )
        let winMultica = try XCTUnwrap(
            hint.workspaceContainer(for: PlatformPath.normalize(
                #"C:\Users\demo\multica_workspaces_win\ai-cleaner-e6d4d93c2628\aicl-47"#
            ))
        )
        XCTAssertEqual(winMultica.path, "C:/Users/demo/multica_workspaces_win/ai-cleaner-e6d4d93c2628")
        XCTAssertEqual(winMultica.name, "ai-cleaner")
        XCTAssertTrue(hint.matchesBareRepository(#"C:\Users\demo\multica_workspaces\.repos\id\repo.git"#))
        XCTAssertFalse(hint.matchesBareRepository(#"C:\Users\demo\.repos\multica_workspaces\id\repo.git"#))

        let fixture = try Fixture()
        defer { fixture.sandbox.cleanup() }
        let winTempItem = fixture.item("win-temp", bytes: 100)
        let winCodexItem = fixture.item("win-codex", bytes: 200)
        let linuxTmpItem = fixture.item("linux-tmp", bytes: 300)
        let winRepoItem = fixture.item("win-repo", bytes: 400)
        let index = ProjectSpaceIndex(
            projectByItemID: [
                winTempItem.id: .workspace(#"C:\Users\demo\AppData\Local\Temp\agent-run"#),
                winCodexItem.id: .workspace(#"C:\Users\demo\Documents\Codex\2026-07-15\chat"#),
                linuxTmpItem.id: .workspace("/var/tmp/agent-run"),
                winRepoItem.id: .git("C:/Users/demo/repo/.git"),
            ],
            kindByItemID: [
                winTempItem.id: .taskWorkspace,
                winCodexItem.id: .session,
                linuxTmpItem.id: .taskWorkspace,
                winRepoItem.id: .session,
            ],
            metadataByProject: [:]
        )
        let summaries = Dictionary(
            uniqueKeysWithValues: index.summaries(items: [winTempItem, winCodexItem, linuxTmpItem, winRepoItem]).map { ($0.id, $0) }
        )
        XCTAssertEqual(summaries[.workspace(#"C:\Users\demo\AppData\Local\Temp\agent-run"#)]?.spaceKind, .ephemeral)
        XCTAssertEqual(summaries[.workspace(#"C:\Users\demo\Documents\Codex\2026-07-15\chat"#)]?.spaceKind, .ephemeral)
        XCTAssertEqual(summaries[.workspace("/var/tmp/agent-run")]?.spaceKind, .ephemeral)
        XCTAssertEqual(summaries[.git("C:/Users/demo/repo/.git")]?.spaceKind, .gitRepo)
        XCTAssertEqual(summaries[.git("C:/Users/demo/repo/.git")]?.displayPath, "C:/Users/demo/repo")
    }

    private struct Fixture {
        let sandbox: TestSandbox
        let platform = HostPlatformAdapter.shared

        init() throws { sandbox = try TestSandbox() }

        func url(_ path: String) -> URL { sandbox.homeURL.appendingPathComponent(path) }

        func directory(_ path: String) throws -> URL { try sandbox.createDirectory(relativeToHome: path) }

        func write(_ text: String, _ path: String) throws {
            let destination = url(path)
            try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data(text.utf8).write(to: destination)
        }

        func makeRepository(_ path: String) throws -> URL {
            try makeGitDirectory("\(path)/.git", worktree: nil)
            return url(path)
        }

        func makeSubmodule(in main: URL) throws -> URL {
            let submodule = try directory("code/app/modules/sub")
            try makeGitDirectory("code/app/.git/modules/sub", worktree: "../../../modules/sub")
            try write("gitdir: ../../.git/modules/sub\n", "code/app/modules/sub/.git")
            XCTAssertEqual(main.lastPathComponent, "app")
            return submodule
        }

        func makeLinkedCheckout(_ path: String, in main: URL) throws -> URL {
            let checkout = try directory(path)
            try write("gitdir: \(PlatformPath.normalize(main))/.git/worktrees/task\n", "\(path)/.git")
            try write("../..\n", "code/app/.git/worktrees/task/commondir")
            try write("\(PlatformPath.normalize(checkout))/.git\n", "code/app/.git/worktrees/task/gitdir")
            return checkout
        }

        func makeGitDirectory(_ path: String, worktree: String?) throws {
            _ = try directory("\(path)/objects")
            _ = try directory("\(path)/refs")
            try write("ref: refs/heads/main\n", "\(path)/HEAD")
            let worktreeLine = worktree.map { "\tworktree = \($0)\n" } ?? ""
            try write("[core]\n\tbare = false\n\(worktreeLine)[remote \"origin\"]\n\turl = https://example.invalid/same.git\n", "\(path)/config")
        }

        func item(
            _ path: String, client: String = "client", category: ScanCategory = .sessions, workspace: URL? = nil,
            exactSessionID: String? = nil, recommendation: CleanupRecommendation = .recommended,
            bytes: Int64 = 1, isDirectory: Bool = false, individual: Bool = false,
            protected: Bool = false, isArtifact: Bool = false, worktreeSubpath: String? = nil
        ) -> CleanableItem {
            let location = url(path)
            return CleanableItem(
                clientID: client, clientName: client, ruleID: "fixture", displayName: path,
                fileName: location.lastPathComponent, url: location, category: category, recommendation: recommendation,
                safetyNote: "", sizeBytes: bytes, fileCount: 1, modifiedAt: .distantPast, isDirectory: isDirectory,
                isCustom: false, hardProtectionReason: protected ? "protected" : nil, requiresIndividualSelection: individual,
                exactSessionID: exactSessionID, projectEvidence: workspace.map { .reported(PlatformPath.normalize($0)) },
                isSessionArtifact: isArtifact, worktreeSubpath: worktreeSubpath
            )
        }

        func index(_ items: [CleanableItem]) -> ProjectSpaceIndex {
            let guardService = SafetyGuard(platform: platform, homeDirectory: sandbox.homeURL)
            return RepoWorktreeScanner(homeDirectory: sandbox.homeURL, safetyGuard: guardService,
                                       sizer: DirectorySizer(platform: platform), git: GitWorktreeService(platform: platform))
                .projectSpaceIndex(items: items)
        }
    }
}
