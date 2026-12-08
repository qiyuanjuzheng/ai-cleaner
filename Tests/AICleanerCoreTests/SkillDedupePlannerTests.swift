import Foundation
import XCTest
@testable import AICleanerCore

final class SkillDedupePlannerTests: XCTestCase {
    private let baseDate = Date(timeIntervalSince1970: 1_700_000_000)

    // MARK: - Helpers

    private func makeSource(
        sourceID: String,
        clientID: String,
        path: String,
        trust: InventoryTrustTier = .builtIn,
        allowsCleanup: Bool? = nil
    ) -> ResolvedInventorySource {
        ResolvedInventorySource(
            sourceID: sourceID,
            clientID: clientID,
            kind: .skillsRoot,
            url: URL(fileURLWithPath: path, isDirectory: true),
            trust: trust,
            allowsCleanup: allowsCleanup ?? trust.allowsCleanup
        )
    }

    private func makeMount(
        entryID: String,
        sourceID: String = "src-mount",
        clientID: String,
        name: String = "alpha",
        path: String,
        targetPath: String,
        trust: InventoryTrustTier = .builtIn,
        allowsCleanup: Bool = true,
        removable: Bool = false
    ) -> SkillMount {
        SkillMount(
            entryID: entryID,
            sourceID: sourceID,
            clientID: clientID,
            name: name,
            path: path,
            targetPath: targetPath,
            trust: trust,
            allowsCleanup: allowsCleanup,
            removable: removable
        )
    }

    private func makeEntity(
        entryID: String,
        sourceID: String,
        clientID: String,
        fileID: UInt64,
        name: String = "alpha",
        path: String,
        sizeBytes: Int64 = 1024,
        reclaimableBytes: Int64 = 1024,
        sharedBytes: Int64 = 0,
        modifiedAt: Date? = nil,
        contentHash: String = "hash-same",
        trust: InventoryTrustTier = .builtIn,
        allowsCleanup: Bool = true,
        managedByLock: Bool = false,
        mounts: [SkillMount] = [],
        depsMissing: [String] = [],
        depsUnknown: [String] = []
    ) -> SkillEntity {
        SkillEntity(
            entryID: entryID,
            sourceID: sourceID,
            clientID: clientID,
            entityKey: SkillEntityKey(volumeID: 1, fileID: fileID),
            name: name,
            path: path,
            sizeBytes: sizeBytes,
            reclaimableBytes: reclaimableBytes,
            sharedBytes: sharedBytes,
            fileCount: 3,
            modifiedAt: modifiedAt ?? baseDate,
            contentHash: contentHash,
            trust: trust,
            allowsCleanup: allowsCleanup,
            managedByLock: managedByLock,
            mounts: mounts,
            dependentMountCount: 0, // intentionally stale to verify planner recomputes from mounts.count
            depsMissing: depsMissing,
            depsUnknown: depsUnknown,
            removable: false
        )
    }

    // MARK: - 1. Pure Shared Mounts & Standalone

    func testPureSharedMountsGroupHasZeroRemovableItems() {
        let agentsSource = makeSource(sourceID: "src-agents", clientID: "agents", path: "/Users/test/.agents/skills")
        let mount1 = makeMount(
            entryID: "m-claude",
            clientID: "claude-code",
            path: "/Users/test/.claude/skills/alpha",
            targetPath: "/Users/test/.agents/skills/alpha",
            removable: true // planner must force live mounts to removable = false
        )
        let mount2 = makeMount(
            entryID: "m-cursor",
            clientID: "cursor",
            path: "/Users/test/.cursor/skills/alpha",
            targetPath: "/Users/test/.agents/skills/alpha"
        )
        let entity = makeEntity(
            entryID: "e-agents",
            sourceID: "src-agents",
            clientID: "agents",
            fileID: 100,
            path: "/Users/test/.agents/skills/alpha",
            mounts: [mount1, mount2]
        )

        let scan = SkillScanOutput(
            entities: [entity],
            unlinkedMounts: [],
            sourceStatuses: ["src-agents": .ok]
        )

        let snapshot = SkillDedupePlanner.plan(
            scan: scan,
            sources: [agentsSource],
            platform: .macos,
            keepRule: .keepAgents
        )

        XCTAssertEqual(snapshot.skillGroups.count, 1)
        let group = try! XCTUnwrap(snapshot.skillGroups.first)
        XCTAssertEqual(group.kind, .sharedMounts)
        XCTAssertEqual(group.name, "alpha")
        XCTAssertEqual(group.entityIDs, ["e-agents"])
        XCTAssertEqual(group.keptEntityID, "e-agents")
        XCTAssertTrue(group.removableEntityIDs.isEmpty)
        XCTAssertFalse(group.switchedForDependents)
        XCTAssertEqual(group.reclaimableBytes, 0)

        let plannedEntity = try! XCTUnwrap(snapshot.skillEntities.first)
        XCTAssertEqual(plannedEntity.dependentMountCount, 2)
        XCTAssertFalse(plannedEntity.removable)
        XCTAssertTrue(plannedEntity.mounts.allSatisfy { !$0.removable })
    }

