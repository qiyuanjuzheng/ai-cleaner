#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Trust level of a resolved inventory source, determining whether cleanup candidates may be proposed.
public enum InventoryTrustTier: String, Codable, Equatable, Hashable, Sendable {
    case builtIn
    case officialRegistry
    case localUnverified

    public var allowsCleanup: Bool {
        switch self {
        case .builtIn, .officialRegistry:
            return true
        case .localUnverified:
            return false
        }
    }
}

/// Read status reported for a resolved inventory source during scanning.
public enum InventorySourceStatus: String, Codable, Equatable, Hashable, Sendable {
    case ok
    case empty
    case unreadable
    case parseError
}

/// An inventory source that passed all three validation gates (structure, naming, location/node kind).
public struct ResolvedInventorySource: Codable, Equatable, Hashable, Sendable {
    public let sourceID: String
    public let clientID: String
    public let kind: InventorySourceKind
    public let url: URL
    public let format: MCPConfigFormat?
    public let servers: [String]
    public let trust: InventoryTrustTier
    public let allowsCleanup: Bool

    public init(
        sourceID: String,
        clientID: String,
        kind: InventorySourceKind,
        url: URL,
        format: MCPConfigFormat? = nil,
        servers: [String] = [],
        trust: InventoryTrustTier,
        allowsCleanup: Bool
    ) {
        self.sourceID = sourceID
        self.clientID = clientID
        self.kind = kind
        self.url = url
        self.format = format
        self.servers = servers
        self.trust = trust
        self.allowsCleanup = allowsCleanup
    }
}

/// An inventory source rejected by one of the three validation gates.
public struct RejectedInventorySource: Codable, Equatable, Hashable, Sendable {
    public let clientID: String
    public let kind: InventorySourceKind
    public let rawPath: String
    public let reason: String
    public let reasonMessage: LocalizedMessage

    public init(
        clientID: String,
        kind: InventorySourceKind,
        rawPath: String,
        reason: String,
        reasonMessage: LocalizedMessage
    ) {
        self.clientID = clientID
        self.kind = kind
        self.rawPath = rawPath
        self.reason = reason
        self.reasonMessage = reasonMessage
    }
}

/// Serialized source summary included in `InventorySnapshot` alongside its scan status.
public struct InventorySourceSummary: Codable, Equatable, Hashable, Sendable {
    public let sourceID: String
    public let clientID: String
    public let kind: InventorySourceKind
    public let path: String
    public let format: MCPConfigFormat?
    public let trust: InventoryTrustTier
    public let allowsCleanup: Bool
    public let status: InventorySourceStatus

    public init(
        sourceID: String,
        clientID: String,
        kind: InventorySourceKind,
        path: String,
        format: MCPConfigFormat? = nil,
        trust: InventoryTrustTier,
        allowsCleanup: Bool,
        status: InventorySourceStatus
    ) {
        self.sourceID = sourceID
        self.clientID = clientID
        self.kind = kind
        self.path = path
        self.format = format
        self.trust = trust
        self.allowsCleanup = allowsCleanup
        self.status = status
    }

    public init(from source: ResolvedInventorySource, status: InventorySourceStatus) {
        self.sourceID = source.sourceID
        self.clientID = source.clientID
        self.kind = source.kind
        self.path = PlatformPath.normalize(source.url)
        self.format = source.format
        self.trust = source.trust
        self.allowsCleanup = source.allowsCleanup
        self.status = status
    }
}

/// Stable on-disk identity key `(volumeID, fileID, fileIDHigh)` for a real skill directory.
public struct SkillEntityKey: Codable, Equatable, Hashable, Sendable {
    public let volumeID: UInt64
    public let fileID: UInt64
    public let fileIDHigh: UInt64

    public init(volumeID: UInt64, fileID: UInt64, fileIDHigh: UInt64 = 0) {
        self.volumeID = volumeID
        self.fileID = fileID
        self.fileIDHigh = fileIDHigh
    }
}

/// A symlink or junction mount in a skills root that resolves in one hop to an existing `SkillEntity`.
public struct SkillMount: Codable, Equatable, Hashable, Sendable {
    public let entryID: String
    public let sourceID: String
    public let clientID: String
    public let name: String
    public let path: String
    public let targetPath: String
    public let trust: InventoryTrustTier
    public let allowsCleanup: Bool
    public let removable: Bool

    public init(
        entryID: String,
        sourceID: String,
        clientID: String,
        name: String,
        path: String,
        targetPath: String,
        trust: InventoryTrustTier,
        allowsCleanup: Bool,
        removable: Bool = false
    ) {
        self.entryID = entryID
        self.sourceID = sourceID
        self.clientID = clientID
        self.name = name
        self.path = path
        self.targetPath = targetPath
        self.trust = trust
        self.allowsCleanup = allowsCleanup
        self.removable = removable
    }
}

/// Classification of a symlink/junction entry that does not resolve in one hop to a live skill directory.
public enum UnlinkedMountKind: String, Codable, Equatable, Hashable, Sendable {
    case dangling
    case unresolved
}

