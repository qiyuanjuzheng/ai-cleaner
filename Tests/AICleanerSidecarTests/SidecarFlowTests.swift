@testable import AICleanerCore
import Foundation
import XCTest
@testable import AICleanerSidecarKit

final class SidecarFlowTests: XCTestCase {
    func testScansSelectsPreviewsAndMovesAnIsolatedFileToTrash() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let client = fixture.client

        let handshake = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        XCTAssertEqual(handshake["protocolVersion"], .string("1.0"))
        // `coreVersion` 必须是 sidecar 的构建版本，绝不能冒用协议版本号。
        XCTAssertNotEqual(handshake["coreVersion"], .string("1.0"), "coreVersion 不应再回传协议版本")
        XCTAssertFalse((handshake["coreVersion"]?.string ?? "").isEmpty)
        let scan = try await client.call("scan.start")
        let scanID = try XCTUnwrap(scan["scanId"])
        let completed = try await client.completedScan(scanID)
        XCTAssertEqual(completed["status"], .string("completed"))
        XCTAssertTrue(client.messages.withLock { $0.contains { $0["method"] == .string("scan.progress") } })

        let query = try await client.call("items.query", ["scanId": scanID, "offset": .integer(0), "limit": .integer(1)])
        let item = try XCTUnwrap(query["items"]?.array?.first)
        let id = try XCTUnwrap(item["id"])
        XCTAssertEqual(item["fileName"], .string("sample.bin"))
        XCTAssertEqual(item["sizeBytes"], .integer(7))
        XCTAssertEqual(item["isCustom"], .bool(false))
        XCTAssertEqual(item["category"], .string("cache"))
        try await client.expectError(-32602, from: "selection.apply", [
            "scanId": scanID, "op": .string("toggle"), "itemIds": .array([.string(fixture.file.path)])
        ])

