#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

public enum InventoryCleanerError: Error, Equatable {
    /// Some IDs are unknown, not `removable`, empty, or duplicated. The payload lists the offending IDs (sorted).
    case invalidEntryIDs([String])
    /// A plan premise no longer holds (revision / kept copy / dependents). Nothing has been moved.
    case premiseFailed(reason: String, message: LocalizedMessage)
}

/// Immutable, token-bound plan produced by `preview` and consumed by `execute`.
public struct PreparedInventoryCleanup: Sendable {
    public let token: String
    public let revision: Int
    public let sortedEntryIDs: [String]
    public let plan: InventoryCleanupPlan

    struct PreparedEntry: Sendable {
        let entryID: String
        let groupID: String
        let url: URL
        let kind: PlannedRemovalKind
        let bytes: Int64
        let expectedContentHash: String?
        let expectedLinkTarget: String?
        let capturedSnapshot: FileCleanupSnapshot?
    }

    let preparedEntries: [PreparedEntry]

    init(token: String, revision: Int, sortedEntryIDs: [String], plan: InventoryCleanupPlan, preparedEntries: [PreparedEntry]) {
        self.token = token
        self.revision = revision
        self.sortedEntryIDs = sortedEntryIDs
        self.plan = plan
        self.preparedEntries = preparedEntries
    }
}

public struct InventoryCleaner: Sendable {
    public static let clientID = "inventory"
    public static let ruleID = "inventory.skill-dedupe"

    private let platform: any PlatformAdapter
    private let safetyGuard: SafetyGuard
    private let trashCleaner: TrashCleaner
    private let excludedItemStore: ExcludedItemStore?

    public init(
        platform: any PlatformAdapter,
        safetyGuard: SafetyGuard,
        trashCleaner: TrashCleaner,
        excludedItemStore: ExcludedItemStore? = nil
    ) {
        self.platform = platform
        self.safetyGuard = safetyGuard
        self.trashCleaner = trashCleaner
        self.excludedItemStore = excludedItemStore
    }

    // MARK: - Preview

    public func preview(
        entryIDs: [String],
        snapshot: InventorySnapshot,
        sources: [ResolvedInventorySource]
    ) throws -> PreparedInventoryCleanup {
        guard !entryIDs.isEmpty else { throw InventoryCleanerError.invalidEntryIDs([]) }
        var uniqueIDs: Set<String> = []
        uniqueIDs.reserveCapacity(entryIDs.count)
        var duplicateIDs: Set<String> = []
        for id in entryIDs {
            if !uniqueIDs.insert(id).inserted {
                duplicateIDs.insert(id)
            }
        }
        guard duplicateIDs.isEmpty else { throw InventoryCleanerError.invalidEntryIDs(duplicateIDs.sorted()) }

        let candidates = try eligibleCandidates(for: uniqueIDs, snapshot: snapshot)
        let exclusionSkipped = precheckExclusions(candidates: candidates)
        let exclusionSkippedIDs = Set(exclusionSkipped.map(\.entryID))
        let remainingIDs = Array(uniqueIDs.subtracting(exclusionSkippedIDs)).sorted()
        let skipped = exclusionSkipped + precheckSoftProtection(entryIDs: remainingIDs, snapshot: snapshot)
        let skippedIDs = Set(skipped.map(\.entryID))

        let preparedEntries: [PreparedInventoryCleanup.PreparedEntry] = candidates
            .filter { !skippedIDs.contains($0.entryID) }
            .map { candidate in
                let url = URL(fileURLWithPath: candidate.path)
                return PreparedInventoryCleanup.PreparedEntry(
                    entryID: candidate.entryID,
                    groupID: candidate.groupID,
                    url: url,
                    kind: candidate.kind,
                    bytes: candidate.bytes,
                    expectedContentHash: candidate.kind == .duplicateCopy ? candidate.contentHash : nil,
                    expectedLinkTarget: candidate.kind == .danglingMount ? platform.readLink(at: url) : nil,
                    capturedSnapshot: FileCleanupSnapshot.capture(at: url, platform: platform)
                )
            }
        let removals = preparedEntries.map {
            PlannedRemoval(entryID: $0.entryID, groupID: $0.groupID, path: PlatformPath.fileSystemPath(for: $0.url), kind: $0.kind, bytes: $0.bytes)
        }
        let groups = buildGroups(for: removals, snapshot: snapshot)
        let plan = InventoryCleanupPlan(
            revision: snapshot.revision,
            groups: groups,
            removals: removals,
            skipped: skipped,
            totalBytes: removals.map(\.bytes).reduce(0, +)
        )
        return PreparedInventoryCleanup(
            token: UUID().uuidString,
            revision: snapshot.revision,
            sortedEntryIDs: Array(uniqueIDs).sorted(),
            plan: plan,
            preparedEntries: preparedEntries
        )
    }

