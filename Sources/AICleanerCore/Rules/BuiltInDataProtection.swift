#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Loaded independently of scan profiles and installed packs, including in uninstall-only runs.
struct BuiltInDataProtection: Decodable, Sendable {
    enum Kind: String, Decodable, Sendable {
        case homeCleanupRoot
        case homeProtectedSubtree
        case platformClientRoot
        case platformContainerRoot
        case platformClientSubtree
        case configName
        case databaseName
    }

    let kind: Kind
    let path: String
    let platform: String?
    let root: PathPlaceholder?

    static let declarations: [Self] = {
        do {
            return try JSONDecoder().decode([Self].self, from: Data(EmbeddedBuiltInRules.clientDataProtection.utf8))
        } catch {
            preconditionFailure("Invalid embedded client data protections: \(error)")
        }
    }()

    static func paths(kind: Kind) -> [String] {
        declarations.filter { $0.kind == kind }.map(\.path)
    }

    private enum CodingKeys: String, CodingKey {
        case kind, path, platform, root
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = try container.decode(Kind.self, forKey: .kind)
        path = try container.decode(String.self, forKey: .path)
        platform = try container.decodeIfPresent(String.self, forKey: .platform)
        root = try container.decodeIfPresent(String.self, forKey: .root).map {
            guard let placeholder = PathPlaceholder(rawValue: $0) else {
                throw DecodingError.dataCorruptedError(forKey: .root, in: container, debugDescription: "Unknown platform root")
            }
            return placeholder
        }
    }
}