        let selection = try await client.call("selection.apply", [
            "scanId": scanID, "op": .string("toggle"), "itemIds": .array([id])
        ])
        XCTAssertEqual(selection["selectedCount"], .integer(1))
        let preview = try await client.call("trash.preview", ["scanId": scanID])
        let token = try XCTUnwrap(preview["confirmationToken"])
        XCTAssertTrue(FileManager.default.fileExists(atPath: fixture.file.path))
        let params: [String: RPCValue] = ["scanId": scanID, "confirmationToken": token,
                                           "acknowledgedNotRecommendedRisk": .bool(false)]
        let result = try await client.call("trash.execute", params)
        XCTAssertEqual(result["result"]?["trashedCount"], .integer(1))
        XCTAssertFalse(FileManager.default.fileExists(atPath: fixture.file.path))
        let trashContents = try FileManager.default.contentsOfDirectory(atPath: fixture.trash.path)
        XCTAssertEqual(trashContents.count, 1)
        let trashedFile = fixture.trash.appendingPathComponent(try XCTUnwrap(trashContents.first))
        XCTAssertEqual(try Data(contentsOf: trashedFile), Data("payload".utf8))
        let history = try await client.call("history.list")
        XCTAssertEqual(history["records"]?.array?.first?["freedBytes"], .integer(7))
        try await client.expectError(-32006, from: "trash.execute", params)
    }

    func testRejectsUnknownQueryAndSelectionParameters() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let client = fixture.client
        try await client.expectError(-32602, from: "core.handshake", [
            "protocolVersion": .string("1.0"), "clientVerison": .string("2.0.0")
        ])
        _ = try await client.call("core.handshake", [
            "protocolVersion": .string("1.0"), "clientVersion": .string("2.0.0"), "locale": .string("en")
        ])
        let scan = try await client.call("scan.start")
        let scanID = try XCTUnwrap(scan["scanId"])
        _ = try await client.completedScan(scanID)

        try await client.expectError(-32602, from: "items.query", ["scanId": scanID, "limti": .count(1)])
        try await client.expectError(-32602, from: "items.query", [
            "scanId": scanID, "scope": .object(["kind": .string("all"), "extra": .bool(true)])
        ])
        try await client.expectError(-32602, from: "items.query", [
            "scanId": scanID, "filter": .object(["serach": .string("sample")])
        ])
        try await client.expectError(-32602, from: "selection.apply", [
            "scanId": scanID, "op": .string("clearAll"), "extra": .bool(true)
        ])
        try await client.expectError(-32602, from: "selection.apply", [
            "scanId": scanID, "op": .string("clearAll"), "filter": .object(["serach": .string("sample")])
        ])
    }

    func testInterleavedQueriesKeepLiveSelectionAndReportRevision() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try Data("other".utf8).write(to: fixture.file.deletingLastPathComponent().appendingPathComponent("other.bin"))
        let client = fixture.client
        try await client.handshake()
        let scan = try await client.call("scan.start")
        let scanID = try XCTUnwrap(scan["scanId"])
        _ = try await client.completedScan(scanID)

        let filter = RPCValue.object(["search": .string("sample")])
        let filteredParams: [String: RPCValue] = ["scanId": scanID, "filter": filter, "limit": .count(1)]
        let filtered = try await client.call("items.query", filteredParams)
        let item = try XCTUnwrap(filtered["items"]?.array?.first)
        let id = try XCTUnwrap(item["id"])
        XCTAssertEqual(filtered["total"], .count(1))
        XCTAssertEqual(item["selected"], .bool(false))

        let all = try await client.call("items.query", ["scanId": scanID, "limit": .count(1)])
        XCTAssertEqual(all["total"], .count(2))
        let selection = try await client.call("selection.apply", [
            "scanId": scanID, "filter": filter, "op": .string("selectAllVisible")
        ])
        XCTAssertEqual(selection["selectedCount"], .count(1))
        let selectedPage = try await client.call("items.query", filteredParams)
        XCTAssertEqual(selectedPage["items"]?.array?.first?["selected"], .bool(true))
        XCTAssertEqual(selectedPage["reportRevision"], filtered["reportRevision"])

        _ = try await client.call("excluded.add", ["scanId": scanID, "itemId": id])
        let refreshed = try await client.call("items.query", filteredParams)
        XCTAssertEqual(refreshed["total"], .count(0))
        XCTAssertNotEqual(refreshed["reportRevision"], filtered["reportRevision"])
    }

    func testUnverifiableScanSnapshotRequiresRescan() async throws {
        let firstIdentity = CoreLock(initialState: true)
        let fixture = try Fixture(identityOverride: { url in
            guard url.lastPathComponent == "transient.bin", firstIdentity.withLock({ first in
                defer { first = false }
                return first
            }) else { return nil }
            let real = try HostPlatformAdapter.shared.identity(at: url)
            return FileIdentity(
                kind: real.kind, owner: real.owner, volumeID: real.volumeID, fileID: 0, size: real.size,
                modifiedTimestamp: real.modifiedTimestamp, changedTimestamp: real.changedTimestamp,
                createdTimestamp: real.createdTimestamp, isHiddenOrSystem: real.isHiddenOrSystem, linkCount: real.linkCount
            )
        })
        defer { fixture.remove() }
        let directory = fixture.file.deletingLastPathComponent().appendingPathComponent("partial-cache", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appendingPathComponent("transient.bin")
        try Data("cached bytes".utf8).write(to: file)
        let client = fixture.client
        try await client.handshake()
        let scan = try await client.call("scan.start")
        let scanID = try XCTUnwrap(scan["scanId"])
        _ = try await client.completedScan(scanID)
        let query = try await client.call("items.query", [
            "scanId": scanID, "filter": .object(["search": .string("partial-cache")])
        ])
        let id = try XCTUnwrap(query["items"]?.array?.first?["id"])
        _ = try await client.call("selection.apply", ["scanId": scanID, "op": .string("toggle"), "itemIds": .array([id])])
        let preview = try await client.call("trash.preview", ["scanId": scanID])
        let result = try await client.call("trash.execute", [
            "scanId": scanID, "confirmationToken": try XCTUnwrap(preview["confirmationToken"]),
            "acknowledgedNotRecommendedRisk": .bool(false)
        ])
        let failure = try XCTUnwrap(result["result"]?["failedItems"]?.array?.first)
        XCTAssertEqual(failure["reasonMessage"]?["key"], .string("core.cleanup.snapshotUnverifiable"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))
    }

    func testDispatchesOnlyExplicitProMethodsAfterHandshake() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let commercial = TestClient(platform: fixture.platform, extensionMethods: [
            "pro.vault.echo": { params, _ in params["text"] ?? .null },
            "core.ping": { _, _ in .string("override") },
            "fs.remove": { _, _ in .string("unrelated") },
        ])
        try await commercial.expectError(-32000, from: "pro.vault.echo")
        try await commercial.handshake()
        let echoed = try await commercial.call("pro.vault.echo", ["text": .string("hello")])
        XCTAssertEqual(echoed, .string("hello"))
        let ping = try await commercial.call("core.ping")
        XCTAssertEqual(ping, .object([:]))
        try await commercial.expectError(-32601, from: "fs.remove")
        try await commercial.expectError(-32601, from: "pro.vault.other")

        try await fixture.client.handshake()
        try await fixture.client.expectError(-32601, from: "pro.vault.echo")
    }

    func testInvalidatesPreviewOnSelectionChangeAndRejectsChangedFile() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let client = fixture.client
        _ = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        let scan = try await client.call("scan.start")
        let scanID = try XCTUnwrap(scan["scanId"])
        _ = try await client.completedScan(scanID)
        let select: [String: RPCValue] = ["scanId": scanID, "op": .string("selectAllVisible")]
        _ = try await client.call("selection.apply", select)
        let preview = try await client.call("trash.preview", ["scanId": scanID])
        let stale = try XCTUnwrap(preview["confirmationToken"])
        _ = try await client.call("selection.apply", ["scanId": scanID, "op": .string("clearAll")])
        _ = try await client.call("selection.apply", select)
        try await client.expectError(-32006, from: "trash.execute", ["scanId": scanID, "confirmationToken": stale])

        let fresh = try await client.call("trash.preview", ["scanId": scanID])
        try Data("updated after scan".utf8).write(to: fixture.file)
        let result = try await client.call("trash.execute", [
            "scanId": scanID, "confirmationToken": try XCTUnwrap(fresh["confirmationToken"])
        ])
        XCTAssertEqual(result["result"]?["trashedCount"], .integer(0))
        XCTAssertEqual(result["result"]?["failedItems"]?.array?.count, 1)
        XCTAssertEqual(try Data(contentsOf: fixture.file), Data("updated after scan".utf8))
    }

    func testPreservesCompletedScanAndSelectionPastIdleTimeout() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let client = fixture.client
        let scanID = try await client.scan()
        _ = try await client.call("selection.apply", ["scanId": scanID, "op": .string("selectAllVisible")])

        let idle = await client.server.isIdle(now: ContinuousClock.now + .seconds(601))
        XCTAssertFalse(idle, "Exiting here would discard the completed scan and selection")
        let item = try await client.firstItem(scanID)
        XCTAssertEqual(item["selected"], .bool(true))
    }

    func testPreservesInventorySnapshotPastIdleTimeout() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let client = fixture.client
        _ = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        _ = try await client.call("inventory.list")

        let idle = await client.server.isIdle(now: ContinuousClock.now + .seconds(601))
        XCTAssertFalse(idle, "Exiting here would discard the inventory snapshot and inventoryPathsByID")
    }

    func testCancelsAStartedScanAndCannotStartAnotherUntilItFinishes() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let client = TestClient(platform: fixture.platform, scanner: WaitingScanner(platform: fixture.platform))
        _ = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        let scan = try await client.call("scan.start")
        let scanID = try XCTUnwrap(scan["scanId"])
        try await client.expectError(-32001, from: "scan.start")
        let idleWhileScanning = await client.server.isIdle(now: ContinuousClock.now + .seconds(601))
        XCTAssertFalse(idleWhileScanning)
        _ = try await client.call("scan.cancel", ["scanId": scanID])
        let completed = try await client.completedScan(scanID)
        XCTAssertEqual(completed["status"], .string("cancelled"))
        try await client.expectError(-32002, from: "items.query", ["scanId": scanID])
        let idleAfterScan = await client.server.isIdle(now: ContinuousClock.now + .seconds(601))
        XCTAssertTrue(idleAfterScan)
    }

    func testDataDirectoryLockRejectsConcurrentWritersAndReleasesWhenClosed() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let directory = fixture.platform.userDataDirectory()
        do {
            let lock = try DataDirectoryLock(directory: directory)
            XCTAssertThrowsError(try DataDirectoryLock(directory: directory))
            withExtendedLifetime(lock) {}
        }
        XCTAssertNoThrow(try DataDirectoryLock(directory: directory))
    }

    func testExclusionUpdatesReportAndInvalidatesPendingTrash() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let client = fixture.client
        let scanID = try await client.scan()
        let item = try await client.firstItem(scanID)
        let id = try XCTUnwrap(item["id"])
        _ = try await client.call("selection.apply", ["scanId": scanID, "op": .string("selectAllVisible")])
        let preview = try await client.call("trash.preview", ["scanId": scanID])
        let excluded = try await client.call("excluded.add", ["scanId": scanID, "itemId": id])
        let recordID = try XCTUnwrap(excluded["record"]?["id"])
        let listing = try await client.call("excluded.list")
        XCTAssertEqual(listing["records"]?.array?.count, 1)
        XCTAssertEqual(listing["statuses"]?[try XCTUnwrap(recordID.string)], .bool(true))
        let emptyQuery = try await client.call("items.query", ["scanId": scanID])
        XCTAssertEqual(emptyQuery["total"], .integer(0))
        try await client.expectError(-32006, from: "trash.execute", [
            "scanId": scanID, "confirmationToken": try XCTUnwrap(preview["confirmationToken"])
        ])
        _ = try await client.call("excluded.restore", ["id": recordID])
        let restored = try await client.firstItem(scanID)
        XCTAssertEqual(restored["id"], id)
        XCTAssertEqual(restored["selected"], .bool(false))
        XCTAssertEqual(try Data(contentsOf: fixture.file), Data("payload".utf8))
    }

    func testExcludingChildAlsoDisablesWholeDirectoryCleanup() async throws {
        let fixture = try Fixture(includeParentDirectory: true)
        defer { fixture.remove() }
        let client = fixture.client
        let scanID = try await client.scan()
        let query = try await client.call("items.query", ["scanId": scanID])
        let items = try XCTUnwrap(query["items"]?.array)
        XCTAssertEqual(items.count, 2)
        let childID = try XCTUnwrap(items.first { $0["fileName"]?.string == fixture.file.lastPathComponent }?["id"])
        let parentID = try XCTUnwrap(items.first { $0["isDirectory"]?.bool == true }?["id"])
        _ = try await client.call("selection.apply", [
            "scanId": scanID, "op": .string("toggle"), "itemIds": .array([parentID])
        ])
        let preview = try await client.call("trash.preview", ["scanId": scanID])

        let store = ExcludedItemStore(platform: fixture.platform)
        _ = try store.add(ExcludedItemRecord(
            path: fixture.file.path, displayName: "Sample", clientID: "test-fixture",
            clientName: "Test Fixture", category: .cache, isDirectory: false
        ))
        try await client.expectError(-32006, from: "trash.execute", [
            "scanId": scanID, "confirmationToken": try XCTUnwrap(preview["confirmationToken"])
        ])
        let filtered = try await client.call("items.query", ["scanId": scanID])
        XCTAssertEqual(filtered["total"], .integer(0))
        let record = try XCTUnwrap(store.loadChecked().first)
        _ = try await client.call("excluded.restore", ["id": .string(record.id.uuidString)])
        let restored = try await client.call("items.query", ["scanId": scanID])
        XCTAssertEqual(Set(restored["items"]?.array?.compactMap { $0["id"]?.string } ?? []),
                       Set([childID.string, parentID.string].compactMap { $0 }))
        XCTAssertTrue(FileManager.default.fileExists(atPath: fixture.file.path))
    }

    func testProjectProtectionPersistsAndInvalidatesPendingTrash() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let workspace = fixture.root.appendingPathComponent("workspace", isDirectory: true)
        try FileManager.default.createDirectory(at: workspace, withIntermediateDirectories: true)
        let sessionID = "76cfd10c-14aa-4769-a102-075663169ac4"
        let sessionURL = fixture.root.appendingPathComponent(".claude/projects/fixture/\(sessionID).jsonl")
        try FileManager.default.createDirectory(at: sessionURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let json = try JSONSerialization.data(withJSONObject: [
            "type": "user", "cwd": workspace.path, "sessionId": sessionID,
            "message": ["role": "user", "content": "Project protection fixture"]
        ])
        try (json + Data([10])).write(to: sessionURL)
        let scanner = ScanEngine(builtInProfiles: [BuiltInClientRules.profile(forID: "claude-code")], systemTempRoot: nil, platform: fixture.platform)
        let client = TestClient(platform: fixture.platform, scanner: scanner)
        let scanID = try await client.scan()
        let projects = try await client.call("projects.list", ["scanId": scanID, "clientId": .string("claude-code")])
        let project = try XCTUnwrap(projects["projects"]?.array?.first)
        let projectID = try XCTUnwrap(project["projectId"])
        let scope: RPCValue = .object(["kind": .string("clientProjects"), "clientId": .string("claude-code"), "projectId": projectID])
        let select: [String: RPCValue] = ["scanId": scanID, "scope": scope, "op": .string("selectAllVisible")]
        let selection = try await client.call("selection.apply", select)
        XCTAssertEqual(selection["selectedCount"], .integer(1))
        let preview = try await client.call("trash.preview", ["scanId": scanID])
        _ = try await client.call("projects.setProtection", ["projectId": projectID, "enabled": .bool(true)])
        try await client.expectError(-32006, from: "trash.execute", [
            "scanId": scanID, "confirmationToken": try XCTUnwrap(preview["confirmationToken"])
        ])
        let sessions = try await client.call("projects.sessions", ["scanId": scanID, "projectId": projectID])
        let row = try XCTUnwrap(sessions["items"]?.array?.first)
        XCTAssertNotNil(row["hardProtectionReason"]?.string)
        XCTAssertEqual(row["selected"], .bool(false))
        XCTAssertEqual(try ProjectProtectionStore(platform: fixture.platform).load().count, 1)
        XCTAssertEqual(try Data(contentsOf: sessionURL), json + Data([10]))
        _ = try await client.call("projects.setProtection", ["projectId": projectID, "enabled": .bool(false)])
        let unlocked = try await client.call("projects.sessions", ["scanId": scanID, "projectId": projectID])
        XCTAssertNil(unlocked["items"]?.array?.first?["hardProtectionReason"])
    }

    func testProjectSpaceMergesClientsSharesWorktreeSelectionAndPreservesLegacyProtection() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let fm = FileManager.default

        // 1. Main repo + subdirectory + external linked worktree + independent workspace + unidentified session
        let repo = fixture.root.appendingPathComponent("code/app", isDirectory: true)
        let sub = repo.appendingPathComponent("apps/desktop", isDirectory: true)
        let other = fixture.root.appendingPathComponent("plain/notes", isDirectory: true)
        let wt = fixture.root.appendingPathComponent(".cursor/worktrees/task-wt", isDirectory: true)
        try fm.createDirectory(at: sub, withIntermediateDirectories: true)
        try fm.createDirectory(at: other, withIntermediateDirectories: true)
        try fm.createDirectory(at: repo.appendingPathComponent(".git/objects"), withIntermediateDirectories: true)
        try fm.createDirectory(at: repo.appendingPathComponent(".git/refs"), withIntermediateDirectories: true)
        try Data("ref: refs/heads/main\n".utf8).write(to: repo.appendingPathComponent(".git/HEAD"))
        try Data("[core]\n\tbare = false\n".utf8).write(to: repo.appendingPathComponent(".git/config"))

        try fm.createDirectory(at: wt, withIntermediateDirectories: true)
        try Data("gitdir: \(PlatformPath.normalize(repo))/.git/worktrees/task-wt\n".utf8)
            .write(to: wt.appendingPathComponent(".git"))
        try fm.createDirectory(at: repo.appendingPathComponent(".git/worktrees/task-wt"), withIntermediateDirectories: true)
        try Data("../..\n".utf8).write(to: repo.appendingPathComponent(".git/worktrees/task-wt/commondir"))
        try Data("\(PlatformPath.normalize(wt))/.git\n".utf8)
            .write(to: repo.appendingPathComponent(".git/worktrees/task-wt/gitdir"))
        try Data("worktree-payload".utf8).write(to: wt.appendingPathComponent("artifact.txt"))

        let codexURL = fixture.root.appendingPathComponent(".codex/sessions/2026/01/rollout-11111111-1111-4111-8111-111111111111.jsonl")
        try fm.createDirectory(at: codexURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("{\"type\":\"session_meta\",\"payload\":{\"id\":\"11111111-1111-4111-8111-111111111111\",\"cwd\":\"\(repo.path)\"}}\n".utf8)
            .write(to: codexURL)

        let claudeSubURL = fixture.root.appendingPathComponent(".claude/projects/-code-app/22222222-2222-4222-8222-222222222222.jsonl")
        try fm.createDirectory(at: claudeSubURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("{\"type\":\"user\",\"sessionId\":\"22222222-2222-4222-8222-222222222222\",\"cwd\":\"\(sub.path)\",\"message\":{\"role\":\"user\",\"content\":\"sub\"}}\n".utf8)
            .write(to: claudeSubURL)

        let otherURL = fixture.root.appendingPathComponent(".claude/projects/-plain-notes/33333333-3333-4333-8333-333333333333.jsonl")
        try fm.createDirectory(at: otherURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("{\"type\":\"user\",\"sessionId\":\"33333333-3333-4333-8333-333333333333\",\"cwd\":\"\(other.path)\",\"message\":{\"role\":\"user\",\"content\":\"notes\"}}\n".utf8)
            .write(to: otherURL)

        let unknownURL = fixture.root.appendingPathComponent(".claude/projects/unknown/44444444-4444-4444-8444-444444444444.jsonl")
        try fm.createDirectory(at: unknownURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("{\"type\":\"user\",\"sessionId\":\"44444444-4444-4444-8444-444444444444\",\"message\":{\"role\":\"user\",\"content\":\"orphan\"}}\n".utf8)
            .write(to: unknownURL)

        // Pre-existing legacy workspace protection on apps/desktop only
        let store = ProjectProtectionStore(platform: fixture.platform)
        let legacySubPath = PlatformPath.normalize(fixture.platform.resolveSymlinks(at: sub))
        try store.save([legacySubPath])

        let profiles = ["codex", "claude-code", "cursor"].map(BuiltInClientRules.profile(forID:))
        let scanner = ScanEngine(builtInProfiles: profiles, systemTempRoot: nil, platform: fixture.platform)
        let client = TestClient(platform: fixture.platform, scanner: scanner)
        let scanID = try await client.scan()

        // 2. projectSpace.list merges Codex root + Claude subdir + Cursor external worktree; reports partial protection
        let listRes = try await client.call("projectSpace.list", ["scanId": scanID])
        let projects = try XCTUnwrap(listRes["projects"]?.array)
        let appSpace = try XCTUnwrap(projects.first { $0["workspacePath"]?.string?.hasSuffix("/code/app") == true })
        let notesSpace = try XCTUnwrap(projects.first { $0["workspacePath"]?.string?.hasSuffix("/plain/notes") == true })
        let unknownSpace = try XCTUnwrap(projects.first { $0["projectId"] == .string("unidentified") })
        XCTAssertNil(unknownSpace["workspacePath"])
        XCTAssertEqual(appSpace["protection"], .string("partial"))
        XCTAssertEqual(appSpace["isProjectProtected"], .bool(false))
        XCTAssertEqual(notesSpace["protection"], .string("none"))
        let appID = try XCTUnwrap(appSpace["projectId"])
        let notesID = try XCTUnwrap(notesSpace["projectId"])

        // 3. items.query for projectSpace returns all 3 clients with projectSpaceKind and allows unidentified
        let appItemsRes = try await client.call("items.query", [
            "scanId": scanID,
            "scope": .object(["kind": .string("projectSpace"), "projectId": appID]),
        ])
        let appItems = try XCTUnwrap(appItemsRes["items"]?.array)
        XCTAssertEqual(Set(appItems.compactMap { $0["clientId"]?.string }), ["codex", "claude-code", "cursor"])
        let worktreeItem = try XCTUnwrap(appItems.first { $0["projectSpaceKind"] == .string("worktree") })
        let worktreeID = try XCTUnwrap(worktreeItem["id"])
        XCTAssertEqual(worktreeItem["clientId"], .string("cursor"))

        let unknownItemsRes = try await client.call("items.query", [
            "scanId": scanID,
            "scope": .object(["kind": .string("projectSpace"), "projectId": .string("unidentified")]),
        ])
        XCTAssertEqual(unknownItemsRes["items"]?.array?.count, 1)

        // 4. Reject unknown params, invalid IDs, stale scanId, bulk selection, cross-project item toggle, unidentified protection
        try await client.expectError(-32602, from: "projectSpace.list", ["scanId": scanID, "extra": .bool(true)])
        try await client.expectError(-32002, from: "projectSpace.list", ["scanId": .string("stale-scan")])
        try await client.expectError(-32602, from: "projectSpace.setProtection", [
            "scanId": scanID, "projectId": .string("unidentified"), "enabled": .bool(true)
        ])
        try await client.expectError(-32602, from: "selection.apply", [
            "scanId": scanID,
            "scope": .object(["kind": .string("projectSpace"), "projectId": appID]),
            "op": .string("selectAllVisible")
        ])
        let notesItemsRes = try await client.call("items.query", [
            "scanId": scanID,
            "scope": .object(["kind": .string("projectSpace"), "projectId": notesID]),
        ])
        let notesItemID = try XCTUnwrap(notesItemsRes["items"]?.array?.first?["id"])
        try await client.expectError(-32602, from: "selection.apply", [
            "scanId": scanID,
            "scope": .object(["kind": .string("projectSpace"), "projectId": appID]),
            "op": .string("toggle"),
            "itemIds": .array([notesItemID])
        ])

        // 5. Toggle Worktree in projectSpace scope -> shared with worktrees scope & trash.preview lists it once
        let toggleSel = try await client.call("selection.apply", [
            "scanId": scanID,
            "scope": .object(["kind": .string("projectSpace"), "projectId": appID]),
            "op": .string("toggle"),
            "itemIds": .array([worktreeID])
        ])
        XCTAssertEqual(toggleSel["selectedCount"], .integer(1))

        let worktreesQuery = try await client.call("items.query", [
            "scanId": scanID,
            "scope": .object(["kind": .string("worktrees")]),
        ])
        let matchedWT = try XCTUnwrap(worktreesQuery["items"]?.array?.first { $0["id"] == worktreeID })
        XCTAssertEqual(matchedWT["selected"], .bool(true))

        let preview = try await client.call("trash.preview", ["scanId": scanID])
        XCTAssertEqual(preview["items"]?.array?.count, 1)
        let previewToken = try XCTUnwrap(preview["confirmationToken"])

        // 6. Enable project-space protection -> locks all items, clears selection, invalidates preview, keeps legacy file intact
        let protectRes = try await client.call("projectSpace.setProtection", [
            "scanId": scanID, "projectId": appID, "enabled": .bool(true)
        ])
        XCTAssertEqual(protectRes["selection"]?["selectedCount"], .integer(0))
        try await client.expectError(-32006, from: "trash.execute", [
            "scanId": scanID, "confirmationToken": previewToken
        ])
        XCTAssertEqual(try store.load(), [legacySubPath])
        XCTAssertEqual(try store.loadProjectSpaces().count, 1)

        let fullListRes = try await client.call("projectSpace.list", ["scanId": scanID])
        let fullApp = try XCTUnwrap(fullListRes["projects"]?.array?.first { $0["projectId"] == appID })
        XCTAssertEqual(fullApp["protection"], .string("full"))
        XCTAssertEqual(fullApp["isProjectProtected"], .bool(true))

        // 7. Disable project-space protection -> legacy workspace protection still active (returns to partial)
        _ = try await client.call("projectSpace.setProtection", [
            "scanId": scanID, "projectId": appID, "enabled": .bool(false)
        ])
        let restoredListRes = try await client.call("projectSpace.list", ["scanId": scanID])
        let restoredApp = try XCTUnwrap(restoredListRes["projects"]?.array?.first { $0["projectId"] == appID })
        XCTAssertEqual(restoredApp["protection"], .string("partial"))
        XCTAssertEqual(restoredApp["isProjectProtected"], .bool(false))
        XCTAssertEqual(try store.load(), [legacySubPath])
        XCTAssertTrue(try store.loadProjectSpaces().isEmpty)
    }

    func testItemsQueryGroupByProjectAndToggleProjectGroupSelection() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let workspaceA = fixture.root.appendingPathComponent("proj-alpha", isDirectory: true)
        let workspaceB = fixture.root.appendingPathComponent("proj-beta", isDirectory: true)
        try FileManager.default.createDirectory(at: workspaceA, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: workspaceB, withIntermediateDirectories: true)

        func writeClaudeSession(id: String, cwd: String?, payloadSize: Int, ageDays: Double) throws {
            let url = fixture.root.appendingPathComponent(".claude/projects/fixture/\(id).jsonl")
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            var record: [String: Any] = [
                "type": "user",
                "sessionId": id,
                "message": ["role": "user", "content": String(repeating: "a", count: payloadSize)]
            ]
            if let cwd { record["cwd"] = cwd }
            let data = try JSONSerialization.data(withJSONObject: record) + Data([10])
            try data.write(to: url)
            let mtime = Date().addingTimeInterval(-ageDays * 86_400)
            try FileManager.default.setAttributes([.modificationDate: mtime], ofItemAtPath: url.path)
        }

        // Alpha: 2 bulk-selectable Claude sessions, including a recent session.
        try writeClaudeSession(id: "11111111-1111-4111-8111-111111111111", cwd: workspaceA.path, payloadSize: 500, ageDays: 10)
        try writeClaudeSession(id: "22222222-2222-4222-8222-222222222222", cwd: workspaceA.path, payloadSize: 200, ageDays: 0)
        // Beta: 1 old bulk-selectable (900B) -> largest identified, so appears first
        try writeClaudeSession(id: "33333333-3333-4333-8333-333333333333", cwd: workspaceB.path, payloadSize: 900, ageDays: 10)
        // Unidentified: largest overall (1500B) -> must still appear last
        try writeClaudeSession(id: "44444444-4444-4444-8444-444444444444", cwd: nil, payloadSize: 1500, ageDays: 10)

        let scanner = ScanEngine(builtInProfiles: [BuiltInClientRules.profile(forID: "claude-code")], systemTempRoot: nil, platform: fixture.platform)
        let client = TestClient(platform: fixture.platform, scanner: scanner)
        let scanID = try await client.scan()

        let filter: RPCValue = .object(["category": .string("sessions")])
        let query = try await client.call("items.query", [
            "scanId": scanID,
            "filter": filter,
            "sort": .string("sizeDesc"),
            "groupBy": .string("project"),
        ])
        let projectGroups = try XCTUnwrap(query["projectGroups"]?.array)
        XCTAssertEqual(projectGroups.compactMap { $0["name"]?.string }, ["proj-beta", "proj-alpha", "未识别项目"])
        XCTAssertEqual(projectGroups.compactMap { $0["itemCount"]?.int }, [1, 2, 1])

        let alphaGroup = projectGroups[1]
        let alphaProjectID = try XCTUnwrap(alphaGroup["projectId"]?.string)
        XCTAssertEqual(alphaGroup["bulkSelectableCount"]?.int, 2)
        XCTAssertEqual(alphaGroup["individualOnlyCount"]?.int, 0)
        XCTAssertEqual(alphaGroup["allBulkSelected"]?.bool, false)
        XCTAssertEqual(alphaGroup["selectedCount"]?.int, 0)

        // Pagination follows project group order: beta (1), alpha (2), unidentified (1)
        let pageItems = try XCTUnwrap(query["items"]?.array)
        XCTAssertEqual(pageItems.count, 4)
        XCTAssertTrue(pageItems[0]["fileName"]?.string?.contains("33333333") == true)
        XCTAssertTrue(pageItems[1]["fileName"]?.string?.contains("11111111") == true)
        XCTAssertTrue(pageItems[2]["fileName"]?.string?.contains("22222222") == true)
        XCTAssertTrue(pageItems[3]["fileName"]?.string?.contains("44444444") == true)

        // Pagination across project boundary (offset 1, limit 2 -> both alpha items)
        let midPage = try await client.call("items.query", [
            "scanId": scanID,
            "filter": filter,
            "sort": .string("sizeDesc"),
            "groupBy": .string("project"),
            "offset": .integer(1),
            "limit": .integer(2),
        ])
        let midItems = try XCTUnwrap(midPage["items"]?.array)
        XCTAssertEqual(midItems.count, 2)
        XCTAssertTrue(midItems[0]["fileName"]?.string?.contains("11111111") == true)
        XCTAssertTrue(midItems[1]["fileName"]?.string?.contains("22222222") == true)

        // Toggle project group selects all bulk-selectable items in alpha without touching beta/unidentified
        let afterSelect = try await client.call("selection.apply", [
            "scanId": scanID,
            "op": .string("toggleProjectGroup"),
            "filter": filter,
            "projectId": .string(alphaProjectID),
        ])
        XCTAssertEqual(afterSelect["selectedCount"]?.int, 2)

        let afterQuery = try await client.call("items.query", [
            "scanId": scanID,
            "filter": filter,
            "groupBy": .string("project"),
        ])
        let updatedAlpha = try XCTUnwrap(afterQuery["projectGroups"]?.array?[1])
        XCTAssertEqual(updatedAlpha["allBulkSelected"]?.bool, true)
        XCTAssertEqual(updatedAlpha["selectedCount"]?.int, 2)
        XCTAssertEqual(afterQuery["projectGroups"]?.array?[0]["allBulkSelected"]?.bool, false)

        // Toggle again deselects alpha's visible items
        let afterDeselect = try await client.call("selection.apply", [
            "scanId": scanID,
            "op": .string("toggleProjectGroup"),
            "filter": filter,
            "projectId": .string(alphaProjectID),
        ])
        XCTAssertEqual(afterDeselect["selectedCount"]?.int, 0)

        // Protecting beta marks it protected with 0 bulkSelectableCount
        let betaProjectID = try XCTUnwrap(projectGroups[0]["projectId"]?.string)
        _ = try await client.call("projects.setProtection", ["projectId": .string(betaProjectID), "enabled": .bool(true)])
        let protectedQuery = try await client.call("items.query", [
            "scanId": scanID,
            "filter": filter,
            "groupBy": .string("project"),
        ])
        let protectedBeta = try XCTUnwrap(protectedQuery["projectGroups"]?.array?[0])
        XCTAssertEqual(protectedBeta["isProtected"]?.bool, true)
        XCTAssertEqual(protectedBeta["bulkSelectableCount"]?.int, 0)
        let skipped = try await client.call("selection.apply", [
            "scanId": scanID, "op": .string("toggleProjectGroup"),
            "filter": filter, "projectId": .string(betaProjectID),
        ])
        XCTAssertEqual(skipped["selectedCount"]?.int, 0)
    }

    func testProjectExclusionPersistsAcrossNewScansAndRestoresOnlyItsClientAndWorkspace() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let workspace = fixture.root.appendingPathComponent("work/app", isDirectory: true)
        let otherWorkspace = fixture.root.appendingPathComponent("personal/app", isDirectory: true)
        for url in [workspace, otherWorkspace] {
            try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        }

        func writeClaudeSession(_ title: String, at workspace: URL) throws -> String {
            let id = UUID().uuidString.lowercased()
            let url = fixture.root.appendingPathComponent(".claude/projects/fixture/\(id).jsonl")
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            let record: [String: Any] = [
                "type": "user", "sessionId": id, "cwd": workspace.path,
                "message": ["role": "user", "content": title],
            ]
            try (JSONSerialization.data(withJSONObject: record) + Data([10])).write(to: url)
            return url.lastPathComponent
        }

        let visible = try writeClaudeSession("matching filter", at: workspace)
        let hidden = try writeClaudeSession("hidden by filter", at: workspace)
        let individual = try writeClaudeSession("individually excluded", at: workspace)
        let other = try writeClaudeSession("same name in another workspace", at: otherWorkspace)
        let codexID = UUID().uuidString.lowercased()
        let codex = fixture.root.appendingPathComponent(".codex/sessions/2026/01/15/rollout-2026-01-15T01-00-00-\(codexID).jsonl")
        try FileManager.default.createDirectory(at: codex.deletingLastPathComponent(), withIntermediateDirectories: true)
        let meta = ["type": "session_meta", "payload": ["id": codexID, "cwd": workspace.path]] as [String: Any]
        try (JSONSerialization.data(withJSONObject: meta) + Data([10])).write(to: codex)
        let claudeCache = fixture.root.appendingPathComponent(".claude/paste-cache/sample.txt")
        try FileManager.default.createDirectory(at: claudeCache.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("cache".utf8).write(to: claudeCache)
        let scanner = ScanEngine(builtInProfiles: [
            BuiltInClientRules.profile(forID: "claude-code"), BuiltInClientRules.profile(forID: "codex"),
        ], systemTempRoot: nil, platform: fixture.platform)
        let client = TestClient(platform: fixture.platform, scanner: scanner)
        let scanID = try await client.scan()
        let query: [String: RPCValue] = [
            "scanId": scanID, "groupBy": .string("project"), "filter": .object(["category": .string("sessions")]),
        ]
        func names(_ response: RPCValue) -> Set<String> {
            Set(response["items"]?.array?.compactMap { $0["fileName"]?.string } ?? [])
        }

        let original = try await client.call("items.query", query)
        XCTAssertEqual(names(original), [visible, hidden, individual, other, codex.lastPathComponent])
        let individualRow = try XCTUnwrap(original["items"]?.array?.first { $0["fileName"]?.string == individual })
        _ = try await client.call("excluded.add", ["scanId": scanID, "itemId": try XCTUnwrap(individualRow["id"])])

        var filtered = query
        filtered["filter"] = .object(["category": .string("sessions"), "search": .string("matching filter")])
        let matches = try await client.call("items.query", filtered)
        XCTAssertEqual(names(matches), [visible])
        let projectID = try XCTUnwrap(matches["projectGroups"]?.array?.first?["projectId"])
        _ = try await client.call("selection.apply", [
            "scanId": scanID, "op": .string("selectProjectGroup"), "projectId": projectID,
            "scope": .object(["kind": .string("client"), "clientId": .string("claude-code")]),
        ])
        let cacheQuery = try await client.call("items.query", [
            "scanId": scanID, "filter": .object(["category": .string("cache")]),
        ])
        let cacheRow = try XCTUnwrap(cacheQuery["items"]?.array?.first)
        let selection = try await client.call("selection.apply", [
            "scanId": scanID, "op": .string("toggle"), "itemIds": .array([try XCTUnwrap(cacheRow["id"])]),
        ])
        XCTAssertEqual(selection["selectedCount"]?.int, 3)
        let preview = try await client.call("trash.preview", ["scanId": scanID])

        let params: [String: RPCValue] = ["scanId": scanID, "clientId": .string("claude-code"), "projectId": projectID]
        let excluded = try await client.call("excluded.addProject", params)
        let recordID = try XCTUnwrap(excluded["record"]?["id"])
        XCTAssertEqual(excluded["record"]?["isProject"]?.bool, true)
        XCTAssertEqual(excluded["selection"]?["selectedCount"]?.int, 1)
        try await client.expectError(-32006, from: "trash.execute", [
            "scanId": scanID, "confirmationToken": try XCTUnwrap(preview["confirmationToken"]),
        ])
        let repeated = try await client.call("excluded.addProject", params)
        XCTAssertEqual(repeated["record"]?["id"], recordID)
        let afterExclusion = try await client.call("items.query", query)
        XCTAssertEqual(names(afterExclusion), [other, codex.lastPathComponent])
        let nextPreview = try await client.call("trash.preview", ["scanId": scanID])
        let cleaned = try await client.call("trash.execute", [
            "scanId": scanID, "confirmationToken": try XCTUnwrap(nextPreview["confirmationToken"]),
        ])
        XCTAssertEqual(cleaned["result"]?["trashedCount"]?.int, 1)

        let newSession = try writeClaudeSession("newly discovered session", at: workspace)
        let restarted = TestClient(platform: fixture.platform, scanner: scanner)
        var afterRestartQuery = query
        afterRestartQuery["scanId"] = try await restarted.scan()
        let afterRescan = try await restarted.call("items.query", afterRestartQuery)
        XCTAssertEqual(names(afterRescan), [other, codex.lastPathComponent])
        let records = try await restarted.call("excluded.list")
        XCTAssertEqual(records["records"]?.array?.count, 2)
        _ = try await restarted.call("excluded.restore", ["id": recordID])
        let restored = try await restarted.call("items.query", afterRestartQuery)
        XCTAssertEqual(names(restored), [visible, hidden, newSession, other, codex.lastPathComponent])
        XCTAssertTrue(restored["items"]?.array?.allSatisfy { $0["selected"]?.bool == false } == true)
        let remaining = try await restarted.call("excluded.list")
        XCTAssertEqual(remaining["records"]?.array?.count, 1)
    }

    func testSettingsMigrationPersistenceAndCorruptBackup() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let dataDirectory = fixture.platform.userDataDirectory()
        let client = TestClient(platform: fixture.platform,
                                scanner: ScanEngine(builtInProfiles: [], systemTempRoot: nil, platform: fixture.platform),
                                legacyAppearance: { .dark })
        _ = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        let initial = try await client.call("settings.get")
        XCTAssertEqual(initial["appearanceMode"], .string("dark"))
        _ = try await client.call("settings.set", ["appearanceMode": .string("system")])
        let persisted = try SettingsStore(directory: dataDirectory).load()
        XCTAssertEqual(persisted.appearanceMode, .system)
        let corrupted = Data("test corrupt settings".utf8)
        try corrupted.write(to: dataDirectory.appendingPathComponent("settings.json"))
        try await client.expectError(-32021, from: "settings.get")
        let names = try FileManager.default.contentsOfDirectory(atPath: dataDirectory.path)
        let backup = try XCTUnwrap(names.first { $0.hasPrefix("settings.corrupt-") })
        XCTAssertEqual(try Data(contentsOf: dataDirectory.appendingPathComponent(backup)), corrupted)
    }

    func testSettingsStoreDefaultsToSystemWithoutFileOrLegacyPreference() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let dataDirectory = fixture.platform.userDataDirectory()
        let loaded = try SettingsStore(directory: dataDirectory).load()
        XCTAssertEqual(loaded, SidecarSettings(appearanceMode: .system, themeId: .default, seasonalPromptYear: nil))
        XCTAssertFalse(FileManager.default.fileExists(atPath: dataDirectory.appendingPathComponent("settings.json").path))
    }

    func testSettingsStoreSavedFileTakesPrecedenceOverLegacyPreference() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let dataDirectory = fixture.platform.userDataDirectory()
        _ = try SettingsStore(directory: dataDirectory).update(appearanceMode: .light)
        let store = SettingsStore(directory: dataDirectory, legacyAppearance: { .dark })
        XCTAssertEqual(try store.load().appearanceMode, .light)
    }

    func testSettingsStorePartialUpdatePreservesOtherFields() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let store = SettingsStore(directory: fixture.platform.userDataDirectory())
        let first = try store.update(appearanceMode: .dark, themeId: .kiroween, seasonalPromptYear: 2025)
        XCTAssertEqual(first, SidecarSettings(appearanceMode: .dark, themeId: .kiroween, seasonalPromptYear: 2025))
        let second = try store.update(appearanceMode: .light)
        XCTAssertEqual(second, SidecarSettings(appearanceMode: .light, themeId: .kiroween, seasonalPromptYear: 2025))
        let third = try store.update(seasonalPromptYear: 2026)
        XCTAssertEqual(third, SidecarSettings(appearanceMode: .light, themeId: .kiroween, seasonalPromptYear: 2026))
        XCTAssertEqual(try store.load(), third)
        XCTAssertEqual(try store.setAppearance(.system).themeId, .kiroween)
    }

    func testSettingsGetDefaultsToSystemThemeAndNoSeasonalYearWithoutFile() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try await fixture.client.handshake()
        let settings = try await fixture.client.call("settings.get")
        XCTAssertEqual(settings["appearanceMode"], .string("system"))
        XCTAssertEqual(settings["themeId"], .string("default"))
        XCTAssertEqual(settings["seasonalPromptYear"], .null)
    }

    func testSettingsGetKeepsLegacyAppearanceAndDefaultsNewFields() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let client = TestClient(platform: fixture.platform,
                                scanner: ScanEngine(builtInProfiles: [], systemTempRoot: nil, platform: fixture.platform),
                                legacyAppearance: { .light })
        try await client.handshake()
        let settings = try await client.call("settings.get")
        XCTAssertEqual(settings["appearanceMode"], .string("light"))
        XCTAssertEqual(settings["themeId"], .string("default"))
        XCTAssertEqual(settings["seasonalPromptYear"], .null)
    }

    func testSettingsFileWithUnknownThemeIdDecodesAsDefaultWithoutCorruptBackup() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let dataDirectory = fixture.platform.userDataDirectory()
        try FileManager.default.createDirectory(at: dataDirectory, withIntermediateDirectories: true)
        let json = #"{"appearanceMode":"dark","themeId":"halloween-2099","seasonalPromptYear":2025}"#
        try Data(json.utf8).write(to: dataDirectory.appendingPathComponent("settings.json"))
        try await fixture.client.handshake()
        let settings = try await fixture.client.call("settings.get")
        XCTAssertEqual(settings["appearanceMode"], .string("dark"))
        XCTAssertEqual(settings["themeId"], .string("default"))
        XCTAssertEqual(settings["seasonalPromptYear"], .integer(2025))
        let names = try FileManager.default.contentsOfDirectory(atPath: dataDirectory.path)
        XCTAssertFalse(names.contains { $0.hasPrefix("settings.corrupt-") }, "\(names)")
    }

    func testSettingsFileWithOnlyAppearanceModeLoadsWithNewFieldDefaults() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let dataDirectory = fixture.platform.userDataDirectory()
        try FileManager.default.createDirectory(at: dataDirectory, withIntermediateDirectories: true)
        try Data(#"{"appearanceMode":"light"}"#.utf8).write(to: dataDirectory.appendingPathComponent("settings.json"))
        try await fixture.client.handshake()
        let settings = try await fixture.client.call("settings.get")
        XCTAssertEqual(settings["appearanceMode"], .string("light"))
        XCTAssertEqual(settings["themeId"], .string("default"))
        XCTAssertEqual(settings["seasonalPromptYear"], .null)
        let names = try FileManager.default.contentsOfDirectory(atPath: dataDirectory.path)
        XCTAssertFalse(names.contains { $0.hasPrefix("settings.corrupt-") }, "\(names)")
    }

    func testSettingsSetPartialPatchesKeepOtherFields() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let client = fixture.client
        try await client.handshake()
        let all = try await client.call("settings.set", [
            "appearanceMode": .string("dark"), "themeId": .string("kiroween"), "seasonalPromptYear": .integer(2025)
        ])
        XCTAssertEqual(all["appearanceMode"], .string("dark"))
        XCTAssertEqual(all["themeId"], .string("kiroween"))
        XCTAssertEqual(all["seasonalPromptYear"], .integer(2025))

        let themeOnly = try await client.call("settings.set", ["themeId": .string("default")])
        XCTAssertEqual(themeOnly["appearanceMode"], .string("dark"))
        XCTAssertEqual(themeOnly["themeId"], .string("default"))
        XCTAssertEqual(themeOnly["seasonalPromptYear"], .integer(2025))

        let yearOnly = try await client.call("settings.set", ["seasonalPromptYear": .integer(2026)])
        XCTAssertEqual(yearOnly["appearanceMode"], .string("dark"))
        XCTAssertEqual(yearOnly["themeId"], .string("default"))
        XCTAssertEqual(yearOnly["seasonalPromptYear"], .integer(2026))

        // The legacy call shape (appearanceMode only) must not reset the newer fields.
        _ = try await client.call("settings.set", ["themeId": .string("kiroween")])
        let legacyShape = try await client.call("settings.set", ["appearanceMode": .string("light")])
        XCTAssertEqual(legacyShape["appearanceMode"], .string("light"))
        XCTAssertEqual(legacyShape["themeId"], .string("kiroween"))
        XCTAssertEqual(legacyShape["seasonalPromptYear"], .integer(2026))
        XCTAssertEqual(legacyShape["language"], .string("system"))

        let languageOnly = try await client.call("settings.set", ["language": .string("en")])
        XCTAssertEqual(languageOnly["appearanceMode"], .string("light"))
        XCTAssertEqual(languageOnly["themeId"], .string("kiroween"))
        XCTAssertEqual(languageOnly["seasonalPromptYear"], .integer(2026))
        XCTAssertEqual(languageOnly["language"], .string("en"))
    }

    func testSettingsFileWithUnknownLanguageDecodesAsSystemWithoutCorruptBackup() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let dataDirectory = fixture.platform.userDataDirectory()
        try FileManager.default.createDirectory(at: dataDirectory, withIntermediateDirectories: true)
        let json = #"{"appearanceMode":"dark","themeId":"default","language":"xx-FUTURE"}"#
        try Data(json.utf8).write(to: dataDirectory.appendingPathComponent("settings.json"))
        try await fixture.client.handshake()
        let settings = try await fixture.client.call("settings.get")
        XCTAssertEqual(settings["language"], .string("system"))
        let names = try FileManager.default.contentsOfDirectory(atPath: dataDirectory.path)
        XCTAssertFalse(names.contains { $0.hasPrefix("settings.corrupt-") }, "\(names)")
    }

    func testSettingsSetRejectsInvalidParamsWithoutChangingStoredSettings() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let client = fixture.client
        try await client.handshake()
        let seeded: [String: RPCValue] = [
            "appearanceMode": .string("dark"), "themeId": .string("kiroween"), "seasonalPromptYear": .integer(2025)
        ]
        let before = try await client.call("settings.set", seeded)
        let invalid: [[String: RPCValue]] = [
            [:],
            ["unknownField": .string("x")],
            ["themeId": .string("halloween-2099")],
            ["themeId": .null],
            ["themeId": .integer(1)],
            ["appearanceMode": .string("sepia")],
            ["appearanceMode": .null],
            ["seasonalPromptYear": .integer(1999)],
            ["seasonalPromptYear": .integer(10000)],
            ["seasonalPromptYear": .number(2025.5)],
            ["seasonalPromptYear": .string("2025")],
            ["seasonalPromptYear": .null],
            ["appearanceMode": .string("light"), "themeId": .string("nope")]
        ]
        for params in invalid {
            try await client.expectError(-32602, from: "settings.set", params)
        }
        let after = try await client.call("settings.get")
        XCTAssertEqual(after, before)
    }

    func testSettingsSetAcceptsSeasonalPromptYearBoundaries() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try await fixture.client.handshake()
        for year in [2000, 9999] {
            let result = try await fixture.client.call("settings.set", ["seasonalPromptYear": .integer(Int64(year))])
            XCTAssertEqual(result["seasonalPromptYear"], .integer(Int64(year)))
        }
    }

    func testSettingsSetThenGetRoundTripsAndPersistsToDisk() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let client = fixture.client
        try await client.handshake()
        let written = try await client.call("settings.set", [
            "appearanceMode": .string("light"), "themeId": .string("kiroween"), "seasonalPromptYear": .integer(2030)
        ])
        let read = try await client.call("settings.get")
        XCTAssertEqual(read, written)
        XCTAssertEqual(read["appearanceMode"], .string("light"))
        XCTAssertEqual(read["themeId"], .string("kiroween"))
        XCTAssertEqual(read["seasonalPromptYear"], .integer(2030))
        let persisted = try SettingsStore(directory: fixture.platform.userDataDirectory()).load()
        XCTAssertEqual(persisted, SidecarSettings(appearanceMode: .light, themeId: .kiroween, seasonalPromptYear: 2030))
    }

    #if os(macOS)
    func testReadsSwiftUIStorageWithoutRewritingIt() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let legacyRelativePath = "Library/Application Support/AICleaner"
        let host = HostPlatformAdapter.shared
        XCTAssertEqual(
            host.userDataDirectory().standardizedFileURL.path,
            host.homeDirectory.appendingPathComponent(legacyRelativePath).standardizedFileURL.path
        )
        let directory = fixture.root.appendingPathComponent(legacyRelativePath)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let platform = SandboxPlatformAdapter(wrapping: host, homeDirectory: fixture.root, userDataDirectory: directory)
        let workspace = fixture.root.appendingPathComponent("workspace", isDirectory: true)
        try FileManager.default.createDirectory(at: workspace, withIntermediateDirectories: true)
        let workspacePath = workspace.resolvingSymlinksInPath().path
        let sessionID = "a44f25f8-e76d-4bda-ab69-55dce71da00a"
        let session = fixture.root.appendingPathComponent(".claude/projects/fixture/\(sessionID).jsonl")
        try FileManager.default.createDirectory(at: session.deletingLastPathComponent(), withIntermediateDirectories: true)
        let sessionEntry = try JSONSerialization.data(withJSONObject: [
            "type": "user", "cwd": workspacePath, "sessionId": sessionID,
            "message": ["role": "user", "content": "Existing protected project"]
        ])
        try (sessionEntry + Data([10])).write(to: session)

        // The v0.4.0 SwiftUI stores write JSON arrays and encode dates in ISO 8601.
        let historicalDate = "2026-11-24T05:10:00Z"
        let recordID = "B5CEB96C-D2F2-4653-BD87-7F8A61F27FE8"
        let data: [String: Any] = [
            "cleanup-history.json": [[
                "id": recordID, "timestamp": historicalDate, "freedBytes": 8192, "trashedCount": 1,
                "clientBreakdown": [], "categoryBreakdown": [], "sampleItemNames": ["removed.log"]
            ]],
            "excluded-items.json": [[
                "id": recordID, "normalizedPath": fixture.file.path, "displayName": "Existing exclusion",
                "clientID": "custom", "clientName": "Custom", "category": "cache",
                "isDirectory": false, "excludedAt": historicalDate
            ]],
            "custom-directories.json": [[
                "id": recordID, "displayName": "Existing custom directory", "path": fixture.file.deletingLastPathComponent().path,
                "category": "cache", "mode": "children", "createdAt": historicalDate
            ]],
            "protected-projects.json": [workspacePath]
        ]
        let original = try data.mapValues { try JSONSerialization.data(withJSONObject: $0, options: [.prettyPrinted, .sortedKeys]) }
        for (name, bytes) in original {
            try bytes.write(to: directory.appendingPathComponent(name))
        }

        let scanner = ScanEngine(builtInProfiles: [BuiltInClientRules.profile(forID: "claude-code")], systemTempRoot: nil, platform: platform)
        let client = TestClient(platform: platform, scanner: scanner, legacyAppearance: { .dark })
        let scanID = try await client.scan()
        let history = try await client.call("history.list")
        let exclusions = try await client.call("excluded.list")
        let projects = try await client.call("projects.list", ["scanId": scanID, "clientId": .string("claude-code")])
        let settings = try await client.call("settings.get")
        XCTAssertEqual(history["records"]?.array?.first?["freedBytes"], .integer(8192))
        XCTAssertEqual(exclusions["records"]?.array?.first?["displayName"], .string("Existing exclusion"))
        let protectedProject = try XCTUnwrap(projects["projects"]?.array?.first)
        XCTAssertEqual(protectedProject["isProtected"], .bool(true))
        let sessions = try await client.call("projects.sessions", [
            "scanId": scanID, "projectId": try XCTUnwrap(protectedProject["projectId"])
        ])
        let protectedSession = try XCTUnwrap(sessions["items"]?.array?.first)
        XCTAssertNotNil(protectedSession["hardProtectionReason"]?.string)
        XCTAssertEqual(protectedSession["selected"], .bool(false))
        XCTAssertEqual(settings["appearanceMode"], .string("dark"))

        for (name, bytes) in original {
            XCTAssertEqual(try Data(contentsOf: directory.appendingPathComponent(name)), bytes, name)
        }
    }
    #endif

    func testReportsCorruptProtectionAndPreservesFile() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let path = ProjectProtectionStore(platform: fixture.platform).storageURL
        let original = Data("corrupt project protection".utf8)
        try original.write(to: path)
        let client = fixture.client
        _ = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        let scan = try await client.call("scan.start")
        let result = try await client.completedScan(XCTUnwrap(scan["scanId"]))
        XCTAssertEqual(result["status"], .string("failed"))
        XCTAssertEqual(result["error"]?["code"], .integer(-32021))
        XCTAssertEqual(try Data(contentsOf: path), original)
        XCTAssertEqual(try Data(contentsOf: fixture.file), Data("payload".utf8))
    }

    func testSidecarRecyclesThroughTheNativeAdapter() async throws {
        let fixture = try Fixture(nativeTrash: true)
        defer { fixture.remove() }
        let client = fixture.client
        let scanID = try await client.scan()
        let item = try await client.firstItem(scanID)
        _ = try await client.call("selection.apply", [
            "scanId": scanID, "op": .string("toggle"), "itemIds": .array([try XCTUnwrap(item["id"])])
        ])
        let preview = try await client.call("trash.preview", ["scanId": scanID])
        let execution = try await client.call("trash.execute", [
            "scanId": scanID, "confirmationToken": try XCTUnwrap(preview["confirmationToken"])
        ])
        let result = try XCTUnwrap(execution["result"])
        XCTAssertEqual(result["trashedCount"], .integer(1), "\(result)")
        XCTAssertFalse(FileManager.default.fileExists(atPath: fixture.file.path))
        if let path = result["trashedItems"]?.array?.first?["resultingTrashPath"]?.string {
            let trashed = URL(fileURLWithPath: path)
            XCTAssertEqual(try Data(contentsOf: trashed), Data("payload".utf8))
            try FileManager.default.moveItem(at: trashed, to: fixture.file)
            XCTAssertEqual(try Data(contentsOf: fixture.file), Data("payload".utf8))
        }
    }

    func testHandshakeAndMalformedRequestsReturnProtocolErrors() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let client = fixture.client
        try await client.expectError(-32000, from: "scan.start")
        try await client.expectError(-32000, from: "core.handshake", ["protocolVersion": .string("2.0")])
        _ = try await client.call("core.handshake", ["protocolVersion": .string("1.1")])
        try await client.expectError(-32601, from: "unknown.method")
        _ = await client.server.receive("{bad json")
        let error = client.messages.withLock { $0.last?["error"]?["code"] }
        XCTAssertEqual(error, .integer(-32700))
    }

    func testSharedProtocolFixturesDecodeAndHandshakeThroughSidecar() async throws {
        let fixturesURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("protocol/fixtures/rpc-v1-samples.json")
        let data = try Data(contentsOf: fixturesURL)
        let decoded = try JSONDecoder().decode(RPCValue.self, from: data)
        let requests = try XCTUnwrap(decoded["requests"]?.array)
        let notifications = try XCTUnwrap(decoded["notifications"]?.array)
        let errors = try XCTUnwrap(decoded["errors"]?.array)
        XCTAssertFalse(requests.isEmpty)
        XCTAssertFalse(notifications.isEmpty)
        XCTAssertFalse(errors.isEmpty)

        // Round-trip every fixture entry through RPCValue encoder/decoder
        for group in [requests, notifications, errors] {
            for entry in group {
                let reencoded = try JSONEncoder().encode(entry)
                let reparsed = try JSONDecoder().decode(RPCValue.self, from: reencoded)
                XCTAssertEqual(reparsed, entry)
            }
        }

        // Dispatch the shared handshake request fixture directly into SidecarServer
        let fixture = try Fixture()
        defer { fixture.remove() }
        let handshakeLine = try String(decoding: JSONEncoder().encode(requests[0]), as: UTF8.self)
        let keepRunning = await fixture.client.server.receive(handshakeLine)
        XCTAssertTrue(keepRunning)
        let reply = fixture.client.messages.withLock { $0.last }
        XCTAssertEqual(reply?["result"]?["protocolVersion"], .string("1.0"))
    }

    func testPluginsListSetEnabledReloadAndScanIntegration() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("AICleanerSidecarPlugins-\(UUID())", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let dataDir = root.appendingPathComponent("data", isDirectory: true)
        let trashDir = root.appendingPathComponent("recycle", isDirectory: true)
        let sysTmp = root.appendingPathComponent("sys-tmp", isDirectory: true)
        let userTmp = root.appendingPathComponent("user-tmp", isDirectory: true)
        try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: trashDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: sysTmp, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: userTmp, withIntermediateDirectories: true)

        func writePlugin(id: String, name: String, cacheDirName: String) throws {
            let pluginDir = dataDir
                .appendingPathComponent("plugins", isDirectory: true)
                .appendingPathComponent("installed", isDirectory: true)
                .appendingPathComponent(id, isDirectory: true)
            try FileManager.default.createDirectory(at: pluginDir, withIntermediateDirectories: true)

            let ruleJSON = """
            {
              "id": "\(id)-cache",
              "displayName": "\(name) Cache",
              "path": "{home}/\(cacheDirName)",
              "category": "cache",
              "mode": "children",
              "recommendation": "recommended",
              "explanation": "\(name) rebuildable cache files."
            }
            """
            let manifest = """
            {
              "schemaVersion": "1.0",
              "id": "\(id)",
              "kind": "client",
              "version": "1.0.0",
              "minCoreVersion": "2.0.0",
              "name": "\(name)",
              "author": "test-author",
              "homepage": "https://example.com/\(id)",
              "description": "\(name) client plugin",
              "protectedSummary": "Protects \(name) credentials.",
              "accentColor": "#5B6CFF",
              "platforms": {
                "macos": { "rules": [\(ruleJSON)] },
                "windows": { "rules": [\(ruleJSON)] },
                "linux": { "rules": [\(ruleJSON)] }
              }
            }
            """
            try Data(manifest.utf8).write(to: pluginDir.appendingPathComponent("manifest.json"))

            let cacheDir = root.appendingPathComponent(cacheDirName, isDirectory: true)
            try FileManager.default.createDirectory(at: cacheDir, withIntermediateDirectories: true)
            try Data("cached-payload".utf8).write(to: cacheDir.appendingPathComponent("entry.bin"))
        }

        try writePlugin(id: "acme-ai", name: "Acme AI", cacheDirName: ".acme-cache")

        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            homeDirectory: root,
            userDataDirectory: dataDir,
            temporaryRoots: TemporaryRoots(shared: sysTmp, user: userTmp),
            mockTrashDirectory: trashDir
        )
        let client = TestClient(platform: platform)

        let handshake = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        XCTAssertTrue(handshake["capabilities"]?.array?.contains(.string("plugins")) == true)

        // 1. plugins.list returns acme-ai active
        let listResult = try await client.call("plugins.list")
        let plugins = try XCTUnwrap(listResult["plugins"]?.array)
        XCTAssertEqual(plugins.count, 1)
        let acme = try XCTUnwrap(plugins.first)
        XCTAssertEqual(acme["id"], .string("acme-ai"))
        XCTAssertEqual(acme["kind"], .string("client"))
        XCTAssertEqual(acme["status"], .string("active"))
        XCTAssertEqual(acme["enabled"], .bool(true))
        XCTAssertEqual(acme["trustTier"], .string("localUnverified"))
        XCTAssertEqual(acme["tampered"], .bool(false))
        XCTAssertEqual(acme["ruleCount"], .integer(1))
        XCTAssertEqual(acme["hasUninstall"], .bool(false))
        XCTAssertEqual(acme["uninstallActive"], .bool(false))
        XCTAssertEqual(acme["droppedRules"]?.array?.count, 0)
        XCTAssertEqual(acme["accentColor"], .string("#5B6CFF"))

        // 2. scan.start + clients.list discovers acme-ai and its cache item
        let firstScanID = try await client.scan()
        let firstClients = try await client.call("clients.list", ["scanId": firstScanID])
        let firstClientIDs = firstClients["clients"]?.array?.compactMap { $0["id"]?.string } ?? []
        XCTAssertTrue(firstClientIDs.contains("acme-ai"), "Expected acme-ai in \(firstClientIDs)")

        let acmeQuery = try await client.call("items.query", [
            "scanId": firstScanID,
            "scope": .object(["kind": .string("client"), "clientId": .string("acme-ai")]),
        ])
        XCTAssertEqual(acmeQuery["total"], .integer(1))
        XCTAssertEqual(acmeQuery["items"]?.array?.first?["fileName"], .string("entry.bin"))

        // 3. plugins.setEnabled validation errors (-32602)
        try await client.expectError(-32602, from: "plugins.setEnabled", [
            "id": .string("../evil"), "enabled": .bool(false)
        ])
        try await client.expectError(-32602, from: "plugins.setEnabled", [
            "id": .string("unknown-ai"), "enabled": .bool(false)
        ])
        try await client.expectError(-32602, from: "plugins.setEnabled", [
            "id": .string("acme-ai")
        ])
        try await client.expectError(-32602, from: "plugins.setEnabled", [
            "id": .string("acme-ai"), "enabled": .bool(false), "extra": .bool(true)
        ])
        try await client.expectError(-32602, from: "plugins.list", ["extra": .bool(true)])
        try await client.expectError(-32602, from: "plugins.reload", ["extra": .bool(true)])

        // 4. plugins.setEnabled(id: "acme-ai", enabled: false) disables plugin and excludes it from next scan
        let disabledResult = try await client.call("plugins.setEnabled", [
            "id": .string("acme-ai"),
            "enabled": .bool(false),
        ])
        let disabledPlugin = try XCTUnwrap(disabledResult["plugin"])
        XCTAssertEqual(disabledPlugin["id"], .string("acme-ai"))
        XCTAssertEqual(disabledPlugin["enabled"], .bool(false))
        XCTAssertEqual(disabledPlugin["status"], .string("disabled"))
        XCTAssertEqual(disabledPlugin["ruleCount"], .integer(0))

        let secondScanID = try await client.scan()
        let secondClients = try await client.call("clients.list", ["scanId": secondScanID])
        let secondClientIDs = secondClients["clients"]?.array?.compactMap { $0["id"]?.string } ?? []
        XCTAssertFalse(secondClientIDs.contains("acme-ai"), "Disabled acme-ai must be excluded from scan")

        // 5. Write second plugin beta-ai on disk and call plugins.reload without restarting sidecar
        try writePlugin(id: "beta-ai", name: "Beta AI", cacheDirName: ".beta-cache")
        let reloadResult = try await client.call("plugins.reload")
        let reloadedPlugins = try XCTUnwrap(reloadResult["plugins"]?.array)
        XCTAssertEqual(reloadedPlugins.compactMap { $0["id"]?.string }, ["acme-ai", "beta-ai"])
        let beta = try XCTUnwrap(reloadedPlugins.first { $0["id"] == .string("beta-ai") })
        XCTAssertEqual(beta["status"], .string("active"))
        XCTAssertEqual(beta["ruleCount"], .integer(1))

        let thirdScanID = try await client.scan()
        let thirdClients = try await client.call("clients.list", ["scanId": thirdScanID])
        let thirdClientIDs = thirdClients["clients"]?.array?.compactMap { $0["id"]?.string } ?? []
        XCTAssertFalse(thirdClientIDs.contains("acme-ai"))
        XCTAssertTrue(thirdClientIDs.contains("beta-ai"), "Expected beta-ai in \(thirdClientIDs)")
    }

    func testPluginDTOWireFieldNamesAndDynamicUninstallReload() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("AICleanerSidecarPluginDTO-\(UUID())", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let dataDir = root.appendingPathComponent("data", isDirectory: true)
        let trashDir = root.appendingPathComponent("recycle", isDirectory: true)
        let sysTmp = root.appendingPathComponent("sys-tmp", isDirectory: true)
        let userTmp = root.appendingPathComponent("user-tmp", isDirectory: true)
        try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: trashDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: sysTmp, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: userTmp, withIntermediateDirectories: true)

        let minimalPNG = Data([
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
            0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
            0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
            0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41,
            0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
            0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
            0x42, 0x60, 0x82
        ])

        let pluginsInstalled = dataDir
            .appendingPathComponent("plugins", isDirectory: true)
            .appendingPathComponent("installed", isDirectory: true)

        // 1. Official registry client plugin with uninstall spec, logos, i18n, and one dropped rule.
        let officialDir = pluginsInstalled.appendingPathComponent("gamma-ai", isDirectory: true)
        try FileManager.default.createDirectory(at: officialDir.appendingPathComponent("i18n", isDirectory: true), withIntermediateDirectories: true)
        let gammaPlatformBlock = """
        {
          "rules": [
            {
              "id": "gamma-cache",
              "displayName": "Gamma 缓存",
              "path": "{home}/.gamma-cache",
              "category": "cache",
              "mode": "children",
              "recommendation": "recommended",
              "explanation": "Gamma cache"
            },
            {
              "id": "gamma-bad-path",
              "displayName": "Bad Rule",
              "path": "{home}/../escape",
              "category": "cache",
              "mode": "children",
              "recommendation": "recommended",
              "explanation": "Should be dropped"
            }
          ],
          "uninstall": {
            "residues": [
              {
                "id": "gamma-res",
                "displayName": "Gamma Residue",
                "path": "{home}/.gamma-cache"
              }
            ]
          }
        }
        """
        let gammaManifest = Data("""
        {
          "schemaVersion": "1.0",
          "id": "gamma-ai",
          "kind": "client",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Gamma AI",
          "description": "Gamma client",
          "protectedSummary": "Protects Gamma secrets",
          "platforms": {
            "macos": \(gammaPlatformBlock),
            "windows": \(gammaPlatformBlock),
            "linux": \(gammaPlatformBlock)
          }
        }
        """.utf8)
        try gammaManifest.write(to: officialDir.appendingPathComponent("manifest.json"))
        try minimalPNG.write(to: officialDir.appendingPathComponent("logo.png"))
        try minimalPNG.write(to: officialDir.appendingPathComponent("logo-light.png"))
        try minimalPNG.write(to: officialDir.appendingPathComponent("logo-dark.png"))
        try Data("""
        {
          "name": "Gamma AI EN",
          "description": "Gamma English desc",
          "protectedSummary": "Protects Gamma",
          "rules": {
            "gamma-cache": { "displayName": "Gamma Cache", "explanation": "Cache files" }
          },
          "installEntries": {
            "gamma-res": "Gamma Residue EN"
          }
        }
        """.utf8).write(to: officialDir.appendingPathComponent("i18n/en.json"))

        // 2. Extension plugin targeting gamma-ai to verify extendsClientId wire field.
        let extDir = pluginsInstalled.appendingPathComponent("gamma-extra", isDirectory: true)
        try FileManager.default.createDirectory(at: extDir, withIntermediateDirectories: true)
        let extRuleBlock = """
        {
          "rules": [
            {
              "id": "gamma-extra-logs",
              "displayName": "Gamma Logs",
              "path": "{home}/.gamma-logs",
              "category": "logs",
              "mode": "children",
              "recommendation": "recommended",
              "explanation": "Extra logs"
            }
          ]
        }
        """
        try Data("""
        {
          "schemaVersion": "1.0",
          "id": "gamma-extra",
          "kind": "extension",
          "extendsClientId": "gamma-ai",
          "version": "0.1.0",
          "minCoreVersion": "2.0.0",
          "name": "Gamma Extra",
          "description": "Extra rules for Gamma",
          "platforms": {
            "macos": \(extRuleBlock),
            "windows": \(extRuleBlock),
            "linux": \(extRuleBlock)
          }
        }
        """.utf8).write(to: extDir.appendingPathComponent("manifest.json"))

        let gammaCacheDir = root.appendingPathComponent(".gamma-cache", isDirectory: true)
        try FileManager.default.createDirectory(at: gammaCacheDir, withIntermediateDirectories: true)
        try Data("gamma-bytes".utf8).write(to: gammaCacheDir.appendingPathComponent("blob.bin"))

        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            homeDirectory: root,
            userDataDirectory: dataDir,
            temporaryRoots: TemporaryRoots(shared: sysTmp, user: userTmp),
            mockTrashDirectory: trashDir
        )
        // Mark gamma-ai as officialRegistry with matching SHA-256 so uninstallActive == true.
        let store = ClientPackStore(platform: platform)
        try store.saveState(PluginStateFile(schemaVersion: 1, plugins: [
            "gamma-ai": PluginStateRecord(
                enabled: true,
                trustTier: .officialRegistry,
                manifestSha256: CoreSHA256.hexDigest(of: gammaManifest),
                installedAt: "2026-12-01T00:00:00Z"
            )
        ]))

        let client = TestClient(platform: platform)
        try await client.handshake()

        let list = try await client.call("plugins.list")
        let plugins = try XCTUnwrap(list["plugins"]?.array)
        let gamma = try XCTUnwrap(plugins.first { $0["id"] == .string("gamma-ai") })
        XCTAssertEqual(gamma["trustTier"], .string("officialRegistry"))
        XCTAssertEqual(gamma["hasUninstall"], .bool(true))
        XCTAssertEqual(gamma["uninstallActive"], .bool(true))
        XCTAssertTrue(gamma["logoDataUrl"]?.string?.hasPrefix("data:image/png;base64,") == true)
        XCTAssertTrue(gamma["logoLightDataUrl"]?.string?.hasPrefix("data:image/png;base64,") == true)
        XCTAssertTrue(gamma["logoDarkDataUrl"]?.string?.hasPrefix("data:image/png;base64,") == true)
        XCTAssertNil(gamma["logoDataURL"])

        let dropped = try XCTUnwrap(gamma["droppedRules"]?.array?.first)
        XCTAssertEqual(dropped["ruleId"], .string("gamma-bad-path"))
        XCTAssertNil(dropped["ruleID"])
        XCTAssertNotNil(dropped["reasonMessage"]?["key"]?.string)

        let enLocale = try XCTUnwrap(gamma["locales"]?["en"])
        XCTAssertEqual(enLocale["name"], .string("Gamma AI EN"))
        XCTAssertEqual(enLocale["rules"]?["gamma-cache"]?["displayName"], .string("Gamma Cache"))
        XCTAssertEqual(enLocale["installEntries"]?["gamma-res"], .string("Gamma Residue EN"))

        let ext = try XCTUnwrap(plugins.first { $0["id"] == .string("gamma-extra") })
        XCTAssertEqual(ext["kind"], .string("extension"))
        XCTAssertEqual(ext["extendsClientId"], .string("gamma-ai"))
        XCTAssertNil(ext["extendsClientID"])

        // uninstall.preview works for active officialRegistry plugin
        let preview = try await client.call("uninstall.preview", [
            "clientId": .string("gamma-ai"),
            "includeUserData": .bool(false),
            "includeCredentials": .bool(false)
        ])
        XCTAssertEqual(preview["plan"]?["clientId"], .string("gamma-ai"))
        XCTAssertEqual(preview["plan"]?["isExecutable"], .bool(true))
        let staleToken = try XCTUnwrap(preview["confirmationToken"])

        // Disabling gamma-ai immediately removes it from UninstallPlanner and invalidates stale preview token
        _ = try await client.call("plugins.setEnabled", ["id": .string("gamma-ai"), "enabled": .bool(false)])
        try await client.expectError(-32006, from: "uninstall.execute", [
            "confirmationToken": staleToken,
            "acknowledgedDataLoss": .bool(false)
        ])
        try await client.expectError(-32602, from: "uninstall.preview", [
            "clientId": .string("gamma-ai"),
            "includeUserData": .bool(false),
            "includeCredentials": .bool(false)
        ])
    }

    func testBuiltInClientsListedToggledAndPersistedAcrossRestart() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("AICleanerBuiltInToggle-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let homeDir = root.appendingPathComponent("home", isDirectory: true)
        let dataDir = root.appendingPathComponent("data", isDirectory: true)
        let sysTmp = root.appendingPathComponent("sys-tmp", isDirectory: true)
        let userTmp = root.appendingPathComponent("user-tmp", isDirectory: true)
        let trashDir = root.appendingPathComponent("trash", isDirectory: true)
        for dir in [homeDir, dataDir, sysTmp, userTmp, trashDir] {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }

        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            homeDirectory: homeDir,
            userDataDirectory: dataDir,
            temporaryRoots: TemporaryRoots(shared: sysTmp, user: userTmp),
            mockTrashDirectory: trashDir
        )

        // Seed a cleanable Codex cache file so ScanEngine detects codex when enabled
        let codexCacheDir = homeDir.appendingPathComponent(".codex/cache", isDirectory: true)
        try FileManager.default.createDirectory(at: codexCacheDir, withIntermediateDirectories: true)
        try Data("codex-cache-bytes".utf8).write(to: codexCacheDir.appendingPathComponent("entry.bin"))

        let client1 = TestClient(platform: platform)
        try await client1.handshake()

        // 1. plugins.list exposes builtInClients including codex with tempSignatures & rules
        let listRes = try await client1.call("plugins.list")
        let builtIns = try XCTUnwrap(listRes["builtInClients"]?.array)
        XCTAssertFalse(builtIns.isEmpty)
        let codex = try XCTUnwrap(builtIns.first { $0["id"] == .string("codex") })
        XCTAssertEqual(codex["enabled"], .bool(true))
        XCTAssertGreaterThan(codex["ruleCount"]?.int ?? 0, 0)
        XCTAssertTrue(codex["tempSignatures"]?.array?.contains(.string("codex-*")) == true)
        XCTAssertFalse(codex["rules"]?.array?.isEmpty ?? true)

        // 2. Scan detects codex while enabled
        let firstScan = try await client1.scan()
        let firstClients = try await client1.call("clients.list", ["scanId": firstScan])
        let firstIDs = firstClients["clients"]?.array?.compactMap { $0["id"]?.string } ?? []
        XCTAssertTrue(firstIDs.contains("codex"))

        // 3. Disable built-in codex via plugins.setEnabled
        let toggleOff = try await client1.call("plugins.setEnabled", [
            "id": .string("codex"),
            "enabled": .bool(false)
        ])
        XCTAssertEqual(toggleOff["builtInClient"]?["id"], .string("codex"))
        XCTAssertEqual(toggleOff["builtInClient"]?["enabled"], .bool(false))

        // Next scan excludes codex
        let secondScan = try await client1.scan()
        let secondClients = try await client1.call("clients.list", ["scanId": secondScan])
        let secondIDs = secondClients["clients"]?.array?.compactMap { $0["id"]?.string } ?? []
        XCTAssertFalse(secondIDs.contains("codex"))

        // 4. Fresh SidecarServer instance loads persisted disabledBuiltInClientIds from settings.json
        let client2 = TestClient(platform: platform)
        try await client2.handshake()
        let listAfterRestart = try await client2.call("plugins.list")
        let codexAfterRestart = try XCTUnwrap(
            listAfterRestart["builtInClients"]?.array?.first { $0["id"] == .string("codex") }
        )
        XCTAssertEqual(codexAfterRestart["enabled"], .bool(false))

        let thirdScan = try await client2.scan()
        let thirdClients = try await client2.call("clients.list", ["scanId": thirdScan])
        let thirdIDs = thirdClients["clients"]?.array?.compactMap { $0["id"]?.string } ?? []
        XCTAssertFalse(thirdIDs.contains("codex"))

        // 5. Re-enable codex and confirm it is scanned again
        let toggleOn = try await client2.call("plugins.setEnabled", [
            "id": .string("codex"),
            "enabled": .bool(true)
        ])
        XCTAssertEqual(toggleOn["builtInClient"]?["enabled"], .bool(true))
        let fourthScan = try await client2.scan()
        let fourthClients = try await client2.call("clients.list", ["scanId": fourthScan])
        let fourthIDs = fourthClients["clients"]?.array?.compactMap { $0["id"]?.string } ?? []
        XCTAssertTrue(fourthIDs.contains("codex"))
    }

    func testSafeBucketsAndSelectSafeBucketsMatchExactly() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("AICleanerSafeBuckets-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let dataDir = root.appendingPathComponent("data", isDirectory: true)
        let trashDir = root.appendingPathComponent("trash", isDirectory: true)
        let cacheDir = root.appendingPathComponent("cache", isDirectory: true)
        let logsDir = root.appendingPathComponent("logs", isDirectory: true)
        let sessionsDir = root.appendingPathComponent("sessions", isDirectory: true)
        let protectedDir = root.appendingPathComponent("protected", isDirectory: true)
        for dir in [dataDir, trashDir, cacheDir, logsDir, sessionsDir, protectedDir] {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }

        let cacheBytes = Data("cache-bytes".utf8) // 11 bytes
        let logBytes = Data("log-msg".utf8) // 7 bytes
        let sessionBytes = Data("{\"msg\":\"hi\"}\n".utf8) // 13 bytes
        let protectedBytes = Data("secret123".utf8) // 9 bytes
        try cacheBytes.write(to: cacheDir.appendingPathComponent("entry.bin"))
        try logBytes.write(to: logsDir.appendingPathComponent("debug.log"))
        try sessionBytes.write(to: sessionsDir.appendingPathComponent("chat.jsonl"))
        try protectedBytes.write(to: protectedDir.appendingPathComponent("auth.json"))

        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            homeDirectory: root,
            userDataDirectory: dataDir,
            mockTrashDirectory: trashDir
        )
        let profile = AIClientProfile(
            id: "safe-test-client",
            name: "Safe Test Client",
            symbolName: "folder",
            accentToken: "custom",
            description: "Safe buckets test fixture",
            protectedSummary: "",
            rules: [
                ScanRule(
                    id: "safe-cache",
                    displayName: "Cache",
                    path: cacheDir.path,
                    category: .cache,
                    mode: .children,
                    recommendation: .recommended,
                    explanation: "Test cache"
                ),
                ScanRule(
                    id: "safe-logs",
                    displayName: "Logs",
                    path: logsDir.path,
                    category: .logs,
                    mode: .children,
                    recommendation: .recommended,
                    explanation: "Test logs"
                ),
                ScanRule(
                    id: "safe-sessions",
                    displayName: "Sessions",
                    path: sessionsDir.path,
                    category: .sessions,
                    mode: .children,
                    recommendation: .reviewSuggested,
                    explanation: "Test sessions",
                    isSessionArchive: true
                ),
                ScanRule(
                    id: "safe-protected",
                    displayName: "Protected",
                    path: protectedDir.path,
                    category: .protectedData,
                    mode: .directory,
                    recommendation: .notRecommended,
                    explanation: "Test protected"
                )
            ]
        )
        let scanner = ScanEngine(builtInProfiles: [profile], systemTempRoot: nil, platform: platform)
        let client = TestClient(platform: platform, scanner: scanner)
        try await client.handshake()
        let scanID = try await client.scan()

        let summary = try await client.call("report.summary", ["scanId": scanID])
        let buckets = try XCTUnwrap(summary["safeBuckets"]?.array)
        XCTAssertEqual(buckets.compactMap { $0["category"]?.string }, ["cache", "logs"])
        XCTAssertEqual(summary["preservedSessionCount"]?.int, 1)

        let allCategories = buckets.compactMap { $0["category"]?.string }
        let sel = try await client.call("selection.apply", [
            "scanId": scanID,
            "op": .string("selectSafeBuckets"),
            "scope": .object(["kind": .string("all")]),
            "categories": .array(allCategories.map(RPCValue.string))
        ])
        let expectedBytes = buckets.reduce(Int64(0)) { total, bucket in
            guard case .integer(let bytes)? = bucket["totalBytes"] else { return total }
            return total + bytes
        }
        let expectedCount = buckets.reduce(0) { $0 + ($1["itemCount"]?.int ?? 0) }
        XCTAssertEqual(expectedBytes, Int64(cacheBytes.count + logBytes.count))
        XCTAssertEqual(expectedCount, 2)
        XCTAssertEqual(sel["selectedBytes"], .integer(expectedBytes))
        XCTAssertEqual(sel["selectedCount"], .count(expectedCount))
        XCTAssertEqual(sel["hasNotRecommended"], .bool(false))
        XCTAssertEqual(sel["hasReviewSuggested"], .bool(false))

        // Subset selection replaces previous selection strictly with matching safe bucket items
        let cacheOnly = try await client.call("selection.apply", [
            "scanId": scanID,
            "op": .string("selectSafeBuckets"),
            "scope": .object(["kind": .string("all")]),
            "categories": .array([.string("cache")])
        ])
        XCTAssertEqual(cacheOnly["selectedBytes"], .integer(Int64(cacheBytes.count)))
        XCTAssertEqual(cacheOnly["selectedCount"], .count(1))
        XCTAssertEqual(cacheOnly["hasReviewSuggested"], .bool(false))

        // Empty categories clears selection
        let emptySel = try await client.call("selection.apply", [
            "scanId": scanID,
            "op": .string("selectSafeBuckets"),
            "scope": .object(["kind": .string("all")]),
            "categories": .array([])
        ])
        XCTAssertEqual(emptySel["selectedCount"], .count(0))
        XCTAssertEqual(emptySel["selectedBytes"], .integer(0))

        // Missing or invalid categories rejected
        try await client.expectError(-32602, from: "selection.apply", [
            "scanId": scanID,
            "op": .string("selectSafeBuckets"),
            "scope": .object(["kind": .string("all")])
        ])
        try await client.expectError(-32602, from: "selection.apply", [
            "scanId": scanID,
            "op": .string("selectSafeBuckets"),
            "scope": .object(["kind": .string("all")]),
            "categories": .array([.string("notACategory")])
        ])

        // Selecting reviewSuggested session sets hasReviewSuggested = true
        let reviewSel = try await client.call("selection.apply", [
            "scanId": scanID,
            "op": .string("selectSection"),
            "scope": .object(["kind": .string("all")]),
            "recommendation": .string("reviewSuggested")
        ])
        XCTAssertEqual(reviewSel["selectedCount"], .count(1))
        XCTAssertEqual(reviewSel["hasReviewSuggested"], .bool(true))
        XCTAssertEqual(reviewSel["hasNotRecommended"], .bool(false))
    }
}

