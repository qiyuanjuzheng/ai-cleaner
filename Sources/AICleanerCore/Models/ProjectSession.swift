#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

public enum SessionProjectEvidence: Hashable, Sendable {
    case reported(String)
    case exactIndex(String)
    case conflict

    var path: String? {
        switch self {
        case .reported(let path), .exactIndex(let path): path
        case .conflict: nil
        }
    }

    static func merging(_ first: Self?, _ second: Self?) -> Self? {
        guard let first else { return second }
        guard let second else { return first }
        return first.path != nil && first.path == second.path ? first : .conflict
    }

    static func workspacePath(_ raw: String?, platform: (any PlatformAdapter)? = nil) -> String? {
        PlatformPath.normalizeWorkspacePath(raw, platform: platform)
    }
}

public enum SessionProjectID: Hashable, Sendable {
    case workspace(String)
    case unidentified

    public var workspacePath: String? {
        if case .workspace(let path) = self { return path }
        return nil
    }

    public var name: String {
        guard let workspacePath else { return "未识别项目" }
        let last = PlatformPath.lastPathComponent(workspacePath)
        if last.lowercased() == "workdir",
           let taskDir = PlatformPath.parent(of: workspacePath) {
            let rawTaskName = PlatformPath.lastPathComponent(taskDir)
            guard !rawTaskName.isEmpty, rawTaskName != "/" else { return last }
            let taskLabel = Self.formatTaskLabel(rawTaskName)
            if let projectDir = PlatformPath.parent(of: taskDir) {
                let rawProject = PlatformPath.lastPathComponent(projectDir)
                if let cleanedProject = Self.cleanWorkspaceProjectSlug(rawProject),
                   cleanedProject.lowercased() != taskLabel.lowercased() {
                    return "\(cleanedProject) · \(taskLabel)"
                }
            }
            return taskLabel
        }
        // 日期分桶会话工作目录（如 `~/Documents/Codex/2026-12-01/new-chat` → `2026-12-01 · new-chat`）
        if let parentDir = PlatformPath.parent(of: workspacePath),
           !PlatformPath.isRoot(parentDir) {
            let parentName = PlatformPath.lastPathComponent(parentDir)
            if Self.isDateBucketDirectoryName(parentName) {
                return "\(parentName) · \(last)"
            }
        }
        return last
    }

    /// 判断目录名是否为 `YYYY-MM-DD` 日期分桶（如 `2026-12-01`）。
    static func isDateBucketDirectoryName(_ name: String) -> Bool {
        let bytes = Array(name.utf8)
        guard bytes.count == 10, bytes[4] == UInt8(ascii: "-"), bytes[7] == UInt8(ascii: "-") else {
            return false
        }
        let digitIndices = [0, 1, 2, 3, 5, 6, 8, 9]
        return digitIndices.allSatisfy { bytes[$0] >= UInt8(ascii: "0") && bytes[$0] <= UInt8(ascii: "9") }
    }

    static func formatTaskLabel(_ rawTask: String) -> String {
        let trimmed = rawTask.trimmedWhitespaceAndNewlines()
        guard !trimmed.isEmpty else { return rawTask }
        // 识别 Multica Issue 任务目录（如 `aicl-23-e58b0856110a` → `AICL-23`）
        let base: String
        if let dashIdx = trimmed.lastIndex(of: "-") {
            let suffix = trimmed[trimmed.index(after: dashIdx)...]
            if suffix.count >= 8 && suffix.count <= 16 && suffix.allSatisfy(\.isHexDigit) {
                base = String(trimmed[..<dashIdx])
            } else {
                base = trimmed
            }
        } else {
            base = trimmed
        }
        let parts = base.split(separator: "-", omittingEmptySubsequences: false)
        if parts.count == 2,
           !parts[0].isEmpty, parts[0].count <= 12, parts[0].allSatisfy(\.isLetter),
           !parts[1].isEmpty, parts[1].allSatisfy(\.isNumber) {
            return "\(parts[0].uppercased())-\(parts[1])"
        }
        return trimmed
    }

    static func cleanWorkspaceProjectSlug(_ name: String) -> String? {
        let trimmed = name.trimmedWhitespaceAndNewlines()
        guard !trimmed.isEmpty, trimmed != "/", !trimmed.hasPrefix(".") else { return nil }
        if let dashIdx = trimmed.lastIndex(of: "-") {
            let suffix = trimmed[trimmed.index(after: dashIdx)...]
            if suffix.count >= 8 && suffix.count <= 16 && suffix.allSatisfy(\.isHexDigit) {
                let prefix = String(trimmed[..<dashIdx])
                if !prefix.isEmpty {
                    return prefix
                }
            }
        }
        return trimmed
    }
}