    func testStandaloneEntityIsNotRemovable() {
        let claudeSource = makeSource(sourceID: "src-claude", clientID: "claude-code", path: "/Users/test/.claude/skills")
        let entity = makeEntity(
            entryID: "e-solo",
            sourceID: "src-claude",
            clientID: "claude-code",
            fileID: 101,
            name: "solo-skill",
            path: "/Users/test/.claude/skills/solo-skill"
        )

        let scan = SkillScanOutput(
            entities: [entity],
            unlinkedMounts: [],
            sourceStatuses: ["src-claude": .ok]
        )

        let snapshot = SkillDedupePlanner.plan(
            scan: scan,
            sources: [claudeSource],
            platform: .macos,
            keepRule: .keepAgents
        )

        XCTAssertEqual(snapshot.skillGroups.count, 1)
        let group = try! XCTUnwrap(snapshot.skillGroups.first)
        XCTAssertEqual(group.kind, .standalone)
        XCTAssertEqual(group.keptEntityID, "e-solo")
        XCTAssertTrue(group.removableEntityIDs.isEmpty)
        XCTAssertEqual(group.reclaimableBytes, 0)
        XCTAssertFalse(snapshot.skillEntities[0].removable)
    }

    // MARK: - 2. Duplicate Copies & Keep Rules

    func testDuplicateCopiesKeepAgentsPrefersAgentsOverNewerCopy() {
        let agentsSource = makeSource(sourceID: "src-agents", clientID: "agents", path: "/Users/test/.agents/skills")
        let claudeSource = makeSource(sourceID: "src-claude", clientID: "claude-code", path: "/Users/test/.claude/skills")

        let agentsEntity = makeEntity(
            entryID: "e-agents",
            sourceID: "src-agents",
            clientID: "agents",
            fileID: 200,
            path: "/Users/test/.agents/skills/alpha",
            reclaimableBytes: 2048,
            modifiedAt: baseDate
        )
        let claudeEntity = makeEntity(
            entryID: "e-claude",
            sourceID: "src-claude",
            clientID: "claude-code",
            fileID: 201,
            path: "/Users/test/.claude/skills/alpha",
            reclaimableBytes: 1500,
            modifiedAt: baseDate.addingTimeInterval(120)
        )

        let scan = SkillScanOutput(
            entities: [claudeEntity, agentsEntity],
            unlinkedMounts: [],
            sourceStatuses: ["src-agents": .ok, "src-claude": .ok]
        )

        let snapshot = SkillDedupePlanner.plan(
            scan: scan,
            sources: [agentsSource, claudeSource],
            platform: .macos,
            keepRule: .keepAgents
        )

        let group = try! XCTUnwrap(snapshot.skillGroups.first)
        XCTAssertEqual(group.kind, .duplicateCopies)
        XCTAssertEqual(group.keptEntityID, "e-agents")
        XCTAssertEqual(group.removableEntityIDs, ["e-claude"])
        XCTAssertFalse(group.switchedForDependents)
        XCTAssertEqual(group.reclaimableBytes, 1500)

        let byID = Dictionary(uniqueKeysWithValues: snapshot.skillEntities.map { ($0.entryID, $0) })
        XCTAssertEqual(byID["e-agents"]?.removable, false)
        XCTAssertEqual(byID["e-claude"]?.removable, true)
    }

    func testDuplicateCopiesKeepAgentsFallsBackToKeepLatestAndHonorsKeepOldest() {
        let claudeSource = makeSource(sourceID: "src-claude", clientID: "claude-code", path: "/Users/test/.claude/skills")
        let cursorSource = makeSource(sourceID: "src-cursor", clientID: "cursor", path: "/Users/test/.cursor/skills")

        let older = makeEntity(
            entryID: "e-claude",
            sourceID: "src-claude",
            clientID: "claude-code",
            fileID: 210,
            path: "/Users/test/.claude/skills/alpha",
            modifiedAt: baseDate
        )
        let newer = makeEntity(
            entryID: "e-cursor",
            sourceID: "src-cursor",
            clientID: "cursor",
            fileID: 211,
            path: "/Users/test/.cursor/skills/alpha",
            modifiedAt: baseDate.addingTimeInterval(30)
        )

        let scan = SkillScanOutput(
            entities: [older, newer],
            unlinkedMounts: [],
            sourceStatuses: ["src-claude": .ok, "src-cursor": .ok]
        )

        let keepAgentsSnapshot = SkillDedupePlanner.plan(
            scan: scan,
            sources: [claudeSource, cursorSource],
            platform: .macos,
            keepRule: .keepAgents
        )
        XCTAssertEqual(keepAgentsSnapshot.skillGroups.first?.keptEntityID, "e-cursor")
        XCTAssertEqual(keepAgentsSnapshot.skillGroups.first?.removableEntityIDs, ["e-claude"])

        let keepOldestSnapshot = SkillDedupePlanner.plan(
            scan: scan,
            sources: [claudeSource, cursorSource],
            platform: .macos,
            keepRule: .keepOldest
        )
        XCTAssertEqual(keepOldestSnapshot.skillGroups.first?.keptEntityID, "e-claude")
        XCTAssertEqual(keepOldestSnapshot.skillGroups.first?.removableEntityIDs, ["e-cursor"])
    }