private struct Fixture {
    let root: URL
    let file: URL
    let trash: URL
    let platform: SandboxPlatformAdapter
    let client: TestClient

    init(
        nativeTrash: Bool = false,
        includeParentDirectory: Bool = false,
        identityOverride: (@Sendable (URL) throws -> FileIdentity?)? = nil
    ) throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("AICleanerSidecar-\(UUID())")
        let directory = root.appendingPathComponent("cache", isDirectory: true)
        let filename = nativeTrash ? "AICleaner-CI-\(UUID().uuidString).bin" : "sample.bin"
        let file = directory.appendingPathComponent(filename)
        let trash = root.appendingPathComponent("recycle", isDirectory: true)
        let nativePerformer: (@Sendable (URL) throws -> TrashOutcome)?
        if nativeTrash {
            #if os(Linux)
            nativePerformer = { try LinuxTrash.move($0, dataHome: trash, platform: HostPlatformAdapter.shared) }
            #else
            nativePerformer = { try HostPlatformAdapter.shared.moveToTrash($0) }
            #endif
        } else {
            nativePerformer = nil
        }
        let dataDir = root.appendingPathComponent("data", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
        try Data("payload".utf8).write(to: file)
        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            homeDirectory: root,
            userDataDirectory: dataDir,
            identityOverride: identityOverride,
            moveToTrashOverride: nativePerformer,
            mockTrashDirectory: nativeTrash ? nil : trash
        )
        let testProfile = AIClientProfile(
            id: "test-fixture",
            name: "Test Fixture",
            symbolName: "folder",
            accentToken: "custom",
            description: "Sidecar test fixture",
            protectedSummary: "",
            rules: [
                ScanRule(
                    id: "test-fixture-cache",
                    displayName: "Cache",
                    path: directory.path,
                    category: .cache,
                    mode: .children,
                    explanation: "Test cache"
                )
            ] + (includeParentDirectory ? [
                ScanRule(
                    id: "test-fixture-whole-cache",
                    displayName: "Whole Cache",
                    path: directory.path,
                    category: .cache,
                    mode: .directory,
                    explanation: "Test whole directory"
                )
            ] : [])
        )
        let scanner = ScanEngine(builtInProfiles: [testProfile], systemTempRoot: nil, platform: platform)
        self.root = root
        self.file = file
        self.trash = trash
        self.platform = platform
        self.client = TestClient(platform: platform, scanner: scanner)
    }

    func remove() { try? FileManager.default.removeItem(at: root) }
}

