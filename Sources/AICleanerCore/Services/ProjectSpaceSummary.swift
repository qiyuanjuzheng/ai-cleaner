#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

public enum ProjectSpaceKind: String, Sendable, Equatable {
    case gitRepo
    case workspace
    case ephemeral
    case unidentified
}

/// 项目空间列表条目摘要：基于有效展示条目派生的去重空间统计。
public struct ProjectSpaceSummary: Identifiable, Sendable, Equatable {
    public let id: ProjectSpaceID
    public let name: String
    public let displayPath: String?
    public let identifiedBytes: Int64
    public let recommendedBytes: Int64
    public let spaceKind: ProjectSpaceKind
    public let clientIDs: [String]
    public let itemCount: Int
    public let sessionCount: Int
    public let taskWorkspaceCount: Int
    public let worktreeCount: Int

    public init(
        id: ProjectSpaceID,
        name: String,
        displayPath: String?,
        identifiedBytes: Int64,
        recommendedBytes: Int64,
        spaceKind: ProjectSpaceKind = .workspace,
        clientIDs: [String] = [],
        itemCount: Int = 0,
        sessionCount: Int = 0,
        taskWorkspaceCount: Int = 0,
        worktreeCount: Int = 0
    ) {
        self.id = id
        self.name = name
        self.displayPath = displayPath
        self.identifiedBytes = identifiedBytes
        self.recommendedBytes = recommendedBytes
        self.spaceKind = spaceKind
        self.clientIDs = clientIDs
        self.itemCount = itemCount
        self.sessionCount = sessionCount
        self.taskWorkspaceCount = taskWorkspaceCount
        self.worktreeCount = worktreeCount
    }
}

public typealias ProjectSpaceSummaryEntry = ProjectSpaceSummary

extension ProjectSpaceIndex {
    /// 从有效展示条目列表派生按项目聚合的占用统计，并按已识别占用降序、名称与路径稳定排序（未识别分组置末）。
    /// - Note:
    ///   - 「已识别占用」对同项目内重复路径与被已计入父目录覆盖的后代只计一次。
    ///   - 「建议清理」在 `recommendation == .recommended && isBulkSelectable && hardProtectionReason == nil` 子集内独立去重。
    public func summaries(
        items: [CleanableItem],
        platform: (any PlatformAdapter)? = nil
    ) -> [ProjectSpaceSummary] {
        var grouped: [ProjectSpaceID: [CleanableItem]] = [:]
        for item in items {
            guard let project = projectByItemID[item.id] else { continue }
            grouped[project, default: []].append(item)
        }

        let results: [ProjectSpaceSummary] = grouped.map { project, projectItems in
            let identifiedBytes = Self.deduplicatedBytes(in: projectItems, platform: platform)
            let recommendedCandidates = projectItems.filter {
                $0.recommendation == .recommended && $0.isBulkSelectable && $0.hardProtectionReason == nil
            }
            let recommendedBytes = Self.deduplicatedBytes(in: recommendedCandidates, platform: platform)
            let detailItems = self.items(for: project, in: projectItems, platform: platform)

            var bytesByClient: [String: Int64] = [:]
            var sessionCount = 0
            var taskWorkspaceCount = 0
            var worktreeCount = 0
            for item in detailItems {
                bytesByClient[item.clientID, default: 0] += item.sizeBytes
                switch kindByItemID[item.id] ?? .session {
                case .session: sessionCount += 1
                case .taskWorkspace: taskWorkspaceCount += 1
                case .worktree: worktreeCount += 1
                }
            }
            let orderedClientIDs = bytesByClient.sorted { lhs, rhs in
                if lhs.value != rhs.value { return lhs.value > rhs.value }
                return lhs.key < rhs.key
            }.map(\.key)

            let meta = metadataByProject[project]
            let displayPath = meta?.displayPath ?? project.displayPath
            let name = meta?.name ?? project.displayName
            let spaceKind = Self.classifySpaceKind(project: project, displayPath: displayPath)
            return ProjectSpaceSummary(
                id: project,
                name: name,
                displayPath: displayPath,
                identifiedBytes: identifiedBytes,
                recommendedBytes: recommendedBytes,
                spaceKind: spaceKind,
                clientIDs: orderedClientIDs,
                itemCount: detailItems.count,
                sessionCount: sessionCount,
                taskWorkspaceCount: taskWorkspaceCount,
                worktreeCount: worktreeCount
            )
        }

        return results.sorted { lhs, rhs in
            if lhs.id == .unidentified && rhs.id != .unidentified { return false }
            if lhs.id != .unidentified && rhs.id == .unidentified { return true }
            if lhs.identifiedBytes != rhs.identifiedBytes {
                return lhs.identifiedBytes > rhs.identifiedBytes
            }
            if lhs.name.lowercased() != rhs.name.lowercased() || lhs.name != rhs.name {
                return CoreTextCompare.naturalAscending(lhs.name, rhs.name)
            }
            let lhsPath = lhs.displayPath ?? ""
            let rhsPath = rhs.displayPath ?? ""
            if lhsPath != rhsPath {
                return CoreTextCompare.caseInsensitiveAscending(lhsPath, rhsPath)
            }
            return lhs.id.wireValue < rhs.id.wireValue
        }
    }

