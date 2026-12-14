#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif
import CPlatformSupport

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
    /// `HEAD` 上不在其他本地分支或远端跟踪分支中的提交，无法确认时为 `nil`。
    public let hasUnmergedCommits: Bool?
    fileprivate let registrationIdentity: WorktreeRegistrationIdentity?

    public init(
        worktreeURL: URL,
        gitDirURL: URL,
        commonGitDirURL: URL,
        isLocked: Bool,
        hasUncommittedChanges: Bool?,
        hasUnmergedCommits: Bool? = nil
    ) {
        self.init(
            worktreeURL: worktreeURL.standardizedFileURL,
            gitDirURL: gitDirURL.standardizedFileURL,
            commonGitDirURL: commonGitDirURL.standardizedFileURL,
            isLocked: isLocked,
            hasUncommittedChanges: hasUncommittedChanges,
            hasUnmergedCommits: hasUnmergedCommits,
            registrationIdentity: nil
        )
    }

    fileprivate init(
        worktreeURL: URL,
        gitDirURL: URL,
        commonGitDirURL: URL,
        isLocked: Bool,
        hasUncommittedChanges: Bool?,
        hasUnmergedCommits: Bool?,
        registrationIdentity: WorktreeRegistrationIdentity?
    ) {
        self.worktreeURL = worktreeURL
        self.gitDirURL = gitDirURL
        self.commonGitDirURL = commonGitDirURL
        self.isLocked = isLocked
        self.hasUncommittedChanges = hasUncommittedChanges
        self.hasUnmergedCommits = hasUnmergedCommits
        self.registrationIdentity = registrationIdentity
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.worktreeURL == rhs.worktreeURL && lhs.gitDirURL == rhs.gitDirURL
            && lhs.commonGitDirURL == rhs.commonGitDirURL && lhs.isLocked == rhs.isLocked
            && lhs.hasUncommittedChanges == rhs.hasUncommittedChanges
            && lhs.hasUnmergedCommits == rhs.hasUnmergedCommits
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

    /// 零进程读取公共 Git 目录的一级登记项。调用方可先按路径筛选，再复核 checkout。
    public func enumerateRegisteredWorktrees(
        inCommonGitDir commonGitDirURL: URL,
        isCancelled: () -> Bool = { false }
    ) -> [URL] {
        guard !isCancelled(), let commonURL = normalizedFileURL(commonGitDirURL) else { return [] }
        let worktreesURL = commonURL.appendingPathComponent("worktrees", isDirectory: true)
        guard directoryIdentity(at: worktreesURL) != nil,
              let entries = try? platform.contentsOfDirectory(at: worktreesURL) else {
            return []
        }

        let caseInsensitive = !platform.volumeIsCaseSensitive(at: commonURL)
        var seen = Set<String>()
        var worktrees: [URL] = []
        for entry in entries {
            if isCancelled() { break }
            guard pathsMatch(entry.deletingLastPathComponent(), worktreesURL, caseInsensitive: caseInsensitive),
                  directoryIdentity(at: entry) != nil,
                  let backlink = readPointer(at: entry.appendingPathComponent("gitdir")),
                  let dotGitURL = resolveGitPath(backlink.text, relativeTo: entry),
                  dotGitURL.lastPathComponent.lowercased() == ".git" else {
                continue
            }
            let checkoutURL = dotGitURL.deletingLastPathComponent()
            guard !pathsMatch(checkoutURL, commonURL, caseInsensitive: caseInsensitive),
                  !pathsMatch(checkoutURL, commonURL.deletingLastPathComponent(), caseInsensitive: caseInsensitive),
                  !PlatformPath.isRoot(PlatformPath.normalize(checkoutURL)) else {
                continue
            }
            let key = PlatformPath.comparisonKey(PlatformPath.normalize(checkoutURL), caseInsensitive: caseInsensitive)
            if seen.insert(key).inserted { worktrees.append(checkoutURL) }
        }
        return worktrees
    }

    /// 双向复核 checkout 指针、管理目录中的 `commondir` 和回指 checkout 的 `gitdir`。
    public func inspectWorktree(
        at worktreeURL: URL,
        checkDirtyStatus: Bool = true,
        expectedCommonGitDir: URL? = nil
    ) -> GitWorktreeInfo? {
        guard let checkoutURL = normalizedFileURL(worktreeURL),
              !PlatformPath.isRoot(PlatformPath.normalize(checkoutURL)),
              directoryIdentity(at: checkoutURL) != nil else {
            return nil
        }
        let dotGitURL = checkoutURL.appendingPathComponent(".git")
        guard let dotGit = readPointer(at: dotGitURL),
              let rawGitDir = Self.parseGitDirPointer(dotGit.text),
              let gitDirURL = resolveGitPath(rawGitDir, relativeTo: checkoutURL, isDirectory: true) else {
            return nil
        }
        let commonURL = gitDirURL.deletingLastPathComponent().deletingLastPathComponent()
        if let expectedCommonGitDir {
            guard let expectedURL = normalizedFileURL(expectedCommonGitDir),
                  directoryIdentity(at: expectedURL) != nil,
                  pathsMatch(commonURL, expectedURL, caseInsensitive: !platform.volumeIsCaseSensitive(at: expectedURL)) else {
                return nil
            }
        }
        guard let registration = registrationIdentity(
            for: checkoutURL, gitDirURL: gitDirURL, commonURL: commonURL
        ), (try? platform.identity(at: dotGitURL)) == dotGit.identity else {
            return nil
        }

        let isLocked = !isMissing(gitDirURL.appendingPathComponent("locked"))
        let status: (dirty: Bool?, unmerged: Bool?)
        if checkDirtyStatus && !isLocked, let gitURL = locateGitExecutable() {
            status = inspectGitStatus(gitURL: gitURL, checkoutURL: checkoutURL, gitDirURL: gitDirURL, commonURL: commonURL)
        } else {
            status = (nil, nil)
        }

        return GitWorktreeInfo(
            worktreeURL: checkoutURL,
            gitDirURL: gitDirURL,
            commonGitDirURL: commonURL,
            isLocked: isLocked,
            hasUncommittedChanges: status.dirty,
            hasUnmergedCommits: status.unmerged,
            registrationIdentity: registration
        )
    }

    /// An unreadable or linked path is treated as having Git metadata so callers fail closed.
    func mayContainGitMetadata(at worktreeURL: URL) -> Bool {
        guard let checkoutURL = normalizedFileURL(worktreeURL) else { return true }
        if isMissing(checkoutURL) { return false }
        guard directoryIdentity(at: checkoutURL) != nil else { return true }
        return !isMissing(checkoutURL.appendingPathComponent(".git", isDirectory: false))
    }

    /// 工作目录移走后，只允许清理该 checkout 原有且未变动的登记。
    func registrationCanBeTrashed(_ info: GitWorktreeInfo) -> Bool {
        guard !info.isLocked, let original = info.registrationIdentity,
              let current = registrationIdentity(
                  for: info.worktreeURL, gitDirURL: info.gitDirURL, commonURL: info.commonGitDirURL
              ), current == original,
              isMissing(info.gitDirURL.appendingPathComponent("locked")),
              isMissing(info.worktreeURL) else {
            return false
        }
        return true
    }

    /// 校验普通本地 Git 主仓库目录（不要求存在 `worktrees/`，但必须包含真实 `.git` 目录与常规 `HEAD` 文件，且路径链不含符号链接）。
    func inspectMainRepository(at repoURL: URL) -> URL? {
        guard let normalizedRepo = normalizedFileURL(repoURL),
              !PlatformPath.isRoot(PlatformPath.normalize(normalizedRepo)),
              directoryIdentity(at: normalizedRepo) != nil else {
            return nil
        }
        let dotGitURL = normalizedRepo.appendingPathComponent(".git", isDirectory: true)
        guard directoryIdentity(at: dotGitURL) != nil,
              readPointer(at: dotGitURL.appendingPathComponent("HEAD")) != nil else {
            return nil
        }
        return dotGitURL
    }

    /// 校验本地 Git 子模块 checkout（`.git` 常规文件指向真实管理目录，且该目录 `config` 中的 `[core] worktree` 反向指向当前 checkout）。
    func inspectSubmodule(at checkoutURL: URL) -> URL? {
        guard let normalizedCheckout = normalizedFileURL(checkoutURL),
              !PlatformPath.isRoot(PlatformPath.normalize(normalizedCheckout)),
              directoryIdentity(at: normalizedCheckout) != nil else {
            return nil
        }
        let dotGitURL = normalizedCheckout.appendingPathComponent(".git", isDirectory: false)
        guard let pointer = readPointer(at: dotGitURL),
              let rawGitDir = Self.parseGitDirPointer(pointer.text),
              let gitDirURL = resolveGitPath(rawGitDir, relativeTo: normalizedCheckout, isDirectory: true),
              directoryIdentity(at: gitDirURL) != nil,
              readPointer(at: gitDirURL.appendingPathComponent("HEAD")) != nil else {
            return nil
        }
        let caseInsensitive = !platform.volumeIsCaseSensitive(at: normalizedCheckout)
        guard !pathsMatch(gitDirURL, dotGitURL, caseInsensitive: caseInsensitive),
              let configuredWorktree = readCoreWorktreeConfig(in: gitDirURL),
              let resolvedWorktree = resolveGitPath(configuredWorktree, relativeTo: gitDirURL, isDirectory: true),
              pathsMatch(resolvedWorktree, normalizedCheckout, caseInsensitive: caseInsensitive) else {
            return nil
        }
        return gitDirURL
    }

    private func readCoreWorktreeConfig(in gitDirURL: URL) -> String? {
        let configURL = gitDirURL.appendingPathComponent("config", isDirectory: false)
        let maxConfigBytes = 65_536
        guard let identity = try? platform.identity(at: configURL), identity.kind == .regular,
              (1...Int64(maxConfigBytes)).contains(identity.size),
              let reader = platform.openReadOnlyRegularFile(at: configURL) else {
            return nil
        }
        defer { reader.close() }
        guard let data = reader.read(upToCount: maxConfigBytes + 1),
              data.count == identity.size,
              (try? platform.identity(at: configURL)) == identity,
              let content = String.decodeStrictUTF8(data) else {
            return nil
        }
        var inCoreSection = false
        for rawLine in content.split(whereSeparator: \.isNewline) {
            let line = String(rawLine).trimmedHorizontalWhitespace()
            if line.isEmpty || line.hasPrefix("#") || line.hasPrefix(";") { continue }
            if line.hasPrefix("["), let close = line.firstIndex(of: "]") {
                let header = String(line[line.index(after: line.startIndex)..<close]).trimmedHorizontalWhitespace().lowercased()
                inCoreSection = (header == "core")
                continue
            }
            guard inCoreSection, let eq = line.firstIndex(of: "=") else { continue }
            let key = String(line[..<eq]).trimmedHorizontalWhitespace().lowercased()
            if key == "worktree" {
                let value = String(line[line.index(after: eq)...]).trimmedHorizontalWhitespace()
                guard !value.isEmpty else { return nil }
                return value
            }
        }
        return nil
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

    private func registrationIdentity(
        for checkoutURL: URL,
        gitDirURL: URL,
        commonURL: URL
    ) -> WorktreeRegistrationIdentity? {
        guard !PlatformPath.isRoot(PlatformPath.normalize(commonURL)),
              let commonDirectory = directoryIdentity(at: commonURL) else {
            return nil
        }
        let caseInsensitive = !platform.volumeIsCaseSensitive(at: commonURL)
        let worktreesURL = commonURL.appendingPathComponent("worktrees", isDirectory: true)
        let checkoutParentURL = checkoutURL.deletingLastPathComponent()
        guard pathsMatch(gitDirURL.deletingLastPathComponent(), worktreesURL, caseInsensitive: caseInsensitive),
              !pathsMatch(checkoutURL, commonURL, caseInsensitive: caseInsensitive),
              !pathsMatch(checkoutURL, commonURL.deletingLastPathComponent(), caseInsensitive: caseInsensitive),
              let worktreesDirectory = directoryIdentity(at: worktreesURL),
              let gitDirectory = directoryIdentity(at: gitDirURL),
              let checkoutParent = directoryIdentity(at: checkoutParentURL),
              let commonPointer = readPointer(at: gitDirURL.appendingPathComponent("commondir")),
              let registeredCommonURL = resolveGitPath(commonPointer.text, relativeTo: gitDirURL),
              pathsMatch(registeredCommonURL, commonURL, caseInsensitive: caseInsensitive),
              let backlink = readPointer(at: gitDirURL.appendingPathComponent("gitdir")),
              let registeredDotGit = resolveGitPath(backlink.text, relativeTo: gitDirURL),
              pathsMatch(registeredDotGit, checkoutURL.appendingPathComponent(".git"),
                         caseInsensitive: !platform.volumeIsCaseSensitive(at: checkoutParentURL)) else {
            return nil
        }
        return WorktreeRegistrationIdentity(
            commonDirectory: commonDirectory,
            worktreesDirectory: worktreesDirectory,
            gitDirectory: gitDirectory,
            checkoutParent: checkoutParent,
            commonPointer: commonPointer.identity,
            backlink: backlink.identity
        )
    }

    private func directoryIdentity(at url: URL) -> WorktreeDirectoryIdentity? {
        var paths = [PlatformPath.normalize(url)]
        while let parent = paths.last.flatMap(PlatformPath.parent(of:)) {
            paths.append(parent)
        }
        var identity: FileIdentity?
        for path in paths.reversed() {
            let directory = URL(fileURLWithPath: path, isDirectory: true)
            guard let current = try? platform.identity(at: directory), current.kind == .directory else { return nil }
            identity = current
        }
        return identity.flatMap(WorktreeDirectoryIdentity.init)
    }

    private func isMissing(_ url: URL) -> Bool {
        do {
            _ = try platform.identity(at: url)
            return false
        } catch PlatformFileError.notFound {
            return true
        } catch {
            return false
        }
    }

    private func readPointer(at url: URL) -> (text: String, identity: FileIdentity)? {
        guard let identity = try? platform.identity(at: url), identity.kind == .regular,
              (1...Int64(Self.maxPointerBytes)).contains(identity.size),
              let reader = platform.openReadOnlyRegularFile(at: url) else {
            return nil
        }
        defer { reader.close() }
        guard let data = reader.read(upToCount: Self.maxPointerBytes + 1),
              data.count == identity.size,
              (try? platform.identity(at: url)) == identity,
              let content = String.decodeStrictUTF8(data) else {
            return nil
        }
        let text = content.trimmedNewlines()
        guard !text.isEmpty,
              !text.unicodeScalars.contains(where: { $0.value <= 0x1F || ($0.value >= 0x7F && $0.value <= 0x9F) }),
              content.first != "\n", content.first != "\r" else {
            return nil
        }
        return (text, identity)
    }

    static func parseGitDirPointer(_ content: String) -> String? {
        let prefix = "gitdir: "
        guard content.hasPrefix(prefix), content.count > prefix.count else { return nil }
        return String(content.dropFirst(prefix.count))
    }

    private func resolveGitPath(_ rawPath: String, relativeTo baseDirectory: URL, isDirectory: Bool = false) -> URL? {
        let path = platform.platform == .windows ? rawPath.replacingLiteral("\\", with: "/") : rawPath
        let isAbsolute = platform.platform == .windows ? PlatformPath.isAbsolute(path) : path.hasPrefix("/")
        // Git's relative pointers use leading `..` components. Reject `dir/..` so
        // normalizing a path cannot erase an unchecked symlink or junction.
        let components = path.split(separator: "/")
        let tail = isAbsolute ? components[...] : components.drop(while: { $0 == "." || $0 == ".." })
        guard !components.isEmpty, !tail.contains("..") else { return nil }
        let absolute = isAbsolute ? path : PlatformPath.normalize(baseDirectory) + "/" + path
        return normalizedFileURL(URL(fileURLWithPath: PlatformPath.normalize(absolute), isDirectory: isDirectory))
    }

    private func normalizedFileURL(_ url: URL) -> URL? {
        guard url.isFileURL else { return nil }
        var path = PlatformPath.normalize(url)
        if platform.platform == .macos {
            // The OS provides these aliases even when all repository components are real directories.
            for alias in ["/tmp", "/var"] where path == alias || path.hasPrefix(alias + "/") {
                path = "/private" + path
                break
            }
        }
        // Foundation's .standardizedFileURL can turn /private/var back into /var.
        return URL(fileURLWithPath: path, isDirectory: url.hasDirectoryPath)
    }

    private func pathsMatch(_ lhs: URL, _ rhs: URL, caseInsensitive: Bool) -> Bool {
        let left = PlatformPath.comparisonKey(PlatformPath.normalize(lhs), caseInsensitive: caseInsensitive)
        let right = PlatformPath.comparisonKey(PlatformPath.normalize(rhs), caseInsensitive: caseInsensitive)
        return left.utf8.elementsEqual(right.utf8)
    }

    private func inspectGitStatus(
        gitURL: URL,
        checkoutURL: URL,
        gitDirURL: URL,
        commonURL: URL
    ) -> (dirty: Bool?, unmerged: Bool?) {
        let headURL = gitDirURL.appendingPathComponent("HEAD")
        guard let head = readPointer(at: headURL) else { return (nil, nil) }

        var environment = gitEnvironment(readOnly: true)
        environment["GIT_COMMON_DIR"] = PlatformPath.fileSystemPath(for: commonURL)
        let checkoutPath = PlatformPath.fileSystemPath(for: checkoutURL)
        let arguments = [
            "-C", checkoutPath,
            "--git-dir=" + PlatformPath.fileSystemPath(for: gitDirURL),
            "--work-tree=" + checkoutPath,
            "-c", "core.fsmonitor=false"
        ]
        func run(_ command: [String]) -> ProcessRunResult? {
            launcher.run(
                executable: gitURL, arguments: arguments + command, environment: environment,
                timeout: Self.statusTimeout, outputLimit: Self.outputLimit
            )
        }

        var dirty: Bool?
        // Refreshing an index can invoke a repository-configured clean filter. Git's
        // config query reads includes without running filters or printing their commands.
        if let config = run(["config", "--includes", "--name-only", "--get-regexp", #"^filter\..*\.(clean|process|required)$"#]),
           config.exitCode == 1, !config.timedOut, config.standardError.isEmpty,
           let result = run(["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=dirty", "--no-renames"]),
           result.succeeded {
            if !result.standardOutput.isEmpty {
                dirty = true
            } else if isMissing(checkoutURL.appendingPathComponent(".gitmodules")) {
                dirty = false
            }
        }

        guard let exclusion = Self.localBranchExclusion(for: head.text),
              let result = run(["rev-list", "--max-count=1", "HEAD", "--not", "--remotes"] + exclusion + ["--"]),
              result.succeeded, (try? platform.identity(at: headURL)) == head.identity else {
            return (dirty, nil)
        }
        return (dirty, !result.standardOutput.trimmedWhitespaceAndNewlines().isEmpty)
    }

    private static func localBranchExclusion(for head: String) -> [String]? {
        if head.hasPrefix("ref: refs/heads/") {
            let ref = String(head.dropFirst("ref: ".count))
            guard ref.count > "refs/heads/".count,
                  !ref.contains(where: { " ~^:?*[\\".contains($0) }) else {
                return nil
            }
            // `--glob` takes fully qualified exclusions. `--branches` takes short names.
            return ["--exclude=" + ref, "--glob=refs/heads"]
        }
        let bytes = head.utf8
        guard bytes.count == 40 || bytes.count == 64,
              bytes.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) || (65...70).contains($0) }) else {
            return nil
        }
        return ["--branches"]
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
        for path in candidates where aicl_is_executable_file(path) {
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
            env["GIT_CONFIG_NOSYSTEM"] = "1"
            env["GIT_CONFIG_GLOBAL"] = platform.platform == .windows ? "NUL" : "/dev/null"
            env["GIT_NO_LAZY_FETCH"] = "1"
            env["GIT_ALLOW_PROTOCOL"] = ""
            env["GIT_NO_REPLACE_OBJECTS"] = "1"
        }
        return env
    }
}

/// Stable directory identity allows changes to sibling registrations and the checkout's move.
fileprivate struct WorktreeDirectoryIdentity: Equatable, Sendable {
    let volumeID: UInt64
    let fileID: UInt64
    let fileIDHigh: UInt64
    let createdTimestamp: FileTimestamp?

    init?(_ identity: FileIdentity) {
        guard identity.fileID != 0 || identity.fileIDHigh != 0 else { return nil }
        volumeID = identity.volumeID
        fileID = identity.fileID
        fileIDHigh = identity.fileIDHigh
        createdTimestamp = identity.createdTimestamp
    }
}

fileprivate struct WorktreeRegistrationIdentity: Equatable, Sendable {
    let commonDirectory: WorktreeDirectoryIdentity
    let worktreesDirectory: WorktreeDirectoryIdentity
    let gitDirectory: WorktreeDirectoryIdentity
    let checkoutParent: WorktreeDirectoryIdentity
    let commonPointer: FileIdentity
    let backlink: FileIdentity
}
