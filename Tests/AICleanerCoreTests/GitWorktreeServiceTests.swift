import AICleanerCore
import Foundation
import XCTest

private final class RecordingProcessLauncher: ProcessLaunching, @unchecked Sendable {
    struct Call: Equatable {
        let executable: URL
        let arguments: [String]
        let environment: [String: String]
    }

    private let lock = NSLock()
    private(set) var calls: [Call] = []
    var stubResult: ProcessRunResult?

    func run(
        executable: URL,
        arguments: [String],
        environment: [String: String],
        timeout: TimeInterval,
        outputLimit: Int
    ) -> ProcessRunResult? {
        lock.lock()
        calls.append(Call(executable: executable, arguments: arguments, environment: environment))
        let result = stubResult
        lock.unlock()
        return result
    }
}

final class GitWorktreeServiceTests: XCTestCase {
    private var sandbox: TestSandbox!

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "GitWorktreeServiceTests")
    }

    override func tearDown() {
        sandbox?.cleanup()
        sandbox = nil
    }

    private func resolveTestGitExecutable() throws -> URL {
        #if os(Windows)
        let candidates = [
            "C:\\Program Files\\Git\\cmd\\git.exe",
            "C:\\Program Files\\Git\\bin\\git.exe",
            "C:\\Program Files (x86)\\Git\\cmd\\git.exe"
        ]
        #else
        let candidates = [
            "/usr/bin/git",
            "/opt/homebrew/bin/git",
            "/usr/local/bin/git",
            "/bin/git"
        ]
        #endif
        for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
            return URL(fileURLWithPath: path)
        }
        throw XCTSkip("git executable not found on test host")
    }

    private func runGit(_ args: [String], in directory: URL? = nil) throws -> String {
        let gitURL = try resolveTestGitExecutable()
        var fullArgs = args
        if let directory {
            fullArgs = ["-C", PlatformPath.fileSystemPath(for: directory)] + args
        }
        var env: [String: String] = [
            "LC_ALL": "C",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com"
        ]
        #if os(Windows)
        let processEnv = ProcessInfo.processInfo.environment
        for key in ["SystemRoot", "COMSPEC", "PATH", "TEMP", "TMP", "USERPROFILE"] {
            if let value = processEnv[key] { env[key] = value }
        }
        #else
        env["PATH"] = "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin"
        #endif
        let result = try XCTUnwrap(
            SystemProcessLauncher().run(
                executable: gitURL,
                arguments: fullArgs,
                environment: env,
                timeout: 15,
                outputLimit: 32 * 1024
            )
        )
        XCTAssertTrue(result.succeeded, "git \(fullArgs.joined(separator: " ")) failed: \(result.standardError)")
        return result.standardOutput
    }

    func testInspectsRealLinkedWorktreeDirtyStatusLockAndPrunesAfterMove() throws {
        let mainRepo = try sandbox.createDirectory(relativeToHome: "repos/demo-app")
        _ = try runGit(["init", "-b", "main"], in: mainRepo)
        try "hello\n".write(to: mainRepo.appendingPathComponent("README.md"), atomically: true, encoding: .utf8)
        _ = try runGit(["add", "README.md"], in: mainRepo)
        _ = try runGit(["commit", "-m", "init"], in: mainRepo)

        let worktreeParent = try sandbox.createDirectory(relativeToHome: "multica_workspaces/demo-app-12345678/task-01")
        let worktreeURL = worktreeParent.appendingPathComponent("workdir")
        let worktreeFSPath = PlatformPath.fileSystemPath(for: worktreeURL)
        _ = try runGit(["worktree", "add", "-b", "task-01-branch", worktreeFSPath], in: mainRepo)

        let service = GitWorktreeService(platform: HostPlatformAdapter.shared)

        // 1. 普通主仓库不应被识别为 linked worktree
        XCTAssertNil(service.inspectWorktree(at: mainRepo))

        // 2. 干净 worktree 识别准确
        let cleanInfo = try XCTUnwrap(service.inspectWorktree(at: worktreeURL))
        XCTAssertFalse(cleanInfo.isLocked)
        XCTAssertEqual(cleanInfo.hasUncommittedChanges, false)
        XCTAssertEqual(cleanInfo.repositoryName, "demo-app")
        XCTAssertTrue(FileManager.default.fileExists(atPath: PlatformPath.fileSystemPath(for: cleanInfo.gitDirURL)))

        // 3. 修改文件后应检出未提交改动
        try "dirty".write(to: worktreeURL.appendingPathComponent("untracked.txt"), atomically: true, encoding: .utf8)
        let dirtyInfo = try XCTUnwrap(service.inspectWorktree(at: worktreeURL))
        XCTAssertEqual(dirtyInfo.hasUncommittedChanges, true)

        // 4. 锁定 worktree 后应报告 isLocked = true 且拒绝 prune
        _ = try runGit(["worktree", "lock", worktreeFSPath], in: mainRepo)
        let lockedInfo = try XCTUnwrap(service.inspectWorktree(at: worktreeURL))
        XCTAssertTrue(lockedInfo.isLocked)
        XCTAssertFalse(service.pruneWorktree(info: lockedInfo))

        // 5. 解锁并模拟移入废纸篓后，pruneWorktree 应清理元数据并释放分支
        _ = try runGit(["worktree", "unlock", worktreeFSPath], in: mainRepo)
        let trashDest = try sandbox.createDirectory(relativeToHome: "simulated-trash")
            .appendingPathComponent("task-01")
        try FileManager.default.moveItem(at: worktreeParent, to: trashDest)

        XCTAssertTrue(service.pruneWorktree(info: cleanInfo))
        XCTAssertFalse(FileManager.default.fileExists(atPath: PlatformPath.fileSystemPath(for: cleanInfo.gitDirURL)))
        // 分支已解除 worktree 占用，可安全删除分支验证无残留锁定
        _ = try runGit(["branch", "-D", "task-01-branch"], in: mainRepo)
    }

    func testInspectPassesGitOptionalLocksZeroAndExactArgv() throws {
        let commonGitDir = try sandbox.createDirectory(relativeToHome: "bare/sample.git")
        let adminDir = try sandbox.createDirectory(relativeToHome: "bare/sample.git/worktrees/wt1")
        try "../..\n".write(to: adminDir.appendingPathComponent("commondir"), atomically: true, encoding: .utf8)

        let wtURL = try sandbox.createDirectory(relativeToHome: "wt/workdir")
        try "gitdir: \(PlatformPath.normalize(adminDir))\n".write(to: wtURL.appendingPathComponent(".git"), atomically: true, encoding: .utf8)

        let recorder = RecordingProcessLauncher()
        recorder.stubResult = ProcessRunResult(exitCode: 0, standardOutput: " M file.swift\n")
        let fakeGit = URL(fileURLWithPath: "/usr/bin/git")
        let service = GitWorktreeService(
            platform: HostPlatformAdapter.shared,
            launcher: recorder,
            gitExecutableOverride: fakeGit
        )

        let info = try XCTUnwrap(service.inspectWorktree(at: wtURL))
        XCTAssertEqual(info.hasUncommittedChanges, true)
        XCTAssertEqual(info.repositoryName, "sample")
        XCTAssertEqual(recorder.calls.count, 1)
        XCTAssertEqual(
            recorder.calls[0].arguments,
            ["-C", PlatformPath.fileSystemPath(for: wtURL.standardizedFileURL), "status", "--porcelain", "--untracked-files=normal"]
        )
        XCTAssertEqual(recorder.calls[0].environment["GIT_OPTIONAL_LOCKS"], "0")
        XCTAssertEqual(recorder.calls[0].environment["GIT_TERMINAL_PROMPT"], "0")

        // 移走目录后 prune 使用固定 --git-dir worktree prune
        try FileManager.default.removeItem(at: wtURL)
        recorder.stubResult = ProcessRunResult(exitCode: 0)
        XCTAssertTrue(service.pruneWorktree(info: info))
        XCTAssertEqual(recorder.calls.count, 2)
        XCTAssertEqual(
            recorder.calls[1].arguments,
            ["--git-dir", PlatformPath.fileSystemPath(for: commonGitDir.standardizedFileURL), "worktree", "prune"]
        )
    }

    func testIgnoresSymlinkDotGit() throws {
        #if os(Windows)
        throw XCTSkip("POSIX symlink creation requires elevated privileges on Windows")
        #else
        let adminDir = try sandbox.createDirectory(relativeToHome: "bare/sample.git/worktrees/wt1")
        let pointerFile = sandbox.homeURL.appendingPathComponent("pointer")
        try "gitdir: \(adminDir.path)\n".write(to: pointerFile, atomically: true, encoding: .utf8)

        let wtURL = try sandbox.createDirectory(relativeToHome: "wt-symlink")
        try FileManager.default.createSymbolicLink(
            at: wtURL.appendingPathComponent(".git"),
            withDestinationURL: pointerFile
        )

        let service = GitWorktreeService(platform: HostPlatformAdapter.shared)
        XCTAssertNil(service.inspectWorktree(at: wtURL))
        #endif
    }
}
