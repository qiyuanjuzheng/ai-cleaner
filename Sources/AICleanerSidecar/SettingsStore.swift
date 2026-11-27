import AICleanerCore
#if os(macOS)
import Foundation
#elseif canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

enum AppearanceMode: String, Codable, Sendable {
    case light, dark, system
}

enum ThemeID: String, Codable, Sendable {
    case `default`, kiroween
}

struct SidecarSettings: Codable, Equatable, Sendable {
    var appearanceMode: AppearanceMode
    var themeId: ThemeID
    var seasonalPromptYear: Int?

    private enum CodingKeys: String, CodingKey {
        case appearanceMode, themeId, seasonalPromptYear
    }

    init(appearanceMode: AppearanceMode, themeId: ThemeID = .default, seasonalPromptYear: Int? = nil) {
        self.appearanceMode = appearanceMode
        self.themeId = themeId
        self.seasonalPromptYear = seasonalPromptYear
    }

    /// Lenient file decoding: a missing or unknown `themeId` becomes `.default`,
    /// and a missing `seasonalPromptYear` becomes `nil`. Neither case throws,
    /// so files written by older or newer versions are not treated as corrupt.
    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        appearanceMode = try container.decode(AppearanceMode.self, forKey: .appearanceMode)
        let rawTheme = try? container.decodeIfPresent(String.self, forKey: .themeId)
        themeId = rawTheme.flatMap { ThemeID(rawValue: $0) } ?? .default
        seasonalPromptYear = try? container.decodeIfPresent(Int.self, forKey: .seasonalPromptYear)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(appearanceMode, forKey: .appearanceMode)
        try container.encode(themeId, forKey: .themeId)
        try container.encode(seasonalPromptYear, forKey: .seasonalPromptYear)
    }
}

struct SettingsStore: Sendable {
    private let url: URL
    private let legacyAppearance: @Sendable () -> AppearanceMode?

    init(directory: URL, legacyAppearance: @escaping @Sendable () -> AppearanceMode? = { nil }) {
        self.url = directory.appendingPathComponent("settings.json")
        self.legacyAppearance = legacyAppearance
    }

    func load() throws -> SidecarSettings {
        if let saved = try CoreStorageIO.readJSON(SidecarSettings.self, at: url) { return saved }
        let legacy = legacyAppearance()
        let settings = SidecarSettings(appearanceMode: legacy ?? .system)
        if legacy != nil { try save(settings) }
        return settings
    }

    /// Partial update: loads the current settings, overrides only the supplied
    /// fields, and writes the merged result atomically.
    func update(appearanceMode: AppearanceMode? = nil,
                themeId: ThemeID? = nil,
                seasonalPromptYear: Int? = nil) throws -> SidecarSettings {
        var settings = try load()
        if let appearanceMode { settings.appearanceMode = appearanceMode }
        if let themeId { settings.themeId = themeId }
        if let seasonalPromptYear { settings.seasonalPromptYear = seasonalPromptYear }
        try save(settings)
        return settings
    }

    func setAppearance(_ mode: AppearanceMode) throws -> SidecarSettings {
        try update(appearanceMode: mode)
    }

    private func save(_ settings: SidecarSettings) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(settings).write(to: url, options: .atomic)
    }

    static func installedAppearance() -> AppearanceMode? {
        #if os(macOS)
        switch UserDefaults(suiteName: "com.qiyuanjuzheng.ai-cleaner")?.string(forKey: "aiCleaner.appearanceMode.v2") {
        case "浅色磨砂": return .light
        case "深色极光": return .dark
        case "跟随系统": return .system
        default: return nil
        }
        #else
        return nil
        #endif
    }
}
