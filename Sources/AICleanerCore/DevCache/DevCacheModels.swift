#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Supported built-in developer cache tools and project build targets.
public enum DevCacheToolID: String, Codable, Hashable, Sendable, CaseIterable {
    case uv
    case pnpm
    case homebrew
    case pip
    case npm
    case yarn
    case bun
    case cargo
    case cargoTarget
}

/// High-level ecosystem grouping for filtering in the Dev Caches view.
public enum DevCacheEcosystem: String, Codable, Hashable, Sendable, CaseIterable {
    case python
    case javascript
    case rust
    case system
}

/// Distinguishes global tool caches from per-project build artifact directories.
public enum DevCacheScope: String, Codable, Hashable, Sendable {
    case globalCache
    case projectBuild
}

/// Cleanup execution strategy for a developer cache entry.
public enum DevCacheActionKind: String, Codable, Hashable, Sendable {
    case cliPrune
    case trashDirectory
}

/// Current actionable state of a scanned developer cache entry.
public enum DevCacheItemStatus: String, Codable, Hashable, Sendable {
    case ready
    case cliUnavailable
    case runningBlocked
    case empty
    case protected
}

/// Single scanned developer tool cache or project build artifact entry.
public struct DevCacheScanItem: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let toolID: DevCacheToolID
    public let toolName: String
    public let subLabelKey: String?
    public let projectName: String?
    public let ecosystem: DevCacheEcosystem
    public let scope: DevCacheScope
    public let cachePath: String
    public let sizeBytes: Int64
    public let sizeIsEstimate: Bool
    public let actionKind: DevCacheActionKind
    public let commandPreview: String?
    public let status: DevCacheItemStatus
    public let statusReason: String?
    public let statusMessage: LocalizedMessage?

    /// Server-side TOCTOU snapshot held in memory only; intentionally excluded from JSON serialization.
    public let fileSnapshot: FileCleanupSnapshot?

    private enum CodingKeys: String, CodingKey {
        case id
        case toolID
        case toolName
        case subLabelKey
        case projectName
        case ecosystem
        case scope
        case cachePath
        case sizeBytes
        case sizeIsEstimate
        case actionKind
        case commandPreview
        case status
        case statusReason
        case statusMessage
    }

    public init(
        id: String,
        toolID: DevCacheToolID,
        toolName: String,
        subLabelKey: String? = nil,
        projectName: String? = nil,
        ecosystem: DevCacheEcosystem,
        scope: DevCacheScope,
        cachePath: String,
        sizeBytes: Int64,
        sizeIsEstimate: Bool,
        actionKind: DevCacheActionKind,
        commandPreview: String? = nil,
        status: DevCacheItemStatus,
        statusReason: String? = nil,
        statusMessage: LocalizedMessage? = nil,
        fileSnapshot: FileCleanupSnapshot? = nil
    ) {
        self.id = id
        self.toolID = toolID
        self.toolName = toolName
        self.subLabelKey = subLabelKey
        self.projectName = projectName
        self.ecosystem = ecosystem
        self.scope = scope
        self.cachePath = cachePath
        self.sizeBytes = max(0, sizeBytes)
        self.sizeIsEstimate = sizeIsEstimate
        self.actionKind = actionKind
        self.commandPreview = commandPreview
        self.status = status
        self.statusReason = statusReason
        self.statusMessage = statusMessage
        self.fileSnapshot = fileSnapshot
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try container.decode(String.self, forKey: .id)
        self.toolID = try container.decode(DevCacheToolID.self, forKey: .toolID)
        self.toolName = try container.decode(String.self, forKey: .toolName)
        self.subLabelKey = try container.decodeIfPresent(String.self, forKey: .subLabelKey)
        self.projectName = try container.decodeIfPresent(String.self, forKey: .projectName)
        self.ecosystem = try container.decode(DevCacheEcosystem.self, forKey: .ecosystem)
        self.scope = try container.decode(DevCacheScope.self, forKey: .scope)
        self.cachePath = try container.decode(String.self, forKey: .cachePath)
        self.sizeBytes = max(0, try container.decode(Int64.self, forKey: .sizeBytes))
        self.sizeIsEstimate = try container.decode(Bool.self, forKey: .sizeIsEstimate)
        self.actionKind = try container.decode(DevCacheActionKind.self, forKey: .actionKind)
        self.commandPreview = try container.decodeIfPresent(String.self, forKey: .commandPreview)
        self.status = try container.decode(DevCacheItemStatus.self, forKey: .status)
        self.statusReason = try container.decodeIfPresent(String.self, forKey: .statusReason)
        self.statusMessage = try container.decodeIfPresent(LocalizedMessage.self, forKey: .statusMessage)
        self.fileSnapshot = nil
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(toolID, forKey: .toolID)
        try container.encode(toolName, forKey: .toolName)
        try container.encodeIfPresent(subLabelKey, forKey: .subLabelKey)
        try container.encodeIfPresent(projectName, forKey: .projectName)
        try container.encode(ecosystem, forKey: .ecosystem)
        try container.encode(scope, forKey: .scope)
        try container.encode(cachePath, forKey: .cachePath)
        try container.encode(sizeBytes, forKey: .sizeBytes)
        try container.encode(sizeIsEstimate, forKey: .sizeIsEstimate)
        try container.encode(actionKind, forKey: .actionKind)
        try container.encodeIfPresent(commandPreview, forKey: .commandPreview)
        try container.encode(status, forKey: .status)
        try container.encodeIfPresent(statusReason, forKey: .statusReason)
        try container.encodeIfPresent(statusMessage, forKey: .statusMessage)
    }
}

