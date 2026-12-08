#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

public enum PluginTrustTier: String, Codable, Equatable, Sendable {
    case officialRegistry
    case localUnverified
}

public enum PluginKind: String, Codable, Equatable, Sendable {
    case client
    case `extension`
}

public enum PluginLoadStatus: String, Codable, Equatable, Sendable {
    case active
    case disabled
    case error
}

public enum InventorySourceKind: String, Codable, Equatable, Hashable, Sendable {
    case skillsRoot
    case mcpConfig
}

public enum MCPConfigFormat: String, Codable, Equatable, Hashable, Sendable {
    case json
    case jsonc
    case toml
}

public struct DeclaredInventorySource: Codable, Equatable, Hashable, Sendable {
    public let kind: InventorySourceKind
    public let path: String
    public let format: MCPConfigFormat?
    public let servers: [String]?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case kind
        case path
        case format
        case servers
    }

    public init(
        kind: InventorySourceKind,
        path: String,
        format: MCPConfigFormat? = nil,
        servers: [String]? = nil
    ) {
        self.kind = kind
        self.path = path
        self.format = format
        self.servers = servers
    }

    public init(from decoder: Decoder) throws {
        try ClientPackField.validate(CodingKeys.self, in: decoder)
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.kind = try container.decode(InventorySourceKind.self, forKey: .kind)
        self.path = try container.decode(String.self, forKey: .path)
        self.format = try container.decodeIfPresent(MCPConfigFormat.self, forKey: .format)
        self.servers = try container.decodeIfPresent([String].self, forKey: .servers)
    }
}

public struct PluginStateRecord: Codable, Equatable, Sendable {
    public var enabled: Bool
    public var trustTier: PluginTrustTier
    public var manifestSha256: String?
    public var installedAt: String?

    private enum CodingKeys: String, CodingKey {
        case enabled
        case trustTier
        case manifestSha256
        case installedAt
    }

    public init(
        enabled: Bool = true,
        trustTier: PluginTrustTier = .localUnverified,
        manifestSha256: String? = nil,
        installedAt: String? = nil
    ) {
        self.enabled = enabled
        self.trustTier = trustTier
        self.manifestSha256 = manifestSha256
        self.installedAt = installedAt
    }

    /// Lenient decoding: missing `enabled` defaults to `true`, unknown or missing `trustTier`
    /// defaults to `.localUnverified`, and unknown fields are ignored.
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.enabled = (try? container.decodeIfPresent(Bool.self, forKey: .enabled)) ?? true
        let rawTrustTier = try? container.decodeIfPresent(String.self, forKey: .trustTier)
        self.trustTier = rawTrustTier.flatMap(PluginTrustTier.init(rawValue:)) ?? .localUnverified
        self.manifestSha256 = try? container.decodeIfPresent(String.self, forKey: .manifestSha256)
        self.installedAt = try? container.decodeIfPresent(String.self, forKey: .installedAt)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(enabled, forKey: .enabled)
        try container.encode(trustTier, forKey: .trustTier)
        try container.encodeIfPresent(manifestSha256, forKey: .manifestSha256)
        try container.encodeIfPresent(installedAt, forKey: .installedAt)
    }
}

public struct PluginStateFile: Codable, Equatable, Sendable {
    public var schemaVersion: Int
    public var plugins: [String: PluginStateRecord]

    private enum CodingKeys: String, CodingKey {
        case schemaVersion
        case plugins
    }

    private struct DynamicCodingKey: CodingKey {
        let stringValue: String
        let intValue: Int?

        init?(stringValue: String) {
            self.stringValue = stringValue
            self.intValue = nil
        }

        init?(intValue: Int) {
            self.stringValue = String(intValue)
            self.intValue = intValue
        }
    }

    public init(schemaVersion: Int = 1, plugins: [String: PluginStateRecord] = [:]) {
        self.schemaVersion = schemaVersion
        self.plugins = plugins
    }