    /// Top-level hard-protection & database pre-check (the directory itself + its direct children only, non-recursive).
    /// Reports entries `TrashCleaner` would reject under `.skillCopy` so the UI can show them before confirmation.
    /// This is informational: `TrashCleaner` still runs its full recursive check at execute time.
    public func precheckSoftProtection(entryIDs: [String], snapshot: InventorySnapshot) -> [SkippedRemoval] {
        let entitiesByID = Dictionary(snapshot.skillEntities.map { ($0.entryID, $0) }, uniquingKeysWith: { first, _ in first })
        var skipped: [SkippedRemoval] = []
        for id in entryIDs {
            guard let entity = entitiesByID[id], entity.removable else { continue }
            let url = URL(fileURLWithPath: entity.path, isDirectory: true)
            let dirDecision = safetyGuard.validateSkillCopyEntry(url: url, isDirectory: true)
            if let reason = dirDecision.blockReason {
                skipped.append(SkippedRemoval(entryID: id, path: entity.path, reason: reason,
                                              reasonMessage: LocalizedMessage(key: "inventory.cleanup.softProtected",
                                                                              params: ["reason": dirDecision.nestedParam(fallback: reason)])))
                continue
            }
            for child in (try? platform.contentsOfDirectory(at: url)) ?? [] {
                let isDir = (try? platform.identity(at: child))?.kind == .directory
                let childDecision = safetyGuard.validateSkillCopyEntry(url: child, isDirectory: isDir)
                if let reason = childDecision.blockReason {
                    skipped.append(SkippedRemoval(entryID: id, path: entity.path,
                                                  reason: "\(child.lastPathComponent): \(reason)",
                                                  reasonMessage: LocalizedMessage(key: "inventory.cleanup.softProtectedChild",
                                                                                  params: ["name": .string(child.lastPathComponent),
                                                                                           "reason": childDecision.nestedParam(fallback: reason)])))
                    break
                }
            }
        }
        return skipped
    }

    // MARK: - Execute