/// Complete developer cache scan snapshot returned by `devCache.scan`.
public struct DevCacheSnapshot: Codable, Hashable, Sendable {
    public let snapshotID: String
    public let scannedAt: Date
    public let items: [DevCacheScanItem]
    public let totalBytes: Int64
    public let readyTrashBytes: Int64
    public let readyPruneTotalBytes: Int64
    public let configuredRepoRootCount: Int

    public init(
        snapshotID: String,
        scannedAt: Date,
        items: [DevCacheScanItem],
        totalBytes: Int64,
        readyTrashBytes: Int64,
        readyPruneTotalBytes: Int64,
        configuredRepoRootCount: Int
    ) {
        self.snapshotID = snapshotID
        self.scannedAt = scannedAt
        self.items = items
        self.totalBytes = max(0, totalBytes)
        self.readyTrashBytes = max(0, readyTrashBytes)
        self.readyPruneTotalBytes = max(0, readyPruneTotalBytes)
        self.configuredRepoRootCount = max(0, configuredRepoRootCount)
    }
}

/// Live-verified preview item returned by `devCache.preview`.
public struct DevCachePreviewItem: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let toolID: DevCacheToolID
    public let toolName: String
    public let subLabelKey: String?
    public let projectName: String?
    public let ecosystem: DevCacheEcosystem
    public let scope: DevCacheScope
    public let cachePath: String
    public let sizeBytes: Int64
    public let sizeIsEstimate: Bool
    public let actionKind: DevCacheActionKind
    public let commandPreview: String?
    public let blocked: Bool
    public let statusReason: String?
    public let statusMessage: LocalizedMessage?

    public init(
        id: String,
        toolID: DevCacheToolID,
        toolName: String,
        subLabelKey: String? = nil,
        projectName: String? = nil,
        ecosystem: DevCacheEcosystem,
        scope: DevCacheScope,
        cachePath: String,
        sizeBytes: Int64,
        sizeIsEstimate: Bool,
        actionKind: DevCacheActionKind,
        commandPreview: String? = nil,
        blocked: Bool,
        statusReason: String? = nil,
        statusMessage: LocalizedMessage? = nil
    ) {
        self.id = id
        self.toolID = toolID
        self.toolName = toolName
        self.subLabelKey = subLabelKey
        self.projectName = projectName
        self.ecosystem = ecosystem
        self.scope = scope
        self.cachePath = cachePath
        self.sizeBytes = max(0, sizeBytes)
        self.sizeIsEstimate = sizeIsEstimate
        self.actionKind = actionKind
        self.commandPreview = commandPreview
        self.blocked = blocked
        self.statusReason = statusReason
        self.statusMessage = statusMessage
    }
}

