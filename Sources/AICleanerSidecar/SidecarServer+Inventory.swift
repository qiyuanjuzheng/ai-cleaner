import AICleanerCore
import CPlatformSupport
import Dispatch
#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SidecarServer {
    func listInventory() async -> RPCValue {
        inventoryPreview = nil
        let platform = self.platform
        let safetyGuard = scanner.safetyGuard
        let disabledBuiltInIDs = Set((try? settings.load().disabledBuiltInClientIds) ?? [])
        let plugins = pluginSnapshots
        let launcher = commandLauncher

        let (resolved, enrichedScan, mcpServers) = await Task.detached(priority: .userInitiated) {
            let resolved = InventorySourceCatalog.resolve(
                platform: platform,
                safetyGuard: safetyGuard,
                disabledBuiltInIDs: disabledBuiltInIDs,
                plugins: plugins
            )
            let scan = SkillInventoryScanner.scan(
                sources: resolved.accepted,
                platform: platform,
                safetyGuard: safetyGuard
            )

            // M2: MCP 配置解析 → 健康判定；Skill 依赖检查。两者共用同一个 launcher 与 10 秒总预算。
            var mcpSourceStatuses: [String: InventorySourceStatus] = [:]
            var pendingMCPServers: [MCPServerEntry] = []
            for source in resolved.accepted where source.kind == .mcpConfig {
                let output = MCPSConfigReader.read(source: source, platform: platform)
                mcpSourceStatuses[source.sourceID] = output.status
                pendingMCPServers.append(contentsOf: output.servers)
            }
            let probeStart = Date()
            let mcpServers = MCPHealthEvaluator.evaluate(
                entries: pendingMCPServers,
                platform: platform,
                launcher: launcher
            )
            let remainingProbeBudget = max(0, MCPHealthEvaluator.totalBudget - Date().timeIntervalSince(probeStart))
            let entitiesWithDeps = SkillDependencyChecker.check(
                entities: scan.entities,
                requiresBinsByEntryID: scan.requiresBinsByEntryID,
                platform: platform,
                launcher: launcher,
                budget: remainingProbeBudget
            )
            var mergedSourceStatuses = scan.sourceStatuses
            for (sourceID, status) in mcpSourceStatuses {
                mergedSourceStatuses[sourceID] = status
            }
            let enrichedScan = SkillScanOutput(
                entities: entitiesWithDeps,
                unlinkedMounts: scan.unlinkedMounts,
                sourceStatuses: mergedSourceStatuses,
                requiresBinsByEntryID: scan.requiresBinsByEntryID
            )
            return (resolved, enrichedScan, mcpServers)
        }.value

        inventoryPreview = nil
        inventoryRevision += 1
        let snapshot = SkillDedupePlanner.plan(
            scan: enrichedScan,
            sources: resolved.accepted,
            platform: platform.platform,
            keepRule: .keepAgents,
            rejectedSources: resolved.rejected,
            revision: inventoryRevision,
            generatedAt: Date(),
            mcpServers: mcpServers
        )

        var pathsByID: [String: String] = [:]
        for source in snapshot.sources {
            pathsByID[source.sourceID] = PlatformPath.fileSystemPath(for: URL(fileURLWithPath: source.path))
        }
        for entity in snapshot.skillEntities {
            pathsByID[entity.entryID] = PlatformPath.fileSystemPath(for: URL(fileURLWithPath: entity.path))
            for mount in entity.mounts {
                pathsByID[mount.entryID] = PlatformPath.fileSystemPath(for: URL(fileURLWithPath: mount.path))
            }
        }
        for unlinked in snapshot.unlinkedMounts {
            pathsByID[unlinked.entryID] = PlatformPath.fileSystemPath(for: URL(fileURLWithPath: unlinked.path))
        }
        for server in snapshot.mcpServers {
            pathsByID[server.entryID] = PlatformPath.fileSystemPath(for: URL(fileURLWithPath: server.configPath))
        }

        inventorySnapshot = snapshot
        inventoryPathsByID = pathsByID
        inventorySources = resolved.accepted
        let inventoryGuard = safetyGuard.withSkillMountRoots(
            SafetyGuard.skillMountRootKeys(from: resolved.accepted, platform: platform)
        )
        inventoryCleaner = InventoryCleaner(
            platform: platform,
            safetyGuard: inventoryGuard,
            trashCleaner: TrashCleaner(platform: platform, safetyGuard: inventoryGuard),
            excludedItemStore: exclusions
        )
        return RPCWire.inventorySnapshot(snapshot)
    }

    func resolveInventoryPath(_ params: [String: RPCValue]) throws -> RPCValue {
        guard Set(params.keys) == ["entryId"] else { throw RPCError.invalidParams }
        let entryID = try requiredString("entryId", in: params)
        guard let path = inventoryPathsByID[entryID] else { throw RPCError.invalidParams }
        return .object(["path": .string(path)])
    }

    func previewInventoryCleanup(_ params: [String: RPCValue]) async throws -> RPCValue {
        guard Set(params.keys) == ["entryIds"] else { throw RPCError.invalidParams }
        guard case .array(let rawIDs) = params["entryIds"] else { throw RPCError.invalidParams }
        let entryIDs = rawIDs.compactMap { value -> String? in
            if case .string(let id) = value { return id } else { return nil }
        }
        guard entryIDs.count == rawIDs.count, (1...200).contains(entryIDs.count) else { throw RPCError.invalidParams }
        guard let snapshot = inventorySnapshot, let cleaner = inventoryCleaner else { throw RPCError.invalidParams }

        let sources = inventorySources
        let prepared: PreparedInventoryCleanup
        do {
            prepared = try await Task.detached(priority: .userInitiated) {
                try cleaner.preview(entryIDs: entryIDs, snapshot: snapshot, sources: sources)
            }.value
        } catch InventoryCleanerError.invalidEntryIDs {
            throw RPCError.invalidParams
        }
        guard inventorySnapshot?.revision == snapshot.revision else {
            throw RPCError.invalidConfirmation
        }
        inventoryPreview = InventoryPreview(token: prepared.token, prepared: prepared, sources: sources, cleaner: cleaner)
        return .object([
            "token": .string(prepared.token),
            "revision": .count(prepared.revision),
            "plan": RPCWire.inventoryCleanupPlan(prepared.plan),
            "totalBytes": .integer(prepared.plan.totalBytes)
        ])
    }

    func executeInventoryCleanup(_ params: [String: RPCValue]) async throws -> RPCValue {
        guard Set(params.keys) == ["token"] else { throw RPCError.invalidParams }
        let token = try requiredString("token", in: params)
        guard let current = inventoryPreview, current.token == token,
              let snapshot = inventorySnapshot, snapshot.revision == current.prepared.revision else {
            throw RPCError.invalidConfirmation
        }
        inventoryPreview = nil // single-use: cleared on success AND failure

        let result: CleanupResult
        do {
            result = try await Task.detached(priority: .userInitiated) {
                try current.cleaner.execute(current.prepared, snapshot: snapshot, sources: current.sources)
            }.value
        } catch InventoryCleanerError.premiseFailed(let reason, let message) {
            throw RPCError(
                RPCError.invalidConfirmation.code,
                reason,
                name: RPCError.invalidConfirmation.name,
                reason: reason,
                localizedMessage: message
            )
        }
        if !result.trashedItems.isEmpty {
            clearInventoryState()
            inventoryRevision += 1
        }
        var reply: [String: RPCValue] = ["result": RPCWire.cleanup(result)]
        appendHistory(result: result, to: &reply)
        return .object(reply)
    }
}