    func testDuplicateCopiesMtimeTieWithinOneSecondUsesTieBreakers() {
        // 1. Tie-break #1: agents beats non-agents even if non-agents has shorter path & slightly newer mtime (<= 1s)
        let agentsSource = makeSource(sourceID: "src-agents", clientID: "agents", path: "/Users/test/.agents/skills")
        let shortSource = makeSource(sourceID: "src-pi", clientID: "pi", path: "/a/skills")

        let agentsEntity = makeEntity(
            entryID: "e-agents",
            sourceID: "src-agents",
            clientID: "agents",
            fileID: 220,
            path: "/Users/test/.agents/skills/alpha",
            modifiedAt: baseDate
        )
        let shortEntity = makeEntity(
            entryID: "e-pi",
            sourceID: "src-pi",
            clientID: "pi",
            fileID: 221,
            path: "/a/skills/alpha",
            modifiedAt: baseDate.addingTimeInterval(0.9)
        )

        let agentsTieSnap = SkillDedupePlanner.plan(
            scan: SkillScanOutput(entities: [shortEntity, agentsEntity], unlinkedMounts: [], sourceStatuses: [:]),
            sources: [agentsSource, shortSource],
            platform: .macos,
            keepRule: .keepLatest
        )
        XCTAssertEqual(agentsTieSnap.skillGroups.first?.keptEntityID, "e-agents")

        // 2. Tie-break #2: shorter path beats longer path when mtime diff <= 1s
        let srcShort = makeSource(sourceID: "src-short", clientID: "pi", path: "/u/.pi/skills")
        let srcLong = makeSource(sourceID: "src-long", clientID: "claude-code", path: "/u/.claude/skills")
        let shorterPath = makeEntity(
            entryID: "e-short",
            sourceID: "src-short",
            clientID: "pi",
            fileID: 222,
            path: "/u/.pi/skills/alpha",
            modifiedAt: baseDate
        )
        let longerPath = makeEntity(
            entryID: "e-long",
            sourceID: "src-long",
            clientID: "claude-code",
            fileID: 223,
            path: "/u/.claude/skills/alpha",
            modifiedAt: baseDate.addingTimeInterval(1.0)
        )
        let shortTieSnap = SkillDedupePlanner.plan(
            scan: SkillScanOutput(entities: [longerPath, shorterPath], unlinkedMounts: [], sourceStatuses: [:]),
            sources: [srcShort, srcLong],
            platform: .macos,
            keepRule: .keepLatest
        )
        XCTAssertEqual(shortTieSnap.skillGroups.first?.keptEntityID, "e-short")

        // 3. Tie-break #3: UTF-8 lexicographically smallest path wins when length and mtime (<= 1s) tie
        let srcA = makeSource(sourceID: "src-a", clientID: "client-a", path: "/u/.aaa/skills")
        let srcB = makeSource(sourceID: "src-b", clientID: "client-b", path: "/u/.bbb/skills")
        let pathA = makeEntity(
            entryID: "e-a",
            sourceID: "src-a",
            clientID: "client-a",
            fileID: 224,
            path: "/u/.aaa/skills/alpha",
            modifiedAt: baseDate
        )
        let pathB = makeEntity(
            entryID: "e-b",
            sourceID: "src-b",
            clientID: "client-b",
            fileID: 225,
            path: "/u/.bbb/skills/alpha",
            modifiedAt: baseDate.addingTimeInterval(0.5)
        )
        let lexTieSnap = SkillDedupePlanner.plan(
            scan: SkillScanOutput(entities: [pathB, pathA], unlinkedMounts: [], sourceStatuses: [:]),
            sources: [srcA, srcB],
            platform: .macos,
            keepRule: .keepLatest
        )
        XCTAssertEqual(lexTieSnap.skillGroups.first?.keptEntityID, "e-a")
    }

    // MARK: - 3. Dependent-Mount Override

