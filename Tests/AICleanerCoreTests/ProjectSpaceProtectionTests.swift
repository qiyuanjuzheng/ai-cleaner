import Foundation
import XCTest
@testable import AICleanerCore

final class ProjectSpaceProtectionTests: XCTestCase {
    func testRepositoryProtectionRoundTripsIndependentlyOfWorkspaceProtection() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }
        let store = ProjectProtectionStore(storageURL: sandbox.rootURL.appendingPathComponent("projects.json"))
        let oldWorkspace = sandbox.homeURL.appendingPathComponent("repo/subdirectory").path
        let checkout = sandbox.homeURL.appendingPathComponent("repo").path
        let worktree = sandbox.homeURL.appendingPathComponent("checkout").path
        let id = "git:local-repository"

        try store.save([oldWorkspace])
        XCTAssertTrue(try store.loadProjectSpaces().isEmpty)
        try store.saveProjectSpaces([id: [checkout, worktree]])
        XCTAssertEqual(try store.load(), [oldWorkspace])
        XCTAssertEqual(try store.loadProjectSpaces(), [id: [checkout, worktree]])
        XCTAssertEqual(try store.loadUninstallProtectedPaths(), [oldWorkspace, checkout, worktree])

        try store.saveProjectSpaces([:])
        XCTAssertEqual(try store.loadUninstallProtectedPaths(), [oldWorkspace])
    }

    func testMalformedProjectSpaceProtectionFailsClosed() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }
        let store = ProjectProtectionStore(storageURL: sandbox.rootURL.appendingPathComponent("projects.json"))
        try store.saveProjectSpaces([:])
        try Data("{\"git:local-repository\":[]}".utf8).write(to: store.projectSpacesURL)

        XCTAssertThrowsError(try store.loadProjectSpaces())
        XCTAssertThrowsError(try store.loadUninstallProtectedPaths())
    }

    func testUnionProtectionPartialStateLiveRecheckAndCorruptFailClosedInTrashCleaner() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }
        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            homeDirectory: sandbox.homeURL,
            userDataDirectory: sandbox.rootURL.appendingPathComponent("data")
        )

        // Real repo + subdirectory + external linked worktree
        let main = try sandbox.createDirectory(relativeToHome: "code/app")
        let sub = try sandbox.createDirectory(relativeToHome: "code/app/sub")
        _ = try sandbox.createDirectory(relativeToHome: "code/app/.git/objects")
        _ = try sandbox.createDirectory(relativeToHome: "code/app/.git/refs")
        try Data("ref: refs/heads/main\n".utf8).write(to: main.appendingPathComponent(".git/HEAD"))
        try Data("[core]\n\tbare = false\n".utf8).write(to: main.appendingPathComponent(".git/config"))

        let wt = try sandbox.createDirectory(relativeToHome: ".cursor/worktrees/task-wt")
        try Data("gitdir: \(PlatformPath.normalize(main))/.git/worktrees/task-wt\n".utf8)
            .write(to: wt.appendingPathComponent(".git"))
        _ = try sandbox.createDirectory(relativeToHome: "code/app/.git/worktrees/task-wt")
        try Data("../..\n".utf8).write(to: main.appendingPathComponent(".git/worktrees/task-wt/commondir"))
        try Data("\(PlatformPath.normalize(wt))/.git\n".utf8)
            .write(to: main.appendingPathComponent(".git/worktrees/task-wt/gitdir"))
        _ = try sandbox.createFile(relativeToHome: ".cursor/worktrees/task-wt/output.txt", byteCount: 32)

        let codexFile = try sandbox.createFile(relativeToHome: ".codex/sessions/2026/01/rollout-11111111-1111-4111-8111-111111111111.jsonl", byteCount: 0)
        try Data("{\"type\":\"session_meta\",\"payload\":{\"id\":\"11111111-1111-4111-8111-111111111111\",\"cwd\":\"\(main.path)\"}}\n".utf8)
            .write(to: codexFile)
        let claudeFile = try sandbox.createFile(relativeToHome: ".claude/projects/-code-app-sub/22222222-2222-4222-8222-222222222222.jsonl", byteCount: 0)
        try Data("{\"type\":\"user\",\"sessionId\":\"22222222-2222-4222-8222-222222222222\",\"cwd\":\"\(sub.path)\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n".utf8)
            .write(to: claudeFile)

        let engine = ScanEngine(
            builtInProfiles: ["codex", "claude-code", "cursor"].map(BuiltInClientRules.profile(forID:)),
            systemTempRoot: nil,
            platform: platform
        )
        let rawReport = engine.scan()
        let catalog = ProjectSessionCatalog(items: rawReport.projectItems)
        let index = rawReport.projectSpaceIndex
        let summary = try XCTUnwrap(index.summaries(items: rawReport.allDisplayedItems, platform: platform).first {
            $0.displayPath?.hasSuffix("/code/app") == true
        })
        let store = ProjectProtectionStore(platform: platform)
        let legacySubPath = PlatformPath.normalize(platform.resolveSymlinks(at: sub))
        try store.save([legacySubPath])

        // 1. Legacy workspace protection on code/app/sub -> partial protection; sibling codex & cursor stay cleanable
        let legacyMatcher = catalog.protection(
            for: try store.load(),
            projectSpaceIndex: index,
            protectedProjectSpaces: try store.loadProjectSpaces(),
            platform: platform
        )
        let legacyReport = rawReport.applyingProjectProtection(legacyMatcher)
        let legacyDetails = index.items(for: summary.id, in: legacyReport.allDisplayedItems, platform: platform)
        let legacyClaude = try XCTUnwrap(legacyDetails.first { $0.clientID == "claude-code" })
        let legacyCodex = try XCTUnwrap(legacyDetails.first { $0.clientID == "codex" })
        let legacyCursor = try XCTUnwrap(legacyDetails.first { $0.clientID == "cursor" })
        XCTAssertNotNil(legacyClaude.hardProtectionReason)
        XCTAssertNil(legacyCodex.hardProtectionReason)
        XCTAssertNil(legacyCursor.hardProtectionReason)
        XCTAssertEqual(
            index.protectionState(
                for: summary.id,
                items: legacyDetails,
                legacyProtection: catalog.protection(for: try store.load(), platform: platform),
                protectedProjectSpaces: try store.loadProjectSpaces(),
                platform: platform
            ),
            .partial
        )

        // 2. Enable project-level protection -> full protection blocks codex & cursor too; TrashCleaner refuses without touching trash
        let checkouts = Set(index.metadata(for: summary.id)?.checkoutPaths ?? [PlatformPath.normalize(main)])
        try store.saveProjectSpaces([summary.id.wireValue: checkouts])

        let fullMatcher = catalog.protection(
            for: try store.load(),
            projectSpaceIndex: index,
            protectedProjectSpaces: try store.loadProjectSpaces(),
            platform: platform
        )
        let fullReport = rawReport.applyingProjectProtection(fullMatcher)
        let fullDetails = index.items(for: summary.id, in: fullReport.allDisplayedItems, platform: platform)
        XCTAssertTrue(fullDetails.allSatisfy { $0.hardProtectionReason != nil })
        XCTAssertEqual(
            index.protectionState(
                for: summary.id,
                items: fullDetails,
                legacyProtection: catalog.protection(for: try store.load(), platform: platform),
                protectedProjectSpaces: try store.loadProjectSpaces(),
                platform: platform
            ),
            .full
        )

        final class SpyTrashPerformer: TrashPerforming, @unchecked Sendable {
            var trashedURLs: [URL] = []
            func trashItem(at url: URL) throws -> URL? {
                trashedURLs.append(url)
                return url
            }
        }
        let spy = SpyTrashPerformer()
        let cleaner = TrashCleaner(platform: platform, safetyGuard: engine.safetyGuard, performer: spy)

        // Pass the pre-protection (unlocked) codex & cursor items as if preview happened before enabling protection.
        let blockedResult = cleaner.trash(
            items: [legacyCodex, legacyCursor],
            projectCatalog: catalog,
            projectSpaceIndex: index,
            projectProtectionStore: store,
            verifyProjectSelection: true
        )
        XCTAssertEqual(blockedResult.trashedCount, 0)
        XCTAssertEqual(blockedResult.skippedProtectedItems.count, 2)
        XCTAssertTrue(spy.trashedURLs.isEmpty)

        // 3. Corrupt project-space protection file -> fail closed, trash performer not called
        try Data("{\"broken\":[]}".utf8).write(to: store.projectSpacesURL)
        let corruptResult = cleaner.trash(
            items: [legacyCodex],
            projectCatalog: catalog,
            projectSpaceIndex: index,
            projectProtectionStore: store,
            verifyProjectSelection: true
        )
        XCTAssertEqual(corruptResult.trashedCount, 0)
        XCTAssertEqual(corruptResult.failedItems.count, 1)
        XCTAssertEqual(corruptResult.failedItems.first?.reasonMessage?.key, "core.cleanup.projectProtectionUnreadable")
        XCTAssertTrue(spy.trashedURLs.isEmpty)

        // 4. Disable project-level protection -> legacy workspace protection remains intact (.partial)
        try store.saveProjectSpaces([:])
        let restoredMatcher = catalog.protection(
            for: try store.load(),
            projectSpaceIndex: index,
            protectedProjectSpaces: try store.loadProjectSpaces(),
            platform: platform
        )
        let restoredReport = rawReport.applyingProjectProtection(restoredMatcher)
        let restoredDetails = index.items(for: summary.id, in: restoredReport.allDisplayedItems, platform: platform)
        XCTAssertNotNil(restoredDetails.first { $0.clientID == "claude-code" }?.hardProtectionReason)
        XCTAssertNil(restoredDetails.first { $0.clientID == "codex" }?.hardProtectionReason)
        XCTAssertEqual(
            index.protectionState(
                for: summary.id,
                items: restoredDetails,
                legacyProtection: catalog.protection(for: try store.load(), platform: platform),
                protectedProjectSpaces: try store.loadProjectSpaces(),
                platform: platform
            ),
            .partial
        )
    }
}
