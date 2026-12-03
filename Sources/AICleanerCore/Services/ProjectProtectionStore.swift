#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

public struct ProjectProtectionStore: Sendable {
    public let storageURL: URL

    public init(storageURL: URL) {
        self.storageURL = storageURL
    }

    public init(platform: any PlatformAdapter) {
        self.storageURL = platform.userDataDirectory()
            .appendingPathComponent("protected-projects.json")
    }

    /// 严格失败关闭（fail-closed）：文件不存在时返回空集合；若文件存在但无法解析则抛错，防止清理流程误放行受保护项目。
    public func load() throws -> Set<String> {
        Set(try CoreStorageIO.readJSON([String].self, at: storageURL, quarantineOnCorruption: false) ?? [])
    }

    public func save(_ projects: Set<String>) throws {
        try saveJSON(projects.sorted(), to: storageURL)
    }

    var projectSpacesURL: URL {
        storageURL.deletingPathExtension().appendingPathExtension("spaces.json")
    }

    public func loadProjectSpaces() throws -> [String: Set<String>] {
        let records = try CoreStorageIO.readJSON(
            [String: [String]].self, at: projectSpacesURL, quarantineOnCorruption: false
        ) ?? [:]
        return try records.mapValues { paths in
            guard !paths.isEmpty, paths.allSatisfy({ PlatformPath.isAbsolute($0) && !$0.contains("\0") }) else {
                throw CocoaError(.fileReadCorruptFile)
            }
            return Set(paths)
        }
    }

    public func saveProjectSpaces(_ projects: [String: Set<String>]) throws {
        try saveJSON(projects.mapValues { $0.sorted() }, to: projectSpacesURL)
    }

    public func loadUninstallProtectedPaths() throws -> Set<String> {
        try load().union(loadProjectSpaces().values.joined())
    }

    private func saveJSON<T: Encodable>(_ value: T, to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        try encoder.encode(value).write(to: url, options: .atomic)
    }
}