    func testDependentMountOverrideSwitchesKeptEntityToHighestDependents() {
        let agentsSource = makeSource(sourceID: "src-agents", clientID: "agents", path: "/Users/test/.agents/skills")
        let claudeSource = makeSource(sourceID: "src-claude", clientID: "claude-code", path: "/Users/test/.claude/skills")
        let cursorSource = makeSource(sourceID: "src-cursor", clientID: "cursor", path: "/Users/test/.cursor/skills")

        let agentsEntity = makeEntity(
            entryID: "e-agents",
            sourceID: "src-agents",
            clientID: "agents",
            fileID: 300,
            path: "/Users/test/.agents/skills/hyperframes",
            reclaimableBytes: 4096,
            mounts: []
        )
        let claudeEntity = makeEntity(
            entryID: "e-claude",
            sourceID: "src-claude",
            clientID: "claude-code",
            fileID: 301,
            path: "/Users/test/.claude/skills/hyperframes",
            reclaimableBytes: 4096,
            mounts: [
                makeMount(
                    entryID: "m-gemini",
                    clientID: "gemini-antigravity",
                    name: "hyperframes",
                    path: "/Users/test/.gemini/skills/hyperframes",
                    targetPath: "/Users/test/.claude/skills/hyperframes"
                ),
                makeMount(
                    entryID: "m-trae",
                    clientID: "trae",
                    name: "hyperframes",
                    path: "/Users/test/.trae/skills/hyperframes",
                    targetPath: "/Users/test/.claude/skills/hyperframes"
                )
            ]
        )
        let cursorEntity = makeEntity(
            entryID: "e-cursor",
            sourceID: "src-cursor",
            clientID: "cursor",
            fileID: 302,
            path: "/Users/test/.cursor/skills/hyperframes",
            reclaimableBytes: 4096,
            mounts: [
                makeMount(
                    entryID: "m-qoder",
                    clientID: "qoder",
                    name: "hyperframes",
                    path: "/Users/test/.qoder/skills/hyperframes",
                    targetPath: "/Users/test/.cursor/skills/hyperframes"
                )
            ]
        )

        let scan = SkillScanOutput(
            entities: [agentsEntity, claudeEntity, cursorEntity],
            unlinkedMounts: [],
            sourceStatuses: ["src-agents": .ok, "src-claude": .ok, "src-cursor": .ok]
        )

        let snapshot = SkillDedupePlanner.plan(
            scan: scan,
            sources: [agentsSource, claudeSource, cursorSource],
            platform: .macos,
            keepRule: .keepAgents
        )

        let group = try! XCTUnwrap(snapshot.skillGroups.first)
        XCTAssertEqual(group.kind, .duplicateCopies)
        XCTAssertEqual(group.keptEntityID, "e-claude")
        XCTAssertTrue(group.switchedForDependents)
        // e-agents has 0 dependents & unlocked -> removable; e-cursor has 1 dependent -> NOT removable!
        XCTAssertEqual(group.removableEntityIDs, ["e-agents"])
        XCTAssertEqual(group.reclaimableBytes, 4096)

        let byID = Dictionary(uniqueKeysWithValues: snapshot.skillEntities.map { ($0.entryID, $0) })
        XCTAssertEqual(byID["e-claude"]?.dependentMountCount, 2)
        XCTAssertEqual(byID["e-claude"]?.removable, false)
        XCTAssertEqual(byID["e-cursor"]?.dependentMountCount, 1)
        XCTAssertEqual(byID["e-cursor"]?.removable, false)
        XCTAssertEqual(byID["e-agents"]?.dependentMountCount, 0)
        XCTAssertEqual(byID["e-agents"]?.removable, true)
    }

    // MARK: - 4. Lockfile & Trust Protection

    func testManagedByLockEntityNeverGetsRemovableTrue() {
        let agentsSource = makeSource(sourceID: "src-agents", clientID: "agents", path: "/Users/test/.agents/skills")
        let claudeSource = makeSource(sourceID: "src-claude", clientID: "claude-code", path: "/Users/test/.claude/skills")

        let agentsEntity = makeEntity(
            entryID: "e-agents",
            sourceID: "src-agents",
            clientID: "agents",
            fileID: 400,
            path: "/Users/test/.agents/skills/hyperframes",
            reclaimableBytes: 4096,
            managedByLock: true,
            mounts: []
        )
        let claudeEntity = makeEntity(
            entryID: "e-claude",
            sourceID: "src-claude",
            clientID: "claude-code",
            fileID: 401,
            path: "/Users/test/.claude/skills/hyperframes",
            reclaimableBytes: 4096,
            mounts: [
                makeMount(
                    entryID: "m-gemini",
                    clientID: "gemini-antigravity",
                    name: "hyperframes",
                    path: "/Users/test/.gemini/skills/hyperframes",
                    targetPath: "/Users/test/.claude/skills/hyperframes"
                )
            ]
        )

        let snapshot = SkillDedupePlanner.plan(
            scan: SkillScanOutput(entities: [agentsEntity, claudeEntity], unlinkedMounts: [], sourceStatuses: [:]),
            sources: [agentsSource, claudeSource],
            platform: .macos,
            keepRule: .keepAgents
        )

        let group = try! XCTUnwrap(snapshot.skillGroups.first)
        XCTAssertEqual(group.kind, .duplicateCopies)
        XCTAssertEqual(group.keptEntityID, "e-claude")
        XCTAssertTrue(group.switchedForDependents)
        XCTAssertTrue(group.removableEntityIDs.isEmpty)
        XCTAssertEqual(group.reclaimableBytes, 0)

        let byID = Dictionary(uniqueKeysWithValues: snapshot.skillEntities.map { ($0.entryID, $0) })
        XCTAssertEqual(byID["e-agents"]?.managedByLock, true)
        XCTAssertEqual(byID["e-agents"]?.removable, false)
        XCTAssertEqual(byID["e-claude"]?.removable, false)
    }