private struct WaitingScanner: ScanPerforming {
    let homeDirectory: URL
    let safetyGuard: SafetyGuard

    init(platform: any PlatformAdapter) {
        homeDirectory = platform.homeDirectory
        safetyGuard = SafetyGuard(platform: platform)
    }

    func scan(excludedItems: [ExcludedItemRecord], now: Date?) -> ScanReport {
        scan(excludedItems: excludedItems, now: now, onProgress: nil, isCancelled: { Task.isCancelled })
    }

    func scan(
        excludedItems: [ExcludedItemRecord],
        now: Date?,
        onProgress: ScanProgressHandler?,
        isCancelled: @escaping @Sendable () -> Bool
    ) -> ScanReport {
        let deadline = ContinuousClock.now + .seconds(5)
        while !isCancelled() && ContinuousClock.now < deadline {
            Thread.sleep(forTimeInterval: 0.01)
        }
        return ScanReport(scannedAt: Date(), clientSummaries: [], totalBuiltInProfilesCount: 0,
                          detectedBuiltInClientsCount: 0, skippedProtectedCount: 0)
    }
}

private final class TestClient {
    let server: SidecarServer
    let messages = CoreLock<[RPCValue]>(initialState: [])
    private var nextID: Int64 = 0

    init(platform: any PlatformAdapter, scanner: (any ScanPerforming)? = nil,
         extensionMethods: [String: SidecarExtensionHandler] = [:],
         legacyAppearance: @escaping @Sendable () -> AppearanceMode? = { nil },
         launcher: (any ProcessLaunching)? = nil) {
        let messages = self.messages
        server = SidecarServer(platform: platform, scanner: scanner, legacyAppearance: legacyAppearance,
                               extensionMethods: extensionMethods, launcher: launcher) { message in
            messages.withLock { $0.append(message) }
        }
    }

