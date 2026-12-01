import Foundation

/// 单个 linked Git worktree 的只读状态快照。
public struct GitWorktreeInfo: Equatable, Sendable {
    /// worktree 工作目录（包含 `.git` 指针文件）
    public let worktreeURL: URL
    /// 主仓库内该 worktree 的管理目录（`<commonGitDir>/worktrees/<name>`）
    public let gitDirURL: URL
    /// 主仓库或裸仓的公共 Git 目录（`<repo>/.git` 或 `<bare>.git`）
    public let commonGitDirURL: URL
    /// 是否被 `git worktree lock` 锁定（`<gitDirURL>/locked` 存在）
    public let isLocked: Bool
    /// 是否存在未提交修改或未跟踪文件；当本机未安装 git 或检测超时/失败时为 `nil`
    public let hasUncommittedChanges: Bool?

    public init(
        worktreeURL: URL,
        gitDirURL: URL,
        commonGitDirURL: URL,
        isLocked: Bool,
        hasUncommittedChanges: Bool?
    ) {
        self.worktreeURL = worktreeURL.standardizedFileURL
        self.gitDirURL = gitDirURL.standardizedFileURL
        self.commonGitDirURL = commonGitDirURL.standardizedFileURL
        self.isLocked = isLocked
        self.hasUncommittedChanges = hasUncommittedChanges
    }

    /// 提炼关联主仓库名称（去掉 `.git` 后缀），用于展示项目归属
    public var repositoryName: String? {
        let last = commonGitDirURL.lastPathComponent
        if last == ".git" {
            let parentName = commonGitDirURL.deletingLastPathComponent().lastPathComponent
            return parentName.isEmpty ? nil : parentName
        }
        if last.lowercased().hasSuffix(".git") {
            let stripped = String(last.dropLast(4))
            return stripped.isEmpty ? nil : stripped
        }
        return last.isEmpty ? nil : last
    }
}

/// 面向 linked Git worktree 的只读探测与移入废纸篓后的安全元数据清理服务。
///
/// 安全约束：
/// - 绝不执行 `git worktree remove` 或任何永久删除命令；
/// - 所有 `git` 调用均以固定 `argv` 数组经 `ProcessLaunching` 执行，绝不经过 shell；
/// - 扫描期状态探测固定传入 `GIT_OPTIONAL_LOCKS=0`，确保严格只读、不写 `index.lock`；
/// - `pruneWorktree` 仅在目标目录已移入废纸篓且不存在 `locked` 标记时执行 `git --git-dir <common> worktree prune`。
public struct GitWorktreeService: Sendable {
    public static let statusTimeout: TimeInterval = 5
    public static let pruneTimeout: TimeInterval = 10
    private static let maxPointerBytes = 4096
    private static let outputLimit = 8192

    private let platform: any PlatformAdapter
    private let launcher: any ProcessLaunching
    private let gitExecutableOverride: URL?

    public init(
        platform: any PlatformAdapter = HostPlatformAdapter.shared,
        launcher: any ProcessLaunching = SystemProcessLauncher(),
        gitExecutableOverride: URL? = nil
    ) {
        self.platform = platform
        self.launcher = launcher
        self.gitExecutableOverride = gitExecutableOverride
    }

    /// 只读识别 `worktreeURL` 是否为合法的 linked Git worktree，并按需探测未提交改动。
    /// 普通主仓库（`.git` 为目录）或符号链接 `.git` 一律返回 `nil`。
    public func inspectWorktree(at worktreeURL: URL, checkDirtyStatus: Bool = true) -> GitWorktreeInfo? {
        let standardizedWorktree = worktreeURL.standardizedFileURL
        let dotGitURL = standardizedWorktree.appendingPathComponent(".git")
        guard let dotGitIdentity = try? platform.identity(at: dotGitURL),
              dotGitIdentity.kind == .regular else {
            return nil
        }

        guard let dotGitText = readBoundedUTF8(at: dotGitURL),
              let rawGitDir = Self.parseGitDirPointer(dotGitText) else {
            return nil
        }

        let gitDirURL = Self.resolveRelativePath(rawGitDir, baseDirectory: standardizedWorktree)
        guard let gitDirIdentity = try? platform.identity(at: gitDirURL),
              gitDirIdentity.kind == .directory else {
            return nil
        }

        // linked worktree 的管理目录必定位于 `<commonGitDir>/worktrees/<name>`
        guard gitDirURL.deletingLastPathComponent().lastPathComponent == "worktrees" else {
            return nil
        }

        let commonDirFileURL = gitDirURL.appendingPathComponent("commondir")
        guard let commonDirFileIdentity = try? platform.identity(at: commonDirFileURL),
              commonDirFileIdentity.kind == .regular,
              let commonDirText = readBoundedUTF8(at: commonDirFileURL) else {
            return nil
        }
        let rawCommonDir = commonDirText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawCommonDir.isEmpty else { return nil }

        let commonGitDirURL = Self.resolveRelativePath(rawCommonDir, baseDirectory: gitDirURL)
        guard let commonIdentity = try? platform.identity(at: commonGitDirURL),
              commonIdentity.kind == .directory else {
            return nil
        }

        let lockedURL = gitDirURL.appendingPathComponent("locked")
        let isLocked = (try? platform.identity(at: lockedURL)) != nil

        var hasUncommitted: Bool? = nil
        if checkDirtyStatus && !isLocked, let gitURL = locateGitExecutable() {
            let result = launcher.run(
                executable: gitURL,
                arguments: [
                    "-C",
                    PlatformPath.fileSystemPath(for: standardizedWorktree),
                    "status",
                    "--porcelain",
                    "--untracked-files=normal"
                ],
                environment: gitEnvironment(readOnly: true),
                timeout: Self.statusTimeout,
                outputLimit: Self.outputLimit
            )
            if let result, result.succeeded {
                hasUncommitted = !result.standardOutput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }
        }

        return GitWorktreeInfo(
            worktreeURL: standardizedWorktree,
            gitDirURL: gitDirURL,
            commonGitDirURL: commonGitDirURL,
            isLocked: isLocked,
            hasUncommittedChanges: hasUncommitted
        )
    }

