import AICleanerCore
import Foundation
import XCTest

private final class InventorySandboxTrashPerformer: TrashPerforming, @unchecked Sendable {
    let mockTrashDir: URL
    private(set) var trashedInputPaths: [String] = []
    init(mockTrashDir: URL) throws {
        self.mockTrashDir = mockTrashDir
        try FileManager.default.createDirectory(at: mockTrashDir, withIntermediateDirectories: true)
    }
    func trashItem(at url: URL) throws -> URL? {
        trashedInputPaths.append(url.standardizedFileURL.path)
        let dest = mockTrashDir.appendingPathComponent("\(UUID().uuidString)-\(url.lastPathComponent)")
        try FileManager.default.moveItem(at: url, to: dest)
        return dest
    }
}

final class InventoryCleanerTests: XCTestCase {
    private var sandbox: TestSandbox!
    private var platform: SandboxPlatformAdapter!
    private var performer: InventorySandboxTrashPerformer!

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "InventoryCleanerTests")
        platform = SandboxPlatformAdapter(wrapping: HostPlatformAdapter.shared, homeDirectory: sandbox.homeURL)
        performer = try InventorySandboxTrashPerformer(
            mockTrashDir: sandbox.rootURL.appendingPathComponent("MockTrash", isDirectory: true)
        )
    }

    override func tearDown() {
        sandbox?.cleanup()
    }

    // MARK: - Fixtures

    private func makeSource(_ sourceID: String, _ clientID: String, _ relativePath: String) -> ResolvedInventorySource {
        ResolvedInventorySource(
            sourceID: sourceID,
            clientID: clientID,
            kind: .skillsRoot,
            url: sandbox.homeURL.appendingPathComponent(relativePath, isDirectory: true),
            trust: .builtIn,
            allowsCleanup: true
        )
    }

    @discardableResult
    private func writeSkill(at relativePath: String, name: String) throws -> URL {
        let dir = sandbox.homeURL.appendingPathComponent(relativePath, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data("---\nname: \(name)\ndescription: test\n---\n# \(name)\n".utf8)
            .write(to: dir.appendingPathComponent("SKILL.md"))
        return dir.standardizedFileURL
    }

    private func dupeSources() -> [ResolvedInventorySource] {
        [makeSource("s-claude", "claude-code", ".claude/skills"), makeSource("s-cursor", "cursor", ".cursor/skills")]
    }

    private func makeDuplicateCopies() throws {
        _ = try writeSkill(at: ".claude/skills/dupe", name: "dupe")
        _ = try writeSkill(at: ".cursor/skills/dupe", name: "dupe")
    }

    @discardableResult
    private func makeDanglingLink() throws -> URL {
        _ = try sandbox.createDirectory(relativeToHome: ".agents/skills")
        let trae = try sandbox.createDirectory(relativeToHome: ".trae/skills")
        let link = trae.appendingPathComponent("broken")
        try FileManager.default.createSymbolicLink(atPath: link.path, withDestinationPath: "../../.agents/skills/missing-skill")
        return link.standardizedFileURL
    }

    private func plan(_ sources: [ResolvedInventorySource]) -> InventorySnapshot {
        let scan = SkillInventoryScanner.scan(sources: sources, platform: platform)
        return SkillDedupePlanner.plan(
            scan: scan, sources: sources, platform: platform.platform, keepRule: .keepAgents,
            rejectedSources: [], revision: 1, generatedAt: Date(), mcpServers: []
        )
    }

    /// Builds a cleaner whose SafetyGuard owns `.skillMount` roots derived from `sources`.
    private func makeCleaner(sources: [ResolvedInventorySource]) -> InventoryCleaner {
        let roots = SafetyGuard.skillMountRootKeys(from: sources, platform: platform)
        let guard_ = SafetyGuard(platform: platform).withSkillMountRoots(roots)
        let trash = TrashCleaner(platform: platform, safetyGuard: guard_, performer: performer)
        return InventoryCleaner(platform: platform, safetyGuard: guard_, trashCleaner: trash)
    }

    private func dupeGroup(_ snapshot: InventorySnapshot, name: String = "dupe") throws -> SkillDedupeGroup {
        try XCTUnwrap(snapshot.skillGroups.first { $0.kind == .duplicateCopies && $0.name == name })
    }

    private func entityPath(_ snapshot: InventorySnapshot, _ entryID: String) throws -> String {
        try XCTUnwrap(snapshot.skillEntities.first { $0.entryID == entryID }?.path)
    }

    // MARK: - preview: ID validation

    func testPreviewRejectsKeptAndUnknownIDs() throws {
        try makeDuplicateCopies()
        let sources = dupeSources()
        let snapshot = plan(sources)
        let group = try dupeGroup(snapshot)
        XCTAssertEqual(group.removableEntityIDs.count, 1)
        let cleaner = makeCleaner(sources: sources)
        let keptID = try XCTUnwrap(group.keptEntityID)

        XCTAssertThrowsError(try cleaner.preview(entryIDs: [keptID], snapshot: snapshot, sources: sources)) { error in
            guard case InventoryCleanerError.invalidEntryIDs(let ids) = error else { return XCTFail("expected invalidEntryIDs, got \(error)") }
            XCTAssertEqual(ids, [keptID])
        }
        XCTAssertThrowsError(try cleaner.preview(entryIDs: ["does-not-exist"], snapshot: snapshot, sources: sources)) { error in
            guard case InventoryCleanerError.invalidEntryIDs(let ids) = error else { return XCTFail("expected invalidEntryIDs, got \(error)") }
            XCTAssertEqual(ids, ["does-not-exist"])
        }
    }

    func testPreviewRejectsEmptyAndDuplicateIDs() throws {
        let sources = dupeSources()
        _ = try makeDanglingLink()
        let all = sources + [makeSource("s-trae", "trae", ".trae/skills")]
        let snapshot = plan(all)
        let cleaner = makeCleaner(sources: all)
        XCTAssertThrowsError(try cleaner.preview(entryIDs: [], snapshot: snapshot, sources: all))
        #if !os(Windows)
        let id = try XCTUnwrap(snapshot.unlinkedMounts.first { $0.removable }?.entryID)
        XCTAssertThrowsError(try cleaner.preview(entryIDs: [id, id], snapshot: snapshot, sources: all)) { error in
            guard case InventoryCleanerError.invalidEntryIDs(let ids) = error else { return XCTFail("expected invalidEntryIDs, got \(error)") }
            XCTAssertEqual(ids, [id])
        }
        #endif
    }

    // MARK: - preview: hard-protection & database pre-check + .skillCopy soft-file allowance

    func testPrecheckPutsTopLevelHardProtectedCopyInSkipped() throws {
        try makeDuplicateCopies()
        let sources = dupeSources()
        let snapshot = plan(sources)
        let group = try dupeGroup(snapshot)
        let removableID = try XCTUnwrap(group.removableEntityIDs.first)
        // Add a top-level credential file that hits hard protection AFTER the snapshot was taken.
        let removableURL = URL(fileURLWithPath: try entityPath(snapshot, removableID), isDirectory: true)
        try Data("{\"token\":\"secret\"}".utf8).write(to: removableURL.appendingPathComponent("auth.json"))

        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: [removableID], snapshot: snapshot, sources: sources)
        XCTAssertEqual(prepared.plan.removals, [], "hard-protected copy must not be in removals")
        XCTAssertEqual(prepared.plan.skipped.map(\.entryID), [removableID])
        XCTAssertEqual(prepared.plan.totalBytes, 0)
    }

    func testExecuteAllowsDuplicateCopyContainingSoftConfigYml() throws {
        for rel in [".claude/skills/anatomy", ".cursor/skills/anatomy"] {
            let dir = try writeSkill(at: rel, name: "anatomy")
            let ghDir = dir.appendingPathComponent(".github/ISSUE_TEMPLATE", isDirectory: true)
            try FileManager.default.createDirectory(at: ghDir, withIntermediateDirectories: true)
            try Data("blank_issues_enabled: false\n".utf8).write(to: ghDir.appendingPathComponent("config.yml"))
        }
        let sources = dupeSources()
        let snapshot = plan(sources)
        let group = try dupeGroup(snapshot, name: "anatomy")
        let removableID = try XCTUnwrap(group.removableEntityIDs.first)
        let cleaner = makeCleaner(sources: sources)

        let prepared = try cleaner.preview(entryIDs: [removableID], snapshot: snapshot, sources: sources)
        XCTAssertEqual(prepared.plan.skipped, [])
        XCTAssertEqual(prepared.plan.removals.count, 1)

        let result = try cleaner.execute(prepared, snapshot: snapshot, sources: sources)
        XCTAssertEqual(result.trashedItems.count, 1)
        XCTAssertTrue(result.skippedProtectedItems.isEmpty)
        XCTAssertTrue(result.failedItems.isEmpty)
    }

    // MARK: - preview: plan shape

    func testPreviewPlanShape() throws {
        try makeDuplicateCopies()
        var sources = dupeSources()
        var snapshot = plan(sources)
        #if !os(Windows)
        _ = try makeDanglingLink()
        sources.append(makeSource("s-trae", "trae", ".trae/skills"))
        snapshot = plan(sources)
        #endif
        let group = try dupeGroup(snapshot)
        var ids = group.removableEntityIDs
        #if !os(Windows)
        ids.append(try XCTUnwrap(snapshot.unlinkedMounts.first { $0.kind == .dangling && $0.removable }?.entryID))
        #endif
        let prepared = try makeCleaner(sources: sources).preview(entryIDs: ids, snapshot: snapshot, sources: sources)

        XCTAssertFalse(prepared.token.isEmpty)
        XCTAssertEqual(prepared.sortedEntryIDs, ids.sorted())
        XCTAssertEqual(prepared.plan.revision, 1)
        XCTAssertEqual(prepared.plan.removals.map(\.entryID), ids.sorted())
        XCTAssertEqual(prepared.plan.removals.filter { $0.kind == .duplicateCopy }.count, 1)
        XCTAssertEqual(prepared.plan.removals.first { $0.kind == .duplicateCopy }?.groupID, group.groupID)
        XCTAssertEqual(prepared.plan.groups.map(\.groupID), [group.groupID])
        XCTAssertEqual(prepared.plan.groups.first?.keptEntryID, group.keptEntityID)
        #if !os(Windows)
        let mount = try XCTUnwrap(prepared.plan.removals.first { $0.kind == .danglingMount })
        XCTAssertEqual(mount.bytes, 0)
        XCTAssertEqual(mount.groupID, "dangling:\(mount.entryID)")
        #endif
        XCTAssertEqual(prepared.plan.totalBytes, prepared.plan.removals.map(\.bytes).reduce(0, +))
    }

    // MARK: - execute: A-class aborts (zero moves)

    func testExecuteAbortsWhenRevisionDiffers() throws {
        try makeDuplicateCopies()
        let sources = dupeSources()
        let snapshot = plan(sources)
        let id = try XCTUnwrap(dupeGroup(snapshot).removableEntityIDs.first)
        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: [id], snapshot: snapshot, sources: sources)

        let newer = SkillDedupePlanner.plan(
            scan: SkillInventoryScanner.scan(sources: sources, platform: platform),
            sources: sources, platform: platform.platform, keepRule: .keepAgents,
            rejectedSources: [], revision: 2, generatedAt: Date(), mcpServers: []
        )
        XCTAssertThrowsError(try cleaner.execute(prepared, snapshot: newer, sources: sources)) { error in
            guard case InventoryCleanerError.premiseFailed = error else { return XCTFail("expected premiseFailed, got \(error)") }
        }
        XCTAssertTrue(performer.trashedInputPaths.isEmpty, "A-class abort must not move any file")
    }

    func testExecuteAbortsWhenKeptCopyVanishes() throws {
        try makeDuplicateCopies()
        let sources = dupeSources()
        let snapshot = plan(sources)
        let group = try dupeGroup(snapshot)
        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: group.removableEntityIDs, snapshot: snapshot, sources: sources)

        let keptPath = try entityPath(snapshot, try XCTUnwrap(group.keptEntityID))
        try FileManager.default.removeItem(at: URL(fileURLWithPath: keptPath))
        XCTAssertThrowsError(try cleaner.execute(prepared, snapshot: snapshot, sources: sources)) { error in
            guard case InventoryCleanerError.premiseFailed = error else { return XCTFail("expected premiseFailed, got \(error)") }
        }
        XCTAssertTrue(performer.trashedInputPaths.isEmpty)
    }

    func testExecuteAbortsWhenCandidateGainsDependent() throws {
        try makeDuplicateCopies()
        let sources = dupeSources()
        let snapshot = plan(sources)
        let group = try dupeGroup(snapshot)
        let removableID = try XCTUnwrap(group.removableEntityIDs.first)
        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: [removableID], snapshot: snapshot, sources: sources)

        // A new symlink in a newly declared skills root now points at the removable copy.
        let removablePath = try entityPath(snapshot, removableID)
        _ = try sandbox.createDirectory(relativeToHome: ".trae/skills")
        try FileManager.default.createSymbolicLink(
            atPath: sandbox.homeURL.appendingPathComponent(".trae/skills/new-dependent").path,
            withDestinationPath: removablePath
        )
        let sourcesWithTrae = sources + [makeSource("s-trae", "trae", ".trae/skills")]
        XCTAssertThrowsError(try cleaner.execute(prepared, snapshot: snapshot, sources: sourcesWithTrae)) { error in
            guard case InventoryCleanerError.premiseFailed = error else { return XCTFail("expected premiseFailed, got \(error)") }
        }
        XCTAssertTrue(performer.trashedInputPaths.isEmpty)
        XCTAssertTrue(FileManager.default.fileExists(atPath: removablePath))
    }

    // MARK: - execute: B-class skips only the drifted item

    func testExecuteSkipsOnlyTheDriftedCopy() throws {
        try makeDuplicateCopies()
        _ = try writeSkill(at: ".claude/skills/other", name: "other")
        _ = try writeSkill(at: ".cursor/skills/other", name: "other")
        let sources = dupeSources()
        let snapshot = plan(sources)
        let ids = snapshot.skillGroups.filter { $0.kind == .duplicateCopies }.flatMap(\.removableEntityIDs)
        XCTAssertEqual(ids.count, 2)
        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: ids, snapshot: snapshot, sources: sources)

        let driftedPath = try entityPath(snapshot, ids[0])
        try Data("changed after preview".utf8).write(to: URL(fileURLWithPath: driftedPath).appendingPathComponent("SKILL.md"))

        let result = try cleaner.execute(prepared, snapshot: snapshot, sources: sources)
        XCTAssertEqual(result.trashedItems.count, 1, "non-drifted copy must still be trashed")
        XCTAssertEqual(result.failedItems.map { $0.item.url.path }, [URL(fileURLWithPath: driftedPath).path])
        XCTAssertEqual(performer.trashedInputPaths.count, 1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: driftedPath))
    }

    // MARK: - execute: dangling link (POSIX)

    func testExecuteTrashesDanglingLinkItselfOnly() throws {
        #if os(Windows)
        throw XCTSkip("dangling-link cleanup is macOS/Linux only")
        #else
        let linkURL = try makeDanglingLink()
        let sources = [makeSource("s-trae", "trae", ".trae/skills")]
        let snapshot = plan(sources)
        let id = try XCTUnwrap(snapshot.unlinkedMounts.first { $0.kind == .dangling && $0.removable }?.entryID)
        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: [id], snapshot: snapshot, sources: sources)

        let result = try cleaner.execute(prepared, snapshot: snapshot, sources: sources)
        XCTAssertEqual(result.trashedItems.count, 1)
        XCTAssertEqual(result.freedBytes, 0, "removing a link frees no space")
        XCTAssertThrowsError(try platform.identity(at: linkURL)) { error in
            guard case PlatformFileError.notFound = error else {
                return XCTFail("expected PlatformFileError.notFound, got \(error)")
            }
        }
        #endif
    }

    func testExecuteRejectsDanglingLinkWhenGuardHasNoRoots() throws {
        #if os(Windows)
        throw XCTSkip("dangling-link cleanup is macOS/Linux only")
        #else
        _ = try makeDanglingLink()
        let sources = [makeSource("s-trae", "trae", ".trae/skills")]
        let snapshot = plan(sources)
        let id = try XCTUnwrap(snapshot.unlinkedMounts.first { $0.kind == .dangling && $0.removable }?.entryID)
        // Guard WITHOUT roots → .skillMount must fail-closed.
        let guard_ = SafetyGuard(platform: platform)
        let trash = TrashCleaner(platform: platform, safetyGuard: guard_, performer: performer)
        let cleaner = InventoryCleaner(platform: platform, safetyGuard: guard_, trashCleaner: trash)
        let prepared = try cleaner.preview(entryIDs: [id], snapshot: snapshot, sources: sources)

        let result = try cleaner.execute(prepared, snapshot: snapshot, sources: sources)
        XCTAssertTrue(result.trashedItems.isEmpty)
        XCTAssertTrue(performer.trashedInputPaths.isEmpty)
        XCTAssertEqual(result.skippedProtectedItems.count, 1)
        XCTAssertEqual(result.skippedProtectedItems.first?.reasonMessage?.key, "safety.skillMount.outsideRoot")
        #endif
    }

    func testExecuteSkipsDanglingLinkWhenReplacedWithDifferentDanglingTarget() throws {
        #if os(Windows)
        throw XCTSkip("dangling-link cleanup is macOS/Linux only")
        #else
        let linkURL = try makeDanglingLink()
        let sources = [makeSource("s-trae", "trae", ".trae/skills")]
        let snapshot = plan(sources)
        let id = try XCTUnwrap(snapshot.unlinkedMounts.first { $0.kind == .dangling && $0.removable }?.entryID)
        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: [id], snapshot: snapshot, sources: sources)

        // Replace the dangling symlink with another dangling symlink pointing to a different target.
        try FileManager.default.removeItem(at: linkURL)
        try FileManager.default.createSymbolicLink(
            atPath: linkURL.path,
            withDestinationPath: "../../.agents/skills/different-missing-skill"
        )

        let result = try cleaner.execute(prepared, snapshot: snapshot, sources: sources)
        XCTAssertTrue(result.trashedItems.isEmpty)
        XCTAssertTrue(performer.trashedInputPaths.isEmpty)
        XCTAssertEqual(result.failedItems.count, 1)
        XCTAssertEqual(result.failedItems.first?.reasonMessage?.key, "inventory.cleanup.linkTargetChanged")
        XCTAssertEqual((try? platform.identity(at: linkURL))?.kind, .symlink)
        #endif
    }

    // MARK: - execute: hard-linked reclaimableBytes accounting

    func testExecuteAccountsHardLinkedBytesAsZeroReclaimable() throws {
        let keptDir = try writeSkill(at: ".claude/skills/hl-dupe", name: "hl-dupe")
        let copyDir = sandbox.homeURL.appendingPathComponent(".cursor/skills/hl-dupe", isDirectory: true)
        try FileManager.default.createDirectory(at: copyDir, withIntermediateDirectories: true)

        // Hard-link SKILL.md so every file in copyDir has linkCount > 1 (sizeBytes > 0, reclaimableBytes == 0).
        let keptSkillMD = keptDir.appendingPathComponent("SKILL.md")
        let copySkillMD = copyDir.appendingPathComponent("SKILL.md")
        try sandbox.createHardLink(at: copySkillMD, to: keptSkillMD)

        let sources = dupeSources()
        let snapshot = plan(sources)
        let group = try dupeGroup(snapshot, name: "hl-dupe")
        let removableID = try XCTUnwrap(group.removableEntityIDs.first)
        let removableEntity = try XCTUnwrap(snapshot.skillEntities.first { $0.entryID == removableID })
        XCTAssertGreaterThan(removableEntity.sizeBytes, 0)
        XCTAssertEqual(removableEntity.reclaimableBytes, 0)

        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: [removableID], snapshot: snapshot, sources: sources)
        XCTAssertEqual(prepared.plan.totalBytes, 0)

        let result = try cleaner.execute(prepared, snapshot: snapshot, sources: sources)
        XCTAssertEqual(result.trashedItems.count, 1)
        XCTAssertEqual(result.trashedItems[0].trashedBytes, 0)
        XCTAssertEqual(result.freedBytes, 0, "hard-linked duplicate copy must report 0 freedBytes")
    }

    // MARK: - preview: nested localized message in precheckSoftProtection

    func testPrecheckSoftProtectionEmitsNestedLocalizedMessageParam() throws {
        let dirA = try writeSkill(at: ".claude/skills/with-cred", name: "with-cred")
        let dirB = try writeSkill(at: ".cursor/skills/with-cred", name: "with-cred")
        try Data("{\"token\":\"secret\"}".utf8).write(to: dirA.appendingPathComponent("auth.json"))
        try Data("{\"token\":\"secret\"}".utf8).write(to: dirB.appendingPathComponent("auth.json"))

        let sources = dupeSources()
        let snapshot = plan(sources)
        let group = try dupeGroup(snapshot, name: "with-cred")
        let removableID = try XCTUnwrap(group.removableEntityIDs.first)

        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: [removableID], snapshot: snapshot, sources: sources)
        XCTAssertTrue(prepared.plan.removals.isEmpty)
        XCTAssertEqual(prepared.plan.skipped.count, 1)
        let skipped = try XCTUnwrap(prepared.plan.skipped.first)
        XCTAssertEqual(skipped.reasonMessage.key, "inventory.cleanup.softProtectedChild")
        guard case .message(let nested)? = skipped.reasonMessage.params?["reason"] else {
            return XCTFail("expected nested LocalizedMessage for 'reason' param, got \(String(describing: skipped.reasonMessage.params))")
        }
        XCTAssertEqual(nested.key, "safety.lockedCredentialFile")
    }

    func testPreviewAndExecuteRespectExcludedItemStore() throws {
        try makeDuplicateCopies()
        let sources = dupeSources()
        let snapshot = plan(sources)
        let group = try dupeGroup(snapshot, name: "dupe")
        let removableID = try XCTUnwrap(group.removableEntityIDs.first)
        let removableEntity = try XCTUnwrap(snapshot.skillEntities.first { $0.entryID == removableID })

        let storeURL = sandbox.rootURL.appendingPathComponent("excluded-items.json")
        let exclusionStore = ExcludedItemStore(storageURL: storeURL)
        try exclusionStore.add(ExcludedItemRecord(
            path: removableEntity.path,
            displayName: "dupe",
            clientID: "cursor",
            clientName: "Cursor",
            category: .cache,
            isDirectory: true
        ))

        let guardWithRoots = SafetyGuard(
            platform: platform,
            skillMountRoots: SafetyGuard.skillMountRootKeys(from: sources, platform: platform)
        )
        let cleaner = InventoryCleaner(
            platform: platform,
            safetyGuard: guardWithRoots,
            trashCleaner: TrashCleaner(platform: platform, safetyGuard: guardWithRoots, performer: performer),
            excludedItemStore: exclusionStore
        )

        let prepared = try cleaner.preview(entryIDs: [removableID], snapshot: snapshot, sources: sources)
        XCTAssertTrue(prepared.plan.removals.isEmpty, "Excluded skill duplicate must not be planned for removal")
        XCTAssertEqual(prepared.plan.skipped.count, 1)
        XCTAssertEqual(prepared.plan.skipped.first?.reasonMessage.key, "core.cleanup.excluded")
    }
}