/// A dangling or unresolvable symlink/junction mount under a declared skills root.
public struct UnlinkedSkillMount: Codable, Equatable, Hashable, Sendable {
    public let entryID: String
    public let sourceID: String
    public let clientID: String
    public let name: String
    public let path: String
    public let targetPath: String?
    public let kind: UnlinkedMountKind
    public let trust: InventoryTrustTier
    public let allowsCleanup: Bool
    public let removable: Bool

    public init(
        entryID: String,
        sourceID: String,
        clientID: String,
        name: String,
        path: String,
        targetPath: String? = nil,
        kind: UnlinkedMountKind,
        trust: InventoryTrustTier,
        allowsCleanup: Bool,
        removable: Bool = false
    ) {
        self.entryID = entryID
        self.sourceID = sourceID
        self.clientID = clientID
        self.name = name
        self.path = path
        self.targetPath = targetPath
        self.kind = kind
        self.trust = trust
        self.allowsCleanup = allowsCleanup
        self.removable = removable
    }
}

/// A real skill directory discovered directly under a validated skills root.
public struct SkillEntity: Codable, Equatable, Hashable, Sendable {
    public let entryID: String
    public let sourceID: String
    public let clientID: String
    public let entityKey: SkillEntityKey
    public let name: String
    public let description: String?
    public let version: String?
    public let path: String
    public let sizeBytes: Int64
    public let reclaimableBytes: Int64
    public let sharedBytes: Int64
    public let fileCount: Int
    public let modifiedAt: Date
    public let contentHash: String
    public let trust: InventoryTrustTier
    public let allowsCleanup: Bool
    public let managedByLock: Bool
    public let mounts: [SkillMount]
    public let dependentMountCount: Int
    public let depsMissing: [String]
    public let depsUnknown: [String]
    public let removable: Bool

    public init(
        entryID: String,
        sourceID: String,
        clientID: String,
        entityKey: SkillEntityKey,
        name: String,
        description: String? = nil,
        version: String? = nil,
        path: String,
        sizeBytes: Int64,
        reclaimableBytes: Int64,
        sharedBytes: Int64,
        fileCount: Int,
        modifiedAt: Date,
        contentHash: String,
        trust: InventoryTrustTier,
        allowsCleanup: Bool,
        managedByLock: Bool = false,
        mounts: [SkillMount] = [],
        dependentMountCount: Int = 0,
        depsMissing: [String] = [],
        depsUnknown: [String] = [],
        removable: Bool = false
    ) {
        self.entryID = entryID
        self.sourceID = sourceID
        self.clientID = clientID
        self.entityKey = entityKey
        self.name = name
        self.description = description
        self.version = version
        self.path = path
        self.sizeBytes = sizeBytes
        self.reclaimableBytes = reclaimableBytes
        self.sharedBytes = sharedBytes
        self.fileCount = fileCount
        self.modifiedAt = modifiedAt
        self.contentHash = contentHash
        self.trust = trust
        self.allowsCleanup = allowsCleanup
        self.managedByLock = managedByLock
        self.mounts = mounts
        self.dependentMountCount = dependentMountCount
        self.depsMissing = depsMissing
        self.depsUnknown = depsUnknown
        self.removable = removable
    }
}

/// Deduplication classification of a group of related skill entities/mounts.
public enum SkillDedupeGroupKind: String, Codable, Equatable, Hashable, Sendable {
    case sharedMounts
    case duplicateCopies
    case nameCollision
    case standalone
}

/// Strategy for selecting which duplicate skill entity to keep before applying dependency protection.
public enum SkillKeepRule: String, Codable, Equatable, Hashable, Sendable {
    case keepAgents
    case keepLatest
    case keepOldest
}

/// A planned deduplication group summarizing entities, kept selection, and removable candidates.
public struct SkillDedupeGroup: Codable, Equatable, Hashable, Sendable {
    public let groupID: String
    public let name: String
    public let kind: SkillDedupeGroupKind
    public let entityIDs: [String]
    public let keptEntityID: String?
    public let removableEntityIDs: [String]
    public let switchedForDependents: Bool
    public let reclaimableBytes: Int64

    public init(
        groupID: String,
        name: String,
        kind: SkillDedupeGroupKind,
        entityIDs: [String],
        keptEntityID: String? = nil,
        removableEntityIDs: [String] = [],
        switchedForDependents: Bool = false,
        reclaimableBytes: Int64 = 0
    ) {
        self.groupID = groupID
        self.name = name
        self.kind = kind
        self.entityIDs = entityIDs
        self.keptEntityID = keptEntityID
        self.removableEntityIDs = removableEntityIDs
        self.switchedForDependents = switchedForDependents
        self.reclaimableBytes = reclaimableBytes
    }
}

/// MCP server transport type (placeholder populated in M2).
public enum MCPTransport: String, Codable, Equatable, Hashable, Sendable {
    case stdio
    case http
    case sse
    case unknown
}

/// MCP server read-only health evaluation status.
public enum MCPHealthStatus: String, Codable, Equatable, Hashable, Sendable {
    case ok
    case warn
    case broken
    case unknown
}