    /// Lenient decoding: missing `schemaVersion` defaults to `1`, missing `plugins` defaults to `[:]`,
    /// malformed individual entries are skipped rather than discarding valid entries, and unknown keys are ignored.
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.schemaVersion = (try? container.decodeIfPresent(Int.self, forKey: .schemaVersion)) ?? 1
        if let pluginsContainer = try? container.nestedContainer(keyedBy: DynamicCodingKey.self, forKey: .plugins) {
            var decoded: [String: PluginStateRecord] = [:]
            for key in pluginsContainer.allKeys {
                if let record = try? pluginsContainer.decode(PluginStateRecord.self, forKey: key) {
                    decoded[key.stringValue] = record
                }
            }
            self.plugins = decoded
        } else {
            self.plugins = [:]
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(schemaVersion, forKey: .schemaVersion)
        try container.encode(plugins, forKey: .plugins)
    }
}

public struct PluginLocaleRuleCopy: Codable, Equatable, Sendable {
    public let displayName: String?
    public let explanation: String?

    private enum CodingKeys: String, CodingKey {
        case displayName
        case explanation
    }

    public init(displayName: String? = nil, explanation: String? = nil) {
        self.displayName = displayName
        self.explanation = explanation
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.displayName = try? container.decodeIfPresent(String.self, forKey: .displayName)
        self.explanation = try? container.decodeIfPresent(String.self, forKey: .explanation)
    }
}

public struct PluginLocaleBundle: Codable, Equatable, Sendable {
    public let name: String?
    public let description: String?
    public let protectedSummary: String?
    public let rules: [String: PluginLocaleRuleCopy]
    public let installEntries: [String: String]

    private enum CodingKeys: String, CodingKey {
        case name
        case description
        case protectedSummary
        case rules
        case installEntries
    }

    public init(
        name: String? = nil,
        description: String? = nil,
        protectedSummary: String? = nil,
        rules: [String: PluginLocaleRuleCopy] = [:],
        installEntries: [String: String] = [:]
    ) {
        self.name = name
        self.description = description
        self.protectedSummary = protectedSummary
        self.rules = rules
        self.installEntries = installEntries
    }

    /// Lenient decoding: optional fields default to `nil`, missing rule/install maps default to `[:]`.
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.name = try? container.decodeIfPresent(String.self, forKey: .name)
        self.description = try? container.decodeIfPresent(String.self, forKey: .description)
        self.protectedSummary = try? container.decodeIfPresent(String.self, forKey: .protectedSummary)
        self.rules = (try? container.decodeIfPresent([String: PluginLocaleRuleCopy].self, forKey: .rules)) ?? [:]
        self.installEntries = (try? container.decodeIfPresent([String: String].self, forKey: .installEntries)) ?? [:]
    }
}

public struct DroppedPluginRule: Codable, Equatable, Sendable {
    public let ruleID: String
    public let path: String
    public let reason: String
    public let reasonMessage: LocalizedMessage?

    public init(
        ruleID: String,
        path: String,
        reason: String,
        reasonMessage: LocalizedMessage? = nil
    ) {
        self.ruleID = ruleID
        self.path = path
        self.reason = reason
        self.reasonMessage = reasonMessage
    }
}

public struct InstalledPluginSnapshot: Codable, Equatable, Sendable {
    public let id: String
    public let kind: PluginKind
    public let extendsClientID: String?
    public let version: String
    public let name: String
    public let author: String?
    public let homepage: String?
    public let description: String
    public let enabled: Bool
    public let status: PluginLoadStatus
    public let trustTier: PluginTrustTier
    public let tampered: Bool
    public let ruleCount: Int
    public let droppedRules: [DroppedPluginRule]
    public let hasUninstall: Bool
    public let uninstallActive: Bool
    public let accentColor: String?
    public let logoDataURL: String?
    public let logoLightDataURL: String?
    public let logoDarkDataURL: String?
    public let locales: [String: PluginLocaleBundle]
    public let inventorySources: [DeclaredInventorySource]
    public let errorReason: String?
    public let errorMessage: LocalizedMessage?

