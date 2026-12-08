#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Output produced by a single read-only `SkillInventoryScanner.scan` run.
public struct SkillScanOutput: Equatable, Sendable {
    public let entities: [SkillEntity]
    public let unlinkedMounts: [UnlinkedSkillMount]
    public let sourceStatuses: [String: InventorySourceStatus]
    /// entryID → frontmatter `metadata.requires.bins`（已清洗）。scanner 不探测，只负责解析。
    public let requiresBinsByEntryID: [String: [String]]

    public init(
        entities: [SkillEntity],
        unlinkedMounts: [UnlinkedSkillMount],
        sourceStatuses: [String: InventorySourceStatus],
        requiresBinsByEntryID: [String: [String]] = [:]
    ) {
        self.entities = entities
        self.unlinkedMounts = unlinkedMounts
        self.sourceStatuses = sourceStatuses
        self.requiresBinsByEntryID = requiresBinsByEntryID
    }
}

/// Read-only scanner for validated `skillsRoot` inventory sources.
///
/// Enumerates direct children of each `skillsRoot` (never recursing into symlink targets),
/// parses capped `SKILL.md` frontmatter, computes deterministic content hashes including
/// child symlink targets, tracks hard-linked shared bytes via `linkCount`, and marks
/// `~/.agents/skills` entries listed in `~/.agents/.skill-lock.json`.
public enum SkillInventoryScanner {
    private static let maxFrontmatterBytes = 4 * 1024
    private static let maxLockFileBytes = 2 * 1024 * 1024
    private static let readChunkSize = 64 * 1024
    private static let maxDirectoryDepth = 32
    private static let maxDirectoryFileCount = 20_000
    private static let maxDirectoryHashedBytes: Int64 = 256 * 1024 * 1024

    private struct DirMetricsCacheKey: Hashable {
        let volumeID: UInt64
        let fileID: UInt64
        let fileIDHigh: UInt64
        let modifiedTimestamp: FileTimestamp
    }

    struct DirMetrics {
        let sizeBytes: Int64
        let reclaimableBytes: Int64
        let sharedBytes: Int64
        let fileCount: Int
        let contentHash: String
    }

    private struct FrontmatterMetadata {
        let name: String?
        let description: String?
        let version: String?
        let requiresBins: [String]
    }

    private struct HashEntry {
        let relPath: String
        let kind: String
        let digest: String
    }

    private struct PendingMount {
        let targetKey: SkillEntityKey
        let targetURL: URL
        let targetIdentity: FileIdentity
        let mount: SkillMount
    }

    private struct EntityRecord {
        let entity: SkillEntity
        var mounts: [SkillMount]
    }

    private struct SkillLockDocument: Decodable {
        let skills: [String: IgnoreJSONValue]?
    }

    private struct IgnoreJSONValue: Decodable {
        init(from decoder: Decoder) throws {}
    }

