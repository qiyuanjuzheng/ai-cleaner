#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 项目空间归属标识：按已验证的本地 Git 仓库共享管理目录或规范化工作区路径聚合，否则归入未识别分组。
public enum ProjectSpaceID: Hashable, Sendable {
    case git(String)
    case workspace(String)
    case unidentified

    public var wireValue: String {
        switch self {
        case .git(let path): "git:\(path)"
        case .workspace(let path): "workspace:\(path)"
        case .unidentified: "unidentified"
        }
    }

    public var displayPath: String? {
        switch self {
        case .git(let commonGitDir):
            let normalized = PlatformPath.normalize(commonGitDir)
            if PlatformPath.lastPathComponent(normalized).lowercased() == ".git",
               let parent = PlatformPath.parent(of: normalized) {
                return parent
            }
            return normalized
        case .workspace(let path):
            return PlatformPath.normalize(path)
        case .unidentified:
            return nil
        }
    }

    public var displayName: String {
        guard let path = displayPath else { return "未识别项目" }
        return SessionProjectID.workspace(path).name
    }
}

public enum ProjectSpaceItemKind: String, Sendable {
    case session
    case taskWorkspace
    case worktree

    var sortRank: Int {
        switch self {
        case .session: 0
        case .taskWorkspace: 1
        case .worktree: 2
        }
    }
}

public struct ProjectSpaceMetadata: Sendable, Equatable {
    public let displayPath: String?
    public let name: String
    public let checkoutPaths: [String]
    let isEphemeral: Bool

    public init(displayPath: String?, name: String? = nil, checkoutPaths: [String]) {
        self.init(displayPath: displayPath, name: name, checkoutPaths: checkoutPaths, isEphemeral: false)
    }

    init(displayPath: String?, name: String? = nil, checkoutPaths: [String], isEphemeral: Bool) {
        self.displayPath = displayPath
        self.name = name ?? (displayPath.map { SessionProjectID.workspace($0).name } ?? "未识别项目")
        self.checkoutPaths = checkoutPaths
        self.isEphemeral = isEphemeral
    }
}

public enum ProjectSpaceProtectionState: String, Sendable, Equatable {
    case none
    case partial
    case full
}

/// 基于一次扫描的原始证据构建项目归属索引。只使用扫描内已知工作区和已登记的 Git 信息，不做越界或跨符号链接探测。
public struct ProjectSpaceIndex: Sendable {
    public static let empty = ProjectSpaceIndex(
        projectByItemID: [:],
        kindByItemID: [:],
        metadataByProject: [:],
        urlsByProject: [:]
    )

    let projectByItemID: [String: ProjectSpaceID]
    let kindByItemID: [String: ProjectSpaceItemKind]
    let metadataByProject: [ProjectSpaceID: ProjectSpaceMetadata]
    private let urlsByProject: [ProjectSpaceID: [URL]]
    private let projectsByWireValue: [String: ProjectSpaceID]
    private let itemIDsByProject: [ProjectSpaceID: Set<String>]

    public init(
        projectByItemID: [String: ProjectSpaceID],
        kindByItemID: [String: ProjectSpaceItemKind],
        metadataByProject: [ProjectSpaceID: ProjectSpaceMetadata],
        urlsByProject: [ProjectSpaceID: [URL]] = [:]
    ) {
        self.projectByItemID = projectByItemID
        self.kindByItemID = kindByItemID
        self.metadataByProject = metadataByProject
        self.urlsByProject = urlsByProject
        var wireMap: [String: ProjectSpaceID] = [:]
        var itemMap: [ProjectSpaceID: Set<String>] = [:]
        for (itemID, project) in projectByItemID {
            wireMap[project.wireValue] = project
            itemMap[project, default: []].insert(itemID)
        }
        for project in metadataByProject.keys {
            wireMap[project.wireValue] = project
        }
        self.projectsByWireValue = wireMap
        self.itemIDsByProject = itemMap
    }

    public func project(forItemID id: String) -> ProjectSpaceID? {
        projectByItemID[id]
    }

    public func project(forWireValue wireValue: String) -> ProjectSpaceID? {
        projectsByWireValue[wireValue]
    }

    public func kind(forItemID id: String) -> ProjectSpaceItemKind? {
        kindByItemID[id]
    }

