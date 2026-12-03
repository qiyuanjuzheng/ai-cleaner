import AICleanerCore
import Foundation
import XCTest

final class TaskWorkspaceScanAndTrashTests: XCTestCase {
    private var sandbox: TestSandbox!

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "TaskWorkspaceTests")
    }

    override func tearDown() {
        sandbox?.cleanup()
        sandbox = nil
    }

    func testScanRuleResolvesDynamicPrefixRootsAndSubpathsWithoutFollowingSymlinks() throws {
        let defaultRoot = try sandbox.createDirectory(relativeToHome: "multica_workspaces")
        let hostedRoot = try sandbox.createDirectory(relativeToHome: "multica_workspaces_desktop-api.multica.ai")
        _ = try sandbox.createDirectory(relativeToHome: "multica_workspaces_desktop-api.multica.ai/.skill-cache")
        _ = try sandbox.createDirectory(relativeToHome: "other_folder")
        #if !os(Windows)
        let externalTarget = try sandbox.createDirectory(relativeToHome: "external_target")
        let symlinkRoot = sandbox.homeURL.appendingPathComponent("multica_workspaces_symlink")
        try FileManager.default.createSymbolicLink(at: symlinkRoot, withDestinationURL: externalTarget)
        #endif

        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: HostPlatformAdapter.shared.platform,
            homeDirectory: sandbox.homeURL
        )

        let workspaceRule = ScanRule(
            id: "multica-task-workspaces",
            displayName: "任务工作区",
            path: "multica_workspaces*",
            category: .sessions,
            mode: .taskWorkspaces,
            recommendation: .reviewSuggested,
            explanation: "Multica 任务沙箱",
            safetyProfile: .ephemeralWorkspace,
            workspaceMaxDepth: 2,
            excludeDirNames: [".repos", ".skill-cache", ".task_roots"],
            anyMarkers: [".gc_meta.json"],
            lockFiles: [".task_lock"],
            worktreeSubpath: "workdir",
            taskWorkspaceCompletion: TaskWorkspaceCompletionRule(
                marker: ".gc_meta.json",
                titleKeys: ["issue_identifier", "issueIdentifier", "task_identifier", "title", "task_title"]
            )
        )

        let resolvedRoots = workspaceRule.resolveURLs(homeDirectory: sandbox.homeURL, platform: platform)
        XCTAssertEqual(
            Set(resolvedRoots.map { $0.standardizedFileURL.path }),
            Set([defaultRoot.standardizedFileURL.path, hostedRoot.standardizedFileURL.path])
        )
        XCTAssertEqual(
            workspaceRule.resolveURL(homeDirectory: sandbox.homeURL).standardizedFileURL.path,
            defaultRoot.standardizedFileURL.path
        )

        let cacheRule = ScanRule(
            id: "multica-skill-cache",
            displayName: "技能缓存",
            path: "multica_workspaces*/.skill-cache",
            category: .cache,
            mode: .directory,
            recommendation: .recommended,
            explanation: "技能缓存"
        )
        let resolvedCaches = cacheRule.resolveURLs(homeDirectory: sandbox.homeURL, platform: platform)
        XCTAssertEqual(
            resolvedCaches.map { $0.standardizedFileURL.path },
            [hostedRoot.appendingPathComponent(".skill-cache").standardizedFileURL.path]
        )
    }

    func testScanRuleRejectsUnsafeWildcards() throws {
        _ = try sandbox.createDirectory(relativeToHome: "a")
        _ = try sandbox.createDirectory(relativeToHome: ".hidden_dir")
        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: HostPlatformAdapter.shared.platform,
            homeDirectory: sandbox.homeURL
        )

        let tooShort = ScanRule(
            id: "bad-short",
            displayName: "bad",
            path: "a*",
            category: .cache,
            mode: .directory,
            explanation: "bad"
        )
        XCTAssertTrue(tooShort.resolveURLs(homeDirectory: sandbox.homeURL, platform: platform).isEmpty)

        let hiddenWildcard = ScanRule(
            id: "bad-hidden",
            displayName: "bad",
            path: ".hidden*",
            category: .cache,
            mode: .directory,
            explanation: "bad"
        )
        XCTAssertTrue(hiddenWildcard.resolveURLs(homeDirectory: sandbox.homeURL, platform: platform).isEmpty)
    }

    func testEphemeralWorkspaceProfileAllowsRepoArtifactsAndAuthSymlinkWhileStillBlockingSystemCreds() throws {
        let safetyGuard = SafetyGuard(homeDirectory: sandbox.homeURL)
        let sizer = DirectorySizer()

        // 外部凭据目标（模拟 ~/.codex/auth.json）
        let codexDir = try sandbox.createDirectory(relativeToHome: ".codex")
        let externalAuth = codexDir.appendingPathComponent("auth.json")
        try "{\"token\":\"secret\"}".write(to: externalAuth, atomically: true, encoding: .utf8)

        let taskDir = try sandbox.createDirectory(relativeToHome: "multica_workspaces/demo/task-1")
        let workdir = try sandbox.createDirectory(relativeToHome: "multica_workspaces/demo/task-1/workdir")
        let codexHome = try sandbox.createDirectory(relativeToHome: "multica_workspaces/demo/task-1/codex-home")
        try "AGENTS".write(to: workdir.appendingPathComponent("AGENTS.md"), atomically: true, encoding: .utf8)
        try "{}".write(to: workdir.appendingPathComponent("config.json"), atomically: true, encoding: .utf8)
        try "export {}".write(to: workdir.appendingPathComponent("oauth.ts"), atomically: true, encoding: .utf8)
        try Data(repeating: 0x41, count: 1024).write(to: workdir.appendingPathComponent("cache.sqlite"))
        #if !os(Windows)
        try FileManager.default.createSymbolicLink(
            at: codexHome.appendingPathComponent("auth.json"),
            withDestinationURL: externalAuth
        )
        #else
        try "{\"token\":\"ephemeral\"}".write(
            to: codexHome.appendingPathComponent("auth.json"),
            atomically: true,
            encoding: .utf8
        )
        #endif

        // standard 档位必须拦截（保持既有防线零回归）
        XCTAssertFalse(safetyGuard.validateTargetRecursively(taskDir, safetyProfile: .standard).isAllowed)
        let standardInspection = try XCTUnwrap(sizer.inspect(url: taskDir, safetyGuard: safetyGuard, safetyProfile: .standard))
        XCTAssertNotNil(standardInspection.protectedDescendantReason)

        // ephemeralWorkspace 档位允许通过（且不会跟随软链）
        XCTAssertTrue(safetyGuard.validateTargetRecursively(taskDir, safetyProfile: .ephemeralWorkspace).isAllowed)
        let workspaceInspection = try XCTUnwrap(sizer.inspect(url: taskDir, safetyGuard: safetyGuard, safetyProfile: .ephemeralWorkspace))
        XCTAssertNil(workspaceInspection.protectedDescendantReason)
        XCTAssertGreaterThan(workspaceInspection.sizeBytes, 0)

        // 若目录内混入系统凭据目录（.ssh）或指向 .ssh 的符号链接，ephemeralWorkspace 仍必须硬拦截
        #if !os(Windows)
        let sshDir = try sandbox.createDirectory(relativeToHome: ".ssh")
        let sshKey = sshDir.appendingPathComponent("id_ed25519")
        try "PRIVATE".write(to: sshKey, atomically: true, encoding: .utf8)
        let evilLink = taskDir.appendingPathComponent("stolen-key")
        try FileManager.default.createSymbolicLink(at: evilLink, withDestinationURL: sshKey)
        XCTAssertFalse(safetyGuard.validateTargetRecursively(taskDir, safetyProfile: .ephemeralWorkspace).isAllowed)
        try FileManager.default.removeItem(at: evilLink)
        #endif

        _ = try sandbox.createDirectory(relativeToHome: "multica_workspaces/demo/task-1/.ssh")
        XCTAssertFalse(safetyGuard.validateTargetRecursively(taskDir, safetyProfile: .ephemeralWorkspace).isAllowed)

        // 容器根（~/.codex/worktrees、~/.cursor/worktrees）仍禁止作为整体目标
        let codexWorktrees = try sandbox.createDirectory(relativeToHome: ".codex/worktrees")
        let cursorWorktrees = try sandbox.createDirectory(relativeToHome: ".cursor/worktrees")
        XCTAssertFalse(safetyGuard.validateTarget(codexWorktrees, safetyProfile: .ephemeralWorkspace).isAllowed)
        XCTAssertFalse(safetyGuard.validateTarget(cursorWorktrees, safetyProfile: .ephemeralWorkspace).isAllowed)
    }

    func testWindowsHiddenGitPointerAllowedOnlyForEphemeralWorkspace() throws {
        let taskDir = try sandbox.createDirectory(relativeToHome: "multica_workspaces/demo/task-win")
        let workdir = try sandbox.createDirectory(relativeToHome: "multica_workspaces/demo/task-win/workdir")
        let gitPointer = workdir.appendingPathComponent(".git")
        try "gitdir: C:/repos/demo.git/worktrees/task-win\n".write(to: gitPointer, atomically: true, encoding: .utf8)
        try "hello\n".write(to: workdir.appendingPathComponent("README.md"), atomically: true, encoding: .utf8)

        let hiddenPaths = LockPathBox(initial: [PlatformPath.normalize(gitPointer)])
        let winPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .windows,
            homeDirectory: sandbox.homeURL,
            identityOverride: { url in
                let real = try HostPlatformAdapter.shared.identity(at: url)
                guard hiddenPaths.contains(PlatformPath.normalize(url)) else {
                    return real
                }
                return FileIdentity(
                    kind: real.kind,
                    owner: real.owner,
                    volumeID: real.volumeID,
                    fileID: real.fileID,
                    fileIDHigh: real.fileIDHigh,
                    size: real.size,
                    modifiedTimestamp: real.modifiedTimestamp,
                    changedTimestamp: real.changedTimestamp,
                    createdTimestamp: real.createdTimestamp,
                    isHiddenOrSystem: true
                )
            }
        )
        let safetyGuard = SafetyGuard(platform: winPlatform, homeDirectory: sandbox.homeURL)
        let sizer = DirectorySizer(platform: winPlatform)

        // 1. standard 档位下，Windows 隐藏的 .git 指针文件仍被拦截
        XCTAssertFalse(safetyGuard.validateTargetRecursively(taskDir, safetyProfile: .standard).isAllowed)
        XCTAssertNotNil(sizer.inspect(url: taskDir, safetyGuard: safetyGuard, safetyProfile: .standard)?.protectedDescendantReason)

        // 2. ephemeralWorkspace 档位下，允许 Git for Windows 默认标记为 HIDDEN 的常规 `.git` 指针文件
        XCTAssertTrue(safetyGuard.validateTargetRecursively(taskDir, safetyProfile: .ephemeralWorkspace).isAllowed)
        XCTAssertNil(sizer.inspect(url: taskDir, safetyGuard: safetyGuard, safetyProfile: .ephemeralWorkspace)?.protectedDescendantReason)

        // 3. 同一目录下其他隐藏/系统文件（如 desktop.ini）在 ephemeralWorkspace 下仍必须硬拦截
        let desktopIni = workdir.appendingPathComponent("desktop.ini")
        try "[.ShellClassInfo]\n".write(to: desktopIni, atomically: true, encoding: .utf8)
        hiddenPaths.insert(PlatformPath.normalize(desktopIni))
        XCTAssertFalse(safetyGuard.validateTargetRecursively(taskDir, safetyProfile: .ephemeralWorkspace).isAllowed)
        try FileManager.default.removeItem(at: desktopIni)

        // 4. 隐藏的 `.git/` 目录（而非指针文件）在 ephemeralWorkspace 下仍必须硬拦截
        try FileManager.default.removeItem(at: gitPointer)
        try FileManager.default.createDirectory(at: gitPointer, withIntermediateDirectories: true)
        XCTAssertFalse(safetyGuard.validateTargetRecursively(taskDir, safetyProfile: .ephemeralWorkspace).isAllowed)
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

    func testMulticaTaskWorkspacesEndToEndScanLockProtectionAndTrashPrune() throws {
        // 1. 准备真实主仓库和外部凭据（验证软链不伤原文件）
        let codexDir = try sandbox.createDirectory(relativeToHome: ".codex")
        let externalAuth = codexDir.appendingPathComponent("auth.json")
        try "{\"token\":\"keep-me\"}".write(to: externalAuth, atomically: true, encoding: .utf8)

        let wsRoot = try sandbox.createDirectory(relativeToHome: "multica_workspaces_desktop-api.multica.ai")
        let bareRepo = try sandbox.createDirectory(relativeToHome: "multica_workspaces_desktop-api.multica.ai/.repos/ai-cleaner.git")
        let seedRepo = try sandbox.createDirectory(relativeToHome: "seed-repo")
        _ = try runGit(["init", "-b", "main"], in: seedRepo)
        try ".build/\n".write(to: seedRepo.appendingPathComponent(".gitignore"), atomically: true, encoding: .utf8)
        try "AGENTS".write(to: seedRepo.appendingPathComponent("AGENTS.md"), atomically: true, encoding: .utf8)
        try "{}".write(to: seedRepo.appendingPathComponent("config.json"), atomically: true, encoding: .utf8)
        try "export {}".write(to: seedRepo.appendingPathComponent("oauth.ts"), atomically: true, encoding: .utf8)
        _ = try runGit(["add", "."], in: seedRepo)
        _ = try runGit(["commit", "-m", "initial"], in: seedRepo)
        let bareRepoFS = PlatformPath.fileSystemPath(for: bareRepo)
        _ = try runGit(["clone", "--bare", PlatformPath.fileSystemPath(for: seedRepo), bareRepoFS])

        // 共享目录（应被排除或单独归类，不当成任务）
        let skillCache = try sandbox.createDirectory(relativeToHome: "multica_workspaces_desktop-api.multica.ai/.skill-cache")
        try Data(repeating: 0x01, count: 2048).write(to: skillCache.appendingPathComponent("cache.bin"))
        let taskRoots = try sandbox.createDirectory(relativeToHome: "multica_workspaces_desktop-api.multica.ai/.task_roots")
        try "{}".write(to: taskRoots.appendingPathComponent("index.json"), atomically: true, encoding: .utf8)

        // (a) 已完成且干净的任务沙箱
        let completedTask = try sandbox.createDirectory(
            relativeToHome: "multica_workspaces_desktop-api.multica.ai/ai-cleaner-e6d4d93c2628/task-09d5897b8ac1"
        )
        let completedWorkdir = completedTask.appendingPathComponent("workdir")
        _ = try runGit(["--git-dir", bareRepoFS, "worktree", "add", "-b", "branch-completed", PlatformPath.fileSystemPath(for: completedWorkdir)])
        let buildDir = completedWorkdir.appendingPathComponent(".build")
        try FileManager.default.createDirectory(at: buildDir, withIntermediateDirectories: true)
        try Data(repeating: 0x55, count: 4096).write(to: buildDir.appendingPathComponent("artifact.o"))
        let codexHome = completedTask.appendingPathComponent("codex-home")
        try FileManager.default.createDirectory(at: codexHome, withIntermediateDirectories: true)
        #if !os(Windows)
        try FileManager.default.createSymbolicLink(
            at: codexHome.appendingPathComponent("auth.json"),
            withDestinationURL: externalAuth
        )
        #else
        try "{\"token\":\"ephemeral\"}".write(
            to: codexHome.appendingPathComponent("auth.json"),
            atomically: true,
            encoding: .utf8
        )
        #endif
        try "{\"completed_at\":\"2026-11-01T00:00:00Z\"}".write(
            to: completedTask.appendingPathComponent(".gc_meta.json"),
            atomically: true,
            encoding: .utf8
        )
        try Data().write(to: completedTask.appendingPathComponent(".task_lock"))

        // (b) 含未提交改动的任务沙箱
        let dirtyTask = try sandbox.createDirectory(
            relativeToHome: "multica_workspaces_desktop-api.multica.ai/ai-cleaner-e6d4d93c2628/aicl-27-0bafb013c8bf"
        )
        let dirtyWorkdir = dirtyTask.appendingPathComponent("workdir")
        _ = try runGit(["--git-dir", bareRepoFS, "worktree", "add", "-b", "branch-dirty", PlatformPath.fileSystemPath(for: dirtyWorkdir)])
        try "uncommitted work".write(to: dirtyWorkdir.appendingPathComponent("WIP.md"), atomically: true, encoding: .utf8)
        try "{\"completed_at\":\"2026-11-02T00:00:00Z\"}".write(
            to: dirtyTask.appendingPathComponent(".gc_meta.json"),
            atomically: true,
            encoding: .utf8
        )

        // (c) 运行中任务（通过模拟活跃 OS 锁标记）
        let runningTask = try sandbox.createDirectory(
            relativeToHome: "multica_workspaces_desktop-api.multica.ai/ai-cleaner-e6d4d93c2628/task-running"
        )
        let runningLock = runningTask.appendingPathComponent(".task_lock")
        try Data().write(to: runningLock)
        try "owner".write(to: runningTask.appendingPathComponent(".task_owner"), atomically: true, encoding: .utf8)
        try "data".write(to: runningTask.appendingPathComponent("log.txt"), atomically: true, encoding: .utf8)

        // (d) 被 git worktree lock 锁定的任务
        let gitLockedTask = try sandbox.createDirectory(
            relativeToHome: "multica_workspaces_desktop-api.multica.ai/ai-cleaner-e6d4d93c2628/task-git-locked"
        )
        let gitLockedWorkdir = gitLockedTask.appendingPathComponent("workdir")
        _ = try runGit(["--git-dir", bareRepoFS, "worktree", "add", "-b", "branch-locked", PlatformPath.fileSystemPath(for: gitLockedWorkdir)])
        _ = try runGit(["--git-dir", bareRepoFS, "worktree", "lock", PlatformPath.fileSystemPath(for: gitLockedWorkdir)])
        try "{}".write(to: gitLockedTask.appendingPathComponent(".gc_meta.json"), atomically: true, encoding: .utf8)

        // (e) 无 marker 的普通目录（应被忽略）
        let randomDir = try sandbox.createDirectory(
            relativeToHome: "multica_workspaces_desktop-api.multica.ai/ai-cleaner-e6d4d93c2628/random-folder"
        )
        try "keep".write(to: randomDir.appendingPathComponent("notes.txt"), atomically: true, encoding: .utf8)

        let lockBox = LockPathBox(initial: [PlatformPath.normalize(runningLock)])

        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: HostPlatformAdapter.shared.platform,
            homeDirectory: sandbox.homeURL,
            activeLockOverride: { url in
                lockBox.contains(PlatformPath.normalize(url))
            }
        )

        let profile = AIClientProfile(
            id: "multica",
            name: "Multica",
            symbolName: "cpu",
            accentToken: "multica",
            description: "Multica",
            protectedSummary: "Protected",
            rules: [
                ScanRule(
                    id: "multica-task-workspaces",
                    displayName: "任务沙箱工作区",
                    path: "multica_workspaces*",
                    category: .sessions,
                    mode: .taskWorkspaces,
                    recommendation: .reviewSuggested,
                    explanation: "Multica 任务沙箱",
                    safetyProfile: .ephemeralWorkspace,
                    workspaceMaxDepth: 2,
                    excludeDirNames: [".repos", ".skill-cache", ".task_roots"],
                    anyMarkers: [".gc_meta.json", ".multica_sidecar_manifest.json", ".task_owner"],
                    lockFiles: [".task_lock"],
                    worktreeSubpath: "workdir",
                    taskWorkspaceCompletion: TaskWorkspaceCompletionRule(
                        marker: ".gc_meta.json",
                        titleKeys: ["issue_identifier", "issueIdentifier", "task_identifier", "title", "task_title"]
                    )
                ),
                ScanRule(
                    id: "multica-skill-cache",
                    displayName: "技能缓存",
                    path: "multica_workspaces*/.skill-cache",
                    category: .cache,
                    mode: .directory,
                    recommendation: .recommended,
                    explanation: "技能缓存"
                ),
                ScanRule(
                    id: "multica-protected-repos",
                    displayName: "共享仓库缓存 (.repos)",
                    path: "multica_workspaces*/.repos",
                    category: .protectedData,
                    mode: .directory,
                    recommendation: .notRecommended,
                    explanation: "共享裸仓"
                )
            ]
        )

        let engine = ScanEngine(
            homeDirectory: sandbox.homeURL,
            builtInProfiles: [profile],
            systemTempRoot: nil,
            platform: platform
        )
        let report = engine.scan()
        let summary = try XCTUnwrap(report.clientSummaries.first)

        // 验证保护项 (.repos) 被透明统计
        XCTAssertEqual(summary.protectedItems.map(\.ruleID), ["multica-protected-repos"])

        // 验证任务工作区仅扫出 completed 与 dirty（排除 .repos/.task_roots/random-folder/running/git-locked）
        let taskItems = summary.items.filter { $0.ruleID == "multica-task-workspaces" }
        XCTAssertEqual(Set(taskItems.map(\.fileName)), Set(["task-09d5897b8ac1", "aicl-27-0bafb013c8bf"]))

        let completedItem = try XCTUnwrap(taskItems.first { $0.fileName == "task-09d5897b8ac1" })
        XCTAssertEqual(completedItem.sessionProjectName, "ai-cleaner")
        XCTAssertEqual(completedItem.displayName, "ai-cleaner · task-09d5897b8ac1")
        XCTAssertEqual(completedItem.recommendation, .reviewSuggested)
        XCTAssertEqual(completedItem.safetyProfile, .ephemeralWorkspace)
        XCTAssertEqual(completedItem.worktreeSubpath, "workdir")
        XCTAssertFalse(completedItem.requiresIndividualSelection)
        XCTAssertEqual(completedItem.safetyNoteMessage?.key, "core.workspace.completedWorktree")

        let dirtyItem = try XCTUnwrap(taskItems.first { $0.fileName == "aicl-27-0bafb013c8bf" })
        XCTAssertTrue(dirtyItem.requiresIndividualSelection)
        XCTAssertEqual(dirtyItem.safetyNoteMessage?.key, "core.workspace.uncommittedChanges")

        // 验证 .skill-cache 被识别为 recommended cache
        let cacheItem = try XCTUnwrap(summary.items.first { $0.ruleID == "multica-skill-cache" })
        XCTAssertEqual(cacheItem.recommendation, .recommended)

        // 2. 执行安全清理：移入废纸篓 + 自动 git worktree prune（且即使有会话指向 workdir 也不被误拦）
        let fakeTrashDir = try sandbox.createDirectory(relativeToHome: "fake-trash")
        let trashPerformer = SandboxMoveTrashPerformer(trashDir: fakeTrashDir)
        let cleaner = TrashCleaner(platform: platform, performer: trashPerformer)

        // 模拟存在指向 completedWorkdir 的会话目录，确保 ephemeralWorkspace 不被 wouldRemoveWorkspace 误拦
        let completedWorkdirNormalized = PlatformPath.normalize(completedWorkdir.standardizedFileURL)
        let syntheticSession = CleanableItem(
            clientID: "codex",
            clientName: "Codex",
            ruleID: "codex-sessions",
            displayName: "session",
            fileName: "s1.jsonl",
            url: sandbox.homeURL.appendingPathComponent(".codex/sessions/s1.jsonl"),
            category: .sessions,
            recommendation: .reviewSuggested,
            safetyNote: "session",
            sizeBytes: 100,
            fileCount: 1,
            modifiedAt: Date(),
            isDirectory: false,
            isCustom: false,
            projectEvidence: .reported(completedWorkdirNormalized)
        )
        let catalog = ProjectSessionCatalog(items: [completedItem, dirtyItem, syntheticSession])
        let completedGroup = try XCTUnwrap(catalog.projects.first { $0.id == .workspace(completedWorkdirNormalized) })
        XCTAssertEqual(completedGroup.id.name, "ai-cleaner · task-09d5897b8ac1")
        XCTAssertEqual(
            Set(completedGroup.sessions.map(\.id)),
            Set([completedItem.id, syntheticSession.id])
        )
        XCTAssertEqual(SessionProjectID.workspace("/work/products/demo").name, "demo")

        let cleanupResult = cleaner.trash(
            items: [completedItem],
            projectCatalog: catalog,
            verifyProjectSelection: true
        )
        XCTAssertEqual(cleanupResult.trashedItems.count, 1)
        XCTAssertTrue(cleanupResult.skippedProtectedItems.isEmpty)
        XCTAssertTrue(cleanupResult.failedItems.isEmpty)
        // 原目录移走，废纸篓里完整保留，且 ~/.codex/auth.json 完好无损
        XCTAssertFalse(FileManager.default.fileExists(atPath: PlatformPath.fileSystemPath(for: completedTask)))
        let trashedLocation = try XCTUnwrap(cleanupResult.trashedItems.first?.resultingTrashURL)
        XCTAssertTrue(FileManager.default.fileExists(atPath: PlatformPath.fileSystemPath(for: trashedLocation.appendingPathComponent("workdir/.build/artifact.o"))))
        XCTAssertEqual(try String(contentsOf: externalAuth, encoding: .utf8), "{\"token\":\"keep-me\"}")
        // Git worktree 登记已被 prune，分支已解锁可删
        _ = try runGit(["--git-dir", bareRepoFS, "branch", "-D", "branch-completed"])

        // 3. 移入前若锁文件突然变为活跃状态，TrashCleaner 必须二次拦截
        let dirtyLock = dirtyTask.appendingPathComponent(".task_lock")
        try Data().write(to: dirtyLock)
        lockBox.insert(PlatformPath.normalize(dirtyLock))

        let blockedByLock = cleaner.trash(items: [dirtyItem])
        XCTAssertTrue(blockedByLock.trashedItems.isEmpty)
        XCTAssertEqual(blockedByLock.skippedProtectedItems.first?.reasonMessage?.key, "safety.workspace.activeTaskLock")

        // 解除锁文件但加 git worktree lock，TrashCleaner 必须二次拦截
        lockBox.remove(PlatformPath.normalize(dirtyLock))
        _ = try runGit(["--git-dir", bareRepoFS, "worktree", "lock", PlatformPath.fileSystemPath(for: dirtyWorkdir)])

        let blockedByGitLock = cleaner.trash(items: [dirtyItem])
        XCTAssertTrue(blockedByGitLock.trashedItems.isEmpty)
        XCTAssertEqual(blockedByGitLock.skippedProtectedItems.first?.reasonMessage?.key, "safety.worktree.locked")

        // 避免 wsRoot 未使用警告
        XCTAssertTrue(FileManager.default.fileExists(atPath: PlatformPath.fileSystemPath(for: wsRoot)))
    }

    func testCodexWorktreeRespectsProtectedMainProjectAndPrunesAfterTrash() throws {
        let mainRepo = try sandbox.createDirectory(relativeToHome: "projects/my-app")
        _ = try runGit(["init", "-b", "main"], in: mainRepo)
        try "hello\n".write(to: mainRepo.appendingPathComponent("README.md"), atomically: true, encoding: .utf8)
        _ = try runGit(["add", "README.md"], in: mainRepo)
        _ = try runGit(["commit", "-m", "init"], in: mainRepo)

        _ = try sandbox.createDirectory(relativeToHome: ".codex/worktrees/2f46")
        let codexWorktree = sandbox.homeURL.appendingPathComponent(".codex/worktrees/2f46/my-app")
        _ = try runGit(["worktree", "add", "-b", "codex-task", PlatformPath.fileSystemPath(for: codexWorktree)], in: mainRepo)

        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: HostPlatformAdapter.shared.platform,
            homeDirectory: sandbox.homeURL
        )
        let profile = AIClientProfile(
            id: "codex",
            name: "Codex",
            symbolName: "terminal",
            accentToken: "codex",
            description: "Codex",
            protectedSummary: "Protected",
            rules: [
                ScanRule(
                    id: "codex-worktrees",
                    displayName: "Git 代码工作树 (worktrees)",
                    path: ".codex/worktrees",
                    category: .sessions,
                    mode: .taskWorkspaces,
                    recommendation: .reviewSuggested,
                    explanation: "Codex worktrees",
                    safetyProfile: .ephemeralWorkspace,
                    workspaceMaxDepth: 2,
                    anyMarkers: [".git"],
                    worktreeSubpath: "."
                )
            ]
        )

        let engine = ScanEngine(
            homeDirectory: sandbox.homeURL,
            builtInProfiles: [profile],
            systemTempRoot: nil,
            platform: platform
        )
        let report = engine.scan()
        let item = try XCTUnwrap(report.clientSummaries.first?.items.first)
        XCTAssertEqual(item.displayName, "my-app · 2f46")
        XCTAssertEqual(item.sessionProjectName, "my-app")
        XCTAssertTrue(item.requiresIndividualSelection)
        XCTAssertEqual(item.safetyNoteMessage?.key, "core.workspace.gitWorktree")

        // 当主仓库被标记为受保护项目时，对应 worktree 应被自动保护拦截
        let protectionStore = ProjectProtectionStore(
            storageURL: sandbox.homeURL.appendingPathComponent("protected-projects.json")
        )
        try protectionStore.save([PlatformPath.normalize(mainRepo.standardizedFileURL)])
        let fakeTrashDir = try sandbox.createDirectory(relativeToHome: "codex-trash")
        let cleaner = TrashCleaner(platform: platform, performer: SandboxMoveTrashPerformer(trashDir: fakeTrashDir))
        let catalog = ProjectSessionCatalog(items: [item])

        let protectedResult = cleaner.trash(
            items: [item],
            projectCatalog: catalog,
            projectProtectionStore: protectionStore,
            verifyProjectSelection: true
        )
        XCTAssertTrue(protectedResult.trashedItems.isEmpty)
        XCTAssertEqual(protectedResult.skippedProtectedItems.first?.reasonMessage?.key, "core.projectProtected")

        // 取消项目保护后，可正常移入废纸篓并 prune 分支
        try protectionStore.save([])
        let cleanResult = cleaner.trash(
            items: [item],
            projectCatalog: catalog,
            projectProtectionStore: protectionStore,
            verifyProjectSelection: true
        )
        XCTAssertEqual(cleanResult.trashedItems.count, 1)
        _ = try runGit(["branch", "-D", "codex-task"], in: mainRepo)
    }

    func testMulticaSessionExtractsWorkspaceIssueKeyAndRealTitleWithoutBoilerplate() throws {
        // 1. 分组名格式化：`ai-cleaner-e6d4d93c2628/aicl-23-e58b0856110a/workdir` → `ai-cleaner · AICL-23`
        XCTAssertEqual(
            SessionProjectID.workspace(
                "/Users/test/multica_workspaces_desktop-api.multica.ai/ai-cleaner-e6d4d93c2628/aicl-23-e58b0856110a/workdir"
            ).name,
            "ai-cleaner · AICL-23"
        )

        // 2. 构建 Multica 裸仓、Issue 任务沙箱与对应的 pi-sessions JSONL
        let bareRepo = try sandbox.createDirectory(relativeToHome: "multica_workspaces/ai-cleaner-e6d4d93c2628/.repos/ai-cleaner.git")
        let seedRepo = try sandbox.createDirectory(relativeToHome: "seed-issue-repo")
        _ = try runGit(["init", "-b", "main"], in: seedRepo)
        try "hello\n".write(to: seedRepo.appendingPathComponent("README.md"), atomically: true, encoding: .utf8)
        _ = try runGit(["add", "."], in: seedRepo)
        _ = try runGit(["commit", "-m", "init"], in: seedRepo)
        let bareRepoFS = PlatformPath.fileSystemPath(for: bareRepo)
        _ = try runGit(["clone", "--bare", PlatformPath.fileSystemPath(for: seedRepo), bareRepoFS])

        let issueTask = try sandbox.createDirectory(
            relativeToHome: "multica_workspaces/ai-cleaner-e6d4d93c2628/aicl-27-0bafb013c8bf"
        )
        let issueWorkdir = issueTask.appendingPathComponent("workdir")
        _ = try runGit(["--git-dir", bareRepoFS, "worktree", "add", "-b", "issue-27", PlatformPath.fileSystemPath(for: issueWorkdir)])
        try "{\"kind\":\"issue\",\"completed_at\":\"2026-11-01T00:00:00Z\"}".write(
            to: issueTask.appendingPathComponent(".gc_meta.json"),
            atomically: true,
            encoding: .utf8
        )

        let piDir = try sandbox.createDirectory(relativeToHome: ".multica/pi-sessions")
        let issueSessionFile = piDir.appendingPathComponent("20261125T104419.jsonl")
        let issueJSONL = """
        {"type":"session","id":"sess-issue-27","cwd":"\(PlatformPath.normalize(issueWorkdir))"}
        {"type":"message","message":{"role":"user","content":[{"type":"text","text":"You are running as a local coding agent for a Multica workspace.\\n\\nYour assigned issue ID is: abc-123\\nRun multica issue get abc-123 --output json"}]}}
        {"type":"message","message":{"role":"toolResult","toolName":"bash","content":[{"type":"text","text":"{\\"id\\":\\"abc-123\\",\\"identifier\\":\\"AICL-27\\",\\"title\\":\\"修复 Multica 任务沙箱漏扫问题\\"}"}]}}
        """
        try issueJSONL.write(to: issueSessionFile, atomically: true, encoding: .utf8)

        let chatSessionFile = piDir.appendingPathComponent("20261125T110000.jsonl")
        let chatWorkdir = sandbox.homeURL
            .appendingPathComponent("multica_workspaces/ai-cleaner-e6d4d93c2628/task-6a508b1e267c/workdir")
        let chatJSONL = """
        {"type":"session","id":"sess-chat-1","cwd":"\(PlatformPath.normalize(chatWorkdir))"}
        {"type":"message","message":{"role":"user","content":[{"type":"text","text":"You are running as a chat assistant for a Multica workspace.\\n\\nUser message:\\n帮我排查一下规则引擎漏扫问题"}]}}
        """
        try chatJSONL.write(to: chatSessionFile, atomically: true, encoding: .utf8)

        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: HostPlatformAdapter.shared.platform,
            homeDirectory: sandbox.homeURL
        )
        let profile = AIClientProfile(
            id: "multica",
            name: "Multica",
            symbolName: "cpu",
            accentToken: "multica",
            description: "Multica",
            protectedSummary: "Protected",
            rules: [
                // 故意把 taskWorkspaces 写在前面，验证优先级确保 pi-sessions 先扫描并反哺标题
                ScanRule(
                    id: "multica-task-workspaces",
                    displayName: "任务沙箱工作区",
                    path: "multica_workspaces*",
                    category: .sessions,
                    mode: .taskWorkspaces,
                    recommendation: .reviewSuggested,
                    explanation: "Multica 任务沙箱",
                    safetyProfile: .ephemeralWorkspace,
                    workspaceMaxDepth: 2,
                    excludeDirNames: [".repos", ".skill-cache", ".task_roots"],
                    anyMarkers: [".gc_meta.json"],
                    lockFiles: [".task_lock"],
                    worktreeSubpath: "workdir",
                    taskWorkspaceCompletion: TaskWorkspaceCompletionRule(
                        marker: ".gc_meta.json",
                        titleKeys: ["issue_identifier", "issueIdentifier", "task_identifier", "title", "task_title"]
                    )
                ),
                ScanRule(
                    id: "multica-pi-sessions",
                    displayName: "本地代理会话 (pi-sessions)",
                    path: ".multica/pi-sessions",
                    category: .sessions,
                    mode: .children,
                    explanation: "本地代理会话",
                    promptExtraction: PromptExtractionRule(
                        boilerplatePrefixes: [
                            "You are running as a chat assistant for a Multica workspace.",
                            "You are running as a local coding agent for a Multica workspace."
                        ],
                        inlineMarkers: ["Autopilot title:", "Issue title:", "Task title:", "Title:"],
                        blockMarkers: ["User message:", "Trigger comment:", "User request:", "Comment:"],
                        toolResultTitleFields: ["title"],
                        toolResultContextKeys: ["identifier", "issue_number", "workspace_id"]
                    )
                )
            ]
        )

        let engine = ScanEngine(
            homeDirectory: sandbox.homeURL,
            builtInProfiles: [profile],
            systemTempRoot: nil,
            platform: platform
        )
        let report = engine.scan()
        let items = try XCTUnwrap(report.clientSummaries.first?.items)

        let issueSession = try XCTUnwrap(items.first { $0.fileName == "20261125T104419.jsonl" })
        XCTAssertEqual(issueSession.sessionProjectName, "ai-cleaner · AICL-27")
        XCTAssertEqual(issueSession.sessionTitle, "修复 Multica 任务沙箱漏扫问题")
        XCTAssertFalse(issueSession.displayName.contains("You are running as"))

        let chatSession = try XCTUnwrap(items.first { $0.fileName == "20261125T110000.jsonl" })
        XCTAssertEqual(chatSession.sessionProjectName, "ai-cleaner · task-6a508b1e267c")
        XCTAssertTrue(chatSession.displayName.contains("帮我排查一下规则引擎漏扫问题"))
        XCTAssertFalse(chatSession.displayName.contains("You are running as"))

        let workspaceItem = try XCTUnwrap(items.first { $0.ruleID == "multica-task-workspaces" })
        XCTAssertEqual(workspaceItem.displayName, "ai-cleaner · AICL-27 · 修复 Multica 任务沙箱漏扫问题")
    }

    func testCodexDocumentWorkspacesAssociateWithSessionsGroupByDateAndRespectProtection() throws {
        // 1. 验证日期分桶分组名格式，避免多个不同日期的 `new-chat` 全部撞名
        XCTAssertEqual(
            SessionProjectID.workspace("/Users/test/Documents/Codex/2026-12-01/new-chat").name,
            "2026-12-01 · new-chat"
        )
        XCTAssertEqual(
            SessionProjectID.workspace("/Users/test/Documents/Codex/2026-11-19/new-chat").name,
            "2026-11-19 · new-chat"
        )

        // 2. 构建 ~/Documents/Codex/<YYYY-MM-DD>/<slug> 结构
        let docsCodexRoot = try sandbox.createDirectory(relativeToHome: "Documents/Codex")

        // (a) 关联活跃会话的对话目录（含 work/、outputs/，并验证包含 .git/ 和 AGENTS.md 时不被误跳过）
        let chatWorkspace = try sandbox.createDirectory(relativeToHome: "Documents/Codex/2026-12-01/new-chat")
        let chatWork = try sandbox.createDirectory(relativeToHome: "Documents/Codex/2026-12-01/new-chat/work")
        let chatOutputs = try sandbox.createDirectory(relativeToHome: "Documents/Codex/2026-12-01/new-chat/outputs")
        let chatGitDir = try sandbox.createDirectory(relativeToHome: "Documents/Codex/2026-12-01/new-chat/.git")
        try "ref: refs/heads/main\n".write(to: chatGitDir.appendingPathComponent("HEAD"), atomically: true, encoding: .utf8)
        try "AGENTS".write(to: chatWorkspace.appendingPathComponent("AGENTS.md"), atomically: true, encoding: .utf8)
        try Data(repeating: 0x22, count: 4096).write(to: chatWork.appendingPathComponent("scratch.py"))
        try "report".write(to: chatOutputs.appendingPathComponent("summary.md"), atomically: true, encoding: .utf8)

        // (b) 孤儿对话目录（无对应 .jsonl 会话）
        let orphanWorkspace = try sandbox.createDirectory(relativeToHome: "Documents/Codex/2026-11-19/new-chat")
        let orphanWork = try sandbox.createDirectory(relativeToHome: "Documents/Codex/2026-11-19/new-chat/work")
        _ = try sandbox.createDirectory(relativeToHome: "Documents/Codex/2026-11-19/new-chat/outputs")
        try "old temp".write(to: orphanWork.appendingPathComponent("draft.txt"), atomically: true, encoding: .utf8)

        // (c) 空壳目录（仅空 work/ + outputs/，应自动跳过不刷屏）
        _ = try sandbox.createDirectory(relativeToHome: "Documents/Codex/2026-12-01/new-chat-empty/work")
        _ = try sandbox.createDirectory(relativeToHome: "Documents/Codex/2026-12-01/new-chat-empty/outputs")

        // (d) 无 work/outputs 标记的普通文件夹（应忽略）
        let randomFolder = try sandbox.createDirectory(relativeToHome: "Documents/Codex/2026-12-01/manual-notes")
        try "keep".write(to: randomFolder.appendingPathComponent("notes.md"), atomically: true, encoding: .utf8)

        // 3. 构建指向 2026-12-01/new-chat 的 Codex 会话记录
        let sessionsDir = try sandbox.createDirectory(relativeToHome: ".codex/sessions/2026/12/01")
        let sessionUUID = "01a22b79-4f70-75f3-9d23-2d77ff4951b8"
        let sessionFile = sessionsDir.appendingPathComponent("rollout-2026-12-01T08-57-00-\(sessionUUID).jsonl")
        let sessionJSONL = """
        {"timestamp":"2026-12-01T08:57:00Z","type":"session_meta","payload":{"id":"\(sessionUUID)","cwd":"\(PlatformPath.normalize(chatWorkspace))"}}
        {"timestamp":"2026-12-01T08:57:02Z","type":"event_msg","payload":{"type":"user_message","message":"帮我整理插件系统的设计文档"}}
        """
        try sessionJSONL.write(to: sessionFile, atomically: true, encoding: .utf8)

        // 在 macOS/Linux 上使用宿主平台（避免 Linux /tmp 被 normalizeTempPath 改写为不存在的 /private/tmp）；
        // 在 Windows 上模拟 macOS 平台以验证 macOS 专属的 Documents/Codex 规则行为。
        let simulatedPlatform: PlatformKind = HostPlatformAdapter.shared.platform == .windows
            ? .macos
            : HostPlatformAdapter.shared.platform
        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: simulatedPlatform,
            homeDirectory: sandbox.homeURL
        )

        // 验证 Documents/Codex 容器根本身仍受保护、禁止整体清理
        let safetyGuard = SafetyGuard(platform: platform, homeDirectory: sandbox.homeURL)
        XCTAssertTrue(safetyGuard.validateBuiltInContainer(docsCodexRoot).isAllowed)
        XCTAssertFalse(safetyGuard.validateTarget(docsCodexRoot, safetyProfile: .ephemeralWorkspace).isAllowed)

        let profile = AIClientProfile(
            id: "codex",
            name: "Codex",
            symbolName: "cpu",
            accentToken: "codex",
            description: "Codex",
            protectedSummary: "Protected",
            rules: [
                // 故意把 document-workspaces 放在前面，验证优先级保证 codex-sessions 先扫并反哺标题
                ScanRule(
                    id: "codex-document-workspaces",
                    displayName: "对话工作目录 (Documents/Codex)",
                    path: "Documents/Codex",
                    category: .sessions,
                    mode: .taskWorkspaces,
                    recommendation: .reviewSuggested,
                    explanation: "Codex 对话工作目录",
                    safetyProfile: .ephemeralWorkspace,
                    workspaceMaxDepth: 2,
                    anyMarkers: ["work", "outputs"]
                ),
                ScanRule(
                    id: "codex-sessions",
                    displayName: "聊天会话记录",
                    path: ".codex/sessions",
                    category: .sessions,
                    mode: .recursiveFiles,
                    explanation: "Codex 会话",
                    allowedFileSuffixes: [".jsonl", ".jsonl.zst"]
                )
            ]
        )

        let engine = ScanEngine(
            homeDirectory: sandbox.homeURL,
            builtInProfiles: [profile],
            systemTempRoot: nil,
            platform: platform
        )
        let report = engine.scan()
        let items = try XCTUnwrap(report.clientSummaries.first?.items)

        let docItems = items.filter { $0.ruleID == "codex-document-workspaces" }
        XCTAssertEqual(docItems.count, 2)

        let linkedWorkspaceItem = try XCTUnwrap(docItems.first { PlatformPath.normalize($0.url) == PlatformPath.normalize(chatWorkspace) })
        XCTAssertEqual(linkedWorkspaceItem.displayName, "2026-12-01 · new-chat · 帮我整理插件系统的设计文档")
        XCTAssertEqual(linkedWorkspaceItem.sessionProjectName, "2026-12-01 · new-chat")
        XCTAssertEqual(linkedWorkspaceItem.recommendation, .reviewSuggested)
        XCTAssertTrue(linkedWorkspaceItem.requiresIndividualSelection)

        let orphanItem = try XCTUnwrap(docItems.first { PlatformPath.normalize($0.url) == PlatformPath.normalize(orphanWorkspace) })
        XCTAssertEqual(orphanItem.displayName, "2026-11-19 · new-chat")
        XCTAssertEqual(orphanItem.sessionProjectName, "2026-11-19 · new-chat")
        XCTAssertTrue(orphanItem.requiresIndividualSelection)

        let sessionItem = try XCTUnwrap(items.first { $0.ruleID == "codex-sessions" })
        XCTAssertEqual(sessionItem.sessionProjectName, "2026-12-01 · new-chat")

        // 4. 验证工作目录与对应会话文件自动合并到同一个会话分组
        let catalog = ProjectSessionCatalog(items: items)
        let chatWorkspaceNormalized = PlatformPath.normalize(chatWorkspace)
        let group = try XCTUnwrap(catalog.projects.first { $0.id == .workspace(chatWorkspaceNormalized) })
        XCTAssertEqual(group.id.name, "2026-12-01 · new-chat")
        XCTAssertEqual(
            Set(group.sessions.map(\.id)),
            Set([sessionItem.id, linkedWorkspaceItem.id])
        )

        // 5. 验证受保护项目拦截 & 取消保护后可安全移入废纸篓（不被 wouldRemoveWorkspace 误拦）
        let protectionStore = ProjectProtectionStore(
            storageURL: sandbox.homeURL.appendingPathComponent("protected-projects.json")
        )
        try protectionStore.save([chatWorkspaceNormalized])
        let fakeTrashDir = try sandbox.createDirectory(relativeToHome: "codex-doc-trash")
        let cleaner = TrashCleaner(platform: platform, performer: SandboxMoveTrashPerformer(trashDir: fakeTrashDir))

        let blocked = cleaner.trash(
            items: [linkedWorkspaceItem],
            projectCatalog: catalog,
            projectProtectionStore: protectionStore,
            verifyProjectSelection: true
        )
        XCTAssertTrue(blocked.trashedItems.isEmpty)
        XCTAssertEqual(blocked.skippedProtectedItems.first?.reasonMessage?.key, "core.projectProtected")

        try protectionStore.save([])
        let cleaned = cleaner.trash(
            items: [linkedWorkspaceItem],
            projectCatalog: catalog,
            projectProtectionStore: protectionStore,
            verifyProjectSelection: true
        )
        XCTAssertEqual(cleaned.trashedItems.count, 1)
        XCTAssertTrue(cleaned.failedItems.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: PlatformPath.fileSystemPath(for: chatWorkspace)))
    }
}

private final class LockPathBox: @unchecked Sendable {
    private let lock = NSLock()
    private var paths: Set<String>

    init(initial: Set<String>) {
        self.paths = initial
    }

    func contains(_ path: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return paths.contains(path)
    }

    func insert(_ path: String) {
        lock.lock()
        defer { lock.unlock() }
        paths.insert(path)
    }

    func remove(_ path: String) {
        lock.lock()
        defer { lock.unlock() }
        paths.remove(path)
    }
}

private final class SandboxMoveTrashPerformer: TrashPerforming, @unchecked Sendable {
    let trashDir: URL

    init(trashDir: URL) {
        self.trashDir = trashDir
    }

    func trashItem(at url: URL) throws -> URL? {
        let dest = trashDir.appendingPathComponent("\(UUID().uuidString)-\(url.lastPathComponent)")
        try FileManager.default.moveItem(at: url, to: dest)
        return dest
    }
}
