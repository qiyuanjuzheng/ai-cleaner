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
        workspacePath.map { PlatformPath.lastPathComponent($0) } ?? "未识别项目"
    }
}

public struct SessionProject: Identifiable, Sendable {
    public let id: SessionProjectID
    public let sessions: [CleanableItem]
    /// 界面展示名。生成式工作目录（Multica `task-*/workdir`）末段全是同名 `workdir`，
    /// 此时优先用组内最新会话标题（通常即本机会话语言），否则回退「工作区名 · 任务段」或路径末段。
    public let displayName: String

    public init(id: SessionProjectID, sessions: [CleanableItem], displayName: String? = nil) {
        self.id = id
        self.sessions = sessions
        self.displayName = displayName ?? id.name
    }

    /// 生成式工作目录路径（`…/<工作区>-<哈希>/<task-…|aicl-…>/workdir`）。
    static func isGeneratedWorkdirPath(_ path: String) -> Bool {
        let parts = path.split(separator: "/")
        guard parts.count >= 3 else { return false }
        let parent = parts[parts.count - 2]
        return parts[parts.count - 1] == "workdir" && (parent.hasPrefix("task-") || parent.hasPrefix("aicl-"))
    }

    /// `…/ai-cleaner-e6d4d93c2628/task-09d5897b8ac1/workdir` → `ai-cleaner · task-09d5897b8ac1`。
    static func structuralWorkdirName(from path: String) -> String? {
        let parts = path.split(separator: "/").map(String.init)
        guard parts.count >= 3, parts[parts.count - 1] == "workdir" else { return nil }
        let task = parts[parts.count - 2]
        guard task.hasPrefix("task-") || task.hasPrefix("aicl-") else { return nil }
        let workspace = readableWorkspaceName(parts[parts.count - 3])
        return workspace.map { "\($0) · \(task)" } ?? task
    }

    /// 剥离工作区目录名尾部追加的 `-[12 位十六进制]` 哈希：`ai-cleaner-e6d4d93c2628` → `ai-cleaner`。
    static func readableWorkspaceName(_ segment: String) -> String? {
        guard let hashRange = segment.range(of: #"-[0-9a-fA-F]{12}$"#, options: .regularExpression) else {
            return segment.isEmpty ? nil : segment
        }
        let base = String(segment[segment.startIndex..<hashRange.lowerBound])
        return base.isEmpty ? nil : base
    }

    /// 展示名：仅对生成式工作目录改动命名——内容标题优先（中文对话即中文名），
    /// 结构名兜底；真实项目目录保持原路径末段不变。
    static func displayName(for id: SessionProjectID, sessions: [CleanableItem]) -> String {
        guard let path = id.workspacePath, isGeneratedWorkdirPath(path) else { return id.name }
        let newestTitle = sessions.lazy
            .compactMap(\.sessionTitle)
            .map { $0.trimmedWhitespaceAndNewlines() }
            .first { !$0.isEmpty }
        if let newestTitle { return truncated(newestTitle) }
        return structuralWorkdirName(from: path) ?? id.name
    }

    static func truncated(_ title: String, limit: Int = 40) -> String {
        guard title.count > limit else { return title }
        let cut = title.index(title.startIndex, offsetBy: limit)
        return String(title[title.startIndex..<cut]) + "…"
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
        projects = groups
            .map { SessionProject(id: $0.key, sessions: $0.value, displayName: SessionProject.displayName(for: $0.key, sessions: $0.value)) }
            .sorted { lhs, rhs in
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

    public func protection(for projects: Set<String>, platform: (any PlatformAdapter)? = nil) -> ProjectLocationMatcher {
        ProjectLocationMatcher(urls: projects.flatMap { ownedLocations[$0] ?? [] }, platform: platform)
    }

    func wouldRemoveWorkspace(_ item: CleanableItem, platform: (any PlatformAdapter)? = nil) -> Bool {
        workspacePaths.contains(atOrBelow: item.url, platform: platform)
    }
}

public struct ProjectLocationMatcher: Sendable {
    private let paths: Set<String>
    private let ancestors: Set<String>
    private let caseInsensitive: Bool

    init(urls: [URL], platform: (any PlatformAdapter)? = nil) {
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
    }

    public func blocks(_ item: CleanableItem, platform: (any PlatformAdapter)? = nil) -> Bool {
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
        var variants: Set<String> = [raw, resolved]
        let volumeCaseInsensitive: Bool
        if let platform {
            volumeCaseInsensitive = !platform.volumeIsCaseSensitive(at: URL(fileURLWithPath: resolved))
        } else {
            volumeCaseInsensitive = caseInsensitive
        }
        if volumeCaseInsensitive {
            variants.insert(raw.lowercased())
            variants.insert(resolved.lowercased())
        }
        return variants
    }
}