    func testLocalUnverifiedSourceEntityIsNeverRemovable() {
        let agentsSource = makeSource(sourceID: "src-agents", clientID: "agents", path: "/Users/test/.agents/skills")
        let unverifiedSource = makeSource(
            sourceID: "src-unverified",
            clientID: "community-x",
            path: "/Users/test/.community-x/skills",
            trust: .localUnverified
        )

        let agentsEntity = makeEntity(
            entryID: "e-agents",
            sourceID: "src-agents",
            clientID: "agents",
            fileID: 410,
            path: "/Users/test/.agents/skills/alpha"
        )
        let unverifiedEntity = makeEntity(
            entryID: "e-unverified",
            sourceID: "src-unverified",
            clientID: "community-x",
            fileID: 411,
            path: "/Users/test/.community-x/skills/alpha",
            trust: .localUnverified,
            allowsCleanup: false
        )

        let snapshot = SkillDedupePlanner.plan(
            scan: SkillScanOutput(entities: [agentsEntity, unverifiedEntity], unlinkedMounts: [], sourceStatuses: [:]),
            sources: [agentsSource, unverifiedSource],
            platform: .macos,
            keepRule: .keepAgents
        )

        let group = try! XCTUnwrap(snapshot.skillGroups.first)
        XCTAssertEqual(group.kind, .duplicateCopies)
        XCTAssertEqual(group.keptEntityID, "e-agents")
        XCTAssertTrue(group.removableEntityIDs.isEmpty)
        XCTAssertEqual(group.reclaimableBytes, 0)
        XCTAssertEqual(snapshot.skillEntities.first(where: { $0.entryID == "e-unverified" })?.removable, false)
    }

    // MARK: - 5. Name Collision & Mixed Groups

    func testSameNameDifferentContentHashProducesNameCollisionWithZeroRemovable() {
        let claudeSource = makeSource(sourceID: "src-claude", clientID: "claude-code", path: "/Users/test/.claude/skills")
        let cursorSource = makeSource(sourceID: "src-cursor", clientID: "cursor", path: "/Users/test/.cursor/skills")

        let entity1 = makeEntity(
            entryID: "e-claude",
            sourceID: "src-claude",
            clientID: "claude-code",
            fileID: 500,
            name: "review",
            path: "/Users/test/.claude/skills/review",
            contentHash: "hash-a"
        )
        let entity2 = makeEntity(
            entryID: "e-cursor",
            sourceID: "src-cursor",
            clientID: "cursor",
            fileID: 501,
            name: "review",
            path: "/Users/test/.cursor/skills/review",
            contentHash: "hash-b"
        )

        let snapshot = SkillDedupePlanner.plan(
            scan: SkillScanOutput(entities: [entity1, entity2], unlinkedMounts: [], sourceStatuses: [:]),
            sources: [claudeSource, cursorSource],
            platform: .macos,
            keepRule: .keepAgents
        )

        XCTAssertEqual(snapshot.skillGroups.count, 1)
        let group = try! XCTUnwrap(snapshot.skillGroups.first)
        XCTAssertEqual(group.kind, .nameCollision)
        XCTAssertEqual(group.name, "review")
        XCTAssertNil(group.keptEntityID)
        XCTAssertTrue(group.removableEntityIDs.isEmpty)
        XCTAssertEqual(group.reclaimableBytes, 0)
        XCTAssertTrue(snapshot.skillEntities.allSatisfy { !$0.removable })
    }