    /// Scans all `skillsRoot` sources in `sources` and returns discovered entities, unlinked mounts, and per-source statuses.
    public static func scan(
        sources: [ResolvedInventorySource],
        platform: any PlatformAdapter,
        safetyGuard: SafetyGuard? = nil,
        isCancelled: () -> Bool = { false }
    ) -> SkillScanOutput {
        let guardPolicy = safetyGuard ?? SafetyGuard(platform: platform, homeDirectory: platform.homeDirectory)
        let lockSkillNames = readSkillLockNames(platform: platform)
        let rawAgentsSkillsURL = platform.homeDirectory
            .appendingPathComponent(".agents", isDirectory: true)
            .appendingPathComponent("skills", isDirectory: true)
        let resolvedAgentsSkillsURL = platform.resolveSymlinks(at: platform.homeDirectory)
            .appendingPathComponent(".agents", isDirectory: true)
            .appendingPathComponent("skills", isDirectory: true)
        let agentsSkillsComparisonKeys: Set<String> = [
            PlatformPath.comparisonKey(
                PlatformPath.normalize(rawAgentsSkillsURL),
                caseInsensitive: platform.pathsAreCaseInsensitive
            ),
            PlatformPath.comparisonKey(
                PlatformPath.normalize(resolvedAgentsSkillsURL),
                caseInsensitive: platform.pathsAreCaseInsensitive
            )
        ]

        var sourceStatuses: [String: InventorySourceStatus] = [:]
        var records: [EntityRecord] = []
        var recordIndexByKey: [SkillEntityKey: Int] = [:]
        var pendingMounts: [PendingMount] = []
        var unlinkedMounts: [UnlinkedSkillMount] = []
        var metricsCache: [DirMetricsCacheKey: DirMetrics] = [:]
        var requiresBinsByEntryID: [String: [String]] = [:]

        for source in sources where source.kind == .skillsRoot {
            if isCancelled() {
                break
            }

            let rootIdentity: FileIdentity
            do {
                rootIdentity = try platform.identity(at: source.url)
            } catch PlatformFileError.notFound {
                sourceStatuses[source.sourceID] = .empty
                continue
            } catch {
                sourceStatuses[source.sourceID] = .unreadable
                continue
            }

            guard rootIdentity.kind == .directory else {
                sourceStatuses[source.sourceID] = .unreadable
                continue
            }

            let children: [URL]
            do {
                children = try platform.contentsOfDirectory(at: source.url)
            } catch PlatformFileError.notFound {
                sourceStatuses[source.sourceID] = .empty
                continue
            } catch {
                sourceStatuses[source.sourceID] = .unreadable
                continue
            }

            let sortedChildren = children.sorted { lhs, rhs in
                PlatformPath.normalize(lhs).utf8.lexicographicallyPrecedes(PlatformPath.normalize(rhs).utf8)
            }

            var discoveredCount = 0

            for childURL in sortedChildren {
                if isCancelled() {
                    break
                }

                guard let childIdentity = try? platform.identity(at: childURL) else {
                    continue
                }

                switch childIdentity.kind {
                case .directory:
                    discoveredCount += 1
                    let childEntityKey = SkillEntityKey(
                        volumeID: childIdentity.volumeID,
                        fileID: childIdentity.fileID,
                        fileIDHigh: childIdentity.fileIDHigh
                    )
                    guard recordIndexByKey[childEntityKey] == nil else {
                        continue
                    }
                    let built = buildSkillEntity(
                        dirURL: childURL,
                        dirIdentity: childIdentity,
                        sourceID: source.sourceID,
                        clientID: source.clientID,
                        trust: source.trust,
                        allowsCleanup: source.allowsCleanup,
                        agentsSkillsComparisonKeys: agentsSkillsComparisonKeys,
                        lockSkillNames: lockSkillNames,
                        platform: platform,
                        metricsCache: &metricsCache,
                        isCancelled: isCancelled
                    )
                    recordIndexByKey[built.entity.entityKey] = records.count
                    records.append(EntityRecord(entity: built.entity, mounts: []))
                    requiresBinsByEntryID[built.entity.entryID] = built.requiresBins

                case .symlink, .reparsePoint:
                    discoveredCount += 1
                    let childNorm = PlatformPath.normalize(childURL)
                    let entryID = makeEntryID(clientID: source.clientID, normalizedPath: childNorm)
                    let mountName = childURL.lastPathComponent

                    guard let rawTarget = platform.readLink(at: childURL), !rawTarget.isEmpty else {
                        unlinkedMounts.append(
                            UnlinkedSkillMount(
                                entryID: entryID,
                                sourceID: source.sourceID,
                                clientID: source.clientID,
                                name: mountName,
                                path: childNorm,
                                targetPath: nil,
                                kind: .unresolved,
                                trust: source.trust,
                                allowsCleanup: source.allowsCleanup
                            )
                        )
                        continue
                    }

                    let targetURL = SafetyGuard.resolveSingleHopLinkTarget(rawTarget: rawTarget, linkURL: childURL)
                    let targetNorm = PlatformPath.normalize(targetURL)

                    let targetIdentity: FileIdentity
                    do {
                        targetIdentity = try platform.identity(at: targetURL)
                    } catch PlatformFileError.notFound {
                        unlinkedMounts.append(
                            UnlinkedSkillMount(
                                entryID: entryID,
                                sourceID: source.sourceID,
                                clientID: source.clientID,
                                name: mountName,
                                path: childNorm,
                                targetPath: targetNorm,
                                kind: .dangling,
                                trust: source.trust,
                                allowsCleanup: source.allowsCleanup
                            )
                        )
                        continue
                    } catch {
                        unlinkedMounts.append(
                            UnlinkedSkillMount(
                                entryID: entryID,
                                sourceID: source.sourceID,
                                clientID: source.clientID,
                                name: mountName,
                                path: childNorm,
                                targetPath: targetNorm,
                                kind: .unresolved,
                                trust: source.trust,
                                allowsCleanup: source.allowsCleanup
                            )
                        )
                        continue
                    }

                    if targetIdentity.kind.isLinkOrReparsePoint
                        || targetIdentity.kind != .directory
                        || hasSymlinkedAncestor(of: targetURL, platform: platform) {
                        unlinkedMounts.append(
                            UnlinkedSkillMount(
                                entryID: entryID,
                                sourceID: source.sourceID,
                                clientID: source.clientID,
                                name: mountName,
                                path: childNorm,
                                targetPath: targetNorm,
                                kind: .unresolved,
                                trust: source.trust,
                                allowsCleanup: source.allowsCleanup
                            )
                        )
                        continue
                    }

                    let mount = SkillMount(
                        entryID: entryID,
                        sourceID: source.sourceID,
                        clientID: source.clientID,
                        name: mountName,
                        path: childNorm,
                        targetPath: targetNorm,
                        trust: source.trust,
                        allowsCleanup: source.allowsCleanup
                    )
                    let targetKey = SkillEntityKey(
                        volumeID: targetIdentity.volumeID,
                        fileID: targetIdentity.fileID,
                        fileIDHigh: targetIdentity.fileIDHigh
                    )
                    pendingMounts.append(
                        PendingMount(
                            targetKey: targetKey,
                            targetURL: targetURL,
                            targetIdentity: targetIdentity,
                            mount: mount
                        )
                    )

                case .regular, .fifo, .socket, .device, .other:
                    continue
                }
            }

            sourceStatuses[source.sourceID] = discoveredCount == 0 ? .empty : .ok
        }

        // Attach resolved mounts to their target entities (order-independent across sources).
        let sortedPendingMounts = pendingMounts.sorted { lhs, rhs in
            if lhs.mount.clientID != rhs.mount.clientID {
                return lhs.mount.clientID.utf8.lexicographicallyPrecedes(rhs.mount.clientID.utf8)
            }
            return lhs.mount.path.utf8.lexicographicallyPrecedes(rhs.mount.path.utf8)
        }
        for pending in sortedPendingMounts {
            if let existingIndex = recordIndexByKey[pending.targetKey] {
                records[existingIndex].mounts.append(pending.mount)
            } else {
                // Target is a valid real directory outside any declared skillsRoot.
                // Enforce SafetyGuard before traversing or hashing external symlink targets so a
                // symlink inside a skillsRoot cannot escape into system, home, personal, or cloud dirs.
                guard guardPolicy.validateRepoScanRoot(pending.targetURL).isAllowed else {
                    unlinkedMounts.append(
                        UnlinkedSkillMount(
                            entryID: pending.mount.entryID,
                            sourceID: pending.mount.sourceID,
                            clientID: pending.mount.clientID,
                            name: pending.mount.name,
                            path: pending.mount.path,
                            targetPath: pending.mount.targetPath,
                            kind: .unresolved,
                            trust: pending.mount.trust,
                            allowsCleanup: pending.mount.allowsCleanup
                        )
                    )
                    continue
                }
                // Surface it as an entity with allowsCleanup: false so the mount is preserved safely.
                let built = buildSkillEntity(
                    dirURL: pending.targetURL,
                    dirIdentity: pending.targetIdentity,
                    sourceID: pending.mount.sourceID,
                    clientID: pending.mount.clientID,
                    trust: pending.mount.trust,
                    allowsCleanup: false,
                    agentsSkillsComparisonKeys: agentsSkillsComparisonKeys,
                    lockSkillNames: lockSkillNames,
                    platform: platform,
                    metricsCache: &metricsCache,
                    isCancelled: isCancelled
                )
                let newIndex = records.count
                recordIndexByKey[pending.targetKey] = newIndex
                records.append(EntityRecord(entity: built.entity, mounts: [pending.mount]))
                requiresBinsByEntryID[built.entity.entryID] = built.requiresBins
            }
        }

        let finalEntities: [SkillEntity] = records.map { record in
            let sortedMounts = record.mounts.sorted { lhs, rhs in
                lhs.path.utf8.lexicographicallyPrecedes(rhs.path.utf8)
            }
            let e = record.entity
            return SkillEntity(
                entryID: e.entryID,
                sourceID: e.sourceID,
                clientID: e.clientID,
                entityKey: e.entityKey,
                name: e.name,
                description: e.description,
                version: e.version,
                path: e.path,
                sizeBytes: e.sizeBytes,
                reclaimableBytes: e.reclaimableBytes,
                sharedBytes: e.sharedBytes,
                fileCount: e.fileCount,
                modifiedAt: e.modifiedAt,
                contentHash: e.contentHash,
                trust: e.trust,
                allowsCleanup: e.allowsCleanup,
                managedByLock: e.managedByLock,
                mounts: sortedMounts,
                dependentMountCount: sortedMounts.count,
                depsMissing: e.depsMissing,
                depsUnknown: e.depsUnknown,
                removable: e.removable
            )
        }.sorted { lhs, rhs in
            if lhs.path != rhs.path {
                return lhs.path.utf8.lexicographicallyPrecedes(rhs.path.utf8)
            }
            return lhs.clientID.utf8.lexicographicallyPrecedes(rhs.clientID.utf8)
        }

        let sortedUnlinked = unlinkedMounts.sorted { lhs, rhs in
            if lhs.path != rhs.path {
                return lhs.path.utf8.lexicographicallyPrecedes(rhs.path.utf8)
            }
            return lhs.clientID.utf8.lexicographicallyPrecedes(rhs.clientID.utf8)
        }

        return SkillScanOutput(
            entities: finalEntities,
            unlinkedMounts: sortedUnlinked,
            sourceStatuses: sourceStatuses,
            requiresBinsByEntryID: requiresBinsByEntryID
        )
    }