    func call(_ method: String, _ params: [String: RPCValue] = [:]) async throws -> RPCValue {
        let response = try await request(method, params)
        return try XCTUnwrap(response["result"], "Expected result for \(method), got \(response)")
    }

    @discardableResult
    func expectError(_ code: Int64, from method: String, _ params: [String: RPCValue] = [:]) async throws -> RPCValue {
        let response = try await request(method, params)
        XCTAssertEqual(response["error"]?["code"], .integer(code), "Method: \(method)")
        return try XCTUnwrap(response["error"], "Expected error for \(method), got \(response)")
    }

    func handshake() async throws {
        _ = try await call("core.handshake", ["protocolVersion": .string("1.0")])
    }

    func scan() async throws -> RPCValue {
        _ = try await call("core.handshake", ["protocolVersion": .string("1.0")])
        let started = try await call("scan.start")
        let scanID = try XCTUnwrap(started["scanId"])
        let completed = try await completedScan(scanID)
        XCTAssertEqual(completed["status"], .string("completed"), "\(completed)")
        return scanID
    }

    func firstItem(_ scanID: RPCValue) async throws -> RPCValue {
        let result = try await call("items.query", ["scanId": scanID, "limit": .integer(1)])
        return try XCTUnwrap(result["items"]?.array?.first)
    }

