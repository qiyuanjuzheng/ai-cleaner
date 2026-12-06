import Foundation
import XCTest
@testable import AICleanerCore

#if !os(Windows)
final class SystemProcessLauncherTests: XCTestCase {
    func testCapturesTrailingOutputWhileContinuingToDrainCappedStream() throws {
        let result = try runShell(
            """
            /bin/dd if=/dev/zero bs=65536 count=2 2>/dev/null
            /bin/dd if=/dev/zero bs=65536 count=3 1>&2 2>/dev/null
            printf 'stdout tail'
            printf 'stderr tail' >&2
            exit 7
            """,
            outputLimit: 160_000
        )
        XCTAssertFalse(result.timedOut)
        XCTAssertEqual(result.exitCode, 7)
        XCTAssertEqual(result.standardOutput, String(repeating: "\0", count: 131_072) + "stdout tail")
        XCTAssertEqual(result.standardError, String(repeating: "\0", count: 160_000))
    }

    func testInheritedWritersDoNotBlockAnExitedProcess() throws {
        let start = ContinuousClock.now
        let result = try runShell("/bin/sleep 3 & printf 'stdout'; printf 'stderr' >&2")
        XCTAssertLessThan(start.duration(to: .now), .seconds(2))
        XCTAssertTrue(result.succeeded)
        XCTAssertEqual(result.standardOutput, "stdout")
        XCTAssertEqual(result.standardError, "stderr")
    }

    func testReportsProcessTimeout() throws {
        let result = try runShell("exec /bin/sleep 3", timeout: 0.1)
        XCTAssertTrue(result.timedOut)
        XCTAssertEqual(result.exitCode, -1)
    }

    private func runShell(_ script: String, timeout: TimeInterval = 5, outputLimit: Int = 1_024) throws -> ProcessRunResult {
        try XCTUnwrap(SystemProcessLauncher().run(
            executable: URL(fileURLWithPath: "/bin/sh"),
            arguments: ["-c", script],
            environment: [:],
            timeout: timeout,
            outputLimit: outputLimit
        ))
    }
}
#endif
