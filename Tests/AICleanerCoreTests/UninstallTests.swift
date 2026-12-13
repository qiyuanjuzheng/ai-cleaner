@testable import AICleanerCore
import Foundation
import XCTest

private final class FakeProcessLauncher: ProcessLaunching, @unchecked Sendable {
    struct Call: Equatable {
        let executable: String
        let arguments: [String]
    }

    private let lock = NSLock()
    private var recorded: [Call] = []
    var responder: @Sendable (URL, [String]) -> ProcessRunResult? = { _, _ in ProcessRunResult(exitCode: 0) }
    private(set) var lastEnvironment: [String: String] = [:]

    var calls: [Call] {
        lock.lock(); defer { lock.unlock() }
        return recorded
    }

    func run(executable: URL, arguments: [String], environment: [String: String],
             timeout: TimeInterval, outputLimit: Int) -> ProcessRunResult? {
        lock.lock()
        recorded.append(Call(executable: executable.lastPathComponent, arguments: arguments))
        lastEnvironment = environment
        lock.unlock()
        return responder(executable, arguments)
    }
}

private struct FakeProcessLister: RunningProcessListing {
    var executables: [String] = []
    func runningExecutables() -> [String] { executables }
}

private final class MockTrashPerformer: TrashPerforming, @unchecked Sendable {
    let trashDirectory: URL
    var failing: Set<String> = []
    private(set) var trashedPaths: [String] = []

    init(trashDirectory: URL) throws {
        self.trashDirectory = trashDirectory
        try FileManager.default.createDirectory(at: trashDirectory, withIntermediateDirectories: true)
    }

    func trashItem(at url: URL) throws -> URL? {
        let path = url.standardizedFileURL.path
        trashedPaths.append(path)
        if failing.contains(path) { throw TrashError.failed("模拟权限不足") }
        let destination = trashDirectory.appendingPathComponent("\(UUID().uuidString)-\(url.lastPathComponent)")
        try FileManager.default.moveItem(at: url, to: destination)
        return destination
    }
}