/// A parsed and redacted MCP server entry (populated by MCPSConfigReader + MCPHealthEvaluator).
public struct MCPServerEntry: Codable, Equatable, Hashable, Sendable {
    public let entryID: String
    public let sourceID: String
    public let clientID: String
    public let name: String
    public let transport: MCPTransport
    public let command: String?
    public let args: [String]
    public let url: String?
    public let envKeys: [String]
    public let headerKeys: [String]
    public let scope: String
    public let projectPath: String?
    public let configPath: String
    public let status: MCPHealthStatus
    public let statusReason: String?
    public let statusReasonMessage: LocalizedMessage?
    public let commandOutsidePath: Bool

    public init(
        entryID: String,
        sourceID: String,
        clientID: String,
        name: String,
        transport: MCPTransport,
        command: String? = nil,
        args: [String] = [],
        url: String? = nil,
        envKeys: [String] = [],
        headerKeys: [String] = [],
        scope: String = "user",
        projectPath: String? = nil,
        configPath: String,
        status: MCPHealthStatus = .unknown,
        statusReason: String? = nil,
        statusReasonMessage: LocalizedMessage? = nil,
        commandOutsidePath: Bool = false
    ) {
        self.entryID = entryID
        self.sourceID = sourceID
        self.clientID = clientID
        self.name = name
        self.transport = transport
        self.command = command
        self.args = args
        self.url = url
        self.envKeys = envKeys
        self.headerKeys = headerKeys
        self.scope = scope
        self.projectPath = projectPath
        self.configPath = configPath
        self.status = status
        self.statusReason = statusReason
        self.statusReasonMessage = statusReasonMessage
        self.commandOutsidePath = commandOutsidePath
    }
}

/// Complete read-only inventory snapshot returned by `SkillDedupePlanner` and served via `inventory.list`.
public struct InventorySnapshot: Codable, Equatable, Sendable {
    public let revision: Int
    public let generatedAt: Date
    public let sources: [InventorySourceSummary]
    public let rejectedSources: [RejectedInventorySource]
    public let skillEntities: [SkillEntity]
    public let unlinkedMounts: [UnlinkedSkillMount]
    public let skillGroups: [SkillDedupeGroup]
    public let mcpServers: [MCPServerEntry]

    public init(
        revision: Int,
        generatedAt: Date,
        sources: [InventorySourceSummary],
        rejectedSources: [RejectedInventorySource],
        skillEntities: [SkillEntity],
        unlinkedMounts: [UnlinkedSkillMount],
        skillGroups: [SkillDedupeGroup],
        mcpServers: [MCPServerEntry] = []
    ) {
        self.revision = revision
        self.generatedAt = generatedAt
        self.sources = sources
        self.rejectedSources = rejectedSources
        self.skillEntities = skillEntities
        self.unlinkedMounts = unlinkedMounts
        self.skillGroups = skillGroups
        self.mcpServers = mcpServers
    }
}

// MARK: - M1.5 cleanup plan

public enum PlannedRemovalKind: String, Codable, Equatable, Hashable, Sendable {
    /// A real-directory duplicate copy (the kept copy stays in place).
    case duplicateCopy
    /// A dangling symlink mount; only the link itself is removed, no bytes are freed.
    case danglingMount
}

public struct PlannedRemoval: Codable, Equatable, Hashable, Sendable {
    public let entryID: String
    public let groupID: String
    public let path: String
    public let kind: PlannedRemovalKind
    public let bytes: Int64

    public init(entryID: String, groupID: String, path: String, kind: PlannedRemovalKind, bytes: Int64) {
        self.entryID = entryID
        self.groupID = groupID
        self.path = path
        self.kind = kind
        self.bytes = bytes
    }
}

public struct SkippedRemoval: Codable, Equatable, Hashable, Sendable {
    public let entryID: String
    public let path: String
    public let reason: String
    public let reasonMessage: LocalizedMessage

    public init(entryID: String, path: String, reason: String, reasonMessage: LocalizedMessage) {
        self.entryID = entryID
        self.path = path
        self.reason = reason
        self.reasonMessage = reasonMessage
    }
}

public struct PlanGroup: Codable, Equatable, Hashable, Sendable {
    public let groupID: String
    public let name: String
    public let keptEntryID: String
    public let keptPath: String

    public init(groupID: String, name: String, keptEntryID: String, keptPath: String) {
        self.groupID = groupID
        self.name = name
        self.keptEntryID = keptEntryID
        self.keptPath = keptPath
    }
}

public struct InventoryCleanupPlan: Codable, Equatable, Hashable, Sendable {
    public let revision: Int
    public let groups: [PlanGroup]
    public let removals: [PlannedRemoval]
    public let skipped: [SkippedRemoval]
    public let totalBytes: Int64

    public init(revision: Int, groups: [PlanGroup], removals: [PlannedRemoval], skipped: [SkippedRemoval], totalBytes: Int64) {
        self.revision = revision
        self.groups = groups
        self.removals = removals
        self.skipped = skipped
        self.totalBytes = totalBytes
    }
}
