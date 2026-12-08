import AICleanerCore
#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Wire names belong to the RPC v1 contract. Persisted model keys stay unchanged.
enum RPCWire {
    static func item(
        _ item: CleanableItem,
        selected: Set<String>,
        projectSpaceKind: ProjectSpaceItemKind? = nil
    ) -> RPCValue {
        var fields: [String: RPCValue] = [
            "id": .string(item.id), "clientId": .string(item.clientID), "clientName": .string(item.clientName),
            "ruleId": .string(item.ruleID), "displayName": .string(item.displayName),
            "preferredTitle": .string(item.preferredDisplayTitle), "fileName": .string(item.fileName),
            "path": .string(PlatformPath.fileSystemPath(for: item.url)), "category": .string(item.category.rawValue),
            "recommendation": .string(item.recommendation.rawValue), "safetyNote": .string(item.safetyNote),
            "requiresIndividualSelection": .bool(item.requiresIndividualSelection),
            "bulkSelectable": .bool(item.isBulkSelectable), "selected": .bool(selected.contains(item.id)),
            "isRecentlyModified": .bool(item.isRecentlyModified), "isSessionArtifact": .bool(item.isSessionArtifact),
            "isWorktree": .bool(item.worktreeSubpath != nil),
            "isDirectory": .bool(item.isDirectory),
            "isCustom": .bool(item.clientID == InventoryCleaner.clientID && item.ruleID == InventoryCleaner.ruleID),
            "sizeBytes": .integer(item.sizeBytes), "fileCount": .count(item.fileCount),
            "modifiedAt": timestamp(item.modifiedAt)
        ]
        if let projectSpaceKind { fields["projectSpaceKind"] = .string(projectSpaceKind.rawValue) }
        if let title = item.sessionTitle { fields["sessionTitle"] = .string(title) }
        if let project = item.sessionProjectName { fields["sessionProjectName"] = .string(project) }
        if let reason = item.hardProtectionReason { fields["hardProtectionReason"] = .string(reason) }
        if let badge = item.sourceBadge { fields["sourceBadge"] = .string(badge) }
        if let badgeKey = item.sourceBadgeKey { fields["sourceBadgeKey"] = .string(badgeKey) }
        if let msg = item.displayNameMessage { fields["displayNameMessage"] = localizedMessage(msg) }
        if let msg = item.preferredTitleMessage { fields["preferredTitleMessage"] = localizedMessage(msg) }
        if let msg = item.safetyNoteMessage { fields["safetyNoteMessage"] = localizedMessage(msg) }
        if let msg = item.hardProtectionMessage { fields["hardProtectionMessage"] = localizedMessage(msg) }
        if item.isGuardedActiveSession {
            fields["isGuardedActiveSession"] = .bool(true)
            fields["sessionGuardReasons"] = .array((item.sessionActivityGuardReasons ?? []).map { reason in
                var reasonFields: [String: RPCValue] = ["key": .string(reason.key)]
                if let detail = reason.detail { reasonFields["detail"] = .string(detail) }
                if let msg = reason.message { reasonFields["message"] = localizedMessage(msg) }
                return .object(reasonFields)
            })
        }
        return .object(fields)
    }

    static func localizedMessage(_ message: LocalizedMessage) -> RPCValue {
        var fields: [String: RPCValue] = ["key": .string(message.key)]
        if let params = message.params, !params.isEmpty {
            fields["params"] = .object(params.mapValues(localizedParam))
        }
        return .object(fields)
    }

    private static func localizedParam(_ param: LocalizedParam) -> RPCValue {
        switch param {
        case .string(let value): return .string(value)
        case .int(let value): return .count(value)
        case .message(let nested): return localizedMessage(nested)
        }
    }

