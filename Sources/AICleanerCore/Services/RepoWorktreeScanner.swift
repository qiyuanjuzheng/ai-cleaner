#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif
import Dispatch

/// Discovers client-owned worktrees from Git registrations in repositories already known to this scan.
struct RepoWorktreeScanner: Sendable {
    static let badgeKey = "repoWorktree"
    static let genericProfile = AIClientProfile(
        id: "_generic-worktrees", name: "通用工作树", symbolName: "folder", accentToken: "custom",
        description: "", protectedSummary: "", rules: [], kind: .genericWorktrees
    )
    private static let maxAncestorLevels = 8
    private static let maxConcurrentWorkers = 6
    private static let maxCrawlDepth = 4
    private static let maxVisitedDirs = 4_000
    private static let ignoredCrawlDirNames: Set<String> = [
        "node_modules", "target", "dist", "build", "out", "vendor",
        "venv", "pods", "deriveddata", "__pycache__", "carthage", "bower_components"
    ]

    private struct Candidate: Sendable {
        let repo: URL
        let common: URL
        let checkout: URL
        let profile: AIClientProfile
        let isInsideRepo: Bool
    }

    private enum CandidateOutcome: Sendable {
        case item(clientID: String, item: CleanableItem)
        case skipped(clientID: String)
        case ignored
    }

    struct Result {
        var itemsByClient: [String: [CleanableItem]] = [:]
        var skippedByClient: [String: Int] = [:]
    }

    let homeDirectory: URL
    let safetyGuard: SafetyGuard
    let sizer: DirectorySizer
    let git: GitWorktreeService

    private var platform: any PlatformAdapter { safetyGuard.platform }

    func scan(
        profiles: [AIClientProfile],
        workspaceHints: Set<String>,
        commonGitDirHints: Set<URL>,
        repoRoots: [RepoRoot] = [],
        existingItems: [CleanableItem],
        exclusions: ExcludedItemMatcher,
        isCancelled: @escaping @Sendable () -> Bool
    ) -> Result {
        let declarations = profiles.flatMap { profile in
            profile.repoWorktreePaths.map { (profile: profile, path: $0) }
        }.sorted { $0.path.count > $1.path.count }
        guard !isCancelled() else { return Result() }
        let explicitRoots = repoRoots.map { fileURL(normalize($0.url)) }.filter {
            safetyGuard.validateRepoScanRoot($0).isAllowed && isPlainDirectory($0)
        }

        var existingPaths = Set<String>()
        var existingDirectories = Set<String>()
        for item in existingItems {
            if isCancelled() { return Result() }
            let path = normalize(item.url)
            existingPaths.insert(path)
            if item.isDirectory { existingDirectories.insert(path) }
            if let subpath = item.worktreeSubpath, subpath != "." {
                existingPaths.insert(normalize(item.url.appendingPathComponent(subpath, isDirectory: true)))
            }
        }
        let foldedPaths = Set(existingPaths.map { $0.lowercased() })
        let foldedDirectories = Set(existingDirectories.map { $0.lowercased() })
        var seen = Set<Data>()
        var candidates: [Candidate] = []
        for common in discoverRepositories(workspaceHints: workspaceHints, commonGitDirHints: commonGitDirHints,
                                           repoRoots: explicitRoots, isCancelled: isCancelled) {
            if isCancelled() { break }
            let repo = common.deletingLastPathComponent()
            let caseInsensitive = !platform.volumeIsCaseSensitive(at: repo)
            let repoKey = PlatformPath.comparisonKey(normalize(repo), caseInsensitive: caseInsensitive)
            let priorPaths = caseInsensitive ? foldedPaths : existingPaths
            let priorDirectories = caseInsensitive ? foldedDirectories : existingDirectories
            for rawCheckout in git.enumerateRegisteredWorktrees(inCommonGitDir: common, isCancelled: isCancelled) {
                if isCancelled() { break }
                let checkout = fileURL(normalize(rawCheckout))
                let checkoutKey = PlatformPath.comparisonKey(normalize(checkout), caseInsensitive: caseInsensitive)
                let repoPrefix = repoKey + "/"
                let isInsideRepo = checkoutKey.hasPrefix(repoPrefix)
                let relative = isInsideRepo ? checkoutKey.dropFirst(repoPrefix.count) : ""
                let client = declarations.first { declaration in
                    let path = caseInsensitive ? declaration.path.lowercased() : declaration.path
                    return relative.hasPrefix(path + "/")
                }?.profile
                let profile: AIClientProfile
                if let client {
                    profile = client
                } else if relative.hasPrefix(".worktrees/") || (!isInsideRepo && explicitRoots.contains { root in
                    let rootKey = PlatformPath.comparisonKey(normalize(root), caseInsensitive: caseInsensitive)
                    let prefix = rootKey + "/"
                    guard (repoKey == rootKey || repoKey.hasPrefix(prefix)), checkoutKey.hasPrefix(prefix) else { return false }
                    return checkoutKey.dropFirst(prefix.count).split(separator: "/").dropLast().contains(".worktrees")
                }) {
                    profile = Self.genericProfile
                } else {
                    continue
                }
                let identityKey = Data(checkoutKey.utf8)
                guard !seen.contains(identityKey), !priorPaths.contains(checkoutKey),
                      !exclusions.isExcluded(checkout), isPlainDirectory(checkout),
                      safetyGuard.validateBuiltInContainer(checkout).isAllowed else { continue }
                var alreadyCovered = false
                PlatformPath.forEachAncestor(of: checkoutKey) {
                    if priorDirectories.contains($0) { alreadyCovered = true }
                }
                guard !alreadyCovered, seen.insert(identityKey).inserted else { continue }
                candidates.append(Candidate(repo: repo, common: common, checkout: checkout, profile: profile,
                                            isInsideRepo: isInsideRepo))
            }
        }

        guard !candidates.isEmpty, !isCancelled() else { return Result() }

        let workItems = candidates
        let workerCount = min(workItems.count, Self.maxConcurrentWorkers)
        let outcomesLock = CoreLock(initialState: [CandidateOutcome](repeating: .ignored, count: workItems.count))
        let nextIndex = CoreLock(initialState: 0)
        if workerCount == 1 {
            let outcome = inspectCandidate(workItems[0], isCancelled: isCancelled)
            outcomesLock.withLock { $0[0] = outcome }
        } else {
            DispatchQueue.concurrentPerform(iterations: workerCount) { _ in
                while !isCancelled() {
                    let index: Int? = nextIndex.withLock { cursor in
                        guard cursor < workItems.count else { return nil }
                        let current = cursor
                        cursor += 1
                        return current
                    }
                    guard let index else { break }
                    let outcome = inspectCandidate(workItems[index], isCancelled: isCancelled)
                    outcomesLock.withLock { $0[index] = outcome }
                }
            }
        }

        var result = Result()
        for outcome in outcomesLock.withLock({ $0 }) {
            switch outcome {
            case let .item(clientID, item):
                result.itemsByClient[clientID, default: []].append(item)
            case let .skipped(clientID):
                result.skippedByClient[clientID, default: 0] += 1
            case .ignored:
                break
            }
        }
        return result
    }