    func completedScan(_ scanID: RPCValue) async throws -> RPCValue {
        let deadline = ContinuousClock.now + .seconds(10)
        while ContinuousClock.now < deadline {
            let completed = messages.withLock { messages in
                messages.first { $0["method"] == .string("scan.completed") && $0["params"]?["scanId"] == scanID }
            }
            if let params = completed?["params"] { return params }
            try await Task.sleep(for: .milliseconds(10))
        }
        return try XCTUnwrap(nil, "Timed out waiting for scan.completed")
    }

    private func request(_ method: String, _ params: [String: RPCValue]) async throws -> RPCValue {
        nextID += 1
        let id = RPCValue.integer(nextID)
        let request: RPCValue = .object(["jsonrpc": .string("2.0"), "id": id,
                                         "method": .string(method), "params": .object(params)])
        _ = await server.receive(String(decoding: try JSONEncoder().encode(request), as: UTF8.self))
        return try XCTUnwrap(messages.withLock { $0.first { $0["id"] == id } })
    }
}

// MARK: - Property 3: settings round trip and partial patch

/// Deterministic SplitMix64 generator so every failing iteration can be reproduced from its seed.
private struct SplitMix64: RandomNumberGenerator {
    private var state: UInt64

    init(seed: UInt64) { state = seed }

    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D4_9EE1_3505_F6EB
        return z ^ (z >> 31)
    }
}

private struct SettingsSample {
    var appearanceMode: AppearanceMode
    var themeId: ThemeID
    var seasonalPromptYear: Int?

    var expected: SidecarSettings {
        SidecarSettings(appearanceMode: appearanceMode, themeId: themeId, seasonalPromptYear: seasonalPromptYear)
    }

    static func random(using rng: inout SplitMix64) -> SettingsSample {
        let modes: [AppearanceMode] = [.light, .dark, .system]
        let themes: [ThemeID] = [.default, .kiroween]
        // Year is absent about a third of the time; present values cover the full 2000...9999 range.
        let year: Int? = Int.random(in: 0..<3, using: &rng) == 0 ? nil : Int.random(in: 2000...9999, using: &rng)
        return SettingsSample(appearanceMode: modes.randomElement(using: &rng)!,
                              themeId: themes.randomElement(using: &rng)!,
                              seasonalPromptYear: year)
    }

    var params: [String: RPCValue] {
        var params: [String: RPCValue] = ["appearanceMode": .string(appearanceMode.rawValue),
                                           "themeId": .string(themeId.rawValue)]
        if let seasonalPromptYear { params["seasonalPromptYear"] = .integer(Int64(seasonalPromptYear)) }
        return params
    }
}

extension SidecarFlowTests {
    private static let propertyIterations = 200
    private static let propertyRPCIterations = 25
    private static let propertyBaseSeed: UInt64 = 0x5EED_0003_7A3E

    // Feature: theme-system-and-motion-redesign, Property 3
    // Validates: Requirements 5.9, 5.10, 5.13
    func testProperty3SettingsStoreRoundTripAndPartialPatch() throws {
        for iteration in 0..<Self.propertyIterations {
            let seed = Self.propertyBaseSeed &+ UInt64(iteration)
            let context = "Property 3 [seed=\(seed), iteration=\(iteration)]"
            var rng = SplitMix64(seed: seed)
            let directory = FileManager.default.temporaryDirectory
                .appendingPathComponent("AICleanerSettingsProperty-\(UUID())", isDirectory: true)
            defer { try? FileManager.default.removeItem(at: directory) }

            // Round trip: update(all supplied fields) then load returns an equal value, also from a new store instance.
            let sample = SettingsSample.random(using: &rng)
            let written = try SettingsStore(directory: directory).update(
                appearanceMode: sample.appearanceMode, themeId: sample.themeId,
                seasonalPromptYear: sample.seasonalPromptYear)
            XCTAssertEqual(written, sample.expected, context)
            XCTAssertEqual(try SettingsStore(directory: directory).load(), sample.expected, context)

            // Partial patch: only appearanceMode supplied leaves themeId and seasonalPromptYear unchanged.
            let newMode = [AppearanceMode.light, .dark, .system].randomElement(using: &rng)!
            let patched = try SettingsStore(directory: directory).update(appearanceMode: newMode)
            let expectedPatched = SidecarSettings(appearanceMode: newMode, themeId: sample.themeId,
                                                  seasonalPromptYear: sample.seasonalPromptYear)
            XCTAssertEqual(patched, expectedPatched, context)
            XCTAssertEqual(patched.themeId, sample.themeId, context)
            XCTAssertEqual(patched.seasonalPromptYear, sample.seasonalPromptYear, context)
            XCTAssertEqual(try SettingsStore(directory: directory).load(), expectedPatched, context)
        }
    }

    // Feature: theme-system-and-motion-redesign, Property 3
    // Validates: Requirements 5.9, 5.10, 5.13
    func testProperty3SettingsRPCRoundTripAndPartialPatch() async throws {
        for iteration in 0..<Self.propertyRPCIterations {
            let seed = Self.propertyBaseSeed &+ 1_000 &+ UInt64(iteration)
            let context = "Property 3 (RPC) [seed=\(seed), iteration=\(iteration)]"
            var rng = SplitMix64(seed: seed)
            let fixture = try Fixture()
            defer { fixture.remove() }
            let client = fixture.client
            try await client.handshake()

            // Round trip: settings.set then settings.get return the same, equal-to-input value.
            let sample = SettingsSample.random(using: &rng)
            let written = try await client.call("settings.set", sample.params)
            let read = try await client.call("settings.get")
            XCTAssertEqual(read, written, context)
            XCTAssertEqual(read["appearanceMode"], .string(sample.appearanceMode.rawValue), context)
            XCTAssertEqual(read["themeId"], .string(sample.themeId.rawValue), context)
            XCTAssertEqual(read["seasonalPromptYear"],
                           sample.seasonalPromptYear.map { .integer(Int64($0)) } ?? .null, context)

            // Legacy-shaped patch ({ appearanceMode } only) leaves themeId and seasonalPromptYear unchanged.
            let newMode = [AppearanceMode.light, .dark, .system].randomElement(using: &rng)!
            let patched = try await client.call("settings.set", ["appearanceMode": .string(newMode.rawValue)])
            XCTAssertEqual(patched["appearanceMode"], .string(newMode.rawValue), context)
            XCTAssertEqual(patched["themeId"], read["themeId"], context)
            XCTAssertEqual(patched["seasonalPromptYear"], read["seasonalPromptYear"], context)
            let reread = try await client.call("settings.get")
            XCTAssertEqual(reread, patched, context)
            let persisted = try SettingsStore(directory: fixture.platform.userDataDirectory()).load()
            XCTAssertEqual(persisted, SidecarSettings(appearanceMode: newMode, themeId: sample.themeId,
                                                      seasonalPromptYear: sample.seasonalPromptYear), context)
        }
    }
}

// MARK: - Property 4: lenient settings file decoding

/// A generated settings.json: valid `appearanceMode`, `themeId` missing or an arbitrary string,
/// `seasonalPromptYear` missing or a valid integer, plus unrelated extra keys.
private struct LenientSettingsFileSample {
    var appearanceMode: AppearanceMode
    var themeId: String?
    var seasonalPromptYear: Int?
    var extras: [String: Any]

    var expectedThemeId: ThemeID {
        themeId.flatMap { ThemeID(rawValue: $0) } ?? .default
    }

    /// Serialized with JSONSerialization so arbitrary unicode / control characters are escaped correctly.
    func jsonData() throws -> Data {
        var object = extras
        object["appearanceMode"] = appearanceMode.rawValue
        if let themeId { object["themeId"] = themeId }
        if let seasonalPromptYear { object["seasonalPromptYear"] = seasonalPromptYear }
        return try JSONSerialization.data(withJSONObject: object)
    }

    static func random(using rng: inout SplitMix64) -> LenientSettingsFileSample {
        let modes: [AppearanceMode] = [.light, .dark, .system]
        let year: Int? = Int.random(in: 0..<3, using: &rng) == 0 ? nil : Int.random(in: 2000...9999, using: &rng)
        return LenientSettingsFileSample(appearanceMode: modes.randomElement(using: &rng)!,
                                         themeId: randomThemeId(using: &rng),
                                         seasonalPromptYear: year,
                                         extras: randomExtras(using: &rng))
    }

    /// nil (key missing) about a quarter of the time, otherwise one of several string families.
    private static func randomThemeId(using rng: inout SplitMix64) -> String? {
        switch Int.random(in: 0..<10, using: &rng) {
        case 0, 1: return nil
        case 2: return "default"
        case 3: return "kiroween"
        case 4: return ["Kiroween", "KIROWEEN", "Default", "DEFAULT", "kiroWeen"].randomElement(using: &rng)!
        case 5: return ["", " ", " kiroween", "default ", "kiroween\n", "kiro ween", "\0"].randomElement(using: &rng)!
        case 6:
            let pool = ["🎃", "万圣节", "ハロウィン", "é", "e\u{301}", "Ω", "👻🕸️", "ক", "\u{202E}", "🇨🇳"]
            return (0..<Int.random(in: 1...6, using: &rng)).map { _ in pool.randomElement(using: &rng)! }.joined()
        case 7:
            let alphabet = Array("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_./\\\"' ")
            let length = Int.random(in: 1...40, using: &rng)
            return String((0..<length).map { _ in alphabet.randomElement(using: &rng)! })
        case 8:
            let unit = ["kiroween", "x", "🎃", "default"].randomElement(using: &rng)!
            return String(repeating: unit, count: Int.random(in: 500...5_000, using: &rng))
        default: return "halloween-\(Int.random(in: 2000...2999, using: &rng))"
        }
    }

    private static func randomExtras(using rng: inout SplitMix64) -> [String: Any] {
        var extras: [String: Any] = [:]
        for index in 0..<Int.random(in: 0...4, using: &rng) {
            let key = "extra\(index)-\(Int.random(in: 0..<1_000, using: &rng))"
            switch Int.random(in: 0..<6, using: &rng) {
            case 0: extras[key] = Int.random(in: -1_000...1_000, using: &rng)
            case 1: extras[key] = Bool.random(using: &rng)
            case 2: extras[key] = "value-\(Int.random(in: 0..<100, using: &rng))"
            case 3: extras[key] = NSNull()
            case 4: extras[key] = [Int.random(in: 0..<10, using: &rng), Int.random(in: 0..<10, using: &rng)]
            default: extras[key] = ["nested": "🎃", "n": Int.random(in: 0..<10, using: &rng)] as [String: Any]
            }
        }
        return extras
    }
}

extension SidecarFlowTests {
    private static let lenientBaseSeed: UInt64 = 0x5EED_0004_7A3E

