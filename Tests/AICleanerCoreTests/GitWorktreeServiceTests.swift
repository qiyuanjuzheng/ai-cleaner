@testable import AICleanerCore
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
    var commandResults: [String: ProcessRunResult] = [:]

    func run(
        executable: URL,
        arguments: [String],
        environment: [String: String],
        timeout: TimeInterval,
        outputLimit: Int
    ) -> ProcessRunResult? {
        lock.lock()
        calls.append(Call(executable: executable, arguments: arguments, environment: environment))
        let result = arguments.lazy.compactMap { self.commandResults[$0] }.first ?? stubResult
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
            // Match the scanner's isolated Git configuration when creating fixtures.
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": PlatformPath.fileSystemPath(for: sandbox.homeURL.appendingPathComponent("gitconfig")),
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
        XCTAssertEqual(cleanInfo.hasUnmergedCommits, false)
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
        XCTAssertNil(lockedInfo.hasUncommittedChanges)
        XCTAssertNil(lockedInfo.hasUnmergedCommits)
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

        try "\(PlatformPath.normalize(wtURL.appendingPathComponent(".git")))\n".write(
            to: adminDir.appendingPathComponent("gitdir"), atomically: true, encoding: .utf8
        )
        try "ref: refs/heads/feature/task\n".write(
            to: adminDir.appendingPathComponent("HEAD"), atomically: true, encoding: .utf8
        )
        let recorder = RecordingProcessLauncher()
        recorder.commandResults = [
            "config": ProcessRunResult(exitCode: 1),
            "status": ProcessRunResult(exitCode: 0, standardOutput: " M file.swift\n"),
            "rev-list": ProcessRunResult(exitCode: -1, timedOut: true)
        ]
        let fakeGit = URL(fileURLWithPath: "/usr/bin/git")
        let service = GitWorktreeService(
            platform: HostPlatformAdapter.shared,
            launcher: recorder,
            gitExecutableOverride: fakeGit
        )

        let info = try XCTUnwrap(service.inspectWorktree(at: wtURL))
        XCTAssertEqual(info.hasUncommittedChanges, true)
        XCTAssertEqual(info.repositoryName, "sample")
        XCTAssertNil(info.hasUnmergedCommits)
        let checkoutPath = PlatformPath.fileSystemPath(for: info.worktreeURL)
        let options = [
            "-C", checkoutPath, "--git-dir=" + PlatformPath.fileSystemPath(for: info.gitDirURL),
            "--work-tree=" + checkoutPath, "-c", "core.fsmonitor=false"
        ]
        XCTAssertEqual(recorder.calls.map(\.arguments), [
            options + ["config", "--includes", "--name-only", "--get-regexp", #"^filter\..*\.(clean|process|required)$"#],
            options + ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=dirty", "--no-renames"],
            options + ["rev-list", "--max-count=1", "HEAD", "--not", "--remotes",
                       "--exclude=refs/heads/feature/task", "--glob=refs/heads", "--"]
        ])
        for call in recorder.calls {
            XCTAssertEqual(call.environment["GIT_OPTIONAL_LOCKS"], "0")
            XCTAssertEqual(call.environment["GIT_TERMINAL_PROMPT"], "0")
            XCTAssertEqual(call.environment["GIT_NO_LAZY_FETCH"], "1")
            XCTAssertEqual(call.environment["GIT_ALLOW_PROTOCOL"], "")
        }

        // 移走目录后 prune 使用固定 --git-dir worktree prune
        try FileManager.default.removeItem(at: wtURL)
        recorder.stubResult = ProcessRunResult(exitCode: 0)
        XCTAssertTrue(service.pruneWorktree(info: info))
        XCTAssertEqual(recorder.calls.count, 4)
        XCTAssertEqual(
            recorder.calls.last?.arguments,
            ["--git-dir", PlatformPath.fileSystemPath(for: info.commonGitDirURL), "worktree", "prune"]
        )
        XCTAssertEqual(
            try HostPlatformAdapter.shared.identity(at: info.commonGitDirURL),
            try HostPlatformAdapter.shared.identity(at: commonGitDir)
        )
    }

    func testRejectsCheckoutWhenRegistrationBacklinkNamesAnotherCheckout() throws {
        let repository = try makeRepository()
        let checkout = try addWorktree("checkout", in: repository)
        let service = GitWorktreeService()
        let info = try XCTUnwrap(service.inspectWorktree(at: checkout, checkDirtyStatus: false))
        let otherCheckout = try sandbox.createDirectory(relativeToHome: "other-checkout")
        try "\(PlatformPath.normalize(otherCheckout.appendingPathComponent(".git")))\n".write(
            to: info.gitDirURL.appendingPathComponent("gitdir"), atomically: true, encoding: .utf8
        )

        XCTAssertNil(service.inspectWorktree(at: checkout, checkDirtyStatus: false))
    }

    func testRejectsCheckoutWhenCommonDirectoryDisagreesWithRegistrationParent() throws {
        let repository = try makeRepository()
        let checkout = try addWorktree("checkout", in: repository)
        let service = GitWorktreeService()
        let info = try XCTUnwrap(service.inspectWorktree(at: checkout, checkDirtyStatus: false))
        let otherCommonDir = try sandbox.createDirectory(relativeToHome: "other.git")
        try "\(PlatformPath.normalize(otherCommonDir))\n".write(
            to: info.gitDirURL.appendingPathComponent("commondir"), atomically: true, encoding: .utf8
        )

        XCTAssertNil(service.inspectWorktree(at: checkout, checkDirtyStatus: false))
    }

    func testRejectsOversizedCheckoutPointer() throws {
        let repository = try makeRepository()
        let checkout = try addWorktree("checkout", in: repository)
        let gitFile = checkout.appendingPathComponent(".git")
        let pointer = try String(contentsOf: gitFile, encoding: .utf8)
        try (pointer + String(repeating: " ", count: 4_096)).write(to: gitFile, atomically: true, encoding: .utf8)

        XCTAssertNil(GitWorktreeService().inspectWorktree(at: checkout, checkDirtyStatus: false))
    }

    func testReachabilityIgnoresCurrentBranchAndCountsOtherLocalAndRemoteBranches() throws {
        let repository = try makeRepository()
        let checkout = try addWorktree("checkout", in: repository)
        let service = GitWorktreeService()
        _ = try runGit(["commit", "--allow-empty", "-m", "Only on checkout"], in: checkout)
        XCTAssertEqual(service.inspectWorktree(at: checkout)?.hasUnmergedCommits, true)

        let remote = try sandbox.createDirectory(relativeToHome: "remote.git")
        _ = try runGit(["init", "--bare"], in: remote)
        _ = try runGit(["remote", "add", "origin", PlatformPath.fileSystemPath(for: remote)], in: checkout)
        _ = try runGit(["push", "origin", "checkout"], in: checkout)
        XCTAssertEqual(service.inspectWorktree(at: checkout)?.hasUnmergedCommits, false)

        _ = try runGit(["update-ref", "-d", "refs/remotes/origin/checkout"], in: repository)
        _ = try runGit(["merge", "--ff-only", "checkout"], in: repository)
        XCTAssertEqual(service.inspectWorktree(at: checkout)?.hasUnmergedCommits, false)
    }

    func testDetectsUnreachableDetachedHeadCommit() throws {
        let repository = try makeRepository()
        let checkout = try addWorktree("checkout", in: repository)
        _ = try runGit(["checkout", "--detach"], in: checkout)
        let service = GitWorktreeService()
        XCTAssertEqual(service.inspectWorktree(at: checkout)?.hasUnmergedCommits, false)
        _ = try runGit(["commit", "--allow-empty", "-m", "Detached commit"], in: checkout)
        XCTAssertEqual(service.inspectWorktree(at: checkout)?.hasUnmergedCommits, true)
    }

    func testEnumerationReadsRelativeBacklinksWithoutLaunchingGit() throws {
        let repository = try makeRepository()
        let first = try addWorktree("first", in: repository)
        let second = try addWorktree("second", in: repository)
        let recorder = RecordingProcessLauncher()
        let service = GitWorktreeService(launcher: recorder, gitExecutableOverride: try resolveTestGitExecutable())
        let info = try XCTUnwrap(service.inspectWorktree(at: first, checkDirtyStatus: false))
        try "../../../../first/.git\n".write(
            to: info.gitDirURL.appendingPathComponent("gitdir"), atomically: true, encoding: .utf8
        )
        try "gitdir: ../repository/.git/worktrees/first\n".write(
            to: first.appendingPathComponent(".git"), atomically: true, encoding: .utf8
        )
        let invalidDirectory = try sandbox.createDirectory(relativeToHome: "repository/.git/worktrees/invalid")
        try "../../config\n".write(
            to: invalidDirectory.appendingPathComponent("gitdir"), atomically: true, encoding: .utf8
        )
        let falseCommon = try sandbox.createDirectory(relativeToHome: "different.git")
        let worktrees = service.enumerateRegisteredWorktrees(inCommonGitDir: info.commonGitDirURL)
        XCTAssertEqual(Set(worktrees.map(\.lastPathComponent)), [first.lastPathComponent, second.lastPathComponent])
        XCTAssertEqual(service.enumerateRegisteredWorktrees(inCommonGitDir: falseCommon), [])
        XCTAssertEqual(service.enumerateRegisteredWorktrees(inCommonGitDir: info.commonGitDirURL, isCancelled: { true }), [])
        XCTAssertNotNil(service.inspectWorktree(at: first, checkDirtyStatus: false, expectedCommonGitDir: info.commonGitDirURL))
        XCTAssertNil(service.inspectWorktree(at: first, checkDirtyStatus: false, expectedCommonGitDir: falseCommon))
        XCTAssertTrue(recorder.calls.isEmpty)
    }

    func testScopedRegistrationRequiresMissingCheckoutAndUnchangedUnlockedMetadata() throws {
        let repository = try makeRepository()
        let checkout = try addWorktree("checkout", in: repository)
        let service = GitWorktreeService()
        let info = try XCTUnwrap(service.inspectWorktree(at: checkout, checkDirtyStatus: false))
        XCTAssertFalse(service.registrationCanBeTrashed(info))
        try FileManager.default.moveItem(at: checkout, to: sandbox.rootURL.appendingPathComponent("trashed-checkout"))
        XCTAssertTrue(service.registrationCanBeTrashed(info))

        let locked = info.gitDirURL.appendingPathComponent("locked")
        try "locked after checkout move\n".write(to: locked, atomically: true, encoding: .utf8)
        XCTAssertFalse(service.registrationCanBeTrashed(info))
        try FileManager.default.removeItem(at: locked)

        let backlink = info.gitDirURL.appendingPathComponent("gitdir")
        let oldBacklink = try String(contentsOf: backlink, encoding: .utf8)
        try oldBacklink.write(to: backlink, atomically: true, encoding: .utf8)
        XCTAssertFalse(service.registrationCanBeTrashed(info))
    }

    func testRejectsSymlinkInGitMetadataAncestry() throws {
        #if os(Windows)
        throw XCTSkip("POSIX symlink creation requires elevated privileges on Windows")
        #else
        let repository = try makeRepository()
        let checkout = try addWorktree("checkout", in: repository)
        let service = GitWorktreeService()
        let info = try XCTUnwrap(service.inspectWorktree(at: checkout, checkDirtyStatus: false))
        let originalWorktrees = info.gitDirURL.deletingLastPathComponent()
        let redirected = sandbox.rootURL.appendingPathComponent("redirected-worktrees")
        try FileManager.default.moveItem(at: originalWorktrees, to: redirected)
        try FileManager.default.createSymbolicLink(at: originalWorktrees, withDestinationURL: redirected)
        XCTAssertNil(service.inspectWorktree(at: checkout, checkDirtyStatus: false))
        XCTAssertEqual(service.enumerateRegisteredWorktrees(inCommonGitDir: info.commonGitDirURL), [])
        #endif
    }

    func testDoesNotRunConfiguredFiltersOrFsmonitor() throws {
        #if os(Windows)
        throw XCTSkip("Git test command uses POSIX shell utilities")
        #else
        let repository = try makeRepository()
        let checkout = try addWorktree("checkout", in: repository)
        let monitoredFile = checkout.appendingPathComponent("sample.txt")
        try "original\n".write(to: monitoredFile, atomically: true, encoding: .utf8)
        try "sample.txt filter=example\n".write(
            to: checkout.appendingPathComponent(".gitattributes"), atomically: true, encoding: .utf8
        )
        _ = try runGit(["add", ".gitattributes", "sample.txt"], in: checkout)
        _ = try runGit(["commit", "-m", "Add monitored file"], in: checkout)

        let monitor = sandbox.rootURL.appendingPathComponent("monitor.sh")
        try "#!/bin/sh\ntouch executed-fsmonitor\n".write(to: monitor, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: monitor.path)
        _ = try runGit(["config", "core.fsmonitor", PlatformPath.fileSystemPath(for: monitor)], in: checkout)
        XCTAssertEqual(GitWorktreeService().inspectWorktree(at: checkout)?.hasUncommittedChanges, false)
        XCTAssertFalse(FileManager.default.fileExists(atPath: checkout.appendingPathComponent("executed-fsmonitor").path))

        _ = try runGit(["config", "filter.example.clean", "touch executed-filter; cat"], in: checkout)
        try "modified tracked file\n".write(to: monitoredFile, atomically: true, encoding: .utf8)
        let result = try XCTUnwrap(GitWorktreeService().inspectWorktree(at: checkout))
        XCTAssertNil(result.hasUncommittedChanges)
        XCTAssertEqual(result.hasUnmergedCommits, true)
        XCTAssertFalse(FileManager.default.fileExists(atPath: checkout.appendingPathComponent("executed-filter").path))
        #endif
    }

    private func makeRepository() throws -> URL {
        let repository = try sandbox.createDirectory(relativeToHome: "repository")
        _ = try runGit(["init", "-b", "main"], in: repository)
        _ = try runGit(["commit", "--allow-empty", "-m", "Initial commit"], in: repository)
        return repository
    }

    private func addWorktree(_ name: String, in repository: URL) throws -> URL {
        let checkout = sandbox.homeURL.appendingPathComponent(name, isDirectory: true)
        _ = try runGit(["worktree", "add", "-b", name, PlatformPath.fileSystemPath(for: checkout)], in: repository)
        return checkout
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