/// Preview result grouping executable and blocked developer cache items.
public struct DevCachePreviewResult: Codable, Hashable, Sendable {
    public let snapshotID: String
    public let executableItems: [DevCachePreviewItem]
    public let blockedItems: [DevCachePreviewItem]
    public let trashBytes: Int64
    public let pruneTotalBytes: Int64

    public init(
        snapshotID: String,
        executableItems: [DevCachePreviewItem],
        blockedItems: [DevCachePreviewItem],
        trashBytes: Int64,
        pruneTotalBytes: Int64
    ) {
        self.snapshotID = snapshotID
        self.executableItems = executableItems
        self.blockedItems = blockedItems
        self.trashBytes = max(0, trashBytes)
        self.pruneTotalBytes = max(0, pruneTotalBytes)
    }
}

/// Outcome status for an individual item in `devCache.execute`.
public enum DevCacheExecuteStatus: String, Codable, Hashable, Sendable {
    case succeeded
    case blocked
    case failed
}

/// Execution outcome for a single developer cache item.
public struct DevCacheExecuteItemResult: Identifiable, Codable, Hashable, Sendable {
    public let id: String
    public let toolID: DevCacheToolID
    public let toolName: String
    public let subLabelKey: String?
    public let projectName: String?
    public let actionKind: DevCacheActionKind
    public let status: DevCacheExecuteStatus
    public let beforeBytes: Int64
    public let afterBytes: Int64
    public let freedBytes: Int64
    public let statusReason: String?
    public let commandOutputSummary: String?
    public let messageDetail: LocalizedMessage?

    public init(
        id: String,
        toolID: DevCacheToolID,
        toolName: String,
        subLabelKey: String? = nil,
        projectName: String? = nil,
        actionKind: DevCacheActionKind,
        status: DevCacheExecuteStatus,
        beforeBytes: Int64,
        afterBytes: Int64,
        freedBytes: Int64,
        statusReason: String? = nil,
        commandOutputSummary: String? = nil,
        messageDetail: LocalizedMessage? = nil
    ) {
        self.id = id
        self.toolID = toolID
        self.toolName = toolName
        self.subLabelKey = subLabelKey
        self.projectName = projectName
        self.actionKind = actionKind
        self.status = status
        self.beforeBytes = max(0, beforeBytes)
        self.afterBytes = max(0, afterBytes)
        self.freedBytes = max(0, freedBytes)
        self.statusReason = statusReason
        self.commandOutputSummary = commandOutputSummary
        self.messageDetail = messageDetail
    }
}

/// Aggregate execution result returned by `devCache.execute`.
public struct DevCacheExecuteResult: Codable, Hashable, Sendable {
    public let snapshotID: String
    public let results: [DevCacheExecuteItemResult]
    public let totalFreedBytes: Int64
    public let succeededCount: Int
    public let blockedCount: Int
    public let failedCount: Int
    public let snapshot: DevCacheSnapshot
    public let historyError: String?

    public init(
        snapshotID: String,
        results: [DevCacheExecuteItemResult],
        totalFreedBytes: Int64,
        succeededCount: Int,
        blockedCount: Int,
        failedCount: Int,
        snapshot: DevCacheSnapshot,
        historyError: String? = nil
    ) {
        self.snapshotID = snapshotID
        self.results = results
        self.totalFreedBytes = max(0, totalFreedBytes)
        self.succeededCount = max(0, succeededCount)
        self.blockedCount = max(0, blockedCount)
        self.failedCount = max(0, failedCount)
        self.snapshot = snapshot
        self.historyError = historyError
    }
}
