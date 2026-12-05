import AICleanerCore
import Foundation
import XCTest

final class PlatformLinkTests: XCTestCase {
    private var sandbox: TestSandbox!

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "PlatformLinkTests")
    }

    override func tearDown() {
        sandbox?.cleanup()
    }

    func testReadLinkReturnsSingleHopRelativeTarget() throws {
        let target = try sandbox.createDirectory(relativeToHome: ".agents/skills/demo")
        let skillsDir = try sandbox.createDirectory(relativeToHome: ".claude/skills")
        let link1 = skillsDir.appendingPathComponent("demo")
        try FileManager.default.createSymbolicLink(atPath: link1.path, withDestinationPath: "../../.agents/skills/demo")

        // Second link pointing to the first link (2-hop chain)
        let otherDir = try sandbox.createDirectory(relativeToHome: ".trae/skills")
        let link2 = otherDir.appendingPathComponent("demo")
        try FileManager.default.createSymbolicLink(atPath: link2.path, withDestinationPath: "../../.claude/skills/demo")

        let adapter = HostPlatformAdapter.shared
        XCTAssertEqual(adapter.readLink(at: link1), "../../.agents/skills/demo")
        XCTAssertEqual(adapter.readLink(at: link2), "../../.claude/skills/demo")
        XCTAssertNil(adapter.readLink(at: target))
    }

    func testReadLinkReturnsTargetForBrokenSymlinkAndForwardsThroughSandbox() throws {
        let skillsDir = try sandbox.createDirectory(relativeToHome: ".claude/skills")
        let brokenLink = skillsDir.appendingPathComponent("dangling")
        try FileManager.default.createSymbolicLink(atPath: brokenLink.path, withDestinationPath: "../../.agents/skills/missing")

        let sandboxAdapter = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            homeDirectory: sandbox.homeURL
        )
        XCTAssertEqual(sandboxAdapter.readLink(at: brokenLink), "../../.agents/skills/missing")
        XCTAssertNil(sandboxAdapter.readLink(at: sandbox.homeURL.appendingPathComponent("does-not-exist")))
    }

    func testIdentityReportsLinkCountForHardLinkedFiles() throws {
        let fileA = try sandbox.createFile(relativeToHome: "a.txt", byteCount: 32)
        let fileB = sandbox.homeURL.appendingPathComponent("b.txt")
        let adapter = HostPlatformAdapter.shared

        let idSingle = try adapter.identity(at: fileA)
        XCTAssertEqual(idSingle.linkCount, 1)

        try sandbox.createHardLink(at: fileB, to: fileA)
        let idLinked = try adapter.identity(at: fileA)
        XCTAssertEqual(idLinked.linkCount, 2)
        XCTAssertEqual(try adapter.identity(at: fileB).linkCount, 2)
        // Both directory entries must resolve to the same inode / file ID.
        XCTAssertEqual(idLinked.fileID, idSingle.fileID)
        XCTAssertEqual(idLinked.volumeID, idSingle.volumeID)

        let sandboxAdapter = SandboxPlatformAdapter(
            wrapping: adapter,
            homeDirectory: sandbox.homeURL,
            ownerOverride: { _ in .uid(9999) }
        )
        let idOverridden = try sandboxAdapter.identity(at: fileA)
        XCTAssertEqual(idOverridden.linkCount, 2)
        XCTAssertEqual(idOverridden.fileID, idLinked.fileID)
    }
}