    static func summary(_ report: ScanReport, platform: any PlatformAdapter) -> RPCValue {
        let worktrees = report.allDisplayedItems.filter { $0.worktreeSubpath != nil }
        let worktreeSizeBytes = worktrees.reduce(Int64(0)) { $0 + $1.sizeBytes }
        let projectSpaces = report.projectSpaceIndex.summaries(items: report.allDisplayedItems, platform: platform)
        let projectSpaceSizeBytes = projectSpaces.reduce(Int64(0)) { $0 + $1.identifiedBytes }
        let safeBuckets = ScanItemSelection.safeBuckets(in: report.allDisplayedItems)
        let preservedSessionCount = ScanItemSelection.preservedSessionCount(in: report.allDisplayedItems)
        return .object([
            "scannedAt": timestamp(report.scannedAt),
            "totalBuiltInProfilesCount": .count(report.totalBuiltInProfilesCount),
            "detectedBuiltInClientsCount": .count(report.detectedBuiltInClientsCount),
            "skippedProtectedCount": .count(report.skippedProtectedCount),
            "totalSizeBytes": .integer(report.totalSizeBytes),
            "recommendedSizeBytes": .integer(report.recommendedSizeBytes),
            "reviewSuggestedSizeBytes": .integer(report.reviewSuggestedSizeBytes),
            "protectedSizeBytes": .integer(report.protectedSizeBytes),
            "totalDiskFootprintBytes": .integer(report.totalDiskFootprintBytes),
            "totalItemCount": .count(report.totalItemCount),
            "totalRecommendedCount": .count(report.totalRecommendedCount),
            "totalReviewSuggestedCount": .count(report.totalReviewSuggestedCount),
            "totalProtectedItemCount": .count(report.totalProtectedItemCount),
            "worktreeCount": .count(worktrees.count),
            "worktreeSizeBytes": .integer(worktreeSizeBytes),
            "projectSpaceCount": .count(projectSpaces.count),
            "projectSpaceSizeBytes": .integer(projectSpaceSizeBytes),
            "safeBuckets": .array(safeBuckets.map { bucket in
                .object([
                    "category": .string(bucket.category.rawValue),
                    "itemCount": .count(bucket.itemCount),
                    "totalBytes": .integer(bucket.totalBytes),
                    "clientIds": .array(bucket.clientIDs.map(RPCValue.string))
                ])
            }),
            "preservedSessionCount": .count(preservedSessionCount)
        ])
    }

    static func client(_ client: ClientScanSummary, installStatus: ClientInstallStatus? = nil) -> RPCValue {
        var fields: [String: RPCValue] = [
            "id": .string(client.id), "name": .string(client.profile.name),
            "symbolName": .string(client.profile.symbolName), "accentToken": .string(client.profile.accentToken),
            "kind": .string(client.profile.kind.rawValue), "itemCount": .count(client.itemCount),
            "totalSizeBytes": .integer(client.totalSizeBytes), "recommendedSizeBytes": .integer(client.recommendedSizeBytes),
            "reviewSuggestedSizeBytes": .integer(client.reviewSuggestedSizeBytes),
            "protectedSizeBytes": .integer(client.protectedSizeBytes)
        ]
        if let installStatus {
            fields["install"] = .object([
                "installed": .bool(installStatus.installed),
                "running": .bool(installStatus.running)
            ])
        }
        return .object(fields)
    }

    static func progress(_ event: ScanProgressEvent, scanID: String) -> RPCValue {
        .object([
            "scanId": .string(scanID), "stage": .string(event.stage.rawValue),
            "scannedFileCount": .count(event.scannedFileCount), "cleanableBytes": .integer(event.cleanableBytes),
            "clients": .array(event.clients.map { client in
                var fields: [String: RPCValue] = [
                    "id": .string(client.id), "name": .string(client.name),
                    "symbolName": .string(client.symbolName), "accentToken": .string(client.accentToken),
                    "kind": .string(client.kind.rawValue), "state": .string(client.state.rawValue),
                    "cleanableBytes": .integer(client.cleanableBytes), "itemCount": .count(client.itemCount)
                ]
                if let seq = client.measuredSeq { fields["measuredSeq"] = .count(seq) }
                return .object(fields)
            })
        ])
    }

    static func selection(_ summary: CleanupSelectionSummary, revision: Int) -> RPCValue {
        .object([
            "selectionRevision": .count(revision), "selectedCount": .count(summary.items.count),
            "selectedBytes": .integer(summary.totalBytes), "hasNotRecommended": .bool(!summary.riskItems.isEmpty),
            "hasReviewSuggested": .bool(summary.hasReviewSuggested)
        ])
    }

    static func cleanup(_ result: CleanupResult) -> RPCValue {
        var fields: [String: RPCValue] = [
            "trashedItems": .array(result.trashedItems.map { record in
                .object([
                    "item": item(record.item, selected: []),
                    "resultingTrashPath": record.resultingTrashURL.map { .string(PlatformPath.fileSystemPath(for: $0)) } ?? .null,
                    "trashedBytes": .integer(record.trashedBytes)
                ])
            }),
            "skippedProtectedItems": .array(result.skippedProtectedItems.map(failure)),
            "failedItems": .array(result.failedItems.map(failure)),
            "trashedCount": .count(result.trashedCount), "freedBytes": .integer(result.freedBytes),
            "completedAt": timestamp(result.completedAt)
        ]
        if !result.sessionGuard.isEmpty { fields["sessionGuard"] = sessionGuard(result.sessionGuard) }
        return .object(fields)
    }

