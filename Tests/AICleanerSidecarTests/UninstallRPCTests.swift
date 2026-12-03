import AICleanerCore
@testable import AICleanerSidecarKit
import Foundation
import XCTest

private struct EmptyProcessLister: RunningProcessListing {
    func runningExecutables() -> [String] { [] }
}

final class UninstallRPCTests: XCTestCase {
    private var root: URL!
    private var platform: SandboxPlatformAdapter!
    private var trash: URL!
    private var server: SidecarServer!
    private let messages = CoreLock<[RPCValue]>(initialState: [])
    private var nextID: Int64 = 0

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("AICleanerSidecarUninstall-\(UUID())", isDirectory: true)
        trash = root.appendingPathComponent("recycle", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: trash, withIntermediateDirectories: true)

        // Create a fake installed Cursor client in the sandbox.
        let appBinary = root.appendingPathComponent("SystemApplications/Cursor.app/Contents/MacOS/Cursor")
        try FileManager.default.createDirectory(at: appBinary.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(repeating: 0x41, count: 4096).write(to: appBinary)

        let cacheFile = root.appendingPathComponent("Library/Caches/Cursor/blob")
        try FileManager.default.createDirectory(at: cacheFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(repeating: 0x42, count: 1024).write(to: cacheFile)

        let chatFile = root.appendingPathComponent(".cursor/chats/c1/session.json")
        try FileManager.default.createDirectory(at: chatFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("{\"ok\":true}".utf8).write(to: chatFile)

        platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: root,
            userDataDirectory: root.appendingPathComponent("data", isDirectory: true),
            mockTrashDirectory: trash
        )
        let projectProtection = ProjectProtectionStore(platform: platform)
        let planner = UninstallPlanner(
            platform: platform,
            runner: PackageManagerRunner(platform: platform, searchDirectories: []),
            processLister: EmptyProcessLister(),
            projectProtection: projectProtection
        )
        let executor = UninstallExecutor(
            platform: platform,
            runner: PackageManagerRunner(platform: platform, searchDirectories: []),
            processLister: EmptyProcessLister(),
            projectProtection: projectProtection
        )
        let msgs = messages
        server = SidecarServer(
            platform: platform,
            uninstallPlanner: planner,
            uninstallExecutor: executor,
            emit: { value in msgs.withLock { $0.append(value) } }
        )
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
    }

    private func send(_ method: String, params: [String: RPCValue] = [:]) async throws -> RPCValue {
        nextID += 1
        let id = nextID
        let req: RPCValue = .object([
            "jsonrpc": .string("2.0"),
            "id": .integer(id),
            "method": .string(method),
            "params": .object(params)
        ])
        let line = try String(decoding: JSONEncoder().encode(req), as: UTF8.self)
        _ = await server.receive(line)
        return try XCTUnwrap(messages.withLock { list in
            list.last { $0["id"] == .integer(id) }
        })
    }

    private func handshake() async throws {
        let res = try await send("core.handshake", params: ["protocolVersion": .string("1.0")])
        let caps = try XCTUnwrap(res["result"]?["capabilities"]?.array)
        XCTAssertTrue(caps.contains(.string("uninstall")))
    }

    func testPreviewAndExecuteUninstallMovesAppAndRecordsUninstallHistory() async throws {
        try await handshake()

        let previewRes = try await send("uninstall.preview", params: [
            "clientId": .string("cursor"),
            "includeUserData": .bool(false),
            "includeCredentials": .bool(false)
        ])
        let token = try XCTUnwrap(previewRes["result"]?["confirmationToken"]?.string)
        let plan = try XCTUnwrap(previewRes["result"]?["plan"])
        XCTAssertEqual(plan["clientId"], .string("cursor"))
        XCTAssertEqual(plan["isExecutable"], .bool(true))

        let execRes = try await send("uninstall.execute", params: [
            "confirmationToken": .string(token),
            "acknowledgedDataLoss": .bool(false)
        ])
        let result = try XCTUnwrap(execRes["result"]?["result"])
        XCTAssertEqual(result["hasFailures"], .bool(false))
        XCTAssertGreaterThan(result["trashed"]?.array?.count ?? 0, 0)
        XCTAssertEqual(execRes["result"]?["historyRecord"]?["kind"], .string("uninstall"))

        // Replaying the same token must fail with invalidConfirmation.
        let replayRes = try await send("uninstall.execute", params: [
            "confirmationToken": .string(token),
            "acknowledgedDataLoss": .bool(false)
        ])
        XCTAssertNotNil(replayRes["error"])

        // User data (.cursor/chats) must still exist on disk.
        XCTAssertTrue(FileManager.default.fileExists(atPath: root.appendingPathComponent(".cursor/chats/c1/session.json").path))
        // App bundle must have been moved to mock trash.
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent("SystemApplications/Cursor.app").path))
    }

    func testCredentialsUninstallRequiresDataLossAcknowledgement() async throws {
        try await handshake()

        let previewRes = try await send("uninstall.preview", params: [
            "clientId": .string("cursor"),
            "includeUserData": .bool(true),
            "includeCredentials": .bool(true)
        ])
        let token = try XCTUnwrap(previewRes["result"]?["confirmationToken"]?.string)

        // Without acknowledgement -> rejected, token still valid for acknowledged retry.
        let denied = try await send("uninstall.execute", params: [
            "confirmationToken": .string(token),
            "acknowledgedDataLoss": .bool(false)
        ])
        XCTAssertNotNil(denied["error"])

        let ok = try await send("uninstall.execute", params: [
            "confirmationToken": .string(token),
            "acknowledgedDataLoss": .bool(true)
        ])
        XCTAssertNil(ok["error"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent(".cursor").path))
    }

    func testUnknownClientPreviewReturnsInvalidParams() async throws {
        try await handshake()
        let res = try await send("uninstall.preview", params: [
            "clientId": .string("nonexistent-client"),
            "includeUserData": .bool(false),
            "includeCredentials": .bool(false)
        ])
        XCTAssertEqual(res["error"]?["code"], .integer(-32602))
    }
}