    /// 返回项目详情的去重有效条目列表：
    /// - 仅对完全相同规范化路径的重复条目选择稳定代表（优先保留带 `worktreeSubpath` 的 Worktree 条目，与「全部 Worktree」保持同一 ID）；
    /// - 按 `session` → `taskWorkspace` → `worktree` 分组，组内按体积降序、修改时间降序、ID 升序稳定排列。
    public func items(
        for project: ProjectSpaceID,
        in items: [CleanableItem],
        platform: (any PlatformAdapter)? = nil
    ) -> [CleanableItem] {
        var bestByPath: [String: CleanableItem] = [:]
        for item in items {
            guard projectByItemID[item.id] == project else { continue }
            let key = Self.pathDeduplicationKey(for: item.url, platform: platform)
            if let existing = bestByPath[key] {
                if Self.shouldPreferRepresentative(item, over: existing) {
                    bestByPath[key] = item
                }
            } else {
                bestByPath[key] = item
            }
        }

        return bestByPath.values.sorted { lhs, rhs in
            let lhsRank = kindByItemID[lhs.id]?.sortRank ?? 0
            let rhsRank = kindByItemID[rhs.id]?.sortRank ?? 0
            if lhsRank != rhsRank { return lhsRank < rhsRank }
            if lhs.sizeBytes != rhs.sizeBytes { return lhs.sizeBytes > rhs.sizeBytes }
            if lhs.modifiedAt != rhs.modifiedAt { return lhs.modifiedAt > rhs.modifiedAt }
            return lhs.id < rhs.id
        }
    }

    private static func shouldPreferRepresentative(_ candidate: CleanableItem, over existing: CleanableItem) -> Bool {
        let candidateIsWT = candidate.worktreeSubpath != nil
        let existingIsWT = existing.worktreeSubpath != nil
        if candidateIsWT != existingIsWT { return candidateIsWT }
        let candidateUnlocked = candidate.hardProtectionReason == nil
        let existingUnlocked = existing.hardProtectionReason == nil
        if candidateUnlocked != existingUnlocked { return candidateUnlocked }
        if candidate.sizeBytes != existing.sizeBytes { return candidate.sizeBytes > existing.sizeBytes }
        return candidate.id < existing.id
    }

    private static func deduplicatedBytes(
        in items: [CleanableItem],
        platform: (any PlatformAdapter)?
    ) -> Int64 {
        guard !items.isEmpty else { return 0 }
        let keyed = items.map { item in
            (item: item, key: pathDeduplicationKey(for: item.url, platform: platform))
        }.sorted { lhs, rhs in
            if lhs.key.count != rhs.key.count { return lhs.key.count < rhs.key.count }
            if lhs.item.isDirectory != rhs.item.isDirectory { return lhs.item.isDirectory }
            if lhs.item.sizeBytes != rhs.item.sizeBytes { return lhs.item.sizeBytes > rhs.item.sizeBytes }
            return lhs.item.id < rhs.item.id
        }

        var coveredDirs: Set<String> = []
        var countedPaths: Set<String> = []
        var total: Int64 = 0

        for entry in keyed {
            let key = entry.key
            var isCoveredByParentDir = false
            PlatformPath.forEachAncestor(of: key) { ancestor in
                if coveredDirs.contains(ancestor) { isCoveredByParentDir = true }
            }
            if isCoveredByParentDir { continue }

            if entry.item.isDirectory {
                coveredDirs.insert(key)
            }
            if countedPaths.insert(key).inserted {
                total += entry.item.sizeBytes
            }
        }
        return total
    }

    private static func pathDeduplicationKey(for url: URL, platform: (any PlatformAdapter)?) -> String {
        let normalized = PlatformPath.normalize(SafetyGuard.normalizeTempPath(url, platform: platform))
        let caseInsensitive: Bool
        if let platform {
            caseInsensitive = !platform.volumeIsCaseSensitive(at: url)
        } else {
            #if os(Linux)
            caseInsensitive = false
            #else
            caseInsensitive = true
            #endif
        }
        return PlatformPath.comparisonKey(normalized, caseInsensitive: caseInsensitive)
    }

    private static func classifySpaceKind(project: ProjectSpaceID, displayPath: String?) -> ProjectSpaceKind {
        switch project {
        case .unidentified:
            return .unidentified
        case .git(let commonGitDir):
            if RepoWorktreeScanner.isMulticaBareRepoPath(commonGitDir) {
                return .ephemeral
            }
            return .gitRepo
        case .workspace(let path):
            if isEphemeralWorkspacePath(displayPath ?? path) {
                return .ephemeral
            }
            return .workspace
        }
    }

    private static func isEphemeralWorkspacePath(_ rawPath: String) -> Bool {
        let lower = PlatformPath.normalize(rawPath).lowercased()
        if lower.hasPrefix("/tmp/") || lower.hasPrefix("/private/tmp/")
            || lower.hasPrefix("/var/tmp/") || lower.hasPrefix("/var/folders/") {
            return true
        }
        let segments = lower.split(separator: "/")
        if segments.contains(where: { $0.hasPrefix("multica_workspaces") }) {
            return true
        }
        // Windows 常见系统/用户临时目录（C:/Users/<user>/AppData/Local/Temp、C:/Windows/Temp）
        if lower.contains("/appdata/local/temp/") || lower.hasSuffix("/appdata/local/temp")
            || lower.contains("/windows/temp/") || lower.hasSuffix("/windows/temp") {
            return true
        }
        // Codex 等客户端按日期自动生成的临时对话目录（macOS/Windows/Linux 通用，如 Documents/Codex/2026-07-15/<slug>）
        for idx in 0..<segments.count {
            if segments[idx] == "codex", idx + 1 < segments.count, isDateBucketSegment(segments[idx + 1]) {
                return true
            }
        }
        return false
    }

    private static func isDateBucketSegment(_ segment: Substring) -> Bool {
        let chars = Array(segment)
        guard chars.count == 10, chars[4] == "-", chars[7] == "-" else { return false }
        let digitIndices = [0, 1, 2, 3, 5, 6, 8, 9]
        return digitIndices.allSatisfy { chars[$0].isNumber }
    }
}
