#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Parameter value carried inside a `LocalizedMessage`, supporting nested messages so
/// compound reasons (such as wrapped safety blocks) translate naturally into any word order.
public indirect enum LocalizedParam: Codable, Hashable, Sendable {
    case string(String)
    case int(Int)
    case message(LocalizedMessage)

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let intValue = try? container.decode(Int.self) {
            self = .int(intValue)
        } else if let stringValue = try? container.decode(String.self) {
            self = .string(stringValue)
        } else {
            self = .message(try container.decode(LocalizedMessage.self))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let value):
            try container.encode(value)
        case .int(let value):
            try container.encode(value)
        case .message(let nested):
            try container.encode(nested)
        }
    }
}

/// Locale-independent structured message emitted alongside canonical fallback strings.
public struct LocalizedMessage: Codable, Hashable, Sendable {
    public let key: String
    public let params: [String: LocalizedParam]?

    public init(key: String, params: [String: LocalizedParam]? = nil) {
        self.key = key
        self.params = params?.isEmpty == true ? nil : params
    }
}