    /// Re-verifies the plan and performs the cleanup.
    /// A-class (premise) failures throw before any file moves; B-class (per-item drift) failures are reported
    /// through `CleanupResult.failedItems` while the remaining items proceed.
    public func execute(
        _ prepared: PreparedInventoryCleanup,
        snapshot: InventorySnapshot,
        sources: [ResolvedInventorySource]
    ) throws -> CleanupResult {
        // A1: revision must match the snapshot the plan was built from.
        guard prepared.revision == snapshot.revision else {
            throw InventoryCleanerError.premiseFailed(
                reason: "盘点结果已更新，请重新预览",
                message: LocalizedMessage(key: "inventory.cleanup.staleRevision")
            )
        }

        // A2: targeted re-verification — check only the kept copies referenced by this plan
        // (avoids hashing every unrelated skill across all roots).
        let entitiesByID = Dictionary(snapshot.skillEntities.map { ($0.entryID, $0) }, uniquingKeysWith: { first, _ in first })
        var keptEntityKeys: Set<SkillEntityKey> = []
        for group in prepared.plan.groups {
            guard let plannedKept = entitiesByID[group.keptEntryID] else {
                throw InventoryCleanerError.premiseFailed(
                    reason: "保留项已不存在，请重新盘点",
                    message: LocalizedMessage(key: "inventory.cleanup.keptVanished")
                )
            }
            let keptURL = URL(fileURLWithPath: plannedKept.path, isDirectory: true)
            guard let keptIdentity = try? platform.identity(at: keptURL), keptIdentity.kind == .directory else {
                throw InventoryCleanerError.premiseFailed(
                    reason: "保留项已不存在，请重新盘点",
                    message: LocalizedMessage(key: "inventory.cleanup.keptVanished")
                )
            }
            let currentKey = SkillEntityKey(
                volumeID: keptIdentity.volumeID,
                fileID: keptIdentity.fileID,
                fileIDHigh: keptIdentity.fileIDHigh
            )
            let metrics = SkillInventoryScanner.computeDirectoryMetrics(rootURL: keptURL, platform: platform, isCancelled: { false })
            if currentKey != plannedKept.entityKey || metrics.contentHash != plannedKept.contentHash {
                throw InventoryCleanerError.premiseFailed(
                    reason: "保留项内容已变化，请重新盘点",
                    message: LocalizedMessage(key: "inventory.cleanup.keptChanged")
                )
            }
            keptEntityKeys.insert(currentKey)
        }

        // Defense-in-depth: never trash a removal candidate that resolves to the same physical inode as a kept copy.
        for entry in prepared.preparedEntries where entry.kind == .duplicateCopy {
            if let candidateEntity = entitiesByID[entry.entryID],
               keptEntityKeys.contains(candidateEntity.entityKey) {
                throw InventoryCleanerError.premiseFailed(
                    reason: "候选副本与保留项指向同一物理目录，请重新盘点",
                    message: LocalizedMessage(key: "inventory.cleanup.keptChanged")
                )
            }
            if let liveIdentity = try? platform.identity(at: entry.url) {
                let liveKey = SkillEntityKey(
                    volumeID: liveIdentity.volumeID,
                    fileID: liveIdentity.fileID,
                    fileIDHigh: liveIdentity.fileIDHigh
                )
                if keptEntityKeys.contains(liveKey) {
                    throw InventoryCleanerError.premiseFailed(
                        reason: "候选副本与保留项指向同一物理目录，请重新盘点",
                        message: LocalizedMessage(key: "inventory.cleanup.keptChanged")
                    )
                }
            }
        }

        // A3: lightweight symlink-only scan across all declared skills roots to verify every
        // planned duplicate-copy removal still has zero dependent mounts (zero file reads / hashing).
        let removalTargetKeys = Set(
            prepared.preparedEntries
                .filter { $0.kind == .duplicateCopy }
                .compactMap { entitiesByID[$0.entryID]?.entityKey }
        )
        if !removalTargetKeys.isEmpty && hasDependentMount(pointingTo: removalTargetKeys, in: sources) {
            throw InventoryCleanerError.premiseFailed(
                reason: "候选副本已被其他挂载依赖，请重新盘点",
                message: LocalizedMessage(key: "inventory.cleanup.dependentAppeared")
            )
        }

        // B-class: per-item drift → skip that item only.
        // B4 reuses `skillMountRootKeys`: a removable real-dir candidate always originates from an `allowsCleanup` source.
        let declaredRootKeys = SafetyGuard.skillMountRootKeys(from: sources, platform: platform)
        var items: [CleanableItem] = []
        var failures: [CleanupFailure] = []
        var liveReclaimableBytesByItemID: [String: Int64] = [:]
        for entry in prepared.preparedEntries {
            let item = makeCleanableItem(for: entry)
            switch verifyItemDrift(entry, declaredRootKeys: declaredRootKeys) {
            case let .drifted(reason, message):
                failures.append(CleanupFailure(item: item, reason: reason, reasonMessage: message))
            case let .ok(liveReclaimableBytes):
                if let liveReclaimableBytes {
                    liveReclaimableBytesByItemID[item.id] = liveReclaimableBytes
                }
                items.append(item)
            }
        }

        let base = trashCleaner.trash(items: items, excludedItemStore: excludedItemStore)
        // Symlink removals free no user disk space (lstat reports the target-path string length),
        // and duplicate copies with hard-linked files only reclaim non-shared bytes.
        let adjustedTrashed = base.trashedItems.map { record -> TrashedItemRecord in
            if record.item.safetyProfile == .skillMount {
                return TrashedItemRecord(item: record.item, resultingTrashURL: record.resultingTrashURL, trashedBytes: 0)
            }
            if record.item.safetyProfile == .skillCopy,
               let liveReclaimableBytes = liveReclaimableBytesByItemID[record.item.id] {
                return TrashedItemRecord(item: record.item, resultingTrashURL: record.resultingTrashURL, trashedBytes: liveReclaimableBytes)
            }
            return record
        }
        let freedBytes = adjustedTrashed.reduce(Int64(0)) { $0 + $1.trashedBytes }
        return CleanupResult(
            trashedItems: adjustedTrashed,
            skippedProtectedItems: base.skippedProtectedItems,
            failedItems: base.failedItems + failures,
            freedBytes: freedBytes,
            completedAt: base.completedAt,
            sessionGuard: base.sessionGuard
        )
    }

