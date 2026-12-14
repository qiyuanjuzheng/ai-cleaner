import XCTest
@testable import AICleanerCore
import CPlatformSupport
#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

final class SystemProcessLauncherTests: XCTestCase {
    private let launcher = SystemProcessLauncher()

    func testProcessorCountIsPositive() {
        XCTAssertGreaterThanOrEqual(aicl_processor_count(), 1)
    }

    func testIsExecutableFileDistinguishesExecutableDirectoryAndMissingPath() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("aicl-exec-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        XCTAssertFalse(aicl_is_executable_file(PlatformPath.fileSystemPath(for: tempDir)))
        XCTAssertFalse(aicl_is_executable_file(PlatformPath.fileSystemPath(for: tempDir.appendingPathComponent("missing"))))

        #if os(Windows)
        let root = HostPlatformAdapter.shared.environmentVariable("SystemRoot") ?? "C:\\Windows"
        XCTAssertTrue(aicl_is_executable_file("\(root)\\System32\\cmd.exe"))
        #else
        XCTAssertTrue(aicl_is_executable_file("/bin/sh"))
        #endif
    }

    func testNonExistentAndDirectoryExecutablesReturnNil() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("aicl-launch-nil-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        XCTAssertNil(
            launcher.run(
                executable: tempDir.appendingPathComponent("does-not-exist"),
                arguments: [],
                environment: [:],
                timeout: 5,
                outputLimit: 1024
            )
        )
        XCTAssertNil(
            launcher.run(
                executable: tempDir,
                arguments: [],
                environment: [:],
                timeout: 5,
                outputLimit: 1024
            )
        )
    }

    #if !os(Windows)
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
        let script = """
            (
              if [ -d /proc/self/fd ]; then
                for p in /proc/self/fd/*; do
                  fd=${p##*/}
                  case "$fd" in
                    ''|*[!0-9]*|0|1|2) ;;
                    *) [ -L "$p" ] && eval "exec ${fd}>&-" ;;
                  esac
                done
              fi
              exec /bin/sleep 3
            ) &
            printf 'stdout'
            printf 'stderr' >&2
            """
        let result = try XCTUnwrap(launcher.run(
            executable: URL(fileURLWithPath: "/bin/bash"),
            arguments: ["-c", script],
            environment: [:],
            timeout: 5,
            outputLimit: 1_024
        ))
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
        try XCTUnwrap(launcher.run(
            executable: URL(fileURLWithPath: "/bin/sh"),
            arguments: ["-c", script],
            environment: [:],
            timeout: timeout,
            outputLimit: outputLimit
        ))
    }

    func testCapturesStdoutStderrExitCodeAndIsolatedEnvironment() throws {
        let result = try XCTUnwrap(
            launcher.run(
                executable: URL(fileURLWithPath: "/bin/sh"),
                arguments: [
                    "-c",
                    "printf 'out:%s:%s' \"$1\" \"$AICL_TEST_ENV\"; printf 'err:%s' \"$2\" >&2; exit 7",
                    "sh",
                    "hello world; $(echo nope) \"quoted\"",
                    "stderr-token"
                ],
                environment: ["AICL_TEST_ENV": "isolated-value"],
                timeout: 5,
                outputLimit: 4096
            )
        )

        XCTAssertFalse(result.timedOut)
        XCTAssertEqual(result.exitCode, 7)
        XCTAssertEqual(result.standardOutput, "out:hello world; $(echo nope) \"quoted\":isolated-value")
        XCTAssertEqual(result.standardError, "err:stderr-token")
    }

    func testTruncatesLargeOutputWithoutDeadlockingChild() throws {
        // Produce ~200 KB on stdout while capping outputLimit at 1024 bytes.
        // The launcher must keep draining the pipe so the child never blocks on a full pipe buffer.
        let result = try XCTUnwrap(
            launcher.run(
                executable: URL(fileURLWithPath: "/bin/sh"),
                arguments: ["-c", "dd if=/dev/zero bs=1024 count=200 2>/dev/null | tr '\\0' 'A'"],
                environment: ["PATH": "/usr/bin:/bin"],
                timeout: 10,
                outputLimit: 1024
            )
        )

        XCTAssertTrue(result.succeeded)
        XCTAssertEqual(result.standardOutput.utf8.count, 1024)
        XCTAssertTrue(result.standardOutput.allSatisfy { $0 == "A" })
    }

    func testTimeoutTerminatesProcessAndReturnsTimedOut() throws {
        let start = Date()
        let result = try XCTUnwrap(
            launcher.run(
                executable: URL(fileURLWithPath: "/bin/sh"),
                arguments: ["-c", "sleep 10"],
                environment: ["PATH": "/usr/bin:/bin"],
                timeout: 0.2,
                outputLimit: 1024
            )
        )
        let elapsed = Date().timeIntervalSince(start)

        XCTAssertTrue(result.timedOut)
        XCTAssertEqual(result.exitCode, -1)
        XCTAssertLessThan(elapsed, 4.0)
    }
    #endif

    #if os(Windows)
    func testWindowsExecutesProcessWithArgumentsAndEnvironment() throws {
        let root = HostPlatformAdapter.shared.environmentVariable("SystemRoot") ?? "C:\\Windows"
        let cmd = URL(fileURLWithPath: "\(root)\\System32\\cmd.exe")
        let result = try XCTUnwrap(
            launcher.run(
                executable: cmd,
                arguments: ["/C", "echo out:%AICL_TEST_ENV% & echo err:token 1>&2 & exit /B 7"],
                environment: [
                    "SystemRoot": root,
                    "WINDIR": root,
                    "COMSPEC": "\(root)\\System32\\cmd.exe",
                    "PATH": "\(root)\\System32;\(root)",
                    "AICL_TEST_ENV": "win-isolated"
                ],
                timeout: 10,
                outputLimit: 4096
            )
        )

        XCTAssertFalse(result.timedOut)
        XCTAssertEqual(result.exitCode, 7)
        XCTAssertTrue(result.standardOutput.contains("out:win-isolated"))
        XCTAssertTrue(result.standardError.contains("err:token"))
    }
    #endif

    func testPureSwiftStringCompatHelpers() {
        XCTAssertEqual("  \t hello \r\n ".trimmedWhitespaceAndNewlines(), "hello")
        XCTAssertEqual(" \t hello \t ".trimmedHorizontalWhitespace(), "hello")
        XCTAssertEqual("\r\nhello\n".trimmedNewlines(), "hello")
        XCTAssertEqual("a\\b\\c".replacingLiteral("\\", with: "/"), "a/b/c")
        XCTAssertEqual("no-match".replacingLiteral("x", with: "y"), "no-match")
        XCTAssertEqual("2.4.1-dev.155".splitByLiteral("-dev."), ["2.4.1", "155"])
        XCTAssertEqual("2.4.1".splitByLiteral("-dev."), ["2.4.1"])
        XCTAssertEqual(String.decodeStrictUTF8(Data("hello 世界".utf8)), "hello 世界")
        XCTAssertNil(String.decodeStrictUTF8(Data([0xFF, 0xFE, 0xFD])))
    }

    func testNoUnguardedFullFoundationImportsInShippingSources() throws {
        let testFile = URL(fileURLWithPath: #filePath)
        let repoRoot = testFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let fm = FileManager.default

        func collectSwiftFiles(in directory: URL) -> [URL] {
            let dirPath = PlatformPath.fileSystemPath(for: directory)
            guard let names = try? fm.contentsOfDirectory(atPath: dirPath) else { return [] }
            var found: [URL] = []
            for name in names {
                let child = directory.appendingPathComponent(name)
                let kind = (try? HostPlatformAdapter.shared.identity(at: child))?.kind
                if kind == .directory {
                    found.append(contentsOf: collectSwiftFiles(in: child))
                } else if kind == .regular, name.hasSuffix(".swift") {
                    found.append(child)
                }
            }
            return found
        }

        var violations: [String] = []
        for rootName in ["Sources", "clients"] {
            let rootURL = repoRoot.appendingPathComponent(rootName, isDirectory: true)
            for fileURL in collectSwiftFiles(in: rootURL) {
                let data = try Data(contentsOf: fileURL)
                let text = String(decoding: data, as: UTF8.self)
                let lines = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
                for (idx, rawLine) in lines.enumerated() where rawLine.trimmedHorizontalWhitespace() == "import Foundation" {
                    let windowStart = max(0, idx - 4)
                    let context = lines[windowStart...idx].joined(separator: "\n")
                    let guardedByEssentials = context.contains("canImport(FoundationEssentials)")
                    let guardedByMacOSOnly = context.contains("#if os(macOS)")
                    if !guardedByEssentials && !guardedByMacOSOnly {
                        violations.append("\(fileURL.path):\(idx + 1)")
                    }
                }
            }
        }
        XCTAssertTrue(
            violations.isEmpty,
            "Found unguarded full `import Foundation` in shipping targets (drags ICU/Foundation onto Windows & Linux): \(violations)"
        )
    }
}