    private func inspectCandidate(_ candidate: Candidate, isCancelled: @escaping @Sendable () -> Bool) -> CandidateOutcome {
        let profile = candidate.profile
        let checkout = candidate.checkout
        let repo = candidate.repo
        let common = candidate.common

        guard safetyGuard.validateTarget(checkout, safetyProfile: .repoWorktree).isAllowed else {
            return .skipped(clientID: profile.id)
        }
        guard let registration = git.inspectWorktree(at: checkout, checkDirtyStatus: false,
                                                     expectedCommonGitDir: common) else {
            return .ignored
        }
        guard !registration.isLocked, !Self.hasGitLock(in: registration, platform: platform) else {
            return .skipped(clientID: profile.id)
        }
        guard let inspection = sizer.inspect(url: checkout, safetyGuard: safetyGuard, safetyProfile: .repoWorktree,
                                             captureSnapshot: true, isCancelled: isCancelled),
              !isCancelled() else {
            return .ignored
        }
        let protection: SafetyDecision?
        if inspection.protectedDescendantReason != nil {
            protection = .blocked("工作树包含受保护的内容，无法清理。", key: "core.workspace.protectedContents")
        } else if !candidate.isInsideRepo {
            protection = .blocked("此工作树位于主仓库之外，仅供查看。", key: "core.workspace.externalReadOnly")
        } else {
            protection = nil
        }
        let registrationSnapshot: FileCleanupSnapshot?
        let status: GitWorktreeInfo
        if protection != nil {
            registrationSnapshot = nil
            status = registration
        } else {
            guard inspection.cleanupSnapshot?.modifiedAt != nil,
                  let snapshot = FileCleanupSnapshot.capture(at: registration.gitDirURL, platform: platform,
                                                              isCancelled: isCancelled),
                  let checked = git.inspectWorktree(at: checkout, expectedCommonGitDir: common),
                  !checked.isLocked, !isCancelled() else { return .ignored }
            registrationSnapshot = snapshot
            status = checked
        }
        let note = Self.guidance(for: status)
        let name = checkout.lastPathComponent
        let item = CleanableItem(
            clientID: profile.id, clientName: profile.name, ruleID: "\(profile.id)-repo-worktrees",
            displayName: "\(repo.lastPathComponent) / \(name)", fileName: name, url: checkout,
            category: .sessions, recommendation: .reviewSuggested, safetyNote: protection?.blockReason ?? note.text,
            sizeBytes: inspection.protectedDescendantReason == nil ? inspection.sizeBytes : 0,
            fileCount: inspection.protectedDescendantReason == nil ? inspection.fileCount : 0, modifiedAt: inspection.modifiedAt,
            isDirectory: true, isCustom: false, hardProtectionReason: protection?.blockReason, requiresIndividualSelection: true,
            sessionProjectName: repo.lastPathComponent,
            sourceBadge: candidate.isInsideRepo ? "仓库内 Worktree" : "仓库外",
            sourceBadgeKey: candidate.isInsideRepo ? Self.badgeKey : "externalWorktree",
            projectEvidence: .reported(normalize(repo)), cleanupSnapshot: protection == nil ? inspection.cleanupSnapshot : nil,
            safetyNoteMessage: protection?.localizedReason ?? LocalizedMessage(key: note.key),
            hardProtectionMessage: protection?.localizedReason, safetyProfile: .repoWorktree,
            worktreeSubpath: ".", worktreeRegistrationSnapshot: registrationSnapshot
        )
        return .item(clientID: profile.id, item: item)
    }