    // MARK: - Private

    private func precheckExclusions(candidates: [Candidate]) -> [SkippedRemoval] {
        guard let excludedItemStore else { return [] }
        let matcher: ExcludedItemMatcher
        do {
            let records = try excludedItemStore.loadChecked()
            matcher = ExcludedItemMatcher(records: records, caseInsensitive: platform.pathsAreCaseInsensitive)
        } catch {
            return candidates.map { candidate in
                SkippedRemoval(
                    entryID: candidate.entryID,
                    path: candidate.path,
                    reason: "无法读取排除清单，为安全起见已跳过",
                    reasonMessage: LocalizedMessage(key: "core.cleanup.exclusionStoreReadFailed")
                )
            }
        }
        guard !matcher.isEmpty else { return [] }
        var skipped: [SkippedRemoval] = []
        for candidate in candidates {
            let isDir = candidate.kind == .duplicateCopy
            let url = URL(fileURLWithPath: candidate.path, isDirectory: isDir)
            if matcher.blocksCleanup(at: url, isDirectory: isDir) {
                skipped.append(SkippedRemoval(
                    entryID: candidate.entryID,
                    path: candidate.path,
                    reason: "已在排除清单中，已跳过",
                    reasonMessage: LocalizedMessage(key: "core.cleanup.excluded")
                ))
            }
        }
        return skipped
    }

    private struct Candidate {
        let entryID: String
        let groupID: String
        let path: String
        let kind: PlannedRemovalKind
        let bytes: Int64
        let contentHash: String?
    }