    // MARK: - Entity Construction

    private static func buildSkillEntity(
        dirURL: URL,
        dirIdentity: FileIdentity,
        sourceID: String,
        clientID: String,
        trust: InventoryTrustTier,
        allowsCleanup: Bool,
        agentsSkillsComparisonKeys: Set<String>,
        lockSkillNames: Set<String>,
        platform: any PlatformAdapter,
        metricsCache: inout [DirMetricsCacheKey: DirMetrics],
        isCancelled: () -> Bool
    ) -> (entity: SkillEntity, requiresBins: [String]) {
        let normalizedPath = PlatformPath.normalize(dirURL)
        let entryID = makeEntryID(clientID: clientID, normalizedPath: normalizedPath)
        let entityKey = SkillEntityKey(
            volumeID: dirIdentity.volumeID,
            fileID: dirIdentity.fileID,
            fileIDHigh: dirIdentity.fileIDHigh
        )

        let dirName = dirURL.lastPathComponent
        let frontmatter = parseFrontmatter(in: dirURL, platform: platform)
        let name = frontmatter.name ?? dirName

        let cacheKey = DirMetricsCacheKey(
            volumeID: dirIdentity.volumeID,
            fileID: dirIdentity.fileID,
            fileIDHigh: dirIdentity.fileIDHigh,
            modifiedTimestamp: dirIdentity.modifiedTimestamp
        )
        let metrics: DirMetrics
        if let cached = metricsCache[cacheKey] {
            metrics = cached
        } else {
            let computed = computeDirectoryMetrics(
                rootURL: dirURL,
                platform: platform,
                isCancelled: isCancelled
            )
            if !isCancelled() {
                metricsCache[cacheKey] = computed
            }
            metrics = computed
        }

        let parentNorm = PlatformPath.normalize(dirURL.deletingLastPathComponent())
        let parentComparisonKey = PlatformPath.comparisonKey(
            parentNorm,
            caseInsensitive: platform.pathsAreCaseInsensitive
        )
        let isUnderAgentsSkills = agentsSkillsComparisonKeys.contains(parentComparisonKey)
        let normalizedDirName = platform.pathsAreCaseInsensitive ? dirName.lowercased() : dirName
        let normalizedName = platform.pathsAreCaseInsensitive ? name.lowercased() : name
        let managedByLock = isUnderAgentsSkills
            && (lockSkillNames.contains(normalizedDirName) || lockSkillNames.contains(normalizedName))

        return (
            SkillEntity(
                entryID: entryID,
                sourceID: sourceID,
                clientID: clientID,
                entityKey: entityKey,
                name: name,
                description: frontmatter.description,
                version: frontmatter.version,
                path: normalizedPath,
                sizeBytes: metrics.sizeBytes,
                reclaimableBytes: metrics.reclaimableBytes,
                sharedBytes: metrics.sharedBytes,
                fileCount: metrics.fileCount,
                modifiedAt: dirIdentity.modifiedAt,
                contentHash: metrics.contentHash,
                trust: trust,
                allowsCleanup: allowsCleanup,
                managedByLock: managedByLock
            ),
            frontmatter.requiresBins
        )
    }

