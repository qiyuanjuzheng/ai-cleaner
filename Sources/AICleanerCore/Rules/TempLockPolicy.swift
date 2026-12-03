#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Occupancy checks shared by the system temp scanner and the pre-trash safety walk.
public struct TempLockPolicy: Hashable, Sendable {
    private static let runtimeMarkers: Set<String> = ["singletonlock", "singletonsocket"]
    private static let lockFileNames: Set<String> = ["lock", ".lock", "lockfile", ".lockfile"]
    private static let lockSuffixes = [".lock", ".lck", ".pid"]

    let cooldownHours: Int
    private let presenceMarkers: Set<String>

    init(platform: PlatformKind, cooldownHours: Int, clientMarkers: [String] = []) {
        self.cooldownHours = cooldownHours
        self.presenceMarkers = Self.runtimeMarkers
            .union(BuiltInRuleCatalog.sharedTempLockMarkers(for: platform))
            .union(clientMarkers.map { $0.lowercased() })
    }

    static func isValidMarker(_ marker: String) -> Bool {
        (2...64).contains(marker.utf8.count)
            && marker.utf8.allSatisfy { "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ._-".utf8.contains($0) }
            && marker.utf8.contains { "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".utf8.contains($0) }
    }

    func isActive(at url: URL, identity: FileIdentity, cutoff: Date, platform: any PlatformAdapter) -> Bool {
        let name = url.lastPathComponent.lowercased()
        if presenceMarkers.contains(name) { return true }
        guard Self.lockFileNames.contains(name) || name.hasPrefix(".lock")
                || Self.lockSuffixes.contains(where: { name.hasSuffix($0) }) else { return false }
        if identity.modifiedAt > cutoff { return true }
        return identity.kind == .regular && platform.hasActiveFileLock(at: url)
    }
}