    public func metadata(for project: ProjectSpaceID) -> ProjectSpaceMetadata? {
        metadataByProject[project]
    }

    public func itemIDs(for project: ProjectSpaceID) -> Set<String> {
        itemIDsByProject[project] ?? []
    }

    public func itemURLs(for project: ProjectSpaceID) -> [URL] {
        urlsByProject[project] ?? []
    }

    public var allProjects: [ProjectSpaceID] {
        Array(projectsByWireValue.values)
    }

    /// 计算项目空间的展示保护状态：
    /// - 项目级保护已开启时返回 `.full`；
    /// - 否则依据当前项目成员与旧工作区保护的交集返回 `.none` / `.partial` / `.full`。
    public func protectionState(
        for project: ProjectSpaceID,
        items: [CleanableItem],
        legacyProtection: ProjectLocationMatcher,
        protectedProjectSpaces: [String: Set<String>],
        platform: (any PlatformAdapter)? = nil
    ) -> ProjectSpaceProtectionState {
        guard project != .unidentified else { return .none }
        if protectedProjectSpaces[project.wireValue] != nil {
            return .full
        }
        guard !items.isEmpty else { return .none }
        var protectedCount = 0
        for item in items where legacyProtection.blocks(item, platform: platform) {
            protectedCount += 1
        }
        if protectedCount == 0 { return .none }
        if protectedCount == items.count { return .full }
        return .partial
    }
}

