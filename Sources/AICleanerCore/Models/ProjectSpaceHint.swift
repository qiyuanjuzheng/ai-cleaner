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
    let containerDepth: Int?
    let stripTrailingHexHash: Bool?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case type, component, bareRepositoryComponent, containerDepth, stripTrailingHexHash
    }

    public init(from decoder: Decoder) throws {
        try ClientPackField.validate(CodingKeys.self, in: decoder)
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        type = try fields.decode(Kind.self, forKey: .type)
        component = try fields.decode(String.self, forKey: .component)
        bareRepositoryComponent = try fields.decodeIfPresent(String.self, forKey: .bareRepositoryComponent)
        containerDepth = try fields.decodeIfPresent(Int.self, forKey: .containerDepth)
        stripTrailingHexHash = try fields.decodeIfPresent(Bool.self, forKey: .stripTrailingHexHash)
    }

    var isValid: Bool {
        ClientPackField.isPortableComponent(component)
            && (bareRepositoryComponent.map(ClientPackField.isPortableComponent) ?? true)
            && (1...4).contains(containerDepth ?? 1)
            && (type == .workspaceContainer || (bareRepositoryComponent == nil && containerDepth == nil && stripTrailingHexHash == nil))
    }

    func workspaceContainer(for normalizedPath: String) -> (path: String, name: String)? {
        guard type == .workspaceContainer, PlatformPath.isAbsolute(normalizedPath) else { return nil }
        let segments = normalizedPath.split(separator: "/")
        let prefix = component.lowercased()
        let depth = containerDepth ?? 1
        guard (1...4).contains(depth),
              let root = segments.firstIndex(where: { $0.lowercased().hasPrefix(prefix) }),
              root + depth < segments.count,
              segments[(root + 1)...(root + depth)].allSatisfy({ !$0.hasPrefix(".") }) else { return nil }
        let slug = segments[root + depth]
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