    func testMixedSameNameSplitsIdenticalPairsIntoDuplicateCopiesAndDivergentIntoNameCollision() {
        let agentsSource = makeSource(sourceID: "src-agents", clientID: "agents", path: "/Users/test/.agents/skills")
        let claudeSource = makeSource(sourceID: "src-claude", clientID: "claude-code", path: "/Users/test/.claude/skills")
        let cursorSource = makeSource(sourceID: "src-cursor", clientID: "cursor", path: "/Users/test/.cursor/skills")

        let eAgents = makeEntity(
            entryID: "e-agents",
            sourceID: "src-agents",
            clientID: "agents",
            fileID: 510,
            name: "review",
            path: "/Users/test/.agents/skills/review",
            reclaimableBytes: 512,
            contentHash: "hash-a"
        )
        let eClaude = makeEntity(
            entryID: "e-claude",
            sourceID: "src-claude",
            clientID: "claude-code",
            fileID: 511,
            name: "review",
            path: "/Users/test/.claude/skills/review",
            reclaimableBytes: 512,
            contentHash: "hash-a"
        )
        let eCursor = makeEntity(
            entryID: "e-cursor",
            sourceID: "src-cursor",
            clientID: "cursor",
            fileID: 512,
            name: "review",
            path: "/Users/test/.cursor/skills/review",
            reclaimableBytes: 768,
            contentHash: "hash-b"
        )

        let snapshot = SkillDedupePlanner.plan(
            scan: SkillScanOutput(entities: [eAgents, eClaude, eCursor], unlinkedMounts: [], sourceStatuses: [:]),
            sources: [agentsSource, claudeSource, cursorSource],
            platform: .macos,
            keepRule: .keepAgents
        )

        XCTAssertEqual(snapshot.skillGroups.count, 2)
        let dupGroup = try! XCTUnwrap(snapshot.skillGroups.first(where: { $0.kind == .duplicateCopies }))
        XCTAssertEqual(dupGroup.keptEntityID, "e-agents")
        XCTAssertEqual(dupGroup.removableEntityIDs, ["e-claude"])
        XCTAssertEqual(dupGroup.reclaimableBytes, 512)

        let collisionGroup = try! XCTUnwrap(snapshot.skillGroups.first(where: { $0.kind == .nameCollision }))
        XCTAssertEqual(collisionGroup.entityIDs, ["e-cursor"])
        XCTAssertNil(collisionGroup.keptEntityID)
        XCTAssertTrue(collisionGroup.removableEntityIDs.isEmpty)

        let byID = Dictionary(uniqueKeysWithValues: snapshot.skillEntities.map { ($0.entryID, $0) })
        XCTAssertEqual(byID["e-agents"]?.removable, false)
        XCTAssertEqual(byID["e-claude"]?.removable, true)
        XCTAssertEqual(byID["e-cursor"]?.removable, false)
    }

    // MARK: - 6. Dangling & Unresolved Mounts Across Platforms and Trust Tiers

    func testDanglingAndUnresolvedMountsRemovableRules() {
        let builtInSource = makeSource(
            sourceID: "src-trae",
            clientID: "trae",
            path: "/Users/test/.trae/skills",
            trust: .builtIn
        )
        let unverifiedSource = makeSource(
            sourceID: "src-local",
            clientID: "community-local",
            path: "/Users/test/.community-local/skills",
            trust: .localUnverified
        )

        let danglingBuiltIn = UnlinkedSkillMount(
            entryID: "u-dangling-builtin",
            sourceID: "src-trae",
            clientID: "trae",
            name: "gone",
            path: "/Users/test/.trae/skills/gone",
            targetPath: "/Users/test/.agents/skills/gone",
            kind: .dangling,
            trust: .builtIn,
            allowsCleanup: true
        )
        let danglingUnverified = UnlinkedSkillMount(
            entryID: "u-dangling-local",
            sourceID: "src-local",
            clientID: "community-local",
            name: "gone-local",
            path: "/Users/test/.community-local/skills/gone-local",
            targetPath: "/Users/test/.agents/skills/gone-local",
            kind: .dangling,
            trust: .localUnverified,
            allowsCleanup: false
        )
        let unresolvedBuiltIn = UnlinkedSkillMount(
            entryID: "u-unresolved",
            sourceID: "src-trae",
            clientID: "trae",
            name: "chain",
            path: "/Users/test/.trae/skills/chain",
            targetPath: "/Users/test/.agents/skills/chain",
            kind: .unresolved,
            trust: .builtIn,
            allowsCleanup: true
        )

        let scan = SkillScanOutput(
            entities: [],
            unlinkedMounts: [danglingBuiltIn, danglingUnverified, unresolvedBuiltIn],
            sourceStatuses: ["src-trae": .ok, "src-local": .ok]
        )

        // macOS: builtIn dangling -> true; localUnverified dangling -> false; unresolved -> false
        let macSnap = SkillDedupePlanner.plan(
            scan: scan,
            sources: [builtInSource, unverifiedSource],
            platform: .macos,
            keepRule: .keepAgents
        )
        let macByID = Dictionary(uniqueKeysWithValues: macSnap.unlinkedMounts.map { ($0.entryID, $0) })
        XCTAssertEqual(macByID["u-dangling-builtin"]?.removable, true)
        XCTAssertEqual(macByID["u-dangling-local"]?.removable, false)
        XCTAssertEqual(macByID["u-unresolved"]?.removable, false)

        // Linux: same as macOS
        let linuxSnap = SkillDedupePlanner.plan(
            scan: scan,
            sources: [builtInSource, unverifiedSource],
            platform: .linux,
            keepRule: .keepAgents
        )
        let linuxByID = Dictionary(uniqueKeysWithValues: linuxSnap.unlinkedMounts.map { ($0.entryID, $0) })
        XCTAssertEqual(linuxByID["u-dangling-builtin"]?.removable, true)
        XCTAssertEqual(linuxByID["u-dangling-local"]?.removable, false)
        XCTAssertEqual(linuxByID["u-unresolved"]?.removable, false)

        // Windows: ALL dangling & unresolved mounts -> false
        let winSnap = SkillDedupePlanner.plan(
            scan: scan,
            sources: [builtInSource, unverifiedSource],
            platform: .windows,
            keepRule: .keepAgents
        )
        XCTAssertTrue(winSnap.unlinkedMounts.allSatisfy { !$0.removable })
    }

