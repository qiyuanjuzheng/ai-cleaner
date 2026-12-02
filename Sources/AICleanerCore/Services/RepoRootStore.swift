#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 代码扫描根目录管理错误
public enum RepoRootError: Error, Equatable, Sendable, CustomStringConvertible {
    case directoryNotFound(String)
    case notADirectory(String)
    case protectedPath(String)
    case duplicatePath(String)

    public var errorDescription: String? { description }

    public var description: String {
        switch self {
        case let .directoryNotFound(path):
            return "目录不存在：\(path)"
        case let .notADirectory(path):
            return "所选路径不是文件夹：\(path)"
        case let .protectedPath(reason):
            return "出于安全限制，无法添加该目录：\(reason)"
        case let .duplicatePath(path):
            return "该目录已在代码目录列表中：\(path)"
        }
    }

    public func localizedMessage(nestedReason: LocalizedMessage? = nil) -> LocalizedMessage {
        switch self {
        case let .directoryNotFound(path):
            return LocalizedMessage(key: "core.customDir.notFound", params: ["path": .string(path)])
        case let .notADirectory(path):
            return LocalizedMessage(key: "core.customDir.notDirectory", params: ["path": .string(path)])
        case let .protectedPath(reason):
            return LocalizedMessage(
                key: "core.customDir.protected",
                params: ["reason": nestedReason.map(LocalizedParam.message) ?? .string(reason)]
            )
        case let .duplicatePath(path):
            return LocalizedMessage(key: "core.repoRoot.duplicate", params: ["path": .string(path)])
        }
    }
}

#if !canImport(FoundationEssentials)
extension RepoRootError: LocalizedError {}
#endif

/// 持久化管理用户显式添加的代码扫描根目录（独立存储于 `repo-roots.json`，与可清理的 `custom-directories.json` 物理隔离）。
public struct RepoRootStore: Sendable {
    public let storageURL: URL
    public let safetyGuard: SafetyGuard

    public init(storageURL: URL, safetyGuard: SafetyGuard) {
        self.storageURL = storageURL
        self.safetyGuard = safetyGuard
    }

    public init(
        platform: any PlatformAdapter = HostPlatformAdapter.shared,
        storageURL: URL? = nil,
        safetyGuard: SafetyGuard? = nil
    ) {
        let resolvedPlatform = safetyGuard?.platform ?? platform
        self.storageURL = storageURL ?? resolvedPlatform.userDataDirectory()
            .appendingPathComponent("repo-roots.json")
        self.safetyGuard = safetyGuard ?? SafetyGuard(platform: resolvedPlatform)
    }

    public func load() -> [RepoRoot] {
        (try? loadChecked()) ?? []
    }

    public func loadChecked() throws -> [RepoRoot] {
        try CoreStorageIO.readJSON([RepoRoot].self, at: storageURL) ?? []
    }

    /// 校验路径是否可作为只读代码扫描根目录（检查存在性、非符号链接、安全策略与重复路径）。
    public func validate(url: URL) -> SafetyDecision {
        let platform = safetyGuard.platform
        let standardized = url.standardizedFileURL
        let normalizedPath = PlatformPath.normalize(standardized)

        guard let identity = try? platform.identity(at: standardized) else {
            return .blocked(
                "目录不存在：\(normalizedPath)",
                key: "core.customDir.notFound",
                params: ["path": .string(normalizedPath)]
            )
        }
        if identity.kind.isLinkOrReparsePoint {
            return .blocked("跳过符号链接或目录联接", key: "safety.symlinkOutside")
        }
        guard identity.kind == .directory else {
            return .blocked(
                "所选路径不是文件夹：\(normalizedPath)",
                key: "core.customDir.notDirectory",
                params: ["path": .string(normalizedPath)]
            )
        }
        let safety = safetyGuard.validateRepoScanRoot(standardized)
        guard safety.isAllowed else { return safety }

        let existing = load()
        if isDuplicate(standardized, in: existing) {
            return .blocked(
                "该目录已在代码目录列表中：\(normalizedPath)",
                key: "core.repoRoot.duplicate",
                params: ["path": .string(normalizedPath)]
            )
        }
        return .allowed
    }

    @discardableResult
    public func add(url: URL, displayName: String? = nil) throws -> RepoRoot {
        let platform = safetyGuard.platform
        let standardized = url.standardizedFileURL
        let normalizedPath = PlatformPath.normalize(standardized)

        guard let identity = try? platform.identity(at: standardized) else {
            throw RepoRootError.directoryNotFound(normalizedPath)
        }
        if identity.kind.isLinkOrReparsePoint {
            throw RepoRootError.protectedPath("跳过符号链接或目录联接")
        }
        guard identity.kind == .directory else {
            throw RepoRootError.notADirectory(normalizedPath)
        }

        let decision = safetyGuard.validateRepoScanRoot(standardized)
        if let reason = decision.blockReason {
            throw RepoRootError.protectedPath(reason)
        }

        var existing = try loadChecked()
        if isDuplicate(standardized, in: existing) {
            throw RepoRootError.duplicatePath(normalizedPath)
        }

        let trimmedName = displayName?.trimmedWhitespaceAndNewlines() ?? ""
        let resolvedName = trimmedName.isEmpty ? PlatformPath.lastPathComponent(normalizedPath) : trimmedName
        let entry = RepoRoot(displayName: resolvedName, path: normalizedPath)
        existing.append(entry)
        try save(existing)
        return entry
    }

    @discardableResult
    public func remove(id: UUID) throws -> [RepoRoot] {
        var existing = try loadChecked()
        existing.removeAll { $0.id == id }
        try save(existing)
        return existing
    }

    public func save(_ roots: [RepoRoot]) throws {
        let parent = storageURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        encoder.dateEncodingStrategy = .iso8601

        let data = try encoder.encode(roots)
        try data.write(to: storageURL, options: .atomic)
    }

    private func isDuplicate(_ candidateURL: URL, in existing: [RepoRoot]) -> Bool {
        let platform = safetyGuard.platform
        let candidateResolved = platform.resolveSymlinks(at: candidateURL)
        let candidateKey = PlatformPath.comparisonKey(
            PlatformPath.normalize(candidateResolved),
            caseInsensitive: platform.pathsAreCaseInsensitive
        )
        return existing.contains { entry in
            let entryResolved = platform.resolveSymlinks(at: URL(fileURLWithPath: entry.path, isDirectory: true))
            let entryKey = PlatformPath.comparisonKey(
                PlatformPath.normalize(entryResolved),
                caseInsensitive: platform.pathsAreCaseInsensitive
            )
            return entryKey == candidateKey
        }
    }
}