    private func discoverRepositories(
        workspaceHints: Set<String>,
        commonGitDirHints: Set<URL>,
        repoRoots: [URL],
        isCancelled: () -> Bool
    ) -> [URL] {
        var seen = Set<Data>()
        var checkedDirectories: [String: Bool] = [:]
        var repositories: [URL] = []
        func insert(_ rawCommon: URL, bypassAutoBoundary: Bool = false) {
            let common = fileURL(normalize(rawCommon))
            let repo = common.deletingLastPathComponent()
            guard common.lastPathComponent == ".git",
                  (bypassAutoBoundary || !isSearchBoundary(normalize(repo))),
                  isPlainDirectory(common), safetyGuard.validateBuiltInContainer(repo).isAllowed,
                  (try? platform.identity(at: common.appendingPathComponent("worktrees", isDirectory: true)))?.kind == .directory,
                  seen.insert(Data(pathKey(common).utf8)).inserted else { return }
            repositories.append(common)
        }
        for common in commonGitDirHints.sorted(by: { $0.path < $1.path }) {
            if isCancelled() { break }
            insert(common)
        }
        for hint in workspaceHints.sorted() {
            if isCancelled() { break }
            guard !hint.contains("\0"), PlatformPath.isAbsolute(hint) else { continue }
            var current = normalize(PlatformPath.fileURL(fromNormalized: PlatformPath.normalize(hint), isDirectory: true))
            for _ in 0..<Self.maxAncestorLevels {
                if isCancelled() || isSearchBoundary(current) { break }
                let url = fileURL(current)
                guard isPlainDirectory(url, cache: &checkedDirectories),
                      safetyGuard.validateBuiltInContainer(url).isAllowed else { break }
                let dotGit = url.appendingPathComponent(".git", isDirectory: false)
                if let identity = try? platform.identity(at: dotGit) {
                    if identity.kind == .directory {
                        insert(dotGit)
                    } else if identity.kind == .regular,
                              let info = git.inspectWorktree(at: url, checkDirtyStatus: false) {
                        insert(info.commonGitDirURL)
                    }
                    break
                }
                guard let parent = PlatformPath.parent(of: current) else { break }
                current = parent
            }
        }

        // 受控浅层遍历用户显式配置的代码目录（最多向下 4 层、总目录访问上限 4000、遇到 .git 即停止深入源码树）
        var visitedDirs = 0
        for root in repoRoots {
            if isCancelled() || visitedDirs >= Self.maxVisitedDirs { break }
            let rootURL = root
            guard let rootIdentity = try? platform.identity(at: rootURL),
                  rootIdentity.kind == .directory else { continue }

            var queue: [(url: URL, depth: Int)] = [(rootURL, 0)]
            var cursor = 0
            while cursor < queue.count, !isCancelled(), visitedDirs < Self.maxVisitedDirs {
                let current = queue[cursor]
                cursor += 1
                visitedDirs += 1

                let dotGit = current.url.appendingPathComponent(".git", isDirectory: false)
                if let gitIdentity = try? platform.identity(at: dotGit) {
                    if gitIdentity.kind == .directory {
                        insert(dotGit, bypassAutoBoundary: true)
                    } else if gitIdentity.kind == .regular,
                              let info = git.inspectWorktree(at: current.url, checkDirtyStatus: false) {
                        insert(info.commonGitDirURL, bypassAutoBoundary: true)
                    }
                    // 命中 Git 仓库后立即剪枝，不再深入项目源码或构建产物
                    continue
                }

                guard current.depth < Self.maxCrawlDepth,
                      let children = try? platform.contentsOfDirectory(at: current.url) else {
                    continue
                }
                for child in children {
                    if isCancelled() { break }
                    let name = child.lastPathComponent
                    if name.hasPrefix(".") { continue }
                    if Self.ignoredCrawlDirNames.contains(name.lowercased()) { continue }
                    guard let childIdentity = try? platform.identity(at: child),
                          childIdentity.kind == .directory,
                          childIdentity.volumeID == rootIdentity.volumeID,
                          safetyGuard.validateBuiltInContainer(child).isAllowed else {
                        continue
                    }
                    queue.append((child, current.depth + 1))
                }
            }
        }

        return repositories
    }