    // MARK: - 7. Dependent-Mount Tie-Break & Preserved Desired Kept

    func testDependentMountOverrideTieBreaksByKeepRuleAndPreservesDesiredKeptWhenNonZero() {
        let agentsSource = makeSource(sourceID: "src-agents", clientID: "agents", path: "/Users/test/.agents/skills")
        let claudeSource = makeSource(sourceID: "src-claude", clientID: "claude-code", path: "/Users/test/.claude/skills")
        let cursorSource = makeSource(sourceID: "src-cursor", clientID: "cursor", path: "/Users/test/.cursor/skills")

        let mountForClaude = makeMount(
            entryID: "m-c1",
            clientID: "trae",
            path: "/Users/test/.trae/skills/alpha",
            targetPath: "/Users/test/.claude/skills/alpha"
        )
        let mountForCursor = makeMount(
            entryID: "m-u1",
            clientID: "qoder",
            path: "/Users/test/.qoder/skills/alpha",
            targetPath: "/Users/test/.cursor/skills/alpha"
        )

        // Case A: agents has 0 dependents; claude (older) and cursor (newer) both have 1 dependent -> switches to cursor
        let agentsZero = makeEntity(
            entryID: "e-agents",
            sourceID: "src-agents",
            clientID: "agents",
            fileID: 700,
            path: "/Users/test/.agents/skills/alpha",
            modifiedAt: baseDate,
            mounts: []
        )
        let claudeOne = makeEntity(
            entryID: "e-claude",
            sourceID: "src-claude",
            clientID: "claude-code",
            fileID: 701,
            path: "/Users/test/.claude/skills/alpha",
            modifiedAt: baseDate,
            mounts: [mountForClaude]
        )
        let cursorOne = makeEntity(
            entryID: "e-cursor",
            sourceID: "src-cursor",
            clientID: "cursor",
            fileID: 702,
            path: "/Users/test/.cursor/skills/alpha",
            modifiedAt: baseDate.addingTimeInterval(60),
            mounts: [mountForCursor]
        )

        let tieSnap = SkillDedupePlanner.plan(
            scan: SkillScanOutput(entities: [agentsZero, claudeOne, cursorOne], unlinkedMounts: [], sourceStatuses: [:]),
            sources: [agentsSource, claudeSource, cursorSource],
            platform: .macos,
            keepRule: .keepAgents
        )
        let tieGroup = try! XCTUnwrap(tieSnap.skillGroups.first)
        XCTAssertEqual(tieGroup.keptEntityID, "e-cursor")
        XCTAssertTrue(tieGroup.switchedForDependents)
        XCTAssertEqual(tieGroup.removableEntityIDs, ["e-agents"])

        // Case B: agents already has 1 dependent while claude has 2 -> keeps agents (switchedForDependents = false), claude still not removable
        let agentsOne = makeEntity(
            entryID: "e-agents",
            sourceID: "src-agents",
            clientID: "agents",
            fileID: 700,
            path: "/Users/test/.agents/skills/alpha",
            modifiedAt: baseDate,
            mounts: [
                makeMount(
                    entryID: "m-a1",
                    clientID: "pi",
                    path: "/Users/test/.pi/agent/skills/alpha",
                    targetPath: "/Users/test/.agents/skills/alpha"
                )
            ]
        )
        let claudeTwo = makeEntity(
            entryID: "e-claude",
            sourceID: "src-claude",
            clientID: "claude-code",
            fileID: 701,
            path: "/Users/test/.claude/skills/alpha",
            modifiedAt: baseDate,
            mounts: [
                mountForClaude,
                makeMount(
                    entryID: "m-c2",
                    clientID: "codex",
                    path: "/Users/test/.codex/skills/alpha",
                    targetPath: "/Users/test/.claude/skills/alpha"
                )
            ]
        )

        let keepSnap = SkillDedupePlanner.plan(
            scan: SkillScanOutput(entities: [agentsOne, claudeTwo], unlinkedMounts: [], sourceStatuses: [:]),
            sources: [agentsSource, claudeSource],
            platform: .macos,
            keepRule: .keepAgents
        )
        let keepGroup = try! XCTUnwrap(keepSnap.skillGroups.first)
        XCTAssertEqual(keepGroup.keptEntityID, "e-agents")
        XCTAssertFalse(keepGroup.switchedForDependents)
        XCTAssertTrue(keepGroup.removableEntityIDs.isEmpty)
    }

