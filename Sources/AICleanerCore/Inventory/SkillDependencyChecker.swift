#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 只读检查 Skill frontmatter 声明的 `metadata.requires.bins` 是否可用。只回填 `depsMissing / depsUnknown`，不改 `removable`。
public enum SkillDependencyChecker {
    public static func check(
        entities: [SkillEntity],
        requiresBinsByEntryID: [String: [String]],
        platform: any PlatformAdapter,
        launcher: any ProcessLaunching,
        budget: TimeInterval = CommandProbe.defaultBudget
    ) -> [SkillEntity] {
        let allBins = Set(requiresBinsByEntryID.values.flatMap { $0 })
        guard !allBins.isEmpty else { return entities }
        let outcomes = CommandProbe.probeAll(commands: allBins, platform: platform, launcher: launcher, budget: budget)

        return entities.map { entity in
            let bins = requiresBinsByEntryID[entity.entryID] ?? []
            guard !bins.isEmpty else { return entity }
            var missing: [String] = []
            var unknown: [String] = []
            for bin in bins {
                switch outcomes[bin] {
                case .notFound:
                    missing.append(bin)
                case .found, .foundOutsidePath:
                    break
                case .unavailable, nil:
                    unknown.append(bin)
                }
            }
            return SkillEntity(
                entryID: entity.entryID,
                sourceID: entity.sourceID,
                clientID: entity.clientID,
                entityKey: entity.entityKey,
                name: entity.name,
                description: entity.description,
                version: entity.version,
                path: entity.path,
                sizeBytes: entity.sizeBytes,
                reclaimableBytes: entity.reclaimableBytes,
                sharedBytes: entity.sharedBytes,
                fileCount: entity.fileCount,
                modifiedAt: entity.modifiedAt,
                contentHash: entity.contentHash,
                trust: entity.trust,
                allowsCleanup: entity.allowsCleanup,
                managedByLock: entity.managedByLock,
                mounts: entity.mounts,
                dependentMountCount: entity.dependentMountCount,
                depsMissing: missing,
                depsUnknown: unknown,
                removable: entity.removable
            )
        }
    }
}