    private static func makeEntryID(clientID: String, normalizedPath: String) -> String {
        CoreSHA256.hexDigest(of: Data("skill|\(clientID)|\(normalizedPath)".utf8))
    }

    // MARK: - Ancestor Check

    /// Returns `true` if any ancestor directory strictly between `platform.homeDirectory` (or root)
    /// and `targetURL` is a symlink or Windows reparse point.
    ///
    /// Stops at `platform.homeDirectory` when `targetURL` is inside home so macOS system symlinks
    /// above the home/sandbox root (such as `/var -> /private/var`) do not trigger false positives.
    private static func hasSymlinkedAncestor(of targetURL: URL, platform: any PlatformAdapter) -> Bool {
        let homeNorm = PlatformPath.normalize(platform.homeDirectory)
        let resolvedHomeNorm = PlatformPath.normalize(platform.resolveSymlinks(at: platform.homeDirectory))
        let homeKey = PlatformPath.comparisonKey(homeNorm, caseInsensitive: platform.pathsAreCaseInsensitive)
        let resolvedHomeKey = PlatformPath.comparisonKey(resolvedHomeNorm, caseInsensitive: platform.pathsAreCaseInsensitive)

        let targetNorm = PlatformPath.normalize(targetURL)
        var currentURL = targetURL.deletingLastPathComponent()
        var previousNorm = targetNorm

        while true {
            let currentNorm = PlatformPath.normalize(currentURL)
            if currentNorm == previousNorm || PlatformPath.isRoot(currentNorm) {
                break
            }
            let currentKey = PlatformPath.comparisonKey(currentNorm, caseInsensitive: platform.pathsAreCaseInsensitive)
            if currentKey == homeKey || currentKey == resolvedHomeKey {
                break
            }
            // Skip well-known macOS root-level system symlinks when target is outside home.
            if platform.platform == .macos,
               currentNorm == "/var" || currentNorm == "/tmp" || currentNorm == "/etc" {
                break
            }

            if let ancestorIdentity = try? platform.identity(at: currentURL),
               ancestorIdentity.kind.isLinkOrReparsePoint {
                return true
            }

            previousNorm = currentNorm
            currentURL = currentURL.deletingLastPathComponent()
        }

        return false
    }