extension RepoWorktreeScanner {
    /// 对一组已扫描条目构建项目归属索引，仅使用已知证据与显式代码扫描目录边界，不跨符号链接或扫描边界探测。
    func projectSpaceIndex(
        items: [CleanableItem],
        repoRoots: [RepoRoot] = [],
        profiles: [AIClientProfile] = [],
        isCancelled: () -> Bool = { false }
    ) -> ProjectSpaceIndex {
        struct SessionKey: Hashable {
            let clientID: String
            let sessionID: String
        }

        func isAttributable(_ item: CleanableItem) -> Bool {
            item.category == .sessions || item.isSessionArtifact || item.worktreeSubpath != nil
        }

        func classifyKind(_ item: CleanableItem) -> ProjectSpaceItemKind {
            if item.worktreeSubpath != nil { return .worktree }
            if item.isSessionArtifact || item.safetyProfile == .ephemeralWorkspace { return .taskWorkspace }
            return .session
        }

        let explicitRootKeys: [String] = repoRoots.compactMap { root in
            let url = fileURL(normalize(root.url))
            guard safetyGuard.validateRepoScanRoot(url).isAllowed, isPlainDirectory(url) else { return nil }
            return PlatformPath.comparisonKey(normalize(url), caseInsensitive: platform.pathsAreCaseInsensitive)
        }

        var evidenceByKey: [SessionKey: SessionProjectEvidence] = [:]
        for item in items {
            guard let sessionID = item.exactSessionID, let evidence = item.projectEvidence else { continue }
            let key = SessionKey(clientID: item.clientID, sessionID: sessionID)
            evidenceByKey[key] = SessionProjectEvidence.merging(evidenceByKey[key], evidence)
        }

        var dirCache: [String: Bool] = [:]
        var resolutionCache: [String: (id: ProjectSpaceID, rootPath: String?, isMainRepo: Bool)] = [:]
        func resolve(_ rawPath: String) -> (id: ProjectSpaceID, rootPath: String?, isMainRepo: Bool) {
            if let cached = resolutionCache[rawPath] { return cached }
            let resolved = resolveProjectSpaceID(
                for: rawPath,
                explicitRootKeys: explicitRootKeys,
                dirCache: &dirCache,
                isCancelled: isCancelled
            )
            resolutionCache[rawPath] = resolved
            return resolved
        }

        var projectByItemID: [String: ProjectSpaceID] = [:]
        var kindByItemID: [String: ProjectSpaceItemKind] = [:]
        var checkoutPathsByProject: [ProjectSpaceID: Set<String>] = [:]
        var urlsByProject: [ProjectSpaceID: [URL]] = [:]
        var preferredDisplayPathByProject: [ProjectSpaceID: String] = [:]
        var preferredDisplayNameByProject: [ProjectSpaceID: String] = [:]

        struct ScopedHint: Hashable {
            let hint: ProjectSpaceHint
            let clientID: String?
        }

        struct ContainerKey: Hashable {
            let comparablePath: String
            let source: ScopedHint
        }

        struct PendingItem {
            let item: CleanableItem
            let resolved: (id: ProjectSpaceID, rootPath: String?, isMainRepo: Bool)
            let container: (key: ContainerKey, path: String, name: String)?
            let localHints: [ScopedHint]
        }

        let trustedHints = BuiltInRuleCatalog.projectSpaceHints(for: platform.platform)
        let globalHints = trustedHints.map { ScopedHint(hint: $0, clientID: nil) }
        let localHintsByClient = Dictionary(uniqueKeysWithValues: profiles.map { profile in
            let hints = profile.projectSpaceHints.filter { !trustedHints.contains($0) }
            return (profile.id, hints.map { ScopedHint(hint: $0, clientID: profile.id) })
        })
        var pendingItems: [PendingItem] = []
        pendingItems.reserveCapacity(items.count)
        var gitProjectByContainer: [ContainerKey: ProjectSpaceID] = [:]
        var ephemeralProjects: Set<ProjectSpaceID> = []

        for item in items {
            if isCancelled() { break }
            guard isAttributable(item) else { continue }
            let kind = classifyKind(item)
            kindByItemID[item.id] = kind

            let key = item.exactSessionID.map { SessionKey(clientID: item.clientID, sessionID: $0) }
            let keyEvidence = key.flatMap { evidenceByKey[$0] }

            let path: String?
            if keyEvidence == .conflict {
                path = nil
            } else if let keyPath = keyEvidence?.path {
                path = keyPath
            } else {
                path = item.projectEvidence?.path
            }

            guard let path else {
                projectByItemID[item.id] = .unidentified
                continue
            }

            let resolved = resolve(path)
            let localHints = localHintsByClient[item.clientID] ?? []
            let normalizedPath = PlatformPath.normalize(path)
            let itemPath = normalize(item.url)

            func locateContainer(in candidate: String) -> (key: ContainerKey, path: String, name: String)? {
                for source in globalHints + localHints {
                    if let match = source.hint.workspaceContainer(for: candidate) {
                        let key = ContainerKey(
                            comparablePath: PlatformPath.comparisonKey(
                                match.path, caseInsensitive: platform.pathsAreCaseInsensitive
                            ),
                            source: source
                        )
                        return (key, match.path, match.name)
                    }
                }
                return nil
            }

            let container = locateContainer(in: normalizedPath) ?? locateContainer(in: itemPath)
            if let container,
               case .git(let commonGitDir) = resolved.id,
               container.key.source.hint.matchesBareRepository(commonGitDir) {
                gitProjectByContainer[container.key] = resolved.id
                preferredDisplayPathByProject[resolved.id] = container.path
                preferredDisplayNameByProject[resolved.id] = container.name
                ephemeralProjects.insert(resolved.id)
            }
            pendingItems.append(PendingItem(item: item, resolved: resolved, container: container, localHints: localHints))
        }

        for entry in pendingItems {
            let item = entry.item
            var projectID = entry.resolved.id
            var rootPath = entry.resolved.rootPath
            let isMainRepo = entry.resolved.isMainRepo

            if let container = entry.container,
               case .workspace = projectID {
                if let gitProject = gitProjectByContainer[container.key] {
                    projectID = gitProject
                    rootPath = rootPath ?? container.path
                } else {
                    projectID = .workspace(container.path)
                    rootPath = container.path
                    preferredDisplayPathByProject[projectID] = container.path
                    preferredDisplayNameByProject[projectID] = container.name
                }
            }

            if case .workspace(let path) = projectID,
               entry.localHints.contains(where: { $0.hint.matchesWorkspace(path) }) {
                ephemeralProjects.insert(projectID)
            }
            projectByItemID[item.id] = projectID
            if projectID != .unidentified {
                urlsByProject[projectID, default: []].append(item.url)
                if let root = rootPath {
                    checkoutPathsByProject[projectID, default: []].insert(root)
                    if isMainRepo && preferredDisplayPathByProject[projectID] == nil {
                        preferredDisplayPathByProject[projectID] = root
                    }
                }
                if let container = entry.container {
                    checkoutPathsByProject[projectID, default: []].insert(container.path)
                }
            }
        }

        var metadataByProject: [ProjectSpaceID: ProjectSpaceMetadata] = [:]
        for (project, paths) in checkoutPathsByProject {
            let sortedPaths = paths.sorted()
            let displayPath: String?
            switch project {
            case .git(let commonGitDir):
                let normalizedCommon = PlatformPath.normalize(commonGitDir)
                if PlatformPath.lastPathComponent(normalizedCommon).lowercased() == ".git",
                   let parent = PlatformPath.parent(of: normalizedCommon) {
                    displayPath = parent
                } else {
                    displayPath = preferredDisplayPathByProject[project] ?? sortedPaths.first ?? project.displayPath
                }
            case .workspace(let workspacePath):
                displayPath = preferredDisplayPathByProject[project] ?? workspacePath
            case .unidentified:
                displayPath = nil
            }
            metadataByProject[project] = ProjectSpaceMetadata(
                displayPath: displayPath,
                name: preferredDisplayNameByProject[project],
                checkoutPaths: sortedPaths,
                isEphemeral: ephemeralProjects.contains(project)
            )
        }
        if projectByItemID.values.contains(.unidentified) {
            metadataByProject[.unidentified] = ProjectSpaceMetadata(
                displayPath: nil,
                name: "未识别项目",
                checkoutPaths: []
            )
        }

        return ProjectSpaceIndex(
            projectByItemID: projectByItemID,
            kindByItemID: kindByItemID,
            metadataByProject: metadataByProject,
            urlsByProject: urlsByProject
        )
    }