    private func eligibleCandidates(for ids: Set<String>, snapshot: InventorySnapshot) throws -> [Candidate] {
        var candidates: [Candidate] = []
        var invalid: [String] = []
        let entitiesByID = Dictionary(snapshot.skillEntities.map { ($0.entryID, $0) }, uniquingKeysWith: { first, _ in first })
        let unlinkedByID = Dictionary(snapshot.unlinkedMounts.map { ($0.entryID, $0) }, uniquingKeysWith: { first, _ in first })
        for id in ids.sorted() {
            if let entity = entitiesByID[id], entity.removable {
                guard let group = snapshot.skillGroups.first(where: { $0.kind == .duplicateCopies && $0.removableEntityIDs.contains(id) }) else {
                    invalid.append(id)
                    continue
                }
                if let keptID = group.keptEntityID,
                   let keptEntity = entitiesByID[keptID],
                   entity.entityKey == keptEntity.entityKey {
                    invalid.append(id)
                    continue
                }
                candidates.append(Candidate(entryID: id, groupID: group.groupID, path: entity.path, kind: .duplicateCopy,
                                            bytes: entity.reclaimableBytes, contentHash: entity.contentHash))
            } else if let mount = unlinkedByID[id], mount.kind == .dangling, mount.removable {
                candidates.append(Candidate(entryID: id, groupID: "dangling:\(id)", path: mount.path, kind: .danglingMount,
                                            bytes: 0, contentHash: nil))
            } else {
                invalid.append(id)
            }
        }
        guard invalid.isEmpty else { throw InventoryCleanerError.invalidEntryIDs(invalid) }
        return candidates
    }

    private func buildGroups(for removals: [PlannedRemoval], snapshot: InventorySnapshot) -> [PlanGroup] {
        let groupIDs = Set(removals.filter { $0.kind == .duplicateCopy }.map(\.groupID))
        let entitiesByID = Dictionary(snapshot.skillEntities.map { ($0.entryID, $0) }, uniquingKeysWith: { first, _ in first })
        return groupIDs.sorted().compactMap { groupID in
            guard let group = snapshot.skillGroups.first(where: { $0.groupID == groupID }),
                  let keptID = group.keptEntityID,
                  let keptPath = entitiesByID[keptID]?.path else { return nil }
            return PlanGroup(groupID: groupID, name: group.name, keptEntryID: keptID, keptPath: keptPath)
        }
    }

    private enum ItemDriftCheck {
        case ok(liveReclaimableBytes: Int64?)
        case drifted(reason: String, message: LocalizedMessage)
    }

    private func verifyItemDrift(
        _ entry: PreparedInventoryCleanup.PreparedEntry,
        declaredRootKeys: Set<String>
    ) -> ItemDriftCheck {
        let url = entry.url
        guard let identity = try? platform.identity(at: url) else {
            return .drifted(reason: "条目不存在或已被外部移除", message: LocalizedMessage(key: "core.cleanup.missingOrRemoved"))
        }
        // B4: still a direct child of a declared skills root, and parent itself is still a real directory (not swapped to a symlink).
        let parentURL = url.deletingLastPathComponent()
        let rawParentKey = PlatformPath.comparisonKey(
            PlatformPath.normalize(parentURL),
            caseInsensitive: platform.pathsAreCaseInsensitive
        )
        let normParentKey = PlatformPath.comparisonKey(
            PlatformPath.normalize(SafetyGuard.normalizeTempPath(parentURL, platform: platform)),
            caseInsensitive: platform.pathsAreCaseInsensitive
        )
        guard (declaredRootKeys.contains(rawParentKey) || declaredRootKeys.contains(normParentKey)),
              (try? platform.identity(at: parentURL))?.kind == .directory else {
            return .drifted(reason: "条目已不在 skills 根内，请重新盘点", message: LocalizedMessage(key: "inventory.cleanup.outsideRoot"))
        }
        switch entry.kind {
        case .duplicateCopy:
            guard identity.kind == .directory else {
                return .drifted(reason: "条目类型已变化，请重新盘点", message: LocalizedMessage(key: "inventory.cleanup.kindChanged"))
            }
            if let rootDrift = entry.capturedSnapshot?.rootIdentityChangeReason(at: url, platform: platform) {
                return .drifted(reason: rootDrift.reason, message: rootDrift.localized)
            }
            let metrics = SkillInventoryScanner.computeDirectoryMetrics(rootURL: url, platform: platform, isCancelled: { false })
            if let expected = entry.expectedContentHash, metrics.contentHash != expected {
                return .drifted(reason: "条目内容已变化，请重新盘点", message: LocalizedMessage(key: "core.cleanup.itemModified"))
            }
            return .ok(liveReclaimableBytes: metrics.reclaimableBytes)
        case .danglingMount:
            guard identity.kind == .symlink else {
                return .drifted(reason: "条目类型已变化，请重新盘点", message: LocalizedMessage(key: "inventory.cleanup.kindChanged"))
            }
            // B2: readlink target must be unchanged and still genuinely missing (explicit PlatformFileError.notFound).
            guard let target = platform.readLink(at: url), !target.isEmpty,
                  target == entry.expectedLinkTarget else {
                return .drifted(reason: "悬空链接目标已变化，请重新盘点", message: LocalizedMessage(key: "inventory.cleanup.linkTargetChanged"))
            }
            let resolved = SafetyGuard.resolveSingleHopLinkTarget(rawTarget: target, linkURL: url)
            do {
                _ = try platform.identity(at: resolved)
                return .drifted(reason: "悬空链接目标已变化，请重新盘点", message: LocalizedMessage(key: "inventory.cleanup.linkTargetChanged"))
            } catch PlatformFileError.notFound {
                // genuinely dangling
            } catch {
                return .drifted(reason: "悬空链接目标已变化，请重新盘点", message: LocalizedMessage(key: "inventory.cleanup.linkTargetChanged"))
            }
            if let rootDrift = entry.capturedSnapshot?.rootIdentityChangeReason(at: url, platform: platform) {
                return .drifted(reason: rootDrift.reason, message: rootDrift.localized)
            }
            return .ok(liveReclaimableBytes: nil)
        }
    }

