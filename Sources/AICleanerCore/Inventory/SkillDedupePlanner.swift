#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Plans skill deduplication groups, keep-rule selection, dependent-mount overrides,
/// lockfile protection, and platform-aware `removable` flags from a `SkillScanOutput`.
public enum SkillDedupePlanner {
    private static let mtimeTieToleranceSeconds: TimeInterval = 1.0

    /// Produces an `InventorySnapshot` with computed `dependentMountCount`, `removable`,
    /// `switchedForDependents`, and deterministic `skillGroups`.
    public static func plan(
        scan: SkillScanOutput,
        sources: [ResolvedInventorySource],
        platform: PlatformKind,
        keepRule: SkillKeepRule = .keepAgents,
        rejectedSources: [RejectedInventorySource] = [],
        revision: Int = 1,
        generatedAt: Date = Date(),
        mcpServers: [MCPServerEntry] = []
    ) -> InventorySnapshot {
        var sourceAllowsCleanupByID: [String: Bool] = [:]
        var sourceSummaries: [InventorySourceSummary] = []
        sourceSummaries.reserveCapacity(sources.count)

        for source in sources {
            sourceAllowsCleanupByID[source.sourceID] = source.allowsCleanup
            let status = scan.sourceStatuses[source.sourceID] ?? .empty
            sourceSummaries.append(InventorySourceSummary(from: source, status: status))
        }

        // Group entities by skill name in deterministic order.
        let entitiesByName = Dictionary(grouping: scan.entities, by: \.name)
        let sortedNames = entitiesByName.keys.sorted { lhs, rhs in
            lhs.utf8.lexicographicallyPrecedes(rhs.utf8)
        }

        var removableByEntryID: [String: Bool] = [:]
        var groups: [SkillDedupeGroup] = []

        for name in sortedNames {
            guard let nameEntities = entitiesByName[name], !nameEntities.isEmpty else {
                continue
            }

            if nameEntities.count == 1 {
                let entity = nameEntities[0]
                removableByEntryID[entity.entryID] = false
                let kind: SkillDedupeGroupKind = entity.mounts.isEmpty ? .standalone : .sharedMounts
                groups.append(
                    SkillDedupeGroup(
                        groupID: makeGroupID(kind: kind, name: name, entityIDs: [entity.entryID]),
                        name: name,
                        kind: kind,
                        entityIDs: [entity.entryID],
                        keptEntityID: entity.entryID,
                        removableEntityIDs: [],
                        switchedForDependents: false,
                        reclaimableBytes: 0
                    )
                )
                continue
            }

            // Partition same-name entities by contentHash.
            let byHash = Dictionary(grouping: nameEntities, by: \.contentHash)
            let sortedHashes = byHash.keys.sorted { lhs, rhs in
                lhs.utf8.lexicographicallyPrecedes(rhs.utf8)
            }

            var divergentEntities: [SkillEntity] = []

            for hash in sortedHashes {
                guard let bucket = byHash[hash], !bucket.isEmpty else {
                    continue
                }

                if bucket.count == 1 {
                    divergentEntities.append(bucket[0])
                    continue
                }

                // >= 2 entities with identical name and contentHash -> .duplicateCopies
                let sortedBucket = sortEntitiesDeterministically(bucket)
                let desiredKept = selectPreferredEntity(from: sortedBucket, keepRule: keepRule)

                let finalKept: SkillEntity
                let switchedForDependents: Bool
                if desiredKept.mounts.isEmpty,
                   let maxDependents = sortedBucket.map(\.mounts.count).max(),
                   maxDependents > 0 {
                    let topDependent = sortedBucket.filter { $0.mounts.count == maxDependents }
                    finalKept = selectPreferredEntity(from: topDependent, keepRule: keepRule)
                    switchedForDependents = finalKept.entryID != desiredKept.entryID
                } else {
                    finalKept = desiredKept
                    switchedForDependents = false
                }

                var removableIDs: [String] = []
                var reclaimableBytes: Int64 = 0

                for entity in sortedBucket {
                    let isRemovable: Bool
                    if entity.entryID == finalKept.entryID || entity.entityKey == finalKept.entityKey {
                        isRemovable = false
                    } else {
                        let sourceAllowsCleanup = sourceAllowsCleanupByID[entity.sourceID] ?? entity.allowsCleanup
                        isRemovable = sourceAllowsCleanup
                            && entity.allowsCleanup
                            && entity.mounts.isEmpty
                            && !entity.managedByLock
                    }

                    removableByEntryID[entity.entryID] = isRemovable
                    if isRemovable {
                        removableIDs.append(entity.entryID)
                        reclaimableBytes += entity.reclaimableBytes
                    }
                }

                let entityIDs = sortedBucket.map(\.entryID)
                groups.append(
                    SkillDedupeGroup(
                        groupID: makeGroupID(kind: .duplicateCopies, name: name, entityIDs: entityIDs),
                        name: name,
                        kind: .duplicateCopies,
                        entityIDs: entityIDs,
                        keptEntityID: finalKept.entryID,
                        removableEntityIDs: removableIDs,
                        switchedForDependents: switchedForDependents,
                        reclaimableBytes: reclaimableBytes
                    )
                )
            }

            if !divergentEntities.isEmpty {
                let sortedDivergent = sortEntitiesDeterministically(divergentEntities)
                for entity in sortedDivergent {
                    removableByEntryID[entity.entryID] = false
                }
                let entityIDs = sortedDivergent.map(\.entryID)
                groups.append(
                    SkillDedupeGroup(
                        groupID: makeGroupID(kind: .nameCollision, name: name, entityIDs: entityIDs),
                        name: name,
                        kind: .nameCollision,
                        entityIDs: entityIDs,
                        keptEntityID: nil,
                        removableEntityIDs: [],
                        switchedForDependents: false,
                        reclaimableBytes: 0
                    )
                )
            }
        }

        // Rebuild entities with computed dependentMountCount, non-removable live mounts, and removable flag.
        let plannedEntities: [SkillEntity] = sortEntitiesDeterministically(scan.entities).map { entity in
            let normalizedMounts = entity.mounts.map { mount in
                SkillMount(
                    entryID: mount.entryID,
                    sourceID: mount.sourceID,
                    clientID: mount.clientID,
                    name: mount.name,
                    path: mount.path,
                    targetPath: mount.targetPath,
                    trust: mount.trust,
                    allowsCleanup: mount.allowsCleanup,
                    removable: false
                )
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
                mounts: normalizedMounts,
                dependentMountCount: normalizedMounts.count,
                depsMissing: entity.depsMissing,
                depsUnknown: entity.depsUnknown,
                removable: removableByEntryID[entity.entryID] ?? false
            )
        }

        // Rebuild unlinked mounts with platform- and trust-aware removable flag.
        let plannedUnlinkedMounts: [UnlinkedSkillMount] = scan.unlinkedMounts
            .sorted { lhs, rhs in
                if lhs.path != rhs.path {
                    return lhs.path.utf8.lexicographicallyPrecedes(rhs.path.utf8)
                }
                if lhs.clientID != rhs.clientID {
                    return lhs.clientID.utf8.lexicographicallyPrecedes(rhs.clientID.utf8)
                }
                return lhs.entryID.utf8.lexicographicallyPrecedes(rhs.entryID.utf8)
            }
            .map { mount in
                let isRemovable: Bool
                switch mount.kind {
                case .unresolved:
                    isRemovable = false
                case .dangling:
                    let sourceAllowsCleanup = sourceAllowsCleanupByID[mount.sourceID] ?? mount.allowsCleanup
                    isRemovable = platform != .windows && sourceAllowsCleanup && mount.allowsCleanup
                }
                return UnlinkedSkillMount(
                    entryID: mount.entryID,
                    sourceID: mount.sourceID,
                    clientID: mount.clientID,
                    name: mount.name,
                    path: mount.path,
                    targetPath: mount.targetPath,
                    kind: mount.kind,
                    trust: mount.trust,
                    allowsCleanup: mount.allowsCleanup,
                    removable: isRemovable
                )
            }

        let sortedGroups = groups.sorted { lhs, rhs in
            if lhs.name != rhs.name {
                return lhs.name.utf8.lexicographicallyPrecedes(rhs.name.utf8)
            }
            if lhs.kind.rawValue != rhs.kind.rawValue {
                return lhs.kind.rawValue.utf8.lexicographicallyPrecedes(rhs.kind.rawValue.utf8)
            }
            return lhs.groupID.utf8.lexicographicallyPrecedes(rhs.groupID.utf8)
        }

        return InventorySnapshot(
            revision: revision,
            generatedAt: generatedAt,
            sources: sourceSummaries,
            rejectedSources: rejectedSources,
            skillEntities: plannedEntities,
            unlinkedMounts: plannedUnlinkedMounts,
            skillGroups: sortedGroups,
            mcpServers: mcpServers
        )
    }

