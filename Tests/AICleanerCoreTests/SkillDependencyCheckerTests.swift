import XCTest
@testable import AICleanerCore

private final class DepsStubLauncher: ProcessLaunching, @unchecked Sendable {
    private let lock = NSLock()
    private(set) var spawned: [String] = []
    let outcomes: [String: ProcessRunResult]
    init(_ outcomes: [String: ProcessRunResult]) { self.outcomes = outcomes }
    func run(executable: URL, arguments: [String], environment: [String: String], timeout: TimeInterval, outputLimit: Int) -> ProcessRunResult? {
        let command = arguments.last ?? ""
        lock.lock(); spawned.append(command); lock.unlock()
        return outcomes[command] ?? ProcessRunResult(exitCode: 1)
    }
}

final class SkillDependencyCheckerTests: XCTestCase {
    private var sandbox: TestSandbox!
    private var platform: SandboxPlatformAdapter!

    override func setUpWithError() throws {
        sandbox = try TestSandbox()
        platform = SandboxPlatformAdapter(wrapping: HostPlatformAdapter.shared, platform: .macos, homeDirectory: sandbox.homeURL)
    }

    override func tearDown() {
        sandbox.cleanup()
        sandbox = nil
        platform = nil
    }

    private func entity(_ id: String) -> SkillEntity {
        SkillEntity(
            entryID: id, sourceID: "s", clientID: "c",
            entityKey: SkillEntityKey(volumeID: 1, fileID: UInt64(truncatingIfNeeded: id.hashValue), fileIDHigh: 0),
            name: id, path: "/tmp/\(id)", sizeBytes: 0, reclaimableBytes: 0, sharedBytes: 0, fileCount: 0,
            modifiedAt: Date(), contentHash: "h", trust: .builtIn, allowsCleanup: true, removable: true
        )
    }

    func testMissingUnknownAndUndeclared() {
        let launcher = DepsStubLauncher([
            "definitely-missing-zz": ProcessRunResult(exitCode: 1),
            "definitely-timeout-zz": ProcessRunResult(exitCode: -1, timedOut: true),
        ])
        let out = SkillDependencyChecker.check(
            entities: [entity("a"), entity("b"), entity("c"), entity("d")],
            requiresBinsByEntryID: ["a": ["definitely-missing-zz"], "b": ["definitely-timeout-zz"], "c": []],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(out[0].depsMissing, ["definitely-missing-zz"])
        XCTAssertEqual(out[0].depsUnknown, [])
        XCTAssertEqual(out[1].depsMissing, [])
        XCTAssertEqual(out[1].depsUnknown, ["definitely-timeout-zz"])
        XCTAssertEqual(out[2].depsMissing, [])
        XCTAssertEqual(out[2].depsUnknown, [])
        XCTAssertEqual(out[3].depsMissing, [])
        XCTAssertEqual(out[3].depsUnknown, [])
        XCTAssertTrue(out[0].removable, "依赖缺失不影响 removable")
        XCTAssertEqual(launcher.spawned.sorted(), ["definitely-missing-zz", "definitely-timeout-zz"])
    }

    func testSharedBinProbedOnce() {
        let launcher = DepsStubLauncher(["lark-cli": ProcessRunResult(exitCode: 0, standardOutput: "/x")])
        _ = SkillDependencyChecker.check(
            entities: [entity("a"), entity("b")],
            requiresBinsByEntryID: ["a": ["lark-cli"], "b": ["lark-cli"]],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(launcher.spawned, ["lark-cli"])
    }

    func testNoBinsShortCircuitsWithoutSpawning() {
        let launcher = DepsStubLauncher([:])
        let out = SkillDependencyChecker.check(entities: [entity("a")], requiresBinsByEntryID: [:], platform: platform, launcher: launcher)
        XCTAssertEqual(out.count, 1)
        XCTAssertTrue(launcher.spawned.isEmpty)
    }
}