final class UninstallTests: XCTestCase {
    private var sandbox: TestSandbox!
    private var platform: SandboxPlatformAdapter!

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "UninstallTests")
        platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: sandbox.homeURL,
            userDataDirectory: sandbox.rootURL.appendingPathComponent("UserData", isDirectory: true)
        )
    }

    override func tearDown() {
        sandbox?.cleanup()
        sandbox = nil
        platform = nil
    }

    // MARK: Helpers

    private func makePlanner(
        running: [String] = [],
        launcher: FakeProcessLauncher = FakeProcessLauncher(),
        binDirectories: [URL] = [],
        protectedProjects: Set<String>? = nil
    ) throws -> UninstallPlanner {
        var protection: ProjectProtectionStore?
        if let protectedProjects {
            let store = ProjectProtectionStore(platform: platform)
            try store.save(protectedProjects)
            protection = store
        }
        return UninstallPlanner(
            platform: platform,
            runner: PackageManagerRunner(platform: platform, launcher: launcher, searchDirectories: binDirectories),
            processLister: FakeProcessLister(executables: running),
            projectProtection: protection
        )
    }

    @discardableResult
    private func installCursor() throws -> URL {
        let app = try sandbox.createDirectory(relativeToHome: "SystemApplications/Cursor.app/Contents/MacOS")
        try sandbox.createFile(relativeToHome: "SystemApplications/Cursor.app/Contents/MacOS/Cursor", byteCount: 5_000)
        try sandbox.createFile(relativeToHome: "Library/Caches/Cursor/blob", byteCount: 1_000)
        try sandbox.createFile(relativeToHome: "Library/Preferences/com.todesktop.230313mzl4w4u92.plist", byteCount: 200)
        try sandbox.createFile(relativeToHome: ".cursor/chats/a/session.json", byteCount: 300)
        try sandbox.createFile(relativeToHome: ".cursor/mcp.json", byteCount: 50)
        try sandbox.createFile(relativeToHome: "Library/Application Support/Cursor/User/settings.json", byteCount: 70)
        return app.deletingLastPathComponent().deletingLastPathComponent()
    }

    private func path(_ relative: String) -> String {
        PlatformPath.normalize(sandbox.homeURL.appendingPathComponent(relative))
    }

    private func entryPaths(_ plan: UninstallPlan) -> Set<String> {
        Set(plan.entries.compactMap { $0.url.map(PlatformPath.normalize) })
    }

    // MARK: Rule catalog

    func testEveryBuiltInClientHasAnInstallSpecWithValidPackages() throws {
        let specs = InstallRuleCatalog.specs(for: platform)
        let profileIDs = Set(BuiltInClientRules.profiles(for: platform).map(\.id))
        XCTAssertEqual(Set(specs.keys), profileIDs, "每个内置客户端都应声明安装规则")
        for spec in specs.values {
            XCTAssertTrue(spec.hasInstallableArtifacts || !spec.dataRoots.isEmpty, spec.profileID)
            for package in spec.packages {
                XCTAssertTrue(PackageManagerRunner.isValidPackageName(package.name), package.name)
                XCTAssertEqual(package.manager == .brew, package.brewKind != nil, package.id)
            }
        }
    }

    func testPackageNameValidation() {
        for valid in ["claude-code", "@anthropic-ai/claude-code", "gemini-cli", "pkg.v2_x", "@scope/a.b"] {
            XCTAssertTrue(PackageManagerRunner.isValidPackageName(valid), valid)
        }
        for invalid in ["", "-rf", "a b", "a;rm -rf /", "$(id)", "a/b", "@scope", "@scope/", "@/x", "a..b", "A", "@a/b/c",
                        "x@1.0.0", "pkg\nname", "`id`", "../x", "a&b", "a|b", String(repeating: "a", count: 129)] {
            XCTAssertFalse(PackageManagerRunner.isValidPackageName(invalid), invalid)
        }
    }

    // MARK: Safety

    func testUninstallSafetyGuardAllowsClientRootsButNeverGenericOrSensitiveDirectories() throws {
        let guardUnderTest = SafetyGuard(platform: platform)
        let home = sandbox.homeURL
        func decision(_ relative: String) -> SafetyDecision {
            guardUnderTest.validateUninstallTarget(home.appendingPathComponent(relative))
        }
        XCTAssertTrue(decision(".cursor").isAllowed)
        XCTAssertTrue(decision(".claude.json").isAllowed)
        XCTAssertTrue(decision("Library/Application Support/Cursor").isAllowed)
        XCTAssertTrue(decision("Library/Preferences/com.example.app.plist").isAllowed)
        XCTAssertTrue(decision("Library/HTTPStorages/com.example.app").isAllowed)

        XCTAssertFalse(decision("Documents").isAllowed)
        XCTAssertFalse(decision("Library").isAllowed)
        XCTAssertFalse(decision("Library/Application Support").isAllowed)
        XCTAssertFalse(decision(".config").isAllowed)
        XCTAssertFalse(decision("Library/Preferences").isAllowed)
        XCTAssertFalse(decision("Library/Preferences/nested/dir.plist").isAllowed)
        XCTAssertFalse(decision(".ssh").isAllowed)
        XCTAssertFalse(decision(".ssh/id_rsa").isAllowed)
        XCTAssertFalse(decision("Library/Keychains").isAllowed)
        XCTAssertFalse(guardUnderTest.validateUninstallTarget(home).isAllowed)
        XCTAssertFalse(guardUnderTest.validateUninstallTarget(URL(fileURLWithPath: "/")).isAllowed)
        XCTAssertFalse(guardUnderTest.validateUninstallTarget(URL(fileURLWithPath: "/Applications")).isAllowed)
        XCTAssertFalse(guardUnderTest.validateUninstallTarget(URL(fileURLWithPath: "/System/Library")).isAllowed)
    }

    func testRecursiveValidationRejectsNestedSystemCredentialDirectories() throws {
        try sandbox.createFile(relativeToHome: ".cursor/nested/.ssh/id_rsa", byteCount: 10)
        let guardUnderTest = SafetyGuard(platform: platform)
        let decision = guardUnderTest.validateUninstallTargetRecursively(sandbox.homeURL.appendingPathComponent(".cursor"))
        XCTAssertFalse(decision.isAllowed)
    }

    // MARK: Planner

    func testDefaultPlanContainsAppAndResiduesButKeepsUserDataAndCredentials() throws {
        try installCursor()
        let plan = try makePlanner().plan(clientID: "cursor", includeUserData: false, includeCredentials: false)
        let paths = entryPaths(plan)

        XCTAssertTrue(plan.blockers.isEmpty, "\(plan.blockers)")
        XCTAssertTrue(paths.contains(path("SystemApplications/Cursor.app")))
        XCTAssertTrue(paths.contains(path("Library/Caches/Cursor")))
        XCTAssertTrue(paths.contains(path("Library/Preferences/com.todesktop.230313mzl4w4u92.plist")))
        XCTAssertFalse(paths.contains(path(".cursor")))
        XCTAssertFalse(paths.contains(path("Library/Application Support/Cursor")))
        XCTAssertFalse(paths.contains(path(".cursor/chats")), "会话属于用户数据层")
        XCTAssertEqual(plan.entries.first?.tier, .app)
        XCTAssertTrue(plan.isExecutable)
    }

    func testUserDataTierAddsSessionsButNotClientRoots() throws {
        try installCursor()
        let plan = try makePlanner().plan(clientID: "cursor", includeUserData: true, includeCredentials: false)
        let paths = entryPaths(plan)
        XCTAssertTrue(paths.contains(path(".cursor/chats")))
        XCTAssertFalse(paths.contains(path(".cursor")))
        XCTAssertFalse(paths.contains(path(".cursor/mcp.json")))
    }

    func testCredentialsTierRemovesWholeRootsAndDeduplicatesDescendants() throws {
        try installCursor()
        let plan = try makePlanner().plan(clientID: "cursor", includeUserData: false, includeCredentials: true)
        let paths = entryPaths(plan)
        XCTAssertTrue(plan.includeUserData, "凭据层隐含用户数据层")
        XCTAssertTrue(paths.contains(path(".cursor")))
        XCTAssertTrue(paths.contains(path("Library/Application Support/Cursor")))
        XCTAssertFalse(paths.contains(path(".cursor/chats")), "父目录已在计划中，后代应被去重")
        XCTAssertFalse(paths.contains(path(".cursor/mcp.json")))
        XCTAssertTrue(plan.warnings.contains { $0.contains("登录态") })
    }

    func testRunningClientBlocksThePlan() throws {
        let root = try installCursor()
        let executable = root.appendingPathComponent("SystemApplications/Cursor.app/Contents/MacOS/Cursor").path
        let plan = try makePlanner(running: [executable]).plan(clientID: "cursor", includeUserData: false, includeCredentials: false)
        XCTAssertFalse(plan.isExecutable)
        XCTAssertEqual(plan.blockers, [.running(process: executable)])
    }

    func testProcessMatcherMatchesAppPrefixAndExactNamesOnly() {
        let app = URL(fileURLWithPath: "/Applications/Cursor.app")
        XCTAssertNotNil(RunningProcessMatcher.firstMatch(
            in: ["/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Renderer).app/Contents/MacOS/Cursor Helper (Renderer)"],
            appURLs: [app], processNames: [], caseInsensitive: true))
        XCTAssertNil(RunningProcessMatcher.firstMatch(
            in: ["/Applications/Cursor.app.backup/Contents/MacOS/x", "/usr/bin/claude-helper"],
            appURLs: [app], processNames: ["claude"], caseInsensitive: true))
        XCTAssertNotNil(RunningProcessMatcher.firstMatch(
            in: ["/opt/homebrew/bin/claude"], appURLs: [], processNames: ["claude"], caseInsensitive: false))
    }

    func testProtectedProjectsSkipUserDataButNotAppTier() throws {
        try installCursor()
        let planner = try makePlanner(protectedProjects: ["/some/project"])
        let plan = try planner.plan(clientID: "cursor", includeUserData: true, includeCredentials: true)
        XCTAssertTrue(plan.entries.contains { $0.tier == .app })
        XCTAssertFalse(plan.entries.contains { $0.tier == .userData || $0.tier == .credentials })
        XCTAssertFalse(plan.skipped.isEmpty)
    }

    func testProjectSpaceProtectionWithoutScanSkipsUserDataAndFailsClosedWhenCorrupt() throws {
        try installCursor()
        let store = ProjectProtectionStore(platform: platform)
        let repoPath = PlatformPath.normalize(sandbox.homeURL.appendingPathComponent("code/app"))
        try store.saveProjectSpaces(["git:\(repoPath)/.git": [repoPath]])

        let planner = UninstallPlanner(
            platform: platform,
            runner: PackageManagerRunner(platform: platform, launcher: FakeProcessLauncher(), searchDirectories: []),
            processLister: FakeProcessLister(),
            projectProtection: store
        )
        let plan = try planner.plan(clientID: "cursor", includeUserData: true, includeCredentials: true)
        XCTAssertTrue(plan.entries.contains { $0.tier == .app })
        XCTAssertFalse(plan.entries.contains { $0.tier == .userData || $0.tier == .credentials })
        XCTAssertFalse(plan.skipped.isEmpty)

        // Corrupt project-spaces file -> planner blocks with .protectionUnreadable and executor refuses
        try Data("{\"git:broken\":[]}".utf8).write(to: store.projectSpacesURL)
        let corruptPlan = try planner.plan(clientID: "cursor", includeUserData: false, includeCredentials: false)
        XCTAssertEqual(corruptPlan.blockers, [.protectionUnreadable])
        XCTAssertFalse(corruptPlan.isExecutable)
    }

    func testUnknownClientThrows() throws {
        XCTAssertThrowsError(try makePlanner().plan(clientID: "nope", includeUserData: false, includeCredentials: false))
    }

    func testNothingInstalledYieldsBlocker() throws {
        let plan = try makePlanner().plan(clientID: "cursor", includeUserData: false, includeCredentials: false)
        XCTAssertEqual(plan.blockers, [.nothingToUninstall])
        XCTAssertFalse(plan.isExecutable)
    }

    func testInstallStatusesReflectAppPresenceAndRunning() throws {
        let root = try installCursor()
        let planner = try makePlanner(running: [root.appendingPathComponent("SystemApplications/Cursor.app/Contents/MacOS/Cursor").path])
        let statuses = planner.installStatuses()
        XCTAssertEqual(statuses["cursor"], ClientInstallStatus(installed: true, running: true))
        XCTAssertEqual(statuses["kimi"], ClientInstallStatus(installed: false, running: false))
    }

    // MARK: Executor

    func testExecutorMovesPlanToTrashAndKeepsUserData() throws {
        try installCursor()
        let planner = try makePlanner()
        let plan = try planner.plan(clientID: "cursor", includeUserData: false, includeCredentials: false)
        let performer = try MockTrashPerformer(trashDirectory: sandbox.rootURL.appendingPathComponent("MockTrash"))
        let executor = UninstallExecutor(platform: platform, processLister: FakeProcessLister(), performer: performer)

        let result = executor.execute(plan: plan)

        XCTAssertTrue(result.failed.isEmpty, "\(result.failed)")
        XCTAssertTrue(result.skipped.isEmpty, "\(result.skipped)")
        XCTAssertFalse(FileManager.default.fileExists(atPath: sandbox.homeURL.appendingPathComponent("SystemApplications/Cursor.app").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: sandbox.homeURL.appendingPathComponent("Library/Caches/Cursor").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: sandbox.homeURL.appendingPathComponent(".cursor/chats").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: sandbox.homeURL.appendingPathComponent("Library/Application Support/Cursor").path))
        XCTAssertEqual(result.freedBytes, plan.totalBytes)
        XCTAssertEqual(result.trashed.count, plan.entries.count)
        for record in result.trashed {
            XCTAssertTrue(FileManager.default.fileExists(atPath: try XCTUnwrap(record.resultingTrashURL).path))
        }
    }

    func testExecutorRefusesWhenClientStartedAfterPreview() throws {
        let root = try installCursor()
        let plan = try makePlanner().plan(clientID: "cursor", includeUserData: false, includeCredentials: false)
        let executable = root.appendingPathComponent("SystemApplications/Cursor.app/Contents/MacOS/Cursor").path
        let performer = try MockTrashPerformer(trashDirectory: sandbox.rootURL.appendingPathComponent("MockTrash"))
        let executor = UninstallExecutor(platform: platform, processLister: FakeProcessLister(executables: [executable]), performer: performer)

        let result = executor.execute(plan: plan)

        XCTAssertTrue(result.trashed.isEmpty)
        XCTAssertEqual(result.skipped.count, plan.entries.count)
        XCTAssertTrue(performer.trashedPaths.isEmpty)
    }

    func testExecutorDetectsReplacedTargetAndReportsTrashFailureWithoutAbortingOthers() throws {
        try installCursor()
        let plan = try makePlanner().plan(clientID: "cursor", includeUserData: false, includeCredentials: false)
        // 预览后把偏好文件替换成另一个文件（先建新文件再替换，避免 Linux 复用同一 inode）。
        let prefs = sandbox.homeURL.appendingPathComponent("Library/Preferences/com.todesktop.230313mzl4w4u92.plist")
        let replacement = sandbox.homeURL.appendingPathComponent("Library/Preferences/replacement.plist")
        try Data(repeating: 0x42, count: 10).write(to: replacement)
        try FileManager.default.removeItem(at: prefs)
        try FileManager.default.moveItem(at: replacement, to: prefs)
        let performer = try MockTrashPerformer(trashDirectory: sandbox.rootURL.appendingPathComponent("MockTrash"))
        performer.failing = [PlatformPath.normalize(sandbox.homeURL.appendingPathComponent("Library/Caches/Cursor"))]
        let executor = UninstallExecutor(platform: platform, processLister: FakeProcessLister(), performer: performer)

        let result = executor.execute(plan: plan)

        XCTAssertTrue(result.failed.contains { $0.entry.url?.lastPathComponent == "com.todesktop.230313mzl4w4u92.plist" })
        XCTAssertTrue(result.failed.contains { $0.reason.contains("模拟权限不足") })
        XCTAssertFalse(FileManager.default.fileExists(atPath: sandbox.homeURL.appendingPathComponent("SystemApplications/Cursor.app").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: prefs.path), "被替换的目标不应被移走")
    }

    func testExecutorDoesNotFollowSymlinksInsideTargets() throws {
        try installCursor()
        let outside = try sandbox.createFile(relativeToHome: "Documents/keep.txt", byteCount: 10)
        try sandbox.createSymlink(relativeToHome: "Library/Caches/Cursor/link", destination: outside.deletingLastPathComponent())
        let plan = try makePlanner().plan(clientID: "cursor", includeUserData: false, includeCredentials: false)
        let performer = try MockTrashPerformer(trashDirectory: sandbox.rootURL.appendingPathComponent("MockTrash"))
        _ = UninstallExecutor(platform: platform, processLister: FakeProcessLister(), performer: performer).execute(plan: plan)
        XCTAssertTrue(FileManager.default.fileExists(atPath: outside.path))
    }

    func testResultConvertsToHistoryRecord() throws {
        try installCursor()
        let plan = try makePlanner().plan(clientID: "cursor", includeUserData: false, includeCredentials: false)
        let performer = try MockTrashPerformer(trashDirectory: sandbox.rootURL.appendingPathComponent("MockTrash"))
        let result = UninstallExecutor(platform: platform, processLister: FakeProcessLister(), performer: performer).execute(plan: plan)
        let record = try XCTUnwrap(CleanupHistoryRecord.from(result: result.asCleanupResult()))
        XCTAssertEqual(record.freedBytes, result.freedBytes)
        XCTAssertEqual(record.clientBreakdown.first?.clientID, "cursor")
        XCTAssertEqual(record.trashedCount, result.trashed.count)
    }

    // MARK: Package manager

    private func makeBin(_ names: [String]) throws -> URL {
        let bin = try sandbox.createDirectory(relativeToHome: "fakebin")
        for name in names {
            try sandbox.createFile(relativeToHome: "fakebin/\(name)", byteCount: 8)
        }
        return bin
    }

    func testPackageDetectionAndUninstallUseFixedArgvTemplates() throws {
        let bin = try makeBin(["npm", "brew"])
        let launcher = FakeProcessLauncher()
        launcher.responder = { executable, arguments in
            if arguments.first == "ls" {
                return ProcessRunResult(exitCode: 0, standardOutput: #"{"dependencies":{"@anthropic-ai/claude-code":{"version":"1.0.0"}}}"#)
            }
            return ProcessRunResult(exitCode: 0)
        }
        let runner = PackageManagerRunner(platform: platform, launcher: launcher, searchDirectories: [bin])
        let spec = try XCTUnwrap(InstallRuleCatalog.specs(for: platform)["claude-code"])
        let npm = try XCTUnwrap(spec.packages.first { $0.manager == .npm })

        let detection = runner.detect(npm)
        XCTAssertEqual(detection.state, .installed)
        let step = try XCTUnwrap(detection.step)
        XCTAssertEqual(step.arguments, ["uninstall", "-g", "@anthropic-ai/claude-code"])
        XCTAssertEqual(step.commandLine, "npm uninstall -g @anthropic-ai/claude-code")

        let outcome = runner.uninstall(step)
        XCTAssertTrue(outcome.success)
        XCTAssertEqual(launcher.calls.last, .init(executable: "npm", arguments: ["uninstall", "-g", "@anthropic-ai/claude-code"]))
        XCTAssertNil(launcher.lastEnvironment["SUDO_ASKPASS"])
        XCTAssertEqual(launcher.lastEnvironment["CI"], "1")
        XCTAssertTrue(launcher.lastEnvironment["PATH"]?.hasPrefix(PlatformPath.normalize(bin)) == true)
    }

    func testBrewTemplatesDistinguishFormulaAndCask() throws {
        let bin = try makeBin(["brew"])
        let launcher = FakeProcessLauncher()
        launcher.responder = { _, arguments in
            arguments.contains("--cask") ? ProcessRunResult(exitCode: 0, standardOutput: "claude-code 1.0\n") : ProcessRunResult(exitCode: 1)
        }
        let runner = PackageManagerRunner(platform: platform, launcher: launcher, searchDirectories: [bin])
        let spec = try XCTUnwrap(InstallRuleCatalog.specs(for: platform)["claude-code"])
        let cask = try XCTUnwrap(spec.packages.first { $0.manager == .brew })
        XCTAssertEqual(cask.brewKind, .cask)
        let detection = runner.detect(cask)
        XCTAssertEqual(detection.state, .installed)
        XCTAssertEqual(detection.step?.arguments, ["uninstall", "--cask", "claude-code"])
        XCTAssertEqual(launcher.calls.first?.arguments, ["list", "--cask", "--versions", "claude-code"])
    }

    func testPackageNotInstalledOrManagerMissingProducesNoStep() throws {
        let spec = try XCTUnwrap(InstallRuleCatalog.specs(for: platform)["claude-code"])
        let npm = try XCTUnwrap(spec.packages.first { $0.manager == .npm })

        let bin = try makeBin(["npm"])
        let launcher = FakeProcessLauncher()
        launcher.responder = { _, _ in ProcessRunResult(exitCode: 1, standardOutput: "{}") }
        XCTAssertEqual(PackageManagerRunner(platform: platform, launcher: launcher, searchDirectories: [bin]).detect(npm).state, .notInstalled)

        let missing = PackageManagerRunner(platform: platform, launcher: FakeProcessLauncher(), searchDirectories: [])
        XCTAssertEqual(missing.detect(npm).state, .unavailable)

        let timedOut = FakeProcessLauncher()
        timedOut.responder = { _, _ in ProcessRunResult(exitCode: -1, timedOut: true) }
        XCTAssertEqual(PackageManagerRunner(platform: platform, launcher: timedOut, searchDirectories: [bin]).detect(npm).state, .unavailable)
    }

    func testRunnerRejectsTamperedStepsAndReportsFailures() throws {
        let bin = try makeBin(["npm"])
        let launcher = FakeProcessLauncher()
        let runner = PackageManagerRunner(platform: platform, launcher: launcher, searchDirectories: [bin])
        let npmURL = bin.appendingPathComponent("npm")

        let injected = PackageUninstallStep(manager: .npm, name: "x; rm -rf ~", brewKind: nil, executable: npmURL,
                                            arguments: ["uninstall", "-g", "x; rm -rf ~"])
        XCTAssertFalse(runner.uninstall(injected).success)
        let extraArgs = PackageUninstallStep(manager: .npm, name: "left-pad", brewKind: nil, executable: npmURL,
                                             arguments: ["uninstall", "-g", "left-pad", "--prefix", "/"])
        XCTAssertFalse(runner.uninstall(extraArgs).success)
        let wrongBinary = PackageUninstallStep(manager: .npm, name: "left-pad", brewKind: nil,
                                               executable: URL(fileURLWithPath: "/bin/sh"),
                                               arguments: ["uninstall", "-g", "left-pad"])
        XCTAssertFalse(runner.uninstall(wrongBinary).success)
        XCTAssertTrue(launcher.calls.isEmpty, "被拒绝的步骤不得启动任何进程")

        launcher.responder = { _, _ in ProcessRunResult(exitCode: 1, standardError: "EACCES: permission denied\nnpm ERR! code EACCES") }
        let valid = PackageUninstallStep(manager: .npm, name: "left-pad", brewKind: nil, executable: npmURL,
                                         arguments: ["uninstall", "-g", "left-pad"])
        let failure = runner.uninstall(valid)
        XCTAssertFalse(failure.success)
        XCTAssertTrue(failure.message.contains("EACCES"))

        launcher.responder = { _, _ in ProcessRunResult(exitCode: -1, timedOut: true) }
        XCTAssertTrue(runner.uninstall(valid).message.contains("超时"))
        launcher.responder = { _, _ in nil }
        XCTAssertFalse(runner.uninstall(valid).success)
    }

    func testPlannerIncludesDetectedPackagesAndExecutorRunsThemBeforeFiles() throws {
        let bin = try makeBin(["npm"])
        let launcher = FakeProcessLauncher()
        launcher.responder = { _, arguments in
            arguments.first == "ls"
                ? ProcessRunResult(exitCode: 0, standardOutput: #"{"dependencies":{"@openai/codex":{}}}"#)
                : ProcessRunResult(exitCode: 0)
        }
        try sandbox.createFile(relativeToHome: ".codex/cache/blob", byteCount: 100)
        let planner = try makePlanner(launcher: launcher, binDirectories: [bin])
        let plan = try planner.plan(clientID: "codex", includeUserData: false, includeCredentials: false)

        let packageEntry = try XCTUnwrap(plan.entries.first(where: \.isPackage))
        XCTAssertEqual(packageEntry.packageStep?.commandLine, "npm uninstall -g @openai/codex")
        XCTAssertTrue(plan.warnings.contains { $0.contains("包管理器") })

        let performer = try MockTrashPerformer(trashDirectory: sandbox.rootURL.appendingPathComponent("MockTrash"))
        let result = UninstallExecutor(
            platform: platform,
            runner: PackageManagerRunner(platform: platform, launcher: launcher, searchDirectories: [bin]),
            processLister: FakeProcessLister(), performer: performer
        ).execute(plan: plan)
        XCTAssertEqual(result.packageOutcomes.count, 1)
        XCTAssertTrue(result.packageOutcomes[0].success)
        XCTAssertEqual(launcher.calls.last?.arguments, ["uninstall", "-g", "@openai/codex"])
        XCTAssertTrue(result.trashed.contains { $0.entry.url?.lastPathComponent == "cache" })
    }

    // MARK: Windows & Linux user-level install rules

    func testWindowsEveryProfileHasInstallSpecAndSafetyEnforcesUserLevelBoundary() throws {
        let winPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .windows,
            homeDirectory: sandbox.homeURL,
            userDataDirectory: sandbox.rootURL.appendingPathComponent("WinUserData", isDirectory: true)
        )
        let specs = InstallRuleCatalog.specs(for: winPlatform)
        let profileIDs = Set(BuiltInClientRules.profiles(for: winPlatform).map(\.id))
        XCTAssertEqual(Set(specs.keys), profileIDs, "每个 Windows 内置客户端都应声明安装规则")
        XCTAssertEqual(specs.count, 40)

        let winGuard = SafetyGuard(platform: winPlatform)
        XCTAssertTrue(winGuard.validateUninstallTarget(sandbox.homeURL.appendingPathComponent("AppData/Local/Programs/cursor")).isAllowed)
        XCTAssertTrue(winGuard.validateUninstallTarget(sandbox.homeURL.appendingPathComponent("AppData/Roaming/Cursor")).isAllowed)
        XCTAssertTrue(winGuard.validateUninstallTarget(sandbox.homeURL.appendingPathComponent(".cursor")).isAllowed)

        // Generic / system roots must stay blocked even in uninstall mode.
        XCTAssertFalse(winGuard.validateUninstallTarget(sandbox.homeURL.appendingPathComponent("AppData/Local/Programs")).isAllowed)
        XCTAssertFalse(winGuard.validateUninstallTarget(sandbox.homeURL.appendingPathComponent("AppData/Local")).isAllowed)
        XCTAssertFalse(winGuard.validateUninstallTarget(sandbox.homeURL.appendingPathComponent("AppData/Roaming")).isAllowed)
        XCTAssertFalse(winGuard.validateUninstallTarget(sandbox.homeURL.appendingPathComponent("Documents")).isAllowed)

        // End-to-end Windows user-level app + credentials plan & execute.
        try sandbox.createFile(relativeToHome: "AppData/Local/Programs/cursor/Cursor.exe", byteCount: 2048)
        try sandbox.createFile(relativeToHome: "AppData/Roaming/Cursor/Cache/entry", byteCount: 512)
        try sandbox.createFile(relativeToHome: "AppData/Roaming/Cursor/User/settings.json", byteCount: 64)

        let planner = UninstallPlanner(
            platform: winPlatform,
            runner: PackageManagerRunner(platform: winPlatform, searchDirectories: []),
            processLister: FakeProcessLister()
        )
        let defaultPlan = try planner.plan(clientID: "cursor", includeUserData: false, includeCredentials: false)
        XCTAssertTrue(defaultPlan.isExecutable)
        XCTAssertTrue(defaultPlan.entries.contains { $0.tier == .app && $0.url?.lastPathComponent == "cursor" })
        XCTAssertFalse(defaultPlan.entries.contains { $0.tier == .credentials })

        let fullPlan = try planner.plan(clientID: "cursor", includeUserData: true, includeCredentials: true)
        XCTAssertTrue(fullPlan.entries.contains { $0.tier == .credentials && $0.url?.lastPathComponent == "Cursor" })
    }

    func testLinuxEveryProfileHasInstallSpecAndSafetyEnforcesUserLevelBoundary() throws {
        let linuxPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .linux,
            homeDirectory: sandbox.homeURL,
            userDataDirectory: sandbox.rootURL.appendingPathComponent("LinuxUserData", isDirectory: true)
        )
        let specs = InstallRuleCatalog.specs(for: linuxPlatform)
        let profileIDs = Set(BuiltInClientRules.profiles(for: linuxPlatform).map(\.id))
        XCTAssertEqual(Set(specs.keys), profileIDs, "每个 Linux 内置客户端都应声明安装规则")
        XCTAssertEqual(specs.count, 34)

        let linuxGuard = SafetyGuard(platform: linuxPlatform)
        XCTAssertTrue(linuxGuard.validateUninstallTarget(sandbox.homeURL.appendingPathComponent(".local/zed.app")).isAllowed)
        XCTAssertTrue(linuxGuard.validateUninstallTarget(sandbox.homeURL.appendingPathComponent(".config/Cursor")).isAllowed)
        XCTAssertTrue(linuxGuard.validateUninstallTarget(sandbox.homeURL.appendingPathComponent(".cursor")).isAllowed)

        // Generic / system roots must stay blocked even in uninstall mode.
        XCTAssertFalse(linuxGuard.validateUninstallTarget(sandbox.homeURL.appendingPathComponent(".config")).isAllowed)
        XCTAssertFalse(linuxGuard.validateUninstallTarget(sandbox.homeURL.appendingPathComponent(".local/share")).isAllowed)
        XCTAssertFalse(linuxGuard.validateUninstallTarget(sandbox.homeURL.appendingPathComponent(".ssh")).isAllowed)
        XCTAssertFalse(linuxGuard.validateUninstallTarget(URL(fileURLWithPath: "/usr/bin/zed")).isAllowed)

        // End-to-end Linux user-level Zed install plan & execute.
        try sandbox.createFile(relativeToHome: ".local/zed.app/bin/zed", byteCount: 1024)
        try sandbox.createFile(relativeToHome: ".config/zed/settings.json", byteCount: 64)

        let planner = UninstallPlanner(
            platform: linuxPlatform,
            runner: PackageManagerRunner(platform: linuxPlatform, searchDirectories: []),
            processLister: FakeProcessLister()
        )
        let plan = try planner.plan(clientID: "zed", includeUserData: false, includeCredentials: false)
        XCTAssertTrue(plan.isExecutable)
        XCTAssertTrue(plan.entries.contains { $0.tier == .app && $0.url?.lastPathComponent == "zed.app" })
        XCTAssertFalse(plan.entries.contains { $0.tier == .credentials })

        let fullPlan = try planner.plan(clientID: "zed", includeUserData: true, includeCredentials: true)
        XCTAssertTrue(fullPlan.entries.contains { $0.tier == .credentials && $0.url?.lastPathComponent == "zed" })
    }

    func testKiroCrewUninstallIsolatesFromKiroIDE() throws {
        try sandbox.createFile(relativeToHome: "SystemApplications/KiroCrew.app/Contents/MacOS/KiroCrew", byteCount: 4096)
        try sandbox.createFile(relativeToHome: "Library/Caches/KiroCrew/blob", byteCount: 512)
        try sandbox.createFile(relativeToHome: ".kiro/crew/sessions/s1.jsonl", byteCount: 256)
        try sandbox.createFile(relativeToHome: ".kiro/crew/config.json", byteCount: 64)
        try sandbox.createFile(relativeToHome: ".kiro/extensions/keep-me.vsix", byteCount: 128)

        let planner = try makePlanner()
        let fullPlan = try planner.plan(clientID: "kirocrew", includeUserData: true, includeCredentials: true)
        let paths = entryPaths(fullPlan)
        XCTAssertTrue(paths.contains(path("SystemApplications/KiroCrew.app")))
        XCTAssertTrue(paths.contains(path(".kiro/crew")))
        XCTAssertFalse(paths.contains(path(".kiro")), "卸载 KiroCrew 不得误伤 Kiro IDE 根目录")

        let performer = try MockTrashPerformer(trashDirectory: sandbox.rootURL.appendingPathComponent("MockTrash"))
        let result = UninstallExecutor(platform: platform, processLister: FakeProcessLister(), performer: performer).execute(plan: fullPlan)
        XCTAssertFalse(result.hasFailures)
        XCTAssertFalse(FileManager.default.fileExists(atPath: sandbox.homeURL.appendingPathComponent(".kiro/crew").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: sandbox.homeURL.appendingPathComponent(".kiro/extensions/keep-me.vsix").path))
    }

    func testKiroUninstallWarnsWhenKiroCrewDataRootExists() throws {
        try sandbox.createFile(relativeToHome: "SystemApplications/Kiro.app/Contents/MacOS/Kiro", byteCount: 4096)
        try sandbox.createFile(relativeToHome: ".kiro/extensions/ext.vsix", byteCount: 128)
        try sandbox.createFile(relativeToHome: ".kiro/crew/config.json", byteCount: 64)

        let planner = try makePlanner()
        let defaultPlan = try planner.plan(clientID: "kiro", includeUserData: false, includeCredentials: false)
        XCTAssertFalse(defaultPlan.warningMessages.contains { $0.key == "core.uninstall.warn.overlappingClients" })

        let fullPlan = try planner.plan(clientID: "kiro", includeUserData: true, includeCredentials: true)
        let overlapWarning = try XCTUnwrap(fullPlan.warningMessages.first { $0.key == "core.uninstall.warn.overlappingClients" })
        XCTAssertEqual(overlapWarning.params?["clients"], .string("KiroCrew"))
        XCTAssertTrue(fullPlan.warnings.contains { $0.contains("KiroCrew") })
    }

    func testClaudeCodeDoesNotMatchClaudeDesktopProcess() throws {
        try sandbox.createFile(relativeToHome: ".local/bin/claude", byteCount: 1024)
        let desktopExec = sandbox.homeURL.appendingPathComponent("SystemApplications/Claude.app/Contents/MacOS/Claude").path
        let cliExec = sandbox.homeURL.appendingPathComponent(".local/bin/claude").path

        let plannerWithDesktopOnly = try makePlanner(running: [desktopExec])
        let planWithDesktopOnly = try plannerWithDesktopOnly.plan(clientID: "claude-code", includeUserData: false, includeCredentials: false)
        XCTAssertTrue(planWithDesktopOnly.blockers.isEmpty, "运行中的 Claude.app 不应误报阻塞 Claude Code 卸载")

        let plannerWithCLI = try makePlanner(running: [desktopExec, cliExec])
        let planWithCLI = try plannerWithCLI.plan(clientID: "claude-code", includeUserData: false, includeCredentials: false)
        XCTAssertEqual(planWithCLI.blockers, [.running(process: cliExec)])
    }

    func testUninstallExecutorStopsWithoutTrashingWhenCancelledDuringRecursiveCheck() throws {
        let residueDir = try sandbox.createDirectory(relativeToHome: "Library/Caches/com.anthropic.claudefordesktop")
        _ = try sandbox.createFile(relativeToHome: "Library/Caches/com.anthropic.claudefordesktop/nested/blob.bin", byteCount: 64)

        let planner = try makePlanner()
        let plan = try planner.plan(clientID: "claude-desktop", includeUserData: false, includeCredentials: false)
        XCTAssertFalse(plan.entries.isEmpty)

        // First call (loop entry) returns false; subsequent calls (inside validateUninstallTargetRecursively) return true.
        final class CancelAfterFirstCheck: @unchecked Sendable {
            private let lock = NSLock()
            private var calls = 0
            func check() -> Bool {
                lock.lock()
                defer { lock.unlock() }
                calls += 1
                return calls > 1
            }
        }
        let cancelState = CancelAfterFirstCheck()
        let performer = try MockTrashPerformer(trashDirectory: sandbox.rootURL.appendingPathComponent("MockTrash"))
        let executor = UninstallExecutor(
            platform: platform,
            processLister: FakeProcessLister(),
            performer: performer
        )

        let summary = executor.execute(plan: plan, isCancelled: { cancelState.check() })
        XCTAssertTrue(summary.trashed.isEmpty, "Cancelled recursive check must never trash the target")
        XCTAssertTrue(FileManager.default.fileExists(atPath: residueDir.path))
    }

    func testUninstallPlannerExpandsWildcardRules() throws {
        _ = try sandbox.createFile(relativeToHome: "Library/Caches/wildcard-demo-a/cache.bin", byteCount: 64)
        _ = try sandbox.createFile(relativeToHome: "Library/Caches/wildcard-demo-b/cache.bin", byteCount: 128)
        let rule = ScanRule(
            id: "wildcard-cache",
            displayName: "Wildcard Cache",
            path: "Library/Caches/wildcard-demo-*",
            category: .cache,
            recommendation: .recommended,
            explanation: "Wildcard cache",
            includeInUninstall: true
        )
        let profile = AIClientProfile(
            id: "wildcard-client",
            name: "Wildcard Client",
            symbolName: "sparkles",
            accentToken: "default",
            description: "Wildcard uninstall test",
            protectedSummary: "",
            rules: [rule]
        )
        let spec = ClientInstallSpec(
            profileID: "wildcard-client",
            apps: [],
            packages: [],
            binaries: [],
            residues: [],
            dataRoots: []
        )
        let planner = UninstallPlanner(
            platform: platform,
            safetyGuard: SafetyGuard(platform: platform),
            profiles: [profile],
            specs: ["wildcard-client": spec],
            runner: PackageManagerRunner(platform: platform, searchDirectories: []),
            processLister: FakeProcessLister()
        )
        let plan = try planner.plan(clientID: "wildcard-client", includeUserData: false, includeCredentials: false)
        let names = Set(plan.entries.compactMap { $0.url?.lastPathComponent })
        XCTAssertEqual(names, ["wildcard-demo-a", "wildcard-demo-b"])
    }

    func testPackageOutputDetectionUsesStructuredJSONAndExactBoundaries() {
        let npmPkg = InstallPackageSpec(id: "p1", displayName: "foo", manager: .npm, name: "foo", brewKind: nil, processNames: [])
        XCTAssertTrue(PackageManagerRunner.output(#"{"dependencies":{"foo":{"version":"1.0.0"}}}"#, mentions: npmPkg))
        XCTAssertFalse(PackageManagerRunner.output(#"{"dependencies":{"other":{"resolved":"https://registry/foo"}}}"#, mentions: npmPkg))
        XCTAssertFalse(PackageManagerRunner.output(#"{"dependencies":{}}"#, mentions: npmPkg))

        let pnpmPkg = InstallPackageSpec(id: "p2", displayName: "foo", manager: .pnpm, name: "foo", brewKind: nil, processNames: [])
        XCTAssertTrue(PackageManagerRunner.output(#"[{"dependencies":{"foo":{"version":"1.0.0"}}}]"#, mentions: pnpmPkg))
        XCTAssertFalse(PackageManagerRunner.output(#"[{"dependencies":{"bar":{"from":"foo"}}}]"#, mentions: pnpmPkg))

        let bunPkg = InstallPackageSpec(id: "p3", displayName: "openclaw", manager: .bun, name: "openclaw", brewKind: nil, processNames: [])
        XCTAssertTrue(PackageManagerRunner.output("├── openclaw@1.0.0\n", mentions: bunPkg))
        XCTAssertFalse(PackageManagerRunner.output("├── my-openclaw@1.0.0\n", mentions: bunPkg))

        let yarnPkg = InstallPackageSpec(id: "p4", displayName: "foo", manager: .yarn, name: "foo", brewKind: nil, processNames: [])
        XCTAssertTrue(PackageManagerRunner.output("info \"foo@1.2.3\" has binaries:\n", mentions: yarnPkg))
        XCTAssertFalse(PackageManagerRunner.output("info \"my-foo@1.2.3\" has binaries:\n", mentions: yarnPkg))
    }

    func testLinuxProcAndArgsFallbackMatchLongProcessNames() throws {
        let procRoot = sandbox.rootURL.appendingPathComponent("fake-proc", isDirectory: true)
        let pidDir = procRoot.appendingPathComponent("4242", isDirectory: true)
        try FileManager.default.createDirectory(at: pidDir, withIntermediateDirectories: true)
        let binaryPath = "/opt/antigravity/claude-code-desktop-helper"
        try Data("\(binaryPath)\0--serve\0".utf8).write(to: pidDir.appendingPathComponent("cmdline"))

        let procExecutables = SystemRunningProcessLister.linuxProcExecutables(procRoot: procRoot)
        XCTAssertTrue(procExecutables.contains(binaryPath))
        XCTAssertEqual(
            RunningProcessMatcher.firstMatch(
                in: procExecutables,
                appURLs: [],
                processNames: ["claude-code-desktop-helper"],
                caseInsensitive: false
            ),
            binaryPath
        )

        let argsTokens = SystemRunningProcessLister.extractExecutableTokens(from: [
            "/usr/local/bin/very-long-cli-binary-name --flag value",
            "cursor-agent --headless"
        ])
        XCTAssertEqual(argsTokens, ["/usr/local/bin/very-long-cli-binary-name", "cursor-agent"])
    }

    func testWindowsPackageManagerRunnerResolvesExeAndNodeCliWithoutShell() throws {
        let winPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .windows,
            homeDirectory: sandbox.homeURL
        )
        let nodeDir = try sandbox.createDirectory(relativeToHome: "nodejs")
        _ = try sandbox.createFile(relativeToHome: "nodejs/node.exe", byteCount: 16)
        let npmCli = try sandbox.createFile(relativeToHome: "nodejs/node_modules/npm/bin/npm-cli.js", byteCount: 16)
        let uvExe = try sandbox.createFile(relativeToHome: "nodejs/uv.exe", byteCount: 16)

        let launcher = FakeProcessLauncher()
        launcher.responder = { executable, arguments in
            if executable.lastPathComponent.lowercased() == "node.exe" {
                return ProcessRunResult(exitCode: 0, standardOutput: #"{"dependencies":{"@openai/codex":{"version":"1.0.0"}}}"#)
            }
            if executable.lastPathComponent.lowercased() == "uv.exe" {
                return ProcessRunResult(exitCode: 0, standardOutput: "aider-chat v0.80.0\n")
            }
            return ProcessRunResult(exitCode: 1)
        }

        let runner = PackageManagerRunner(platform: winPlatform, launcher: launcher, searchDirectories: [nodeDir])

        // 1. Node-hosted npm CLI on Windows
        let npmSpec = InstallPackageSpec(id: "win-codex-npm", displayName: "Codex CLI (npm)", manager: .npm, name: "@openai/codex", brewKind: nil, processNames: ["codex"])
        let (npmState, npmStep) = runner.detect(npmSpec)
        XCTAssertEqual(npmState, .installed)
        let resolvedNpmStep = try XCTUnwrap(npmStep)
        XCTAssertEqual(resolvedNpmStep.executable.lastPathComponent.lowercased(), "node.exe")
        XCTAssertEqual(resolvedNpmStep.arguments, [PlatformPath.fileSystemPath(for: npmCli), "uninstall", "-g", "@openai/codex"])
        XCTAssertEqual(resolvedNpmStep.commandLine, "npm uninstall -g @openai/codex")
        XCTAssertTrue(runner.uninstall(resolvedNpmStep).success)

        // Tampered JS script must be rejected
        let rogueScript = try sandbox.createFile(relativeToHome: "nodejs/evil.js", byteCount: 16)
        let tamperedNpmStep = PackageUninstallStep(
            manager: .npm,
            name: "@openai/codex",
            brewKind: nil,
            executable: resolvedNpmStep.executable,
            arguments: [rogueScript.path, "uninstall", "-g", "@openai/codex"]
        )
        XCTAssertFalse(runner.uninstall(tamperedNpmStep).success)

        // 2. Native .exe package manager (uv.exe)
        let uvSpec = InstallPackageSpec(id: "win-aider-uv", displayName: "Aider (uv)", manager: .uv, name: "aider-chat", brewKind: nil, processNames: ["aider"])
        let (uvState, uvStep) = runner.detect(uvSpec)
        XCTAssertEqual(uvState, .installed)
        let resolvedUvStep = try XCTUnwrap(uvStep)
        XCTAssertEqual(resolvedUvStep.executable.path, uvExe.path)
        XCTAssertEqual(resolvedUvStep.arguments, ["tool", "uninstall", "aider-chat"])
        XCTAssertTrue(runner.uninstall(resolvedUvStep).success)

        // 3. Windows built-in CLI specs now carry uninstall.packages
        let winSpecs = InstallRuleCatalog.specs(for: winPlatform)
        for cliID in ["aider", "amp", "claude-code", "codex", "copilot", "gemini-antigravity", "openclaw", "opencode", "pi", "qwen-code"] {
            XCTAssertFalse(winSpecs[cliID]?.packages.isEmpty ?? true, "Windows spec for \(cliID) must include CLI uninstall packages")
        }
    }
}