    // MARK: - Keep-Rule Selection & Tie-Breakers

    private static func selectPreferredEntity(
        from entities: [SkillEntity],
        keepRule: SkillKeepRule
    ) -> SkillEntity {
        precondition(!entities.isEmpty, "selectPreferredEntity requires at least one entity")
        if entities.count == 1 {
            return entities[0]
        }

        switch keepRule {
        case .keepAgents:
            let agentsCandidates = entities.filter(isAgentsEntity)
            if !agentsCandidates.isEmpty {
                return selectByModifiedTime(from: agentsCandidates, preferLatest: true)
            }
            return selectByModifiedTime(from: entities, preferLatest: true)

        case .keepLatest:
            return selectByModifiedTime(from: entities, preferLatest: true)

        case .keepOldest:
            return selectByModifiedTime(from: entities, preferLatest: false)
        }
    }

    private static func selectByModifiedTime(
        from candidates: [SkillEntity],
        preferLatest: Bool
    ) -> SkillEntity {
        let extremeDate: Date
        let tiedCandidates: [SkillEntity]

        if preferLatest {
            extremeDate = candidates.map(\.modifiedAt).max()!
            tiedCandidates = candidates.filter {
                extremeDate.timeIntervalSince($0.modifiedAt) <= mtimeTieToleranceSeconds
            }
        } else {
            extremeDate = candidates.map(\.modifiedAt).min()!
            tiedCandidates = candidates.filter {
                $0.modifiedAt.timeIntervalSince(extremeDate) <= mtimeTieToleranceSeconds
            }
        }

        return tiedCandidates.min(by: precedesInTieBreak)!
    }

