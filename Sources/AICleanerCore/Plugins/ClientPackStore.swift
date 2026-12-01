#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Manages local client-pack storage (`plugins/installed/` and `plugins/plugins-state.json`)
/// with strict symlink/reparse-point rejection, file-whitelist enforcement, and bounded reads.
public struct ClientPackStore: Sendable {
    private static let maxStateFileBytes = 4 * 1024 * 1024

    public let platform: any PlatformAdapter
    public let pluginsRoot: URL

    public var installedRoot: URL {
        pluginsRoot.appendingPathComponent("installed", isDirectory: true)
    }

    public var stateFileURL: URL {
        pluginsRoot.appendingPathComponent("plugins-state.json")
    }

    public init(
        platform: any PlatformAdapter = HostPlatformAdapter.shared,
        pluginsRoot: URL? = nil
    ) {
        self.platform = platform
        self.pluginsRoot = (
            pluginsRoot ?? platform.userDataDirectory().appendingPathComponent("plugins", isDirectory: true)
        ).standardizedFileURL
    }

    /// Loads `plugins-state.json` leniently; returns an empty v1 state file when missing, non-regular, or corrupt.
    public func loadState() -> PluginStateFile {
        guard (try? platform.identity(at: stateFileURL))?.kind == .regular,
              let data = readBoundedRegularFile(at: stateFileURL, maxBytes: Self.maxStateFileBytes),
              let decoded = try? JSONDecoder().decode(PluginStateFile.self, from: data) else {
            return PluginStateFile(schemaVersion: 1, plugins: [:])
        }
        return decoded
    }

    /// Atomically writes `plugins-state.json` via temporary write + replace, creating parent directories if needed.
    public func saveState(_ state: PluginStateFile) throws {
        let parent = stateFileURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]

        let data = try encoder.encode(state)
        try data.write(to: stateFileURL, options: .atomic)
    }

    /// Updates a plugin's enabled flag while preserving existing trust/hash/install metadata, then persists atomically.
    @discardableResult
    public func setEnabled(pluginID: String, enabled: Bool) throws -> PluginStateFile {
        var state = loadState()
        if var existing = state.plugins[pluginID] {
            existing.enabled = enabled
            state.plugins[pluginID] = existing
        } else {
            state.plugins[pluginID] = PluginStateRecord(
                enabled: enabled,
                trustTier: .localUnverified,
                manifestSha256: nil,
                installedAt: nil
            )
        }
        try saveState(state)
        return state
    }

    /// Lists direct child directories under `installed/` sorted by directory name.
    /// Strictly requires `identity.kind == .directory` and skips regular files, symlinks, and Windows reparse points.
    public func installedPluginDirectories() -> [URL] {
        guard (try? platform.identity(at: installedRoot))?.kind == .directory,
              let entries = try? platform.contentsOfDirectory(at: installedRoot) else {
            return []
        }

        return entries
            .filter { entry in
                (try? platform.identity(at: entry))?.kind == .directory
            }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    /// Reads a whitelisted pack file up to `maxBytes`.
    /// Rejects non-whitelisted paths, symlinks/reparse points (including intermediate directories), and oversized files.
    public func readWhitelistedFile(in packDir: URL, relativePath: String, maxBytes: Int) -> Data? {
        guard maxBytes >= 0,
              ClientPackValidation.allowedRelativePaths.contains(relativePath) else {
            return nil
        }

        guard (try? platform.identity(at: packDir))?.kind == .directory else {
            return nil
        }

        let components = relativePath.split(separator: "/")
        guard !components.isEmpty else {
            return nil
        }

        var current = packDir
        for component in components.dropLast() {
            current = current.appendingPathComponent(String(component), isDirectory: true)
            guard (try? platform.identity(at: current))?.kind == .directory else {
                return nil
            }
        }

        current = current.appendingPathComponent(String(components.last!), isDirectory: false)
        guard (try? platform.identity(at: current))?.kind == .regular else {
            return nil
        }

        return readBoundedRegularFile(at: current, maxBytes: maxBytes)
    }

    private func readBoundedRegularFile(at url: URL, maxBytes: Int) -> Data? {
        guard let reader = platform.openReadOnlyRegularFile(at: url) else {
            return nil
        }
        defer { reader.close() }

        let limit = maxBytes + 1
        var buffer = Data()
        while buffer.count < limit {
            guard let chunk = reader.read(upToCount: limit - buffer.count), !chunk.isEmpty else {
                break
            }
            buffer.append(chunk)
        }

        if buffer.isEmpty, let size = reader.seekToEnd(), size > 0 {
            return nil
        }

        if buffer.count > maxBytes {
            return nil
        }

        return buffer
    }
}
