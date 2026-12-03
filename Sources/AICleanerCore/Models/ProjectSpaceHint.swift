#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// A lexical hint over existing project evidence. It never discovers paths or grants scan access.
public struct ProjectSpaceHint: Codable, Hashable, Sendable {
    enum Kind: String, Codable {
        case workspaceContainer
        case dateBucket
    }

    let type: Kind
    let component: String
    let bareRepositoryComponent: String?
    let stripTrailingHexHash: Bool?

    var isValid: Bool {
        Self.isPortableComponent(component)
            && (bareRepositoryComponent.map(Self.isPortableComponent) ?? true)
            && (type == .workspaceContainer || (bareRepositoryComponent == nil && stripTrailingHexHash == nil))
    }

    private static func isPortableComponent(_ name: String) -> Bool {
        (2...64).contains(name.utf8.count)
            && name.utf8.allSatisfy { byte in
                (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte)
                    || byte == 46 || byte == 45 || byte == 95
            }
            && name.utf8.contains { (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) }
    }

    func workspaceContainer(for normalizedPath: String) -> (path: String, name: String)? {
        guard type == .workspaceContainer, PlatformPath.isAbsolute(normalizedPath) else { return nil }
        let segments = normalizedPath.split(separator: "/")
        let prefix = component.lowercased()
        guard let root = segments.firstIndex(where: { $0.lowercased().hasPrefix(prefix) }),
              root + 1 < segments.count else { return nil }
        let slug = segments[root + 1]
        guard !slug.hasPrefix(".") else { return nil }
        let container = normalizedPath[..<slug.endIndex]
        var name = slug
        if stripTrailingHexHash == true, let dash = slug.lastIndex(of: "-"), dash != slug.startIndex {
            let suffix = slug[slug.index(after: dash)...]
            if (8...16).contains(suffix.count), suffix.utf8.allSatisfy({ "0123456789abcdefABCDEF".utf8.contains($0) }) {
                name = slug[..<dash]
            }
        }
        return (String(container), String(name))
    }

    func matchesBareRepository(_ path: String) -> Bool {
        guard type == .workspaceContainer, let bareRepositoryComponent else { return false }
        let segments = PlatformPath.normalize(path).lowercased().split(separator: "/")
        guard let root = segments.firstIndex(where: { $0.hasPrefix(component.lowercased()) }) else { return false }
        return segments.dropFirst(root + 1).dropLast().contains(Substring(bareRepositoryComponent.lowercased()))
    }

    func matchesWorkspace(_ path: String) -> Bool {
        let segments = PlatformPath.normalize(path).lowercased().split(separator: "/")
        let match = component.lowercased()
        switch type {
        case .workspaceContainer:
            return segments.contains { $0.hasPrefix(match) }
        case .dateBucket:
            return zip(segments, segments.dropFirst()).contains { parent, bucket in
                guard parent == match else { return false }
                let chars = Array(bucket)
                guard chars.count == 10 else { return false }
                return chars.enumerated().allSatisfy { index, char in
                    index == 4 || index == 7 ? char == "-" : char.isNumber
                }
            }
        }
    }
}