    private func isInsideExplicitRepoRoot(_ path: String, explicitRootKeys: [String]) -> Bool {
        guard !explicitRootKeys.isEmpty else { return false }
        let key = PlatformPath.comparisonKey(path, caseInsensitive: platform.pathsAreCaseInsensitive)
        return explicitRootKeys.contains { rootKey in
            key == rootKey || key.hasPrefix(rootKey + "/")
        }
    }

    /// 沿祖先链做有界向上探测（最多 8 层），在最近的已验证 Git 根停下；越界、不可访问、含符号链接或伪造 `.git` 均保守回退为普通工作区路径。
    private func resolveProjectSpaceID(
        for rawPath: String,
        explicitRootKeys: [String],
        dirCache: inout [String: Bool],
        isCancelled: () -> Bool
    ) -> (id: ProjectSpaceID, rootPath: String?, isMainRepo: Bool) {
        guard PlatformPath.isAbsolute(rawPath), !rawPath.contains("\0") else {
            return (.unidentified, nil, false)
        }
        let normalizedInput = PlatformPath.normalize(rawPath)
        let normalizedRaw = normalize(PlatformPath.fileURL(fromNormalized: normalizedInput, isDirectory: true))
        var current = normalizedRaw
        for _ in 0..<8 {
            if isCancelled() { break }
            let bypassBoundary = isInsideExplicitRepoRoot(current, explicitRootKeys: explicitRootKeys)
            if !bypassBoundary && isSearchBoundary(current) { break }
            let url = fileURL(current)
            guard isPlainDirectory(url, cache: &dirCache),
                  safetyGuard.validateBuiltInContainer(url).isAllowed else {
                break
            }
            let dotGit = url.appendingPathComponent(".git", isDirectory: false)
            if let identity = try? platform.identity(at: dotGit) {
                if identity.kind == .directory,
                   let mainCommon = git.inspectMainRepository(at: url) {
                    return (.git(normalize(mainCommon)), current, true)
                } else if identity.kind == .regular {
                    if let info = git.inspectWorktree(at: url, checkDirtyStatus: false) {
                        return (.git(normalize(info.commonGitDirURL)), current, false)
                    }
                    if let submoduleGitDir = git.inspectSubmodule(at: url) {
                        return (.git(normalize(submoduleGitDir)), current, true)
                    }
                }
                // 遇到未通过校验的 `.git`（例如伪造指针或空目录）立即停下，不越过其向父目录误归属。
                break
            }
            guard let parent = PlatformPath.parent(of: current), parent != current else { break }
            current = parent
        }
        return (.workspace(normalizedRaw), normalizedRaw, false)
    }
}