    static func sessionGuard(_ summary: SessionGuardSummary) -> RPCValue {
        .object([
            "guardedActiveSessionCount": .count(summary.guardedActiveSessionCount),
            "overriddenActiveSessionCount": .count(summary.overriddenActiveSessionCount),
            "runningLockBlockedCount": .count(summary.runningLockBlockedCount),
            "guardedActiveSessionNames": .array(summary.guardedActiveSessionNames.map { .string($0) }),
            "overriddenActiveSessionNames": .array(summary.overriddenActiveSessionNames.map { .string($0) })
        ])
    }

    static func uninstallPlan(_ plan: UninstallPlan) -> RPCValue {
        .object([
            "clientId": .string(plan.clientID),
            "clientName": .string(plan.clientName),
            "includeUserData": .bool(plan.includeUserData),
            "includeCredentials": .bool(plan.includeCredentials),
            "totalBytes": .integer(plan.totalBytes),
            "isExecutable": .bool(plan.isExecutable),
            "entries": .array(plan.entries.map(uninstallEntry)),
            "skipped": .array(plan.skipped.map { skipped in
                var fields: [String: RPCValue] = [
                    "displayName": .string(skipped.displayName),
                    "path": .string(skipped.path),
                    "reason": .string(skipped.reason)
                ]
                if let msg = skipped.reasonMessage { fields["reasonMessage"] = localizedMessage(msg) }
                return .object(fields)
            }),
            "blockers": .array(plan.blockers.map(uninstallBlocker)),
            "warnings": .array(plan.warnings.map(RPCValue.string)),
            "warningMessages": .array(plan.warningMessages.map(localizedMessage))
        ])
    }

    static func uninstallResult(_ result: UninstallResult) -> RPCValue {
        .object([
            "clientId": .string(result.clientID),
            "clientName": .string(result.clientName),
            "trashed": .array(result.trashed.map { record in
                .object([
                    "entry": uninstallEntry(record.entry),
                    "resultingTrashPath": record.resultingTrashURL.map { .string(PlatformPath.fileSystemPath(for: $0)) } ?? .null,
                    "trashedBytes": .integer(record.trashedBytes)
                ])
            }),
            "packageOutcomes": .array(result.packageOutcomes.map { outcome in
                var fields: [String: RPCValue] = [
                    "entry": uninstallEntry(outcome.entry),
                    "commandLine": .string(outcome.commandLine),
                    "success": .bool(outcome.success),
                    "message": .string(outcome.message)
                ]
                if let detail = outcome.messageDetail { fields["messageDetail"] = localizedMessage(detail) }
                return .object(fields)
            }),
            "skipped": .array(result.skipped.map(uninstallFailure)),
            "failed": .array(result.failed.map(uninstallFailure)),
            "freedBytes": .integer(result.freedBytes),
            "hasFailures": .bool(result.hasFailures),
            "completedAt": timestamp(result.completedAt)
        ])
    }

    private static func uninstallEntry(_ entry: UninstallEntry) -> RPCValue {
        .object([
            "id": .string(entry.id),
            "kind": .string(entry.kind.rawValue),
            "tier": .string(entry.tier.rawValue),
            "displayName": .string(entry.displayName),
            "path": entry.url.map { .string(PlatformPath.fileSystemPath(for: $0)) } ?? .null,
            "commandLine": entry.packageStep.map { .string($0.commandLine) } ?? .null,
            "sizeBytes": .integer(entry.sizeBytes),
            "fileCount": .count(entry.fileCount),
            "isDirectory": .bool(entry.isDirectory),
            "isPackage": .bool(entry.isPackage)
        ])
    }

    private static func uninstallBlocker(_ blocker: UninstallBlocker) -> RPCValue {
        switch blocker {
        case let .running(process):
            return .object([
                "kind": .string("running"),
                "process": .string(process),
                "message": .string(blocker.message)
            ])
        case .nothingToUninstall:
            return .object([
                "kind": .string("nothingToUninstall"),
                "message": .string(blocker.message)
            ])
        case .protectionUnreadable:
            return .object([
                "kind": .string("protectionUnreadable"),
                "message": .string(blocker.message)
            ])
        }
    }

