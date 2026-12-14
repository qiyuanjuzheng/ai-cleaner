import AICleanerCore
import CPlatformSupport
import Dispatch
#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SidecarServer {
    func makeDevCacheScanner() -> DevCacheScanner {
        DevCacheScanner(
            platform: platform,
            safetyGuard: scanner.safetyGuard,
            repoRootStore: repoRoots,
            projectProtectionStore: projectProtection,
            excludedItemStore: exclusions,
            launcher: commandLauncher
        )
    }

    func makeDevCacheCleaner() -> DevCacheCleaner {
        let devCacheScanner = makeDevCacheScanner()
        return DevCacheCleaner(
            platform: platform,
            scanner: devCacheScanner,
            safetyGuard: scanner.safetyGuard,
            launcher: commandLauncher,
            projectProtectionStore: projectProtection,
            excludedItemStore: exclusions,
            historyStore: history
        )
    }

    func requiredDevCacheItemIDs(in params: [String: RPCValue]) throws -> [String] {
        guard case .array(let rawIDs) = params["itemIDs"],
              (1...200).contains(rawIDs.count) else {
            throw RPCError.invalidParams
        }
        var itemIDs: [String] = []
        itemIDs.reserveCapacity(rawIDs.count)
        for value in rawIDs {
            guard let id = value.string, !id.isEmpty else {
                throw RPCError.invalidParams
            }
            itemIDs.append(id)
        }
        return itemIDs
    }

    func scanDevCaches(_ params: [String: RPCValue]) async throws -> RPCValue {
        try rejectUnknownFields(in: params, allowing: ["forceRefresh"])
        let forceRefresh: Bool
        if let value = params["forceRefresh"] {
            guard let flag = value.bool else { throw RPCError.invalidParams }
            forceRefresh = flag
        } else {
            forceRefresh = false
        }

        if !forceRefresh, let cached = latestDevCacheSnapshot {
            return try .model(cached.snapshot)
        }

        let devCacheScanner = makeDevCacheScanner()
        let scanned = await Task.detached(priority: .userInitiated) {
            devCacheScanner.scan()
        }.value
        latestDevCacheSnapshot = scanned
        latestDevCachePreview = nil
        return try .model(scanned.snapshot)
    }

    func previewDevCacheCleanup(_ params: [String: RPCValue]) async throws -> RPCValue {
        guard Set(params.keys) == ["snapshotID", "itemIDs"] else { throw RPCError.invalidParams }
        let snapshotID = try requiredString("snapshotID", in: params)
        let itemIDs = try requiredDevCacheItemIDs(in: params)
        guard let snapshot = latestDevCacheSnapshot, snapshot.snapshot.snapshotID == snapshotID else {
            throw RPCError.invalidParams
        }

        let devCacheCleaner = makeDevCacheCleaner()
        let previewResult: DevCachePreviewResult
        do {
            previewResult = try await Task.detached(priority: .userInitiated) {
                try devCacheCleaner.preview(snapshot: snapshot, itemIDs: itemIDs)
            }.value
        } catch DevCacheCleanerError.unknownSnapshot, DevCacheCleanerError.invalidItemIDs {
            throw RPCError.invalidParams
        }
        if latestDevCacheSnapshot?.snapshot.snapshotID == snapshotID {
            latestDevCachePreview = DevCachePreview(
                snapshotID: snapshotID,
                requestedItemIDs: Set(itemIDs)
            )
        }
        return try .model(previewResult)
    }

    func executeDevCacheCleanup(_ params: [String: RPCValue]) async throws -> RPCValue {
        guard Set(params.keys) == ["snapshotID", "itemIDs"] else { throw RPCError.invalidParams }
        let snapshotID = try requiredString("snapshotID", in: params)
        let itemIDs = try requiredDevCacheItemIDs(in: params)
        guard let snapshot = latestDevCacheSnapshot, snapshot.snapshot.snapshotID == snapshotID else {
            throw RPCError.invalidParams
        }
        guard let pendingPreview = latestDevCachePreview,
              pendingPreview.snapshotID == snapshotID,
              Set(itemIDs).isSubset(of: pendingPreview.requestedItemIDs) else {
            throw RPCError.invalidConfirmation
        }
        latestDevCachePreview = nil

        let devCacheCleaner = makeDevCacheCleaner()
        let outcome: (result: DevCacheExecuteResult, refreshed: DevCacheScannedSnapshot)
        do {
            outcome = try await Task.detached(priority: .userInitiated) {
                try devCacheCleaner.execute(snapshot: snapshot, itemIDs: itemIDs)
            }.value
        } catch DevCacheCleanerError.unknownSnapshot, DevCacheCleanerError.invalidItemIDs {
            throw RPCError.invalidParams
        }
        latestDevCacheSnapshot = outcome.refreshed
        return try .model(outcome.result)
    }

    func resolveDevCachePath(_ params: [String: RPCValue]) throws -> RPCValue {
        guard Set(params.keys) == ["snapshotID", "itemID"] else { throw RPCError.invalidParams }
        let snapshotID = try requiredString("snapshotID", in: params)
        let itemID = try requiredString("itemID", in: params)
        guard let snapshot = latestDevCacheSnapshot,
              snapshot.snapshot.snapshotID == snapshotID,
              let entry = snapshot.entriesByID[itemID] else {
            throw RPCError.invalidParams
        }
        return .object(["path": .string(PlatformPath.fileSystemPath(for: entry.candidate.cacheURL))])
    }
}