    // Feature: theme-system-and-motion-redesign, Property 4
    // Validates: Requirements 5.3, 5.4, 5.5
    func testProperty4LenientSettingsFileDecodingInStore() throws {
        for iteration in 0..<Self.propertyIterations {
            let seed = Self.lenientBaseSeed &+ UInt64(iteration)
            var rng = SplitMix64(seed: seed)
            let sample = LenientSettingsFileSample.random(using: &rng)
            let context = "Property 4 [seed=\(seed), iteration=\(iteration), themeId=\(sample.themeId.map { String($0.prefix(40)) } ?? "<missing>"), year=\(String(describing: sample.seasonalPromptYear))]"
            let directory = FileManager.default.temporaryDirectory
                .appendingPathComponent("AICleanerSettingsProperty4-\(UUID())", isDirectory: true)
            defer { try? FileManager.default.removeItem(at: directory) }
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let fileURL = directory.appendingPathComponent("settings.json")
            let original = try sample.jsonData()
            try original.write(to: fileURL)

            let loaded: SidecarSettings
            do {
                loaded = try SettingsStore(directory: directory).load()
            } catch {
                XCTFail("\(context): load() threw \(error)")
                continue
            }
            XCTAssertEqual(loaded.appearanceMode, sample.appearanceMode, context)
            XCTAssertEqual(loaded.themeId, sample.expectedThemeId, context)
            XCTAssertEqual(loaded.seasonalPromptYear, sample.seasonalPromptYear, context)

            // The file must be left in place and untouched: no quarantine backup is created.
            let names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
            XCTAssertEqual(names, ["settings.json"], "\(context): unexpected directory contents \(names)")
            XCTAssertEqual(try Data(contentsOf: fileURL), original, context)
        }
    }

    // Feature: theme-system-and-motion-redesign, Property 4
    // Validates: Requirements 5.3, 5.4, 5.5
    func testProperty4LenientSettingsFileDecodingThroughSettingsGet() async throws {
        for iteration in 0..<Self.propertyRPCIterations {
            let seed = Self.lenientBaseSeed &+ 1_000 &+ UInt64(iteration)
            var rng = SplitMix64(seed: seed)
            let sample = LenientSettingsFileSample.random(using: &rng)
            let context = "Property 4 (RPC) [seed=\(seed), iteration=\(iteration), themeId=\(sample.themeId.map { String($0.prefix(40)) } ?? "<missing>"), year=\(String(describing: sample.seasonalPromptYear))]"
            let fixture = try Fixture()
            defer { fixture.remove() }
            let dataDirectory = fixture.platform.userDataDirectory()
            try FileManager.default.createDirectory(at: dataDirectory, withIntermediateDirectories: true)
            try sample.jsonData().write(to: dataDirectory.appendingPathComponent("settings.json"))
            try await fixture.client.handshake()

            // call() fails the test if the response is an error (e.g. -32021 STORAGE_CORRUPT).
            let settings = try await fixture.client.call("settings.get")
            XCTAssertEqual(settings["appearanceMode"], .string(sample.appearanceMode.rawValue), context)
            XCTAssertEqual(settings["themeId"], .string(sample.expectedThemeId.rawValue), context)
            XCTAssertEqual(settings["seasonalPromptYear"],
                           sample.seasonalPromptYear.map { .integer(Int64($0)) } ?? .null, context)
            let names = try FileManager.default.contentsOfDirectory(atPath: dataDirectory.path)
            XCTAssertFalse(names.contains { $0.hasPrefix("settings.corrupt-") }, "\(context): \(names)")
        }
    }

    func testRepoRootsCRUDAndWorktreesScopeQuery() async throws {
        #if os(Windows)
        let gitCandidates = ["C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Program Files (x86)\\Git\\cmd\\git.exe"]
        #else
        let gitCandidates = ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git", "/bin/git"]
        #endif
        guard let gitPath = gitCandidates.first(where: FileManager.default.isExecutableFile(atPath:)) else {
            throw XCTSkip("Git is required for worktree sidecar tests")
        }
        let gitExecutable = URL(fileURLWithPath: gitPath)

        let fixture = try Fixture()
        defer { fixture.remove() }
        let workspace = fixture.root.appendingPathComponent("workspace", isDirectory: true)
        let repo = workspace.appendingPathComponent("sample-repo", isDirectory: true)
        try FileManager.default.createDirectory(at: repo, withIntermediateDirectories: true)

        func runGit(_ args: [String]) throws {
            let env = ProcessInfo.processInfo.environment.merging([
                "GIT_AUTHOR_NAME": "Test",
                "GIT_AUTHOR_EMAIL": "test@example.com",
                "GIT_COMMITTER_NAME": "Test",
                "GIT_COMMITTER_EMAIL": "test@example.com",
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_CONFIG_GLOBAL": PlatformPath.fileSystemPath(for: fixture.root.appendingPathComponent("gitconfig"))
            ]) { _, new in new }
            let result = try XCTUnwrap(SystemProcessLauncher().run(
                executable: gitExecutable,
                arguments: ["-C", PlatformPath.fileSystemPath(for: repo)] + args,
                environment: env,
                timeout: 15,
                outputLimit: 4096
            ))
            guard result.succeeded else { throw NSError(domain: result.standardError, code: 1) }
        }

        try runGit(["init", "-b", "main"])
        try Data("hello".utf8).write(to: repo.appendingPathComponent("README.md"))
        try runGit(["add", "README.md"])
        try runGit(["commit", "-m", "init"])
        let wtURL = repo.appendingPathComponent(".claude/worktrees/sidecar-wt", isDirectory: true)
        try runGit(["worktree", "add", "-b", "sidecar-wt", PlatformPath.fileSystemPath(for: wtURL)])

        let claude = AIClientProfile(
            id: "claude-code", name: "Claude Code", symbolName: "terminal", accentToken: "claude",
            description: "Claude", protectedSummary: "Protected", rules: [],
            repoWorktreePaths: [".claude/worktrees"]
        )
        let scanner = ScanEngine(homeDirectory: fixture.root, builtInProfiles: [claude], systemTempRoot: nil, platform: fixture.platform)
        let client = TestClient(platform: fixture.platform, scanner: scanner)
        try await client.handshake()

        // 1. Validate blocked home root vs allowed workspace root
        let homeValidation = try await client.call("repoRoots.validate", ["path": .string(PlatformPath.fileSystemPath(for: fixture.root))])
        XCTAssertEqual(homeValidation["allowed"], .bool(false))
        let workspacePath = PlatformPath.fileSystemPath(for: workspace)
        let okValidation = try await client.call("repoRoots.validate", ["path": .string(workspacePath)])
        XCTAssertEqual(okValidation["allowed"], .bool(true))

        // 2. Add repoRoot and list it with status
        let added = try await client.call("repoRoots.add", ["path": .string(workspacePath), "displayName": .string("My Workspace")])
        let rootID = try XCTUnwrap(added["root"]?["id"]?.string)
        let listed = try await client.call("repoRoots.list")
        XCTAssertEqual(listed["roots"]?.array?.count, 1)
        XCTAssertEqual(listed["statuses"]?[rootID], .bool(true))

        // Duplicate add fails with INVALID_PATH (-32011)
        try await client.expectError(-32011, from: "repoRoots.add", ["path": .string(workspacePath)])

        // 3. Scan discovers worktree via repoRoot, summary reports worktreeCount/worktreeSizeBytes, and scope=worktrees returns only worktrees
        let started = try await client.call("scan.start")
        let scanID = try XCTUnwrap(started["scanId"])
        let completed = try await client.completedScan(scanID)
        XCTAssertEqual(completed["status"], .string("completed"))
        XCTAssertEqual(completed["summary"]?["worktreeCount"]?.int, 1)
        XCTAssertGreaterThan(completed["summary"]?["worktreeSizeBytes"]?.int ?? 0, 0)

        let wtQuery = try await client.call("items.query", [
            "scanId": scanID,
            "scope": .object(["kind": .string("worktrees")])
        ])
        XCTAssertEqual(wtQuery["total"]?.int, 1)
        let wtItem = try XCTUnwrap(wtQuery["items"]?.array?.first)
        XCTAssertEqual(wtItem["fileName"], .string("sidecar-wt"))
        XCTAssertEqual(wtItem["isWorktree"], .bool(true))
        XCTAssertEqual(wtItem["sourceBadgeKey"], .string("repoWorktree"))

        // 4. Remove repoRoot and confirm list is empty
        let removed = try await client.call("repoRoots.remove", ["id": .string(rootID)])
        XCTAssertEqual(removed["roots"]?.array?.count, 0)
    }

    func testInventoryListAndResolvePath() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let fm = FileManager.default

        // 1. Real skill in ~/.agents/skills + live symlink mount + dangling symlink in ~/.claude/skills
        let sharedSkillDir = fixture.root.appendingPathComponent(".agents/skills/shared-skill", isDirectory: true)
        try fm.createDirectory(at: sharedSkillDir, withIntermediateDirectories: true)
        let skillMD = """
        ---
        name: shared-skill
        description: Shared test skill
        version: 1.0.0
        ---
        # Shared Skill
        """
        try Data(skillMD.utf8).write(to: sharedSkillDir.appendingPathComponent("SKILL.md"))

        let claudeSkillsDir = fixture.root.appendingPathComponent(".claude/skills", isDirectory: true)
        try fm.createDirectory(at: claudeSkillsDir, withIntermediateDirectories: true)
        let liveMountURL = claudeSkillsDir.appendingPathComponent("shared-skill")
        try fm.createSymbolicLink(atPath: liveMountURL.path, withDestinationPath: sharedSkillDir.path)

        let danglingMountURL = claudeSkillsDir.appendingPathComponent("broken-link")
        try fm.createSymbolicLink(atPath: danglingMountURL.path, withDestinationPath: "../does-not-exist-skill")

        // 2. Make ~/.cursor/skills a regular file so Gate 3 rejects it into rejectedSources.
        //    `cursor` declares a `skillsRoot` on macOS / Windows / Linux, unlike `codex` (macOS only so far).
        let cursorDir = fixture.root.appendingPathComponent(".cursor", isDirectory: true)
        try fm.createDirectory(at: cursorDir, withIntermediateDirectories: true)
        try Data("not a directory".utf8).write(to: cursorDir.appendingPathComponent("skills"))

        let client = fixture.client
        let handshake = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        XCTAssertTrue(handshake["capabilities"]?.array?.contains(.string("inventory")) == true)

        // Extra params on inventory.list must be rejected
        try await client.expectError(-32602, from: "inventory.list", ["extra": .bool(true)])

        let list1 = try await client.call("inventory.list")
        XCTAssertEqual(list1["revision"], .integer(1))
        XCTAssertNotNil(list1["generatedAt"]?.string)
        XCTAssertEqual(list1["mcpServers"]?.array?.count, 0)

        let sources = try XCTUnwrap(list1["sources"]?.array)
        XCTAssertFalse(sources.isEmpty)

        let rejectedSources = try XCTUnwrap(list1["rejectedSources"]?.array)
        XCTAssertTrue(
            rejectedSources.contains { $0["clientId"] == .string("cursor") && $0["kind"] == .string("skillsRoot") },
            "Expected ~/.cursor/skills regular file to appear in rejectedSources: \(rejectedSources)"
        )

        let entities = try XCTUnwrap(list1["skillEntities"]?.array)
        let sharedEntity = try XCTUnwrap(entities.first { $0["name"] == .string("shared-skill") })
        let entityID = try XCTUnwrap(sharedEntity["entryId"]?.string)
        XCTAssertEqual(sharedEntity["clientId"], .string("agents"))
        XCTAssertEqual(sharedEntity["description"], .string("Shared test skill"))
        XCTAssertEqual(sharedEntity["version"], .string("1.0.0"))
        XCTAssertEqual(sharedEntity["dependentMountCount"], .integer(1))
        let mounts = try XCTUnwrap(sharedEntity["mounts"]?.array)
        XCTAssertEqual(mounts.count, 1)
        let liveMountID = try XCTUnwrap(mounts.first?["entryId"]?.string)

        let unlinked = try XCTUnwrap(list1["unlinkedMounts"]?.array)
        let broken = try XCTUnwrap(unlinked.first { $0["name"] == .string("broken-link") })
        let brokenID = try XCTUnwrap(broken["entryId"]?.string)
        XCTAssertEqual(broken["kind"], .string("dangling"))

        let groups = try XCTUnwrap(list1["groups"]?.array)
        let sharedGroup = try XCTUnwrap(groups.first { $0["name"] == .string("shared-skill") })
        XCTAssertEqual(sharedGroup["kind"], .string("sharedMounts"))

        // Resolve valid entry IDs (entity, live mount, unlinked mount)
        let resolvedEntity = try await client.call("inventory.resolvePath", ["entryId": .string(entityID)])
        XCTAssertEqual(
            PlatformPath.normalize(try XCTUnwrap(resolvedEntity["path"]?.string)),
            PlatformPath.normalize(sharedSkillDir)
        )

        let resolvedMount = try await client.call("inventory.resolvePath", ["entryId": .string(liveMountID)])
        XCTAssertEqual(
            PlatformPath.normalize(try XCTUnwrap(resolvedMount["path"]?.string)),
            PlatformPath.normalize(liveMountURL)
        )

        let resolvedBroken = try await client.call("inventory.resolvePath", ["entryId": .string(brokenID)])
        XCTAssertEqual(
            PlatformPath.normalize(try XCTUnwrap(resolvedBroken["path"]?.string)),
            PlatformPath.normalize(danglingMountURL)
        )

        // Reject unknown, empty, or extra params on inventory.resolvePath
        try await client.expectError(-32602, from: "inventory.resolvePath", ["entryId": .string("unknown-entry-id")])
        try await client.expectError(-32602, from: "inventory.resolvePath", ["entryId": .string("")])
        try await client.expectError(-32602, from: "inventory.resolvePath", ["entryId": .string(entityID), "extra": .bool(true)])
        try await client.expectError(-32602, from: "inventory.resolvePath", [:])