    private static func uninstallFailure(_ failure: UninstallFailure) -> RPCValue {
        var fields: [String: RPCValue] = [
            "entry": uninstallEntry(failure.entry),
            "reason": .string(failure.reason)
        ]
        if let msg = failure.reasonMessage { fields["reasonMessage"] = localizedMessage(msg) }
        return .object(fields)
    }

    private static func failure(_ failure: CleanupFailure) -> RPCValue {
        var fields: [String: RPCValue] = [
            "item": item(failure.item, selected: []),
            "reason": .string(failure.reason)
        ]
        if let msg = failure.reasonMessage { fields["reasonMessage"] = localizedMessage(msg) }
        return .object(fields)
    }

    static func builtInClientPack(
        profile: AIClientProfile,
        enabled: Bool,
        hasUninstall: Bool,
        homeDirectory: URL
    ) -> RPCValue {
        let normalizedHome = PlatformPath.normalize(homeDirectory)
        let rulePayloads: [RPCValue] = profile.rules.map { rule in
            let displayPath: String
            if rule.path.hasPrefix("/") || PlatformPath.hasWindowsDrivePrefix(rule.path) {
                let normalizedRule = PlatformPath.normalize(rule.path)
                if normalizedRule.hasPrefix(normalizedHome + "/") {
                    displayPath = "~/" + normalizedRule.dropFirst(normalizedHome.count + 1)
                } else {
                    displayPath = normalizedRule
                }
            } else {
                displayPath = "~/" + rule.path
            }
            return .object([
                "id": .string(rule.id),
                "displayName": .string(rule.displayName),
                "category": .string(rule.category.rawValue),
                "path": .string(displayPath),
                "recommendation": .string(rule.recommendation.rawValue)
            ])
        }
        return .object([
            "id": .string(profile.id),
            "name": .string(profile.name),
            "symbolName": .string(profile.symbolName),
            "accentToken": .string(profile.accentToken),
            "description": .string(profile.description),
            "protectedSummary": .string(profile.protectedSummary),
            "enabled": .bool(enabled),
            "ruleCount": .count(profile.rules.count),
            "hasUninstall": .bool(hasUninstall),
            "tempSignatures": .array(profile.tempSignatures.map { .string($0.displayPattern) }),
            "rules": .array(rulePayloads)
        ])
    }

    static func plugin(_ snapshot: InstalledPluginSnapshot) -> RPCValue {
        var fields: [String: RPCValue] = [
            "id": .string(snapshot.id),
            "kind": .string(snapshot.kind.rawValue),
            "version": .string(snapshot.version),
            "name": .string(snapshot.name),
            "description": .string(snapshot.description),
            "enabled": .bool(snapshot.enabled),
            "status": .string(snapshot.status.rawValue),
            "trustTier": .string(snapshot.trustTier.rawValue),
            "tampered": .bool(snapshot.tampered),
            "ruleCount": .count(snapshot.ruleCount),
            "droppedRules": .array(snapshot.droppedRules.map(droppedPluginRule)),
            "hasUninstall": .bool(snapshot.hasUninstall),
            "uninstallActive": .bool(snapshot.uninstallActive),
            "locales": .object(snapshot.locales.mapValues(pluginLocaleBundle))
        ]
        if let extendsClientID = snapshot.extendsClientID { fields["extendsClientId"] = .string(extendsClientID) }
        if let author = snapshot.author { fields["author"] = .string(author) }
        if let homepage = snapshot.homepage { fields["homepage"] = .string(homepage) }
        if let accentColor = snapshot.accentColor { fields["accentColor"] = .string(accentColor) }
        if let logoDataURL = snapshot.logoDataURL { fields["logoDataUrl"] = .string(logoDataURL) }
        if let logoLightDataURL = snapshot.logoLightDataURL { fields["logoLightDataUrl"] = .string(logoLightDataURL) }
        if let logoDarkDataURL = snapshot.logoDarkDataURL { fields["logoDarkDataUrl"] = .string(logoDarkDataURL) }
        if let errorReason = snapshot.errorReason { fields["errorReason"] = .string(errorReason) }
        if let errorMessage = snapshot.errorMessage { fields["errorMessage"] = localizedMessage(errorMessage) }
        return .object(fields)
    }