    /// 在工作目录成功移入废纸篓后，调用 `git --git-dir <commonGitDir> worktree prune` 清理主仓库的失效 worktree 登记。
    @discardableResult
    public func pruneWorktree(info: GitWorktreeInfo) -> Bool {
        // 仅当原工作目录已不存在且未加锁时才允许 prune
        guard (try? platform.identity(at: info.worktreeURL)) == nil else {
            return false
        }
        let lockedURL = info.gitDirURL.appendingPathComponent("locked")
        guard (try? platform.identity(at: lockedURL)) == nil else {
            return false
        }
        guard (try? platform.identity(at: info.commonGitDirURL))?.kind == .directory else {
            return false
        }
        guard let gitURL = locateGitExecutable() else {
            return false
        }

        let result = launcher.run(
            executable: gitURL,
            arguments: [
                "--git-dir",
                PlatformPath.fileSystemPath(for: info.commonGitDirURL),
                "worktree",
                "prune"
            ],
            environment: gitEnvironment(readOnly: false),
            timeout: Self.pruneTimeout,
            outputLimit: Self.outputLimit
        )
        return result?.succeeded == true
    }

    // MARK: - Helpers

    private func readBoundedUTF8(at url: URL) -> String? {
        guard let reader = platform.openReadOnlyRegularFile(at: url) else {
            return nil
        }
        defer { reader.close() }
        guard let data = reader.read(upToCount: Self.maxPointerBytes), !data.isEmpty else {
            return nil
        }
        return String(decoding: data, as: UTF8.self)
    }

    static func parseGitDirPointer(_ content: String) -> String? {
        for rawLine in content.split(whereSeparator: \.isNewline) {
            let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }
            guard line.lowercased().hasPrefix("gitdir:") else { return nil }
            let value = line.dropFirst("gitdir:".count).trimmingCharacters(in: .whitespacesAndNewlines)
            return value.isEmpty ? nil : value
        }
        return nil
    }

    private static func resolveRelativePath(_ rawPath: String, baseDirectory: URL) -> URL {
        if PlatformPath.isAbsolute(rawPath) {
            return URL(fileURLWithPath: rawPath).standardizedFileURL
        }
        return baseDirectory.appendingPathComponent(rawPath).standardizedFileURL
    }

    private func locateGitExecutable() -> URL? {
        if let gitExecutableOverride {
            return gitExecutableOverride
        }
        let candidates: [String]
        switch platform.platform {
        case .macos, .linux:
            candidates = [
                "/usr/bin/git",
                "/opt/homebrew/bin/git",
                "/usr/local/bin/git",
                "/bin/git"
            ]
        case .windows:
            candidates = [
                "C:\\Program Files\\Git\\cmd\\git.exe",
                "C:\\Program Files\\Git\\bin\\git.exe",
                "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
                "C:\\Program Files (x86)\\Git\\bin\\git.exe"
            ]
        }
        let fm = FileManager.default
        for path in candidates where fm.isExecutableFile(atPath: path) {
            return URL(fileURLWithPath: path)
        }
        return nil
    }

    private func gitEnvironment(readOnly: Bool) -> [String: String] {
        var env: [String: String] = [
            "LC_ALL": "C",
            "GIT_TERMINAL_PROMPT": "0"
        ]
        if platform.platform == .windows {
            for key in ["SystemRoot", "COMSPEC", "PATH", "TEMP", "TMP", "USERPROFILE"] {
                if let value = platform.environmentVariable(key), !value.isEmpty {
                    env[key] = value
                }
            }
        } else {
            env["PATH"] = "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin"
        }
        if readOnly {
            env["GIT_OPTIONAL_LOCKS"] = "0"
        }
        return env
    }
}