        // Second inventory.list increments revision
        let list2 = try await client.call("inventory.list")
        XCTAssertEqual(list2["revision"], .integer(2))
    }

    private static let duplicateSkillContent = "---\nname: dupe\ndescription: Dup\n---\n# Dup\n"

    /// Two identical copies under the fixture home → one `duplicateCopies` group with one removable member.
    private func seedDuplicateCopies(_ fixture: Fixture) throws {
        let fm = FileManager.default
        for rel in [".claude/skills/dupe", ".cursor/skills/dupe"] {
            let dir = fixture.root.appendingPathComponent(rel, isDirectory: true)
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            try Data(Self.duplicateSkillContent.utf8).write(to: dir.appendingPathComponent("SKILL.md"))
        }
    }

    func testInventoryPreviewRejectsBadIDs() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try seedDuplicateCopies(fixture)
        let client = fixture.client
        _ = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        let list = try await client.call("inventory.list")
        let group = try XCTUnwrap(list["groups"]?.array?.first { $0["kind"] == .string("duplicateCopies") })
        let removable = try XCTUnwrap(group["removableEntityIds"]?.array?.compactMap(\.string).first)
        let kept = try XCTUnwrap(group["keptEntityId"]?.string)

        try await client.expectError(-32602, from: "inventory.preview", ["entryIds": .array([])])
        try await client.expectError(-32602, from: "inventory.preview", ["entryIds": .array([.string("nope")])])
        try await client.expectError(-32602, from: "inventory.preview", ["entryIds": .array([.string(kept)])])
        try await client.expectError(-32602, from: "inventory.preview", ["entryIds": .array([.string(removable), .string(removable)])])
        try await client.expectError(-32602, from: "inventory.preview", ["entryIds": .array([.string(removable)]), "extra": .bool(true)])
    }

    func testInventoryPreviewAndExecuteHappyPath() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try seedDuplicateCopies(fixture)
        let expectedBytes = Int64(Self.duplicateSkillContent.utf8.count)
        #if !os(Windows)
        let fm = FileManager.default
        _ = try fm.createDirectory(at: fixture.root.appendingPathComponent(".agents/skills", isDirectory: true), withIntermediateDirectories: true)
        let claudeSkills = fixture.root.appendingPathComponent(".claude/skills", isDirectory: true)
        try fm.createDirectory(at: claudeSkills, withIntermediateDirectories: true)
        let brokenURL = claudeSkills.appendingPathComponent("broken")
        try fm.createSymbolicLink(atPath: brokenURL.path, withDestinationPath: "../../.agents/skills/missing-skill")
        #endif
        let client = fixture.client
        _ = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        let list = try await client.call("inventory.list")
        let group = try XCTUnwrap(list["groups"]?.array?.first { $0["kind"] == .string("duplicateCopies") })
        var ids = try XCTUnwrap(group["removableEntityIds"]?.array?.compactMap(\.string))
        XCTAssertEqual(ids.count, 1)
        #if !os(Windows)
        let broken = try XCTUnwrap(list["unlinkedMounts"]?.array?.first { $0["name"] == .string("broken") })
        XCTAssertEqual(broken["kind"], .string("dangling"))
        XCTAssertEqual(broken["removable"], .bool(true))
        ids.append(try XCTUnwrap(broken["entryId"]?.string))
        #endif

        let preview = try await client.call("inventory.preview", ["entryIds": .array(ids.map(RPCValue.string))])
        let token = try XCTUnwrap(preview["token"]?.string)
        XCTAssertEqual(preview["revision"], list["revision"])
        let plan = try XCTUnwrap(preview["plan"]?.object)
        XCTAssertEqual(plan["removals"]?.array?.count, ids.count)
        XCTAssertEqual(plan["groups"]?.array?.count, 1)
        XCTAssertEqual(plan["skipped"]?.array?.count, 0)
        XCTAssertEqual(preview["totalBytes"], .integer(expectedBytes))

        let executed = try await client.call("inventory.execute", ["token": .string(token)])
        let result = try XCTUnwrap(executed["result"]?.object)
        let trashedItems = try XCTUnwrap(result["trashedItems"]?.array)
        XCTAssertEqual(trashedItems.count, ids.count)
        XCTAssertTrue(trashedItems.allSatisfy { $0["item"]?["isCustom"] == .bool(true) })
        XCTAssertEqual(result["freedBytes"], .integer(expectedBytes))
        XCTAssertNotNil(executed["historyRecord"])

        // Token is single-use.
        try await client.expectError(-32006, from: "inventory.execute", ["token": .string(token)])

        XCTAssertTrue(FileManager.default.fileExists(atPath: fixture.root.appendingPathComponent(".claude/skills/dupe/SKILL.md").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: fixture.root.appendingPathComponent(".cursor/skills/dupe").path))
        #if !os(Windows)
        XCTAssertNil(try? fixture.platform.identity(at: brokenURL))
        #endif
        let history = try await client.call("history.list")
        XCTAssertGreaterThan(history["records"]?.array?.count ?? 0, 0)
    }

    func testInventoryPreviewTokenInvalidatedByRelist() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try seedDuplicateCopies(fixture)
        let client = fixture.client
        _ = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        let list = try await client.call("inventory.list")
        let removable = try XCTUnwrap(
            list["groups"]?.array?.first { $0["kind"] == .string("duplicateCopies") }?["removableEntityIds"]?.array?.compactMap(\.string).first
        )
        let preview = try await client.call("inventory.preview", ["entryIds": .array([.string(removable)])])
        let token = try XCTUnwrap(preview["token"]?.string)

        _ = try await client.call("inventory.list") // bumps revision → stale token
        try await client.expectError(-32006, from: "inventory.execute", ["token": .string(token)])
        XCTAssertTrue(FileManager.default.fileExists(atPath: fixture.root.appendingPathComponent(".cursor/skills/dupe/SKILL.md").path),
                      "stale token must not move anything")
    }

    func testInventoryListIncludesMCPServersAndSkillDeps() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let fm = FileManager.default

        // 1. 带 requires.bins 的 Skill（~/.agents/skills 是内置声明的共享技能库）
        let skillDir = fixture.root.appendingPathComponent(".agents/skills/lark-thing", isDirectory: true)
        try fm.createDirectory(at: skillDir, withIntermediateDirectories: true)
        try Data("""
        ---
        name: lark-thing
        metadata:
          requires:
            bins: ["definitely-missing-lark-zz", "slow-timeout-lark-zz"]
        ---
        """.utf8).write(to: skillDir.appendingPathComponent("SKILL.md"))

        // 2. MCP 配置（~/.copilot/mcp-config.json 在 macOS/Windows/Linux 均为内置声明的 mcpConfig 源）：一个 npx stdio + 一个 http
        let copilotDir = fixture.root.appendingPathComponent(".copilot", isDirectory: true)
        try fm.createDirectory(at: copilotDir, withIntermediateDirectories: true)
        let copilotJSON = copilotDir.appendingPathComponent("mcp-config.json")
        try Data(#"{"mcpServers": {"chrome": {"command": "npx", "args": ["chrome-devtools-mcp@latest"], "env": {"TOKEN": "must-not-leak"}}, "remote": {"url": "https://h.example.com/mcp?k=v"}}}"#.utf8).write(to: copilotJSON)

        // 3. 另一个 mcpConfig 源写成坏 JSON，验证 sources[].status = parseError
        let cursorDir = fixture.root.appendingPathComponent(".cursor", isDirectory: true)
        try fm.createDirectory(at: cursorDir, withIntermediateDirectories: true)
        try Data("{not json".utf8).write(to: cursorDir.appendingPathComponent("mcp.json"))

        let launcher = InventoryStubLauncher(outcomes: [
            "npx": ProcessRunResult(exitCode: 0, standardOutput: "/usr/local/bin/npx"),
            "slow-timeout-lark-zz": ProcessRunResult(exitCode: -1, timedOut: true),
        ])
        let client = TestClient(platform: fixture.platform, launcher: launcher)
        try await client.handshake()

        let list = try await client.call("inventory.list")

        let servers = try XCTUnwrap(list["mcpServers"]?.array)
        XCTAssertEqual(servers.count, 2)
        let chrome = try XCTUnwrap(servers.first { $0["name"]?.string == "chrome" })
        XCTAssertEqual(chrome["clientId"]?.string, "copilot")
        XCTAssertEqual(chrome["status"]?.string, "warn")
        XCTAssertEqual(chrome["statusReason"]?.string, "packageNotCached")
        XCTAssertEqual(chrome["envKeys"]?.array?.compactMap(\.string), ["TOKEN"])
        XCTAssertFalse(String(describing: chrome).contains("must-not-leak"))
        let remote = try XCTUnwrap(servers.first { $0["name"]?.string == "remote" })
        XCTAssertEqual(remote["transport"]?.string, "http")
        XCTAssertEqual(remote["url"]?.string, "https://h.example.com/mcp?k=<redacted>")
        XCTAssertEqual(remote["statusReason"]?.string, "remoteTransport")

        let sources = try XCTUnwrap(list["sources"]?.array)
        let cursorSource = try XCTUnwrap(sources.first { $0["clientId"]?.string == "cursor" && $0["kind"]?.string == "mcpConfig" })
        XCTAssertEqual(cursorSource["status"]?.string, "parseError")

        let entities = try XCTUnwrap(list["skillEntities"]?.array)
        let lark = try XCTUnwrap(entities.first { $0["name"]?.string == "lark-thing" })
        XCTAssertEqual(lark["depsMissing"]?.array?.compactMap(\.string), ["definitely-missing-lark-zz"])
        XCTAssertEqual(lark["depsUnknown"]?.array?.compactMap(\.string), ["slow-timeout-lark-zz"])

        #if os(Windows)
        let expectedProbes: Set<String> = ["definitely-missing-lark-zz", "slow-timeout-lark-zz", "npx"]
        #else
        let expectedProbes: Set<String> = ["which -- definitely-missing-lark-zz", "which -- slow-timeout-lark-zz", "which -- npx"]
        #endif
        XCTAssertEqual(
            Set(launcher.spawnedArguments.map { $0.joined(separator: " ") }),
            expectedProbes
        )
    }

    func testInventoryExecuteInvalidatesSnapshotUntilRelisted() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let fm = FileManager.default
        for skill in ["dupe-a", "dupe-b"] {
            let content = "---\nname: \(skill)\ndescription: Dup \(skill)\n---\n# \(skill)\n"
            for rel in [".claude/skills/\(skill)", ".cursor/skills/\(skill)"] {
                let dir = fixture.root.appendingPathComponent(rel, isDirectory: true)
                try fm.createDirectory(at: dir, withIntermediateDirectories: true)
                try Data(content.utf8).write(to: dir.appendingPathComponent("SKILL.md"))
            }
        }
        let client = fixture.client
        _ = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        let list = try await client.call("inventory.list")
        XCTAssertEqual(list["revision"], .integer(1))
        let groups = try XCTUnwrap(list["groups"]?.array?.filter { $0["kind"] == .string("duplicateCopies") })
        XCTAssertEqual(groups.count, 2)
        let firstRemovable = try XCTUnwrap(groups[0]["removableEntityIds"]?.array?.compactMap(\.string).first)
        let secondRemovable = try XCTUnwrap(groups[1]["removableEntityIds"]?.array?.compactMap(\.string).first)

        let preview1 = try await client.call("inventory.preview", ["entryIds": .array([.string(firstRemovable)])])
        let token1 = try XCTUnwrap(preview1["token"]?.string)
        let executed = try await client.call("inventory.execute", ["token": .string(token1)])
        XCTAssertEqual(executed["result"]?["trashedItems"]?.array?.count, 1)

        // Old snapshot is invalidated after a non-empty execute; re-previewing stale IDs fails until relisted.
        try await client.expectError(-32602, from: "inventory.preview", ["entryIds": .array([.string(secondRemovable)])])

        // Re-listing restores a fresh snapshot with bumped revision (+1 on execute, +1 on list).
        let relisted = try await client.call("inventory.list")
        XCTAssertEqual(relisted["revision"], .integer(3))
        let remainingGroup = try XCTUnwrap(relisted["groups"]?.array?.first { $0["kind"] == .string("duplicateCopies") })
        let freshRemovable = try XCTUnwrap(remainingGroup["removableEntityIds"]?.array?.compactMap(\.string).first)
        let preview2 = try await client.call("inventory.preview", ["entryIds": .array([.string(freshRemovable)])])
        XCTAssertNotNil(preview2["token"]?.string)
    }

    func testInventoryExecutePremiseFailedPreservesLocalizedMessage() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try seedDuplicateCopies(fixture)
        let client = fixture.client
        _ = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        let list = try await client.call("inventory.list")
        let group = try XCTUnwrap(list["groups"]?.array?.first { $0["kind"] == .string("duplicateCopies") })
        let removable = try XCTUnwrap(group["removableEntityIds"]?.array?.compactMap(\.string).first)

        let preview = try await client.call("inventory.preview", ["entryIds": .array([.string(removable)])])
        let token = try XCTUnwrap(preview["token"]?.string)

        // Delete the kept copy before execute so InventoryCleaner throws premiseFailed(keptVanished).
        try FileManager.default.removeItem(at: fixture.root.appendingPathComponent(".claude/skills/dupe"))

        let error = try await client.expectError(-32006, from: "inventory.execute", ["token": .string(token)])
        XCTAssertEqual(error["data"]?["name"], .string("CONFIRMATION_TOKEN_INVALID"))
        XCTAssertEqual(error["data"]?["localizedMessage"]?["key"], .string("inventory.cleanup.keptVanished"))
        XCTAssertTrue(
            FileManager.default.fileExists(atPath: fixture.root.appendingPathComponent(".cursor/skills/dupe/SKILL.md").path),
            "premise failure must not move the removable copy"
        )
    }

    func testDevCacheScanPreviewExecuteAndResolvePathFlow() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let fm = FileManager.default

        let bunCacheDir = fixture.root.appendingPathComponent(".bun/install/cache", isDirectory: true)
        try fm.createDirectory(at: bunCacheDir, withIntermediateDirectories: true)
        let payload = Data(repeating: 0x42, count: 128)
        try payload.write(to: bunCacheDir.appendingPathComponent("pkg.tgz"))

        let client = fixture.client
        let handshake = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        XCTAssertTrue(handshake["capabilities"]?.array?.contains(.string("devCache")) == true)

        // Reject unknown params on devCache.scan
        try await client.expectError(-32602, from: "devCache.scan", ["extra": .bool(true)])

        // 1. Scan finds the seeded bun cache directory
        let scan1 = try await client.call("devCache.scan")
        let snapshotID1 = try XCTUnwrap(scan1["snapshotID"]?.string)
        let items1 = try XCTUnwrap(scan1["items"]?.array)
        let bunItem = try XCTUnwrap(items1.first { $0["id"] == .string("devcache:bun:cache") })
        XCTAssertEqual(bunItem["toolID"], .string("bun"))
        XCTAssertEqual(bunItem["actionKind"], .string("trashDirectory"))
        XCTAssertEqual(bunItem["status"], .string("ready"))
        XCTAssertEqual(bunItem["sizeBytes"], .integer(128))
        XCTAssertEqual(bunItem["sizeIsEstimate"], .bool(false))

        // Cached snapshot is reused when forceRefresh is omitted or false
        let scanCached = try await client.call("devCache.scan")
        XCTAssertEqual(scanCached["snapshotID"], .string(snapshotID1))

        // forceRefresh: true triggers a fresh scan with a new snapshotID
        let scanRefreshed = try await client.call("devCache.scan", ["forceRefresh": .bool(true)])
        let snapshotID2 = try XCTUnwrap(scanRefreshed["snapshotID"]?.string)
        XCTAssertNotEqual(snapshotID2, snapshotID1)

        // 2. Resolve path validates snapshotID and itemID
        let resolved = try await client.call("devCache.resolvePath", [
            "snapshotID": .string(snapshotID2),
            "itemID": .string("devcache:bun:cache"),
        ])
        XCTAssertEqual(
            PlatformPath.normalize(try XCTUnwrap(resolved["path"]?.string)),
            PlatformPath.normalize(bunCacheDir)
        )
        try await client.expectError(-32602, from: "devCache.resolvePath", [
            "snapshotID": .string(snapshotID1),
            "itemID": .string("devcache:bun:cache"),
        ])
        try await client.expectError(-32602, from: "devCache.resolvePath", [
            "snapshotID": .string(snapshotID2),
            "itemID": .string("devcache:unknown:item"),
        ])

        // 3a. Execute without prior preview must be rejected (-32006 INVALID_CONFIRMATION)
        try await client.expectError(-32006, from: "devCache.execute", [
            "snapshotID": .string(snapshotID2),
            "itemIDs": .array([.string("devcache:bun:cache")]),
        ])

        // 3b. Preview validates snapshotID and returns executable item
        let preview = try await client.call("devCache.preview", [
            "snapshotID": .string(snapshotID2),
            "itemIDs": .array([.string("devcache:bun:cache")]),
        ])
        XCTAssertEqual(preview["snapshotID"], .string(snapshotID2))
        XCTAssertEqual(preview["executableItems"]?.array?.count, 1)
        XCTAssertEqual(preview["blockedItems"]?.array?.count, 0)
        XCTAssertEqual(preview["trashBytes"], .integer(128))

        // Reject invalid snapshotID and unknown itemIDs on preview
        try await client.expectError(-32602, from: "devCache.preview", [
            "snapshotID": .string("invalid-snapshot-id"),
            "itemIDs": .array([.string("devcache:bun:cache")]),
        ])
        try await client.expectError(-32602, from: "devCache.preview", [
            "snapshotID": .string(snapshotID2),
            "itemIDs": .array([.string("devcache:unknown:item")]),
        ])

        // 4. Execute moves bun cache to trash and refreshes latestDevCacheSnapshot
        let executed = try await client.call("devCache.execute", [
            "snapshotID": .string(snapshotID2),
            "itemIDs": .array([.string("devcache:bun:cache")]),
        ])
        XCTAssertEqual(executed["snapshotID"], .string(snapshotID2))
        XCTAssertEqual(executed["succeededCount"], .integer(1))
        XCTAssertEqual(executed["blockedCount"], .integer(0))
        XCTAssertEqual(executed["failedCount"], .integer(0))
        XCTAssertEqual(executed["totalFreedBytes"], .integer(128))
        let postExecuteSnapshotID = try XCTUnwrap(executed["snapshot"]?["snapshotID"]?.string)
        XCTAssertNotEqual(postExecuteSnapshotID, snapshotID2)
        XCTAssertFalse(fm.fileExists(atPath: bunCacheDir.path))
        let trashedEntries = try fm.contentsOfDirectory(atPath: fixture.trash.path)
        XCTAssertEqual(trashedEntries.count, 1)

        // 5. Stale snapshotID is rejected after execute
        try await client.expectError(-32602, from: "devCache.preview", [
            "snapshotID": .string(snapshotID2),
            "itemIDs": .array([.string("devcache:bun:cache")]),
        ])
        try await client.expectError(-32602, from: "devCache.execute", [
            "snapshotID": .string(snapshotID2),
            "itemIDs": .array([.string("devcache:bun:cache")]),
        ])
        try await client.expectError(-32602, from: "devCache.resolvePath", [
            "snapshotID": .string(snapshotID2),
            "itemID": .string("devcache:bun:cache"),
        ])

        // 6. History records a .devCache entry
        let history = try await client.call("history.list")
        let latestRecord = try XCTUnwrap(history["records"]?.array?.first)
        XCTAssertEqual(latestRecord["kind"], .string("devCache"))
        XCTAssertEqual(latestRecord["freedBytes"], .integer(128))
    }
}

private final class InventoryStubLauncher: ProcessLaunching, @unchecked Sendable {
    private let lock = NSLock()
    private(set) var spawnedArguments: [[String]] = []
    let outcomes: [String: ProcessRunResult]

    init(outcomes: [String: ProcessRunResult]) {
        self.outcomes = outcomes
    }

    func run(executable: URL, arguments: [String], environment: [String: String], timeout: TimeInterval, outputLimit: Int) -> ProcessRunResult? {
        lock.lock()
        spawnedArguments.append(arguments)
        lock.unlock()
        let command = arguments.last ?? ""
        return outcomes[command] ?? ProcessRunResult(exitCode: 1)
    }
}