    // MARK: - Content Hash & Directory Metrics

    static func computeDirectoryMetrics(
        rootURL: URL,
        platform: any PlatformAdapter,
        isCancelled: () -> Bool
    ) -> DirMetrics {
        var stack: [(url: URL, relPrefix: String, depth: Int)] = [(rootURL, "", 0)]
        var entries: [HashEntry] = []
        var sizeBytes: Int64 = 0
        var reclaimableBytes: Int64 = 0
        var sharedBytes: Int64 = 0
        var fileCount = 0
        var hashedBytes: Int64 = 0

        while let (currentURL, relPrefix, depth) = stack.popLast() {
            if isCancelled() || fileCount >= maxDirectoryFileCount {
                break
            }
            guard let children = try? platform.contentsOfDirectory(at: currentURL) else {
                continue
            }

            for childURL in children {
                if isCancelled() || fileCount >= maxDirectoryFileCount {
                    break
                }
                guard let identity = try? platform.identity(at: childURL) else {
                    continue
                }

                let name = childURL.lastPathComponent
                let relPath = relPrefix.isEmpty ? name : "\(relPrefix)/\(name)"

                switch identity.kind {
                case .directory:
                    if depth < maxDirectoryDepth {
                        stack.append((childURL, relPath, depth + 1))
                    }

                case .regular:
                    let fileDigest: String
                    if hashedBytes < maxDirectoryHashedBytes,
                       let reader = platform.openReadOnlyRegularFile(at: childURL) {
                        defer { reader.close() }
                        var hasher = CoreSHA256.Hasher()
                        while !isCancelled(),
                              hashedBytes < maxDirectoryHashedBytes,
                              let chunk = reader.read(upToCount: readChunkSize),
                              !chunk.isEmpty {
                            let remaining = maxDirectoryHashedBytes - hashedBytes
                            if Int64(chunk.count) <= remaining {
                                hasher.update(chunk)
                                hashedBytes += Int64(chunk.count)
                            } else {
                                hasher.update(chunk.prefix(Int(remaining)))
                                hashedBytes = maxDirectoryHashedBytes
                                break
                            }
                        }
                        fileDigest = hasher.finalizeHex()
                    } else {
                        fileDigest = ""
                    }
                    entries.append(HashEntry(relPath: relPath, kind: "file", digest: fileDigest))
                    fileCount += 1
                    sizeBytes += identity.size
                    if (identity.linkCount ?? 1) > 1 {
                        sharedBytes += identity.size
                    } else {
                        reclaimableBytes += identity.size
                    }

                case .symlink, .reparsePoint:
                    let linkTarget = platform.readLink(at: childURL) ?? ""
                    entries.append(HashEntry(relPath: relPath, kind: "symlink", digest: linkTarget))
                    fileCount += 1
                    sizeBytes += identity.size
                    if (identity.linkCount ?? 1) > 1 {
                        sharedBytes += identity.size
                    } else {
                        reclaimableBytes += identity.size
                    }

                case .fifo, .socket, .device, .other:
                    continue
                }
            }
        }

        entries.sort { lhs, rhs in
            lhs.relPath.utf8.lexicographicallyPrecedes(rhs.relPath.utf8)
        }

        var manifest = Data()
        for entry in entries {
            manifest.append(contentsOf: entry.relPath.utf8)
            manifest.append(0)
            manifest.append(contentsOf: entry.kind.utf8)
            manifest.append(0)
            manifest.append(contentsOf: entry.digest.utf8)
            manifest.append(0x0A)
        }

        return DirMetrics(
            sizeBytes: sizeBytes,
            reclaimableBytes: reclaimableBytes,
            sharedBytes: sharedBytes,
            fileCount: fileCount,
            contentHash: CoreSHA256.hexDigest(of: manifest)
        )
    }