    private static func droppedPluginRule(_ rule: DroppedPluginRule) -> RPCValue {
        var fields: [String: RPCValue] = [
            "ruleId": .string(rule.ruleID),
            "path": .string(rule.path),
            "reason": .string(rule.reason)
        ]
        if let msg = rule.reasonMessage { fields["reasonMessage"] = localizedMessage(msg) }
        return .object(fields)
    }

    private static func pluginLocaleBundle(_ bundle: PluginLocaleBundle) -> RPCValue {
        var fields: [String: RPCValue] = [
            "rules": .object(bundle.rules.mapValues(pluginLocaleRuleCopy)),
            "installEntries": .object(bundle.installEntries.mapValues(RPCValue.string))
        ]
        if let name = bundle.name { fields["name"] = .string(name) }
        if let description = bundle.description { fields["description"] = .string(description) }
        if let protectedSummary = bundle.protectedSummary { fields["protectedSummary"] = .string(protectedSummary) }
        return .object(fields)
    }

    private static func pluginLocaleRuleCopy(_ copy: PluginLocaleRuleCopy) -> RPCValue {
        var fields: [String: RPCValue] = [:]
        if let displayName = copy.displayName { fields["displayName"] = .string(displayName) }
        if let explanation = copy.explanation { fields["explanation"] = .string(explanation) }
        return .object(fields)
    }

    static func inventorySnapshot(_ snapshot: InventorySnapshot) -> RPCValue {
        .object([
            "revision": .count(snapshot.revision),
            "generatedAt": timestamp(snapshot.generatedAt),
            "sources": .array(snapshot.sources.map(inventorySourceSummary)),
            "rejectedSources": .array(snapshot.rejectedSources.map(rejectedInventorySource)),
            "skillEntities": .array(snapshot.skillEntities.map(skillEntity)),
            "unlinkedMounts": .array(snapshot.unlinkedMounts.map(unlinkedSkillMount)),
            "groups": .array(snapshot.skillGroups.map(skillDedupeGroup)),
            "mcpServers": .array(snapshot.mcpServers.map(mcpServerEntry))
        ])
    }

    static func inventoryCleanupPlan(_ plan: InventoryCleanupPlan) -> RPCValue {
        .object([
            "groups": .array(plan.groups.map { group in
                .object([
                    "groupId": .string(group.groupID),
                    "name": .string(group.name),
                    "keptEntryId": .string(group.keptEntryID),
                    "keptPath": .string(group.keptPath)
                ])
            }),
            "removals": .array(plan.removals.map { removal in
                .object([
                    "entryId": .string(removal.entryID),
                    "groupId": .string(removal.groupID),
                    "path": .string(removal.path),
                    "kind": .string(removal.kind.rawValue),
                    "bytes": .integer(removal.bytes)
                ])
            }),
            "skipped": .array(plan.skipped.map { skipped in
                .object([
                    "entryId": .string(skipped.entryID),
                    "path": .string(skipped.path),
                    "reason": .string(skipped.reason),
                    "reasonMessage": localizedMessage(skipped.reasonMessage)
                ])
            })
        ])
    }

    private static func inventorySourceSummary(_ source: InventorySourceSummary) -> RPCValue {
        var fields: [String: RPCValue] = [
            "sourceId": .string(source.sourceID),
            "clientId": .string(source.clientID),
            "kind": .string(source.kind.rawValue),
            "path": .string(source.path),
            "trust": .string(source.trust.rawValue),
            "allowsCleanup": .bool(source.allowsCleanup),
            "status": .string(source.status.rawValue)
        ]
        if let format = source.format {
            fields["format"] = .string(format.rawValue)
        }
        return .object(fields)
    }

    private static func rejectedInventorySource(_ rejected: RejectedInventorySource) -> RPCValue {
        .object([
            "clientId": .string(rejected.clientID),
            "kind": .string(rejected.kind.rawValue),
            "rawPath": .string(rejected.rawPath),
            "reason": .string(rejected.reason),
            "reasonMessage": localizedMessage(rejected.reasonMessage)
        ])
    }

    private static func skillEntityKey(_ key: SkillEntityKey) -> RPCValue {
        .object([
            "volumeId": .integer(Int64(clamping: key.volumeID)),
            "fileId": .integer(Int64(clamping: key.fileID)),
            "fileIdHigh": .integer(Int64(clamping: key.fileIDHigh))
        ])
    }