public struct SessionProject: Identifiable, Sendable {
    public let id: SessionProjectID
    public let sessions: [CleanableItem]

    public init(id: SessionProjectID, sessions: [CleanableItem]) {
        self.id = id
        self.sessions = sessions
    }
}

/// Resolves only exact client/session IDs. Display names never establish ownership.
public struct ProjectSessionCatalog: Sendable {
    private struct SessionKey: Hashable {
        let clientID: String
        let sessionID: String

        init?(_ item: CleanableItem) {
            guard let id = item.exactSessionID else { return nil }
            clientID = item.clientID
            sessionID = id
        }
    }

    private let ownedLocations: [String: [URL]]
    private let projectIDsByItemID: [String: SessionProjectID]
    private let artifactKeysBySessionID: [String: SessionKey]
    private let artifactsByKey: [SessionKey: [CleanableItem]]
    private let workspacePaths: ProjectLocationMatcher
    public let projects: [SessionProject]

    public init(items: [CleanableItem] = []) {
        let sessions = items.filter { $0.category == .sessions && !$0.isSessionArtifact }
            .sorted { lhs, rhs in
                let lhsDate = lhs.cleanupSnapshot?.modifiedAt ?? .distantPast
                let rhsDate = rhs.cleanupSnapshot?.modifiedAt ?? .distantPast
                if lhsDate != rhsDate { return lhsDate > rhsDate }
                return lhs.id < rhs.id
            }
        var evidenceByKey: [SessionKey: SessionProjectEvidence] = [:]
        for item in items {
            guard let key = SessionKey(item), let evidence = item.projectEvidence else { continue }
            evidenceByKey[key] = SessionProjectEvidence.merging(evidenceByKey[key], evidence)
        }

        var groups: [SessionProjectID: [CleanableItem]] = [:]
        var projectIDs: [String: SessionProjectID] = [:]
        var keysBySessionID: [String: SessionKey] = [:]
        var locations: [String: [URL]] = [:]
        for session in sessions {
            let key = SessionKey(session)
            let evidence = key.flatMap { evidenceByKey[$0] }
            let path = evidence == .conflict ? nil : session.projectEvidence?.path
            let project = path.map(SessionProjectID.workspace) ?? .unidentified
            groups[project, default: []].append(session)
            if let path {
                locations[path, default: []].append(session.url)
                projectIDs[session.id] = project
            }
            if let key, evidence != .conflict, evidence?.path == path {
                keysBySessionID[session.id] = key
            }
        }

        var artifacts: [SessionKey: [CleanableItem]] = [:]
        for item in items where item.isSessionArtifact {
            guard let key = SessionKey(item), evidenceByKey[key] != .conflict else { continue }
            if let path = evidenceByKey[key]?.path {
                locations[path, default: []].append(item.url)
                projectIDs[item.id] = .workspace(path)
            }
            artifacts[key, default: []].append(item)
        }
        artifactKeysBySessionID = keysBySessionID
        artifactsByKey = artifacts
        ownedLocations = locations
        projectIDsByItemID = projectIDs
        workspacePaths = ProjectLocationMatcher(urls: locations.keys.map { URL(fileURLWithPath: $0) })
        projects = groups.map { SessionProject(id: $0.key, sessions: $0.value) }.sorted { lhs, rhs in
            if lhs.id == .unidentified { return false }
            if rhs.id == .unidentified { return true }
            if lhs.id.name.lowercased() != rhs.id.name.lowercased() || lhs.id.name != rhs.id.name {
                return CoreTextCompare.naturalAscending(lhs.id.name, rhs.id.name)
            }
            return (lhs.id.workspacePath ?? "") < (rhs.id.workspacePath ?? "")
        }
    }

    public func artifacts(for session: CleanableItem) -> [CleanableItem] {
        guard let key = artifactKeysBySessionID[session.id] else { return [] }
        return artifactsByKey[key] ?? []
    }

    public func projectID(for item: CleanableItem) -> SessionProjectID {
        projectIDsByItemID[item.id] ?? .unidentified
    }