    // MARK: - SKILL.md Frontmatter Parsing

    private static func parseFrontmatter(in dirURL: URL, platform: any PlatformAdapter) -> FrontmatterMetadata {
        let skillMDURL = dirURL.appendingPathComponent("SKILL.md", isDirectory: false)
        guard let reader = platform.openReadOnlyRegularFile(at: skillMDURL) else {
            return FrontmatterMetadata(name: nil, description: nil, version: nil, requiresBins: [])
        }

        let rawData = readAllData(from: reader, maxBytes: maxFrontmatterBytes)
        guard !rawData.isEmpty else {
            return FrontmatterMetadata(name: nil, description: nil, version: nil, requiresBins: [])
        }

        var text = String(decoding: rawData, as: UTF8.self)
        if text.hasPrefix("\u{FEFF}") {
            text.removeFirst()
        }
        text = text.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")

        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        guard let firstLine = lines.first,
              String(firstLine).trimmedHorizontalWhitespace() == "---" else {
            return FrontmatterMetadata(name: nil, description: nil, version: nil, requiresBins: [])
        }

        var frontmatterLines: [Substring] = []
        var foundClosingDelimiter = false
        for line in lines.dropFirst() {
            let trimmed = String(line).trimmedHorizontalWhitespace()
            if trimmed == "---" || trimmed == "..." {
                foundClosingDelimiter = true
                break
            }
            frontmatterLines.append(line)
        }

        guard foundClosingDelimiter else {
            return FrontmatterMetadata(name: nil, description: nil, version: nil, requiresBins: [])
        }

        var name: String?
        var description: String?
        var version: String?

        for line in frontmatterLines {
            guard let firstChar = line.first, firstChar != " ", firstChar != "\t", firstChar != "#" else {
                continue
            }
            guard let colonIndex = line.firstIndex(of: ":") else {
                continue
            }
            let key = String(line[..<colonIndex]).trimmedHorizontalWhitespace().lowercased()
            let rawValue = String(line[line.index(after: colonIndex)...]).trimmedHorizontalWhitespace()
            let cleanedValue = stripMatchingQuotes(rawValue)
            guard !cleanedValue.isEmpty else {
                continue
            }

            switch key {
            case "name":
                if name == nil { name = cleanedValue }
            case "description":
                if description == nil { description = cleanedValue }
            case "version":
                if version == nil { version = cleanedValue }
            default:
                break
            }
        }

        return FrontmatterMetadata(
            name: name,
            description: description,
            version: version,
            requiresBins: parseRequiresBins(frontmatterLines: frontmatterLines)
        )
    }