    private func isSearchBoundary(_ path: String) -> Bool {
        if PlatformPath.isRoot(path) { return true }
        let home = normalize(homeDirectory)
        let insensitive = platform.pathsAreCaseInsensitive
        let key = PlatformPath.comparisonKey(path, caseInsensitive: insensitive)
        let homeKey = PlatformPath.comparisonKey(home, caseInsensitive: insensitive)
        guard key != homeKey else { return true }
        // Local-only discovery. Avoid privacy-gated and cloud-backed roots before asking for file identities.
        if platform.platform == .windows,
           !PlatformPath.hasWindowsDrivePrefix(path) { return true }
        if platform.platform == .macos, key.hasPrefix(homeKey + "/") {
            let relative = key.dropFirst(homeKey.count + 1).lowercased()
            let sensitive = ["desktop", "documents", "downloads", "pictures", "movies", "music", "library",
                             "onedrive", "dropbox", "google drive"]
            if sensitive.contains(where: { relative == $0 || relative.hasPrefix($0 + "/") })
                || relative.hasPrefix("onedrive - ") { return true }
        }
        return false
    }

    private func pathKey(_ url: URL) -> String {
        PlatformPath.comparisonKey(normalize(url), caseInsensitive: !platform.volumeIsCaseSensitive(at: url))
    }

    private func fileURL(_ path: String) -> URL {
        URL(fileURLWithPath: path, isDirectory: true)
    }

    private func normalize(_ url: URL) -> String {
        let path = PlatformPath.normalize(url)
        if platform.platform == .macos,
           ["/var", "/tmp"].contains(where: { path == $0 || path.hasPrefix($0 + "/") }) {
            return "/private" + path
        }
        return path
    }

    private func isPlainDirectory(_ url: URL) -> Bool {
        var cache: [String: Bool] = [:]
        return isPlainDirectory(url, cache: &cache)
    }

    private func isPlainDirectory(_ url: URL, cache: inout [String: Bool]) -> Bool {
        let path = normalize(url)
        if let result = cache[path] { return result }
        if PlatformPath.isRoot(path) { return true }
        guard let parent = PlatformPath.parent(of: path), isPlainDirectory(fileURL(parent), cache: &cache) else {
            cache[path] = false
            return false
        }
        let isDirectory = (try? platform.identity(at: fileURL(path)))?.kind == .directory
        cache[path] = isDirectory
        return isDirectory
    }

    static func hasGitLock(in info: GitWorktreeInfo, platform: any PlatformAdapter) -> Bool {
        for name in ["index.lock", "HEAD.lock", "config.worktree.lock", "locked"] {
            do {
                _ = try platform.identity(at: info.gitDirURL.appendingPathComponent(name))
                return true
            } catch PlatformFileError.notFound {
                continue
            } catch {
                return true
            }
        }
        return false
    }

    private static func guidance(for info: GitWorktreeInfo) -> (text: String, key: String) {
        switch (info.hasUncommittedChanges, info.hasUnmergedCommits) {
        case (true, true):
            ("当前工作树包含未提交改动，也包含无法从任何其他本地分支或本地远程跟踪引用到达的提交。请确认无需保留后再逐条勾选。通过复核后，仅将选中的工作目录及其 Git worktree 登记移入废纸篓。",
             "core.workspace.repoDirtyAndUnmerged")
        case (true, _):
            ("当前工作树包含未提交改动。请确认无需保留后再逐条勾选。通过复核后，仅将选中的工作目录及其 Git worktree 登记移入废纸篓。",
             "core.workspace.repoUncommittedChanges")
        case (_, true):
            ("当前工作树包含无法从任何其他本地分支或本地远程跟踪引用到达的提交。请确认无需保留后再逐条勾选。通过复核后，仅将选中的工作目录及其 Git worktree 登记移入废纸篓。",
             "core.workspace.repoUnmergedCommits")
        case (false, false):
            ("请确认无需保留后再逐条勾选。通过复核后，仅将选中的工作目录及其 Git worktree 登记移入废纸篓。",
             "core.workspace.repoWorktree")
        default:
            ("无法通过 Git 核实工作树的改动或提交可达性。请检查工作树内容，再逐条勾选。通过复核后，仅将选中的工作目录及其 Git worktree 登记移入废纸篓。",
             "core.workspace.repoStatusUnknown")
        }
    }
}