    // MARK: - 8. Snapshot Metadata & Source Summaries

    func testSnapshotPreservesSourceSummariesAndRejectedSources() {
        let s1 = makeSource(sourceID: "src-1", clientID: "agents", path: "/Users/test/.agents/skills")
        let s2 = makeSource(sourceID: "src-2", clientID: "claude-code", path: "/Users/test/.claude/skills")
        let rejected = RejectedInventorySource(
            clientID: "bad-plugin",
            kind: .skillsRoot,
            rawPath: "{home}/.ssh",
            reason: "invalid naming",
            reasonMessage: LocalizedMessage(key: "inventory.rejected.naming")
        )

        let snapshot = SkillDedupePlanner.plan(
            scan: SkillScanOutput(entities: [], unlinkedMounts: [], sourceStatuses: ["src-1": .ok]),
            sources: [s1, s2],
            platform: .macos,
            keepRule: .keepAgents,
            rejectedSources: [rejected],
            revision: 7,
            generatedAt: baseDate
        )

        XCTAssertEqual(snapshot.revision, 7)
        XCTAssertEqual(snapshot.generatedAt, baseDate)
        XCTAssertEqual(snapshot.sources.count, 2)
        XCTAssertEqual(snapshot.sources[0].status, .ok)
        XCTAssertEqual(snapshot.sources[1].status, .empty)
        XCTAssertEqual(snapshot.rejectedSources, [rejected])
    }

    func testPlanPreservesDepsMissingAndDepsUnknown() throws {
        let source = makeSource(sourceID: "src-1", clientID: "agents", path: "/Users/test/.agents/skills")
        let entity = makeEntity(
            entryID: "e-deps",
            sourceID: "src-1",
            clientID: "agents",
            fileID: 901,
            name: "lark-approval",
            path: "/Users/test/.agents/skills/lark-approval",
            depsMissing: ["missing-cli"],
            depsUnknown: ["timed-out-cli"]
        )

        let snapshot = SkillDedupePlanner.plan(
            scan: SkillScanOutput(entities: [entity], unlinkedMounts: [], sourceStatuses: ["src-1": .ok]),
            sources: [source],
            platform: .macos,
            keepRule: .keepAgents
        )

        let planned = try XCTUnwrap(snapshot.skillEntities.first)
        XCTAssertEqual(planned.depsMissing, ["missing-cli"])
        XCTAssertEqual(planned.depsUnknown, ["timed-out-cli"])
    }

    // MARK: - 9. Same-Inode Defense-in-Depth

    func testDuplicateInodeEntitiesAreNeverMarkedRemovable() throws {
        let claudeSource = makeSource(sourceID: "src-claude", clientID: "claude-code", path: "/Users/test/.claude/skills")
        let cursorSource = makeSource(sourceID: "src-cursor", clientID: "cursor", path: "/Users/test/.cursor/skills")

        let e1 = makeEntity(
            entryID: "e-claude",
            sourceID: "src-claude",
            clientID: "claude-code",
            fileID: 999,
            name: "solo",
            path: "/Users/test/.claude/skills/solo"
        )
        let e2 = makeEntity(
            entryID: "e-cursor",
            sourceID: "src-cursor",
            clientID: "cursor",
            fileID: 999, // same physical inode as e1
            name: "solo",
            path: "/Users/test/.cursor/skills/solo"
        )

        let snapshot = SkillDedupePlanner.plan(
            scan: SkillScanOutput(entities: [e1, e2], unlinkedMounts: [], sourceStatuses: ["src-claude": .ok, "src-cursor": .ok]),
            sources: [claudeSource, cursorSource],
            platform: .macos,
            keepRule: .keepAgents
        )

        let group = try XCTUnwrap(snapshot.skillGroups.first)
        XCTAssertTrue(group.removableEntityIDs.isEmpty, "Entities sharing the kept entity's inode must never be marked removable")
        XCTAssertEqual(group.reclaimableBytes, 0)
        XCTAssertTrue(snapshot.skillEntities.allSatisfy { !$0.removable })
    }
}