    public func protection(
        for projects: Set<String>,
        projectSpaceIndex: ProjectSpaceIndex = .empty,
        protectedProjectSpaces: [String: Set<String>] = [:],
        platform: (any PlatformAdapter)? = nil
    ) -> ProjectLocationMatcher {
        var urls = projects.flatMap { ownedLocations[$0] ?? [] }
        var protectedWorkspaceStrings = projects
        var protectedItemIDs: Set<String> = []

        for (wireID, storedCheckouts) in protectedProjectSpaces {
            protectedWorkspaceStrings.formUnion(storedCheckouts)
            if let project = projectSpaceIndex.project(forWireValue: wireID), project != .unidentified {
                protectedItemIDs.formUnion(projectSpaceIndex.itemIDs(for: project))
                urls.append(contentsOf: projectSpaceIndex.itemURLs(for: project))
                if let meta = projectSpaceIndex.metadata(for: project) {
                    protectedWorkspaceStrings.formUnion(meta.checkoutPaths)
                    if let displayPath = meta.displayPath {
                        protectedWorkspaceStrings.insert(displayPath)
                    }
                }
            }
        }

        return ProjectLocationMatcher(
            urls: urls,
            platform: platform,
            protectedWorkspaces: protectedWorkspaceStrings.compactMap { path in
                guard PlatformPath.isAbsolute(path), !path.contains("\0") else { return nil }
                return URL(fileURLWithPath: path, isDirectory: true)
            },
            protectedItemIDs: protectedItemIDs
        )
    }

    func wouldRemoveWorkspace(_ item: CleanableItem, platform: (any PlatformAdapter)? = nil) -> Bool {
        workspacePaths.contains(atOrBelow: item.url, platform: platform)
    }
}

public struct ProjectLocationMatcher: Sendable {
    private let paths: Set<String>
    private let ancestors: Set<String>
    private let caseInsensitive: Bool
    private let protectedWorkspacePaths: Set<String>
    private let protectedItemIDs: Set<String>

    init(
        urls: [URL],
        platform: (any PlatformAdapter)? = nil,
        protectedWorkspaces: [URL] = [],
        protectedItemIDs: Set<String> = []
    ) {
        let caseInsensitive = platform?.pathsAreCaseInsensitive ?? Self.defaultCaseInsensitive
        self.caseInsensitive = caseInsensitive
        var paths: Set<String> = []
        var ancestors: Set<String> = []
        for url in urls {
            for path in Self.pathVariants(url, platform: platform, caseInsensitive: caseInsensitive) where paths.insert(path).inserted {
                PlatformPath.forEachAncestor(of: path) { ancestors.insert($0) }
            }
        }
        self.paths = paths
        self.ancestors = ancestors
        self.protectedWorkspacePaths = Set(protectedWorkspaces.flatMap {
            Self.pathVariants($0, platform: platform, caseInsensitive: caseInsensitive)
        })
        self.protectedItemIDs = protectedItemIDs
    }

    public func blocks(_ item: CleanableItem, platform: (any PlatformAdapter)? = nil) -> Bool {
        if protectedItemIDs.contains(item.id) { return true }
        if item.safetyProfile == .repoWorktree, !protectedWorkspacePaths.isEmpty,
           let path = item.projectEvidence?.path {
            // The repo may have been protected through a different spelling or before its sessions were deleted.
            let repo = URL(fileURLWithPath: path, isDirectory: true)
            let variants = Self.pathVariants(repo, platform: platform, caseInsensitive: caseInsensitive)
            if !protectedWorkspacePaths.isDisjoint(with: variants) { return true }
        }
        guard !paths.isEmpty else { return false }
        for path in Self.pathVariants(item.url, platform: platform, caseInsensitive: caseInsensitive) {
            if paths.contains(path) || ancestors.contains(path) { return true }
            var insideProtectedItem = false
            PlatformPath.forEachAncestor(of: path) { insideProtectedItem = insideProtectedItem || paths.contains($0) }
            if insideProtectedItem { return true }
        }
        return false
    }

    func contains(atOrBelow url: URL, platform: (any PlatformAdapter)? = nil) -> Bool {
        guard !paths.isEmpty else { return false }
        return Self.pathVariants(url, platform: platform, caseInsensitive: caseInsensitive).contains {
            paths.contains($0) || ancestors.contains($0)
        }
    }

    private static var defaultCaseInsensitive: Bool {
        #if os(Linux)
        return false
        #else
        return true
        #endif
    }

    private static func pathVariants(
        _ url: URL,
        platform: (any PlatformAdapter)?,
        caseInsensitive: Bool
    ) -> Set<String> {
        let tempNormalized = SafetyGuard.normalizeTempPath(url, platform: platform)
        let raw = PlatformPath.normalize(tempNormalized)
        let resolved = PlatformPath.normalize(PlatformPath.resolveSymlinks(tempNormalized, platform: platform))
        var variants: Set<String> = [PlatformPath.normalize(url), raw, resolved]
        let volumeCaseInsensitive: Bool
        if let platform {
            volumeCaseInsensitive = !platform.volumeIsCaseSensitive(at: URL(fileURLWithPath: resolved))
        } else {
            volumeCaseInsensitive = caseInsensitive
        }
        if volumeCaseInsensitive {
            variants.formUnion(variants.map { $0.lowercased() })
        }
        return variants
    }
}