    /// 读取 `metadata.requires.bins` 行内数组。只追踪一层缩进关系：`requires:` 必须比 `metadata:` 深，`bins:` 必须比 `requires:` 深。
    /// 块式列表不支持（返回空）。含路径分隔符的元素被丢弃——`bins` 的语义是命令名。
    static func parseRequiresBins(frontmatterLines: [Substring]) -> [String] {
        var metadataIndent: Int?
        var requiresIndent: Int?

        for line in frontmatterLines {
            let indent = line.prefix(while: { $0 == " " || $0 == "\t" }).count
            let content = String(line.drop(while: { $0 == " " || $0 == "\t" })).trimmedWhitespaceAndNewlines()
            guard !content.isEmpty, !content.hasPrefix("#") else { continue }

            if let metadata = metadataIndent, indent <= metadata {
                metadataIndent = nil
                requiresIndent = nil
            } else if let requires = requiresIndent, indent <= requires {
                requiresIndent = nil
            }

            if metadataIndent == nil {
                if content == "metadata:" || content.hasPrefix("metadata:") {
                    metadataIndent = indent
                }
                continue
            }
            guard let metadata = metadataIndent, indent > metadata else { continue }

            if requiresIndent == nil {
                if content.hasPrefix("requires:") {
                    requiresIndent = indent
                }
                continue
            }
            guard let requires = requiresIndent, indent > requires else { continue }

            if content.hasPrefix("bins:") {
                let raw = String(content.dropFirst("bins:".count)).trimmedWhitespaceAndNewlines()
                return parseInlineStringArray(raw).filter { !$0.isEmpty && !$0.contains("/") && !$0.contains("\\") }
            }
        }
        return []
    }