    public init(
        id: String,
        kind: PluginKind,
        extendsClientID: String? = nil,
        version: String,
        name: String,
        author: String? = nil,
        homepage: String? = nil,
        description: String,
        enabled: Bool,
        status: PluginLoadStatus,
        trustTier: PluginTrustTier,
        tampered: Bool,
        ruleCount: Int,
        droppedRules: [DroppedPluginRule] = [],
        hasUninstall: Bool,
        uninstallActive: Bool,
        accentColor: String? = nil,
        logoDataURL: String? = nil,
        logoLightDataURL: String? = nil,
        logoDarkDataURL: String? = nil,
        locales: [String: PluginLocaleBundle] = [:],
        inventorySources: [DeclaredInventorySource] = [],
        errorReason: String? = nil,
        errorMessage: LocalizedMessage? = nil
    ) {
        self.id = id
        self.kind = kind
        self.extendsClientID = extendsClientID
        self.version = version
        self.name = name
        self.author = author
        self.homepage = homepage
        self.description = description
        self.enabled = enabled
        self.status = status
        self.trustTier = trustTier
        self.tampered = tampered
        self.ruleCount = ruleCount
        self.droppedRules = droppedRules
        self.hasUninstall = hasUninstall
        self.uninstallActive = uninstallActive
        self.accentColor = accentColor
        self.logoDataURL = logoDataURL
        self.logoLightDataURL = logoLightDataURL
        self.logoDarkDataURL = logoDarkDataURL
        self.locales = locales
        self.inventorySources = inventorySources
        self.errorReason = errorReason
        self.errorMessage = errorMessage
    }
}

public enum ClientPackValidation {
    public static let allowedRelativePaths: Set<String> = [
        "manifest.json",
        "logo.png",
        "logo-light.png",
        "logo-dark.png",
        "i18n/en.json",
        "i18n/zh-CN.json",
        "i18n/ja.json"
    ]

    public static let maxManifestBytes = 256 * 1024
    public static let maxAssetBytes = 128 * 1024

    private static let pngMagicHeader: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]

    private static let windowsReservedNames: Set<String> = [
        "con", "prn", "aux", "nul",
        "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
        "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9"
    ]

    /// Validates a plugin ID against `^[a-z0-9][a-z0-9-]{1,38}$` and rejects Windows reserved device names.
    public static func isValidPluginID(_ id: String) -> Bool {
        let bytes = Array(id.utf8)
        guard bytes.count >= 2 && bytes.count <= 39 else {
            return false
        }
        guard isLowercaseASCIIAlphanumeric(bytes[0]) else {
            return false
        }
        for byte in bytes.dropFirst() {
            if !(isLowercaseASCIIAlphanumeric(byte) || byte == 0x2D) { // '-'
                return false
            }
        }
        return !windowsReservedNames.contains(id)
    }

    /// Validates a `#RRGGBB` CSS hex color string (`^#[0-9A-Fa-f]{6}$`).
    public static func isValidHexColor(_ raw: String) -> Bool {
        let bytes = Array(raw.utf8)
        guard bytes.count == 7, bytes[0] == 0x23 else { // '#'
            return false
        }
        for byte in bytes.dropFirst() {
            let isDigit = byte >= 0x30 && byte <= 0x39 // '0'...'9'
            let isUpper = byte >= 0x41 && byte <= 0x46 // 'A'...'F'
            let isLower = byte >= 0x61 && byte <= 0x66 // 'a'...'f'
            if !(isDigit || isUpper || isLower) {
                return false
            }
        }
        return true
    }

    /// Checks that `data` starts with the 8-byte PNG file signature.
    public static func isValidPNG(_ data: Data) -> Bool {
        guard data.count >= pngMagicHeader.count else {
            return false
        }
        return data.prefix(pngMagicHeader.count).elementsEqual(pngMagicHeader)
    }

    @inline(__always)
    private static func isLowercaseASCIIAlphanumeric(_ byte: UInt8) -> Bool {
        (byte >= 0x61 && byte <= 0x7A) || (byte >= 0x30 && byte <= 0x39)
    }
}