    private static func skillMount(_ mount: SkillMount) -> RPCValue {
        .object([
            "entryId": .string(mount.entryID),
            "sourceId": .string(mount.sourceID),
            "clientId": .string(mount.clientID),
            "name": .string(mount.name),
            "path": .string(mount.path),
            "targetPath": .string(mount.targetPath),
            "trust": .string(mount.trust.rawValue),
            "allowsCleanup": .bool(mount.allowsCleanup),
            "removable": .bool(mount.removable)
        ])
    }

    private static func unlinkedSkillMount(_ mount: UnlinkedSkillMount) -> RPCValue {
        var fields: [String: RPCValue] = [
            "entryId": .string(mount.entryID),
            "sourceId": .string(mount.sourceID),
            "clientId": .string(mount.clientID),
            "name": .string(mount.name),
            "path": .string(mount.path),
            "kind": .string(mount.kind.rawValue),
            "trust": .string(mount.trust.rawValue),
            "allowsCleanup": .bool(mount.allowsCleanup),
            "removable": .bool(mount.removable)
        ]
        if let targetPath = mount.targetPath {
            fields["targetPath"] = .string(targetPath)
        }
        return .object(fields)
    }

    private static func skillEntity(_ entity: SkillEntity) -> RPCValue {
        var fields: [String: RPCValue] = [
            "entryId": .string(entity.entryID),
            "sourceId": .string(entity.sourceID),
            "clientId": .string(entity.clientID),
            "entityKey": skillEntityKey(entity.entityKey),
            "name": .string(entity.name),
            "path": .string(entity.path),
            "sizeBytes": .integer(entity.sizeBytes),
            "reclaimableBytes": .integer(entity.reclaimableBytes),
            "sharedBytes": .integer(entity.sharedBytes),
            "fileCount": .count(entity.fileCount),
            "modifiedAt": timestamp(entity.modifiedAt),
            "contentHash": .string(entity.contentHash),
            "trust": .string(entity.trust.rawValue),
            "allowsCleanup": .bool(entity.allowsCleanup),
            "managedByLock": .bool(entity.managedByLock),
            "mounts": .array(entity.mounts.map(skillMount)),
            "dependentMountCount": .count(entity.dependentMountCount),
            "depsMissing": .array(entity.depsMissing.map(RPCValue.string)),
            "depsUnknown": .array(entity.depsUnknown.map(RPCValue.string)),
            "removable": .bool(entity.removable)
        ]
        if let description = entity.description {
            fields["description"] = .string(description)
        }
        if let version = entity.version {
            fields["version"] = .string(version)
        }
        return .object(fields)
    }

    private static func skillDedupeGroup(_ group: SkillDedupeGroup) -> RPCValue {
        var fields: [String: RPCValue] = [
            "groupId": .string(group.groupID),
            "name": .string(group.name),
            "kind": .string(group.kind.rawValue),
            "entityIds": .array(group.entityIDs.map(RPCValue.string)),
            "removableEntityIds": .array(group.removableEntityIDs.map(RPCValue.string)),
            "switchedForDependents": .bool(group.switchedForDependents),
            "reclaimableBytes": .integer(group.reclaimableBytes)
        ]
        if let keptEntityID = group.keptEntityID {
            fields["keptEntityId"] = .string(keptEntityID)
        }
        return .object(fields)
    }

    private static func mcpServerEntry(_ server: MCPServerEntry) -> RPCValue {
        var fields: [String: RPCValue] = [
            "entryId": .string(server.entryID),
            "sourceId": .string(server.sourceID),
            "clientId": .string(server.clientID),
            "name": .string(server.name),
            "transport": .string(server.transport.rawValue),
            "args": .array(server.args.map(RPCValue.string)),
            "envKeys": .array(server.envKeys.map(RPCValue.string)),
            "headerKeys": .array(server.headerKeys.map(RPCValue.string)),
            "scope": .string(server.scope),
            "configPath": .string(server.configPath),
            "status": .string(server.status.rawValue),
            "commandOutsidePath": .bool(server.commandOutsidePath)
        ]
        if let command = server.command { fields["command"] = .string(command) }
        if let url = server.url { fields["url"] = .string(url) }
        if let projectPath = server.projectPath { fields["projectPath"] = .string(projectPath) }
        if let statusReason = server.statusReason { fields["statusReason"] = .string(statusReason) }
        if let statusReasonMessage = server.statusReasonMessage {
            fields["statusReasonMessage"] = localizedMessage(statusReasonMessage)
        }
        return .object(fields)
    }

    private static func timestamp(_ date: Date) -> RPCValue {
        .string(Date.ISO8601FormatStyle().format(date))
    }
}