    private static func parseInlineStringArray(_ raw: String) -> [String] {
        guard raw.hasPrefix("[") else { return [] }
        let afterOpen = raw.index(after: raw.startIndex)
        var quote: Character?
        var previous: Character = " "
        var closingIndex: String.Index?
        var idx = afterOpen
        while idx < raw.endIndex {
            let ch = raw[idx]
            if let open = quote {
                if ch == open && !(open == "\"" && previous == "\\") {
                    quote = nil
                }
            } else if ch == "\"" || ch == "'" {
                quote = ch
            } else if ch == "]" {
                closingIndex = idx
                break
            }
            previous = ch
            idx = raw.index(after: idx)
        }
        guard let end = closingIndex else { return [] }
        let body = String(raw[afterOpen..<end])
        if body.trimmedWhitespaceAndNewlines().isEmpty { return [] }
        return body
            .split(separator: ",")
            .map { stripSurroundingQuotes(String($0).trimmedWhitespaceAndNewlines()).trimmedWhitespaceAndNewlines() }
    }

    private static func stripSurroundingQuotes(_ value: String) -> String {
        var start = value.startIndex
        var end = value.endIndex
        while start < end && (value[start] == "\"" || value[start] == "'") {
            start = value.index(after: start)
        }
        while end > start {
            let prev = value.index(before: end)
            if value[prev] == "\"" || value[prev] == "'" {
                end = prev
            } else {
                break
            }
        }
        return String(value[start..<end])
    }

    private static func stripMatchingQuotes(_ value: String) -> String {
        guard value.count >= 2 else { return value }
        if (value.hasPrefix("\"") && value.hasSuffix("\""))
            || (value.hasPrefix("'") && value.hasSuffix("'")) {
            return String(value.dropFirst().dropLast()).trimmedHorizontalWhitespace()
        }
        return value
    }

    // MARK: - ~/.agents/.skill-lock.json

    private static func readSkillLockNames(platform: any PlatformAdapter) -> Set<String> {
        let lockURL = platform.homeDirectory
            .appendingPathComponent(".agents", isDirectory: true)
            .appendingPathComponent(".skill-lock.json", isDirectory: false)
        guard let reader = platform.openReadOnlyRegularFile(at: lockURL) else {
            return []
        }
        let data = readAllData(from: reader, maxBytes: maxLockFileBytes)
        guard !data.isEmpty,
              let doc = try? JSONDecoder().decode(SkillLockDocument.self, from: data),
              let skills = doc.skills else {
            return []
        }
        let keys = platform.pathsAreCaseInsensitive
            ? skills.keys.map { $0.lowercased() }
            : Array(skills.keys)
        return Set(keys)
    }

    private static func readAllData(from reader: any ReadOnlyFileReader, maxBytes: Int? = nil) -> Data {
        defer { reader.close() }
        var result = Data()
        while true {
            let count: Int
            if let maxBytes {
                let remaining = maxBytes - result.count
                if remaining <= 0 {
                    break
                }
                count = min(readChunkSize, remaining)
            } else {
                count = readChunkSize
            }
            guard let chunk = reader.read(upToCount: count), !chunk.isEmpty else {
                break
            }
            result.append(chunk)
        }
        return result
    }
}
