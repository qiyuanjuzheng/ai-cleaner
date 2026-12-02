#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Discovers client-owned worktrees from Git registrations in repositories already known to this scan.
struct RepoWorktreeScanner: Sendable {
    static let badgeKey = "repoWorktree"
    private static let maxAncestorLevels = 8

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
        existingItems: [CleanableItem],
        exclusions: ExcludedItemMatcher,
        isCancelled: @escaping @Sendable () -> Bool
    ) -> Result {
        let declarations = profiles.flatMap { profile in
            profile.repoWorktreePaths.map { (profile: profile, path: $0) }
        }.sorted { $0.path.count > $1.path.count }
        guard !declarations.isEmpty, !isCancelled() else { return Result() }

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
        var result = Result()
        for common in discoverRepositories(workspaceHints: workspaceHints, commonGitDirHints: commonGitDirHints,
                                           isCancelled: isCancelled) {
            if isCancelled() { break }
            let repo = common.deletingLastPathComponent()
            let caseInsensitive = !platform.volumeIsCaseSensitive(at: repo)
            let repoKey = PlatformPath.comparisonKey(normalize(repo), caseInsensitive: caseInsensitive)
            let priorPaths = caseInsensitive ? foldedPaths : existingPaths
            let priorDirectories = caseInsensitive ? foldedDirectories : existingDirectories
            for rawCheckout in git.enumerateRegisteredWorktrees(inCommonGitDir: common, isCancelled: isCancelled) {
                if isCancelled() { break }
                let checkout = fileURL(normalize(rawCheckout))
                // Check lexical containment first. No filesystem probes are needed for registrations outside the repo.
                let checkoutKey = PlatformPath.comparisonKey(normalize(checkout), caseInsensitive: caseInsensitive)
                let repoPrefix = (repoKey + "/").utf8
                guard checkoutKey.utf8.starts(with: repoPrefix) else { continue }
                let relative = checkoutKey.utf8.dropFirst(repoPrefix.count)
                guard let declaration = declarations.first(where: {
                    relative.starts(with: ((caseInsensitive ? $0.path.lowercased() : $0.path) + "/").utf8)
                }) else { continue }
                let identityKey = Data(checkoutKey.utf8)
                guard !seen.contains(identityKey), !priorPaths.contains(checkoutKey),
                      !exclusions.isExcluded(checkout), isPlainDirectory(checkout) else { continue }
                var alreadyCovered = false
                PlatformPath.forEachAncestor(of: checkoutKey) {
                    if priorDirectories.contains($0) { alreadyCovered = true }
                }
                guard !alreadyCovered else { continue }

                let profile = declaration.profile
                guard safetyGuard.validateTarget(checkout, safetyProfile: .repoWorktree).isAllowed else {
                    result.skippedByClient[profile.id, default: 0] += 1
                    continue
                }
                guard let registration = git.inspectWorktree(at: checkout, checkDirtyStatus: false,
                                                             expectedCommonGitDir: common) else { continue }
                guard !registration.isLocked, !Self.hasGitLock(in: registration, platform: platform) else {
                    result.skippedByClient[profile.id, default: 0] += 1
                    continue
                }
                guard let inspection = sizer.inspect(url: checkout, safetyGuard: safetyGuard, safetyProfile: .repoWorktree,
                                                    isCancelled: isCancelled), !isCancelled() else { continue }
                guard inspection.protectedDescendantReason == nil else {
                    result.skippedByClient[profile.id, default: 0] += 1
                    continue
                }
                guard let snapshot = FileCleanupSnapshot.capture(at: checkout, platform: platform, isCancelled: isCancelled),
                      snapshot.modifiedAt != nil,
                      let registrationSnapshot = FileCleanupSnapshot.capture(at: registration.gitDirURL, platform: platform,
                                                                             isCancelled: isCancelled),
                      let status = git.inspectWorktree(at: checkout, expectedCommonGitDir: common),
                      !status.isLocked, !isCancelled() else { continue }
                guard seen.insert(identityKey).inserted else { continue }
                let note = Self.guidance(for: status)
                let name = checkout.lastPathComponent
                result.itemsByClient[profile.id, default: []].append(CleanableItem(
                    clientID: profile.id, clientName: profile.name, ruleID: "\(profile.id)-repo-worktrees",
                    displayName: "\(repo.lastPathComponent) / \(name)", fileName: name, url: checkout,
                    category: .sessions, recommendation: .reviewSuggested, safetyNote: note.text,
                    sizeBytes: inspection.sizeBytes, fileCount: inspection.fileCount, modifiedAt: inspection.modifiedAt,
                    isDirectory: true, isCustom: false, requiresIndividualSelection: true,
                    sessionProjectName: repo.lastPathComponent, sourceBadge: "仓库内 Worktree", sourceBadgeKey: Self.badgeKey,
                    projectEvidence: .reported(normalize(repo)), cleanupSnapshot: snapshot,
                    safetyNoteMessage: LocalizedMessage(key: note.key), safetyProfile: .repoWorktree,
                    worktreeSubpath: ".", worktreeRegistrationSnapshot: registrationSnapshot
                ))
            }
        }
        return result
    }

    private func discoverRepositories(
        workspaceHints: Set<String>, commonGitDirHints: Set<URL>, isCancelled: () -> Bool
    ) -> [URL] {
        var seen = Set<Data>()
        var checkedDirectories: [String: Bool] = [:]
        var repositories: [URL] = []
        func insert(_ rawCommon: URL) {
            let common = fileURL(normalize(rawCommon))
            let repo = common.deletingLastPathComponent()
            guard common.lastPathComponent == ".git", !isSearchBoundary(normalize(repo)),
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