    /// Lightweight A3 check: inspects direct-child symlinks/reparse points across all declared
    /// `skillsRoot` sources without reading or hashing any skill directory contents.
    private func hasDependentMount(
        pointingTo targetEntityKeys: Set<SkillEntityKey>,
        in sources: [ResolvedInventorySource]
    ) -> Bool {
        for source in sources where source.kind == .skillsRoot {
            guard let children = try? platform.contentsOfDirectory(at: source.url) else { continue }
            for childURL in children {
                guard let childIdentity = try? platform.identity(at: childURL),
                      childIdentity.kind.isLinkOrReparsePoint,
                      let rawTarget = platform.readLink(at: childURL),
                      !rawTarget.isEmpty else {
                    continue
                }
                let targetURL = SafetyGuard.resolveSingleHopLinkTarget(rawTarget: rawTarget, linkURL: childURL)
                guard let targetIdentity = try? platform.identity(at: targetURL),
                      targetIdentity.kind == .directory else {
                    continue
                }
                let key = SkillEntityKey(
                    volumeID: targetIdentity.volumeID,
                    fileID: targetIdentity.fileID,
                    fileIDHigh: targetIdentity.fileIDHigh
                )
                if targetEntityKeys.contains(key) {
                    return true
                }
            }
        }
        return false
    }

    private func makeCleanableItem(for entry: PreparedInventoryCleanup.PreparedEntry) -> CleanableItem {
        CleanableItem(
            clientID: Self.clientID,
            clientName: "技能与 MCP",
            ruleID: Self.ruleID,
            displayName: entry.url.lastPathComponent,
            fileName: entry.url.lastPathComponent,
            url: entry.url,
            category: .custom,
            recommendation: .reviewSuggested,
            safetyNote: "",
            sizeBytes: entry.bytes,
            fileCount: 0,
            modifiedAt: Date(),
            isDirectory: entry.kind == .duplicateCopy,
            cleanupSnapshot: entry.capturedSnapshot,
            displayNameMessage: LocalizedMessage(key: "inventory.cleanup.displayName", params: ["name": .string(entry.url.lastPathComponent)]),
            safetyProfile: entry.kind == .danglingMount ? .skillMount : .skillCopy
        )
    }
}