    /// Strict total-order tie-breaker per spec §3.4:
    /// `~/.agents/skills` > shortest path > UTF-8 lexicographically smallest path > `entryID`.
    private static func precedesInTieBreak(_ lhs: SkillEntity, _ rhs: SkillEntity) -> Bool {
        let lhsIsAgents = isAgentsEntity(lhs)
        let rhsIsAgents = isAgentsEntity(rhs)
        if lhsIsAgents != rhsIsAgents {
            return lhsIsAgents
        }
        let lhsLen = lhs.path.utf8.count
        let rhsLen = rhs.path.utf8.count
        if lhsLen != rhsLen {
            return lhsLen < rhsLen
        }
        if lhs.path != rhs.path {
            return lhs.path.utf8.lexicographicallyPrecedes(rhs.path.utf8)
        }
        return lhs.entryID.utf8.lexicographicallyPrecedes(rhs.entryID.utf8)
    }

    private static func isAgentsEntity(_ entity: SkillEntity) -> Bool {
        if entity.clientID == InventorySourceCatalog.sharedLibraryClientID {
            return true
        }
        let normalized = PlatformPath.normalize(entity.path).lowercased()
        return normalized.contains("/.agents/skills/")
    }

    // MARK: - Deterministic Ordering & IDs

    private static func sortEntitiesDeterministically(_ entities: [SkillEntity]) -> [SkillEntity] {
        entities.sorted { lhs, rhs in
            if lhs.path != rhs.path {
                return lhs.path.utf8.lexicographicallyPrecedes(rhs.path.utf8)
            }
            if lhs.clientID != rhs.clientID {
                return lhs.clientID.utf8.lexicographicallyPrecedes(rhs.clientID.utf8)
            }
            return lhs.entryID.utf8.lexicographicallyPrecedes(rhs.entryID.utf8)
        }
    }

    private static func makeGroupID(
        kind: SkillDedupeGroupKind,
        name: String,
        entityIDs: [String]
    ) -> String {
        let payload = "skill-group|\(kind.rawValue)|\(name)|\(entityIDs.joined(separator: ","))"
        return CoreSHA256.hexDigest(of: Data(payload.utf8))
    }
}
