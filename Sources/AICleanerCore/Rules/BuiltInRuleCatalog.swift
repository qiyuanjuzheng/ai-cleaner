#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Decodes only build-time validated data compiled into the Core module.
enum BuiltInRuleCatalog {
    // Resolution and safety validation still use the current adapter and guard.
    private static let macOSProfiles = decodeProfiles(for: .macos)
    private static let windowsProfiles = decodeProfiles(for: .windows)
    private static let linuxProfiles = decodeProfiles(for: .linux)

    private static func decodeProfiles(for platform: Platform) -> Result<[Profile], Error> {
        Result { try JSONDecoder().decode([Profile].self, from: Data(platform.payload.utf8)) }
    }

    enum Platform: Hashable {
        case macos, windows, linux

        init(_ kind: PlatformKind) {
            switch kind {
            case .macos: self = .macos
            case .windows: self = .windows
            case .linux: self = .linux
            }
        }

        var payload: String {
            switch self {
            case .macos: EmbeddedBuiltInRules.macos
            case .windows: EmbeddedBuiltInRules.windows
            case .linux: EmbeddedBuiltInRules.linux
            }
        }
    }

    private static let capabilitiesByPlatform = Dictionary(uniqueKeysWithValues: [Platform.macos, .windows, .linux].map { platform in
        let entries: [ProfileCapabilities]
        do {
            entries = try JSONDecoder().decode([ProfileCapabilities].self, from: Data(platform.payload.utf8))
        } catch {
            preconditionFailure("Invalid embedded client capabilities: \(error)")
        }
        return (platform, entries)
    })

    static func projectSpaceHints(for kind: PlatformKind) -> [ProjectSpaceHint] {
        capabilitiesByPlatform[Platform(kind), default: []].flatMap { $0.projectSpaceHints ?? [] }
    }

    static func encodedProjectNameMarkers(for kind: PlatformKind) -> [[String]] {
        capabilitiesByPlatform[Platform(kind), default: []].compactMap(\.encodedProjectNameMarkers)
    }

    static func sharedTempLockMarkers(for kind: PlatformKind) -> [String] {
        capabilitiesByPlatform[Platform(kind), default: []].flatMap { $0.sharedTempLockMarkers ?? [] }.map { $0.lowercased() }
    }

    private struct ProfileCapabilities: Decodable {
        let sharedTempLockMarkers: [String]?
        let encodedProjectNameMarkers: [String]?
        let projectSpaceHints: [ProjectSpaceHint]?
    }

    /// The caller supplies the platform's path mapping. macOS uses home-relative paths
    /// so scan engines with an injected home directory resolve against that directory.
    static func load(
        platform: Platform,
        resolving resolvePath: (String, String) -> String?,
        safetyGuard: SafetyGuard? = nil
    ) throws -> [AIClientProfile] {
        let decoded = switch platform {
        case .macos: macOSProfiles
        case .windows: windowsProfiles
        case .linux: linuxProfiles
        }
        let profiles = try decoded.get()
        return profiles.compactMap { profile in
            let rules = profile.rules.compactMap { rule -> ScanRule? in
                guard let path = resolvePath(rule.root, rule.relativePath) else { return nil }
                if let safetyGuard {
                    let candidate = ScanRule(
                        id: rule.id,
                        displayName: rule.displayName,
                        path: path,
                        category: rule.category,
                        mode: rule.mode,
                        recommendation: rule.recommendation,
                        explanation: rule.explanation,
                        allowedFileSuffixes: rule.allowedFileSuffixes ?? [],
                        isSessionArchive: rule.isSessionArchive,
                        safetyProfile: rule.safetyProfile ?? .standard,
                        workspaceMaxDepth: rule.workspaceMaxDepth ?? 2,
                        excludeDirNames: rule.excludeDirNames ?? [],
                        skipHiddenDirs: rule.skipHiddenDirs ?? true,
                        anyMarkers: rule.anyMarkers ?? [],
                        lockFiles: rule.lockFiles ?? [],
                        worktreeSubpath: rule.worktreeSubpath,
                        workspaceCompletion: rule.workspaceCompletion,
                        promptExtraction: rule.promptExtraction,
                        sessionMetadata: rule.sessionMetadata
                    )
                    let resolvedURL = candidate.resolveURL(homeDirectory: safetyGuard.homeDirectory)
                    if candidate.recommendation != .notRecommended,
                       let reason = safetyGuard.validateBuiltInContainer(resolvedURL).blockReason {
                        CoreLogger.shared.warning(
                            "丢弃未通过安全校验的内置规则",
                            metadata: [
                                "ruleID": .string(rule.id),
                                "path": .string(PlatformPath.normalize(resolvedURL)),
                                "reason": .string(reason)
                            ]
                        )
                        return nil
                    }
                    return candidate
                }
                return ScanRule(
                    id: rule.id,
                    displayName: rule.displayName,
                    path: path,
                    category: rule.category,
                    mode: rule.mode,
                    recommendation: rule.recommendation,
                    explanation: rule.explanation,
                    allowedFileSuffixes: rule.allowedFileSuffixes ?? [],
                    isSessionArchive: rule.isSessionArchive,
                    safetyProfile: rule.safetyProfile ?? .standard,
                    workspaceMaxDepth: rule.workspaceMaxDepth ?? 2,
                    excludeDirNames: rule.excludeDirNames ?? [],
                    skipHiddenDirs: rule.skipHiddenDirs ?? true,
                    anyMarkers: rule.anyMarkers ?? [],
                    lockFiles: rule.lockFiles ?? [],
                    worktreeSubpath: rule.worktreeSubpath,
                    workspaceCompletion: rule.workspaceCompletion,
                    promptExtraction: rule.promptExtraction,
                    sessionMetadata: rule.sessionMetadata
                )
            }
            guard !rules.isEmpty else { return nil }
            return AIClientProfile(
                id: profile.id,
                name: profile.name,
                symbolName: profile.symbolName,
                accentToken: profile.accentToken,
                description: profile.description,
                protectedSummary: profile.protectedSummary,
                rules: rules,
                tempSignatures: profile.tempSignatures ?? [],
                repoWorktreePaths: profile.repoWorktreePaths ?? [],
                projectSpaceHints: profile.projectSpaceHints ?? [],
                tempLockMarkers: profile.tempLockMarkers ?? [],
                sessionIndexAdapter: profile.sessionIndexAdapter
            )
        }
    }

    private struct Profile: Decodable {
        let id: String
        let name: String
        let symbolName: String
        let accentToken: String
        let description: String
        let protectedSummary: String
        let tempSignatures: [TempSignatureMatcher]?
        let repoWorktreePaths: [String]?
        let tempLockMarkers: [String]?
        let sessionIndexAdapter: String?
        let projectSpaceHints: [ProjectSpaceHint]?
        let rules: [Rule]
    }

    private struct Rule: Decodable {
        let id: String
        let displayName: String
        let root: String
        let relativePath: String
        let category: ScanCategory
        let mode: ScanTargetMode
        let recommendation: CleanupRecommendation?
        let explanation: String
        let allowedFileSuffixes: [String]?
        let isSessionArchive: Bool?
        let safetyProfile: RuleSafetyProfile?
        let workspaceMaxDepth: Int?
        let excludeDirNames: [String]?
        let skipHiddenDirs: Bool?
        let anyMarkers: [String]?
        let lockFiles: [String]?
        let worktreeSubpath: String?
        let workspaceCompletion: WorkspaceCompletionRule?
        let promptExtraction: PromptExtractionRule?
        let sessionMetadata: SessionMetadataRule?
    }
}
