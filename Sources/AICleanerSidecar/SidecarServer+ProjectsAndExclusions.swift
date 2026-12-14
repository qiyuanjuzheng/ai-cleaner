import AICleanerCore
import CPlatformSupport
import Dispatch
#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SidecarServer {
    func listExclusions() throws -> RPCValue {
        let records = try withStorage { try exclusions.loadChecked() }
        let statuses = Dictionary(records.map { record in
            (record.id.uuidString, RPCValue.bool(record.isProject == true || (try? platform.identity(at: record.url)) != nil))
        }, uniquingKeysWith: { first, _ in first })
        return try .object(["records": .model(records), "statuses": .object(statuses)])
    }

    func excludeItem(_ params: [String: RPCValue], scan: Session) throws -> RPCValue {
        let id = try requiredString("itemId", in: params)
        let item = try requiredItem(id, in: scan)
        let protectedPaths = try withStorage { try projectProtection.load() }
        let protectedProjectSpaces = try withStorage { try projectProtection.loadProjectSpaces() }
        let record = ExcludedItemRecord.from(item: item)
        let records = try withStorage { try exclusions.add(record) }
        let canonical = ExcludedItemMatcher.canonicalMatchPath(record.normalizedPath)
        let key = PlatformPath.comparisonKey(canonical, caseInsensitive: platform.pathsAreCaseInsensitive)
        let saved = records.first { candidate in
            guard candidate.isProject != true else { return false }
            let candidatePath = ExcludedItemMatcher.canonicalMatchPath(candidate.normalizedPath)
            return PlatformPath.comparisonKey(candidatePath, caseInsensitive: platform.pathsAreCaseInsensitive) == key
        } ?? record
        refreshSession(scan, report: scan.rawReport, protectedPaths: protectedPaths,
                       protectedProjectSpaces: protectedProjectSpaces, excludedItems: records)
        return try .object(["record": .model(saved), "reportRevision": .count(reportRevision)])
    }

    func excludeProject(_ params: [String: RPCValue], scan: Session) throws -> RPCValue {
        let project = try requiredProject(requiredString("projectId", in: params), scan: scan)
        let clientID = try requiredString("clientId", in: params)
        guard let path = project.id.workspacePath,
              let representative = project.sessions.first(where: { $0.clientID == clientID }) else {
            throw RPCError.invalidParams
        }
        let protectedPaths = try withStorage { try projectProtection.load() }
        let protectedProjectSpaces = try withStorage { try projectProtection.loadProjectSpaces() }
        let record = ExcludedItemRecord(
            path: path, displayName: project.id.name, clientID: clientID, clientName: representative.clientName,
            category: .sessions, isDirectory: true, isProject: true
        )
        let records = try withStorage { try exclusions.add(record) }
        let saved = records.first { $0.isProject == true && $0.clientID == clientID && $0.normalizedPath == path } ?? record
        let next = refreshSession(scan, report: scan.rawReport, protectedPaths: protectedPaths,
                                  protectedProjectSpaces: protectedProjectSpaces, excludedItems: records)
        return try .object(["record": .model(saved), "reportRevision": .count(reportRevision), "selection": selectionResult(next)])
    }

    func restoreExclusions(id: UUID?) throws -> RPCValue {
        let previous = try withStorage { try exclusions.loadChecked() }
        let remaining = id.map { id in previous.filter { $0.id != id } } ?? []
        guard remaining.count != previous.count else { return .object([:]) }
        let paths = try withStorage { try projectProtection.load() }
        let protectedProjectSpaces = try withStorage { try projectProtection.loadProjectSpaces() }
        try withStorage { try exclusions.save(remaining) }
        if let scan = session {
            refreshSession(scan, report: scan.rawReport, protectedPaths: paths,
                           protectedProjectSpaces: protectedProjectSpaces, excludedItems: remaining)
        }
        return .object([:])
    }

    func listProjects(_ params: [String: RPCValue], scan: Session) throws -> RPCValue {
        let clientID = try optionalString("clientId", in: params)
        let includeAll = try optionalBool("includeAllClients", in: params) ?? false
        let projects = scan.catalog.projects.compactMap { project -> RPCValue? in
            if let clientID, !project.sessions.contains(where: { $0.clientID == clientID }) { return nil }
            let path = project.id.workspacePath
            let isProtected = path.map(scan.protectedPaths.contains) ?? false
            let scope = ProjectScope(project: project, clientID: includeAll && path != nil ? nil : clientID)
            let sessions = projectSessions(scope, scan: scan)
            guard !sessions.isEmpty || isProtected else { return nil }
            var fields: [String: RPCValue] = [
                "projectId": .string(projectID(project.id)), "name": .string(project.id.name),
                "sessionCount": .count(sessions.count), "sizeBytes": .integer(sessions.reduce(0) { $0 + $1.sizeBytes }),
                "isProtected": .bool(isProtected)
            ]
            if let path { fields["workspacePath"] = .string(path) }
            return .object(fields)
        }
        return .object(["projects": .array(projects)])
    }

    func projectSessions(_ scope: ProjectScope, scan: Session) -> [CleanableItem] {
        scope.project.sessions.compactMap { item in
            guard scope.clientID == nil || item.clientID == scope.clientID else { return nil }
            return scan.itemsByID[item.id]
        }
    }

    func projectID(_ project: SessionProjectID) -> String {
        project.workspacePath.map { "workspace:\($0)" } ?? "unidentified"
    }

    func requiredProject(_ id: String, scan: Session) throws -> SessionProject {
        guard let project = scan.catalog.projects.first(where: { projectID($0.id) == id }) else {
            throw RPCError.invalidParams
        }
        return project
    }

    func setProjectProtection(_ params: [String: RPCValue]) throws -> RPCValue {
        guard let scan = session else { throw RPCError.scanNotFound }
        let project = try requiredProject(requiredString("projectId", in: params), scan: scan)
        guard let path = project.id.workspacePath,
              let enabled = try optionalBool("enabled", in: params) else { throw RPCError.invalidParams }
        var paths = try withStorage { try projectProtection.load() }
        let protectedProjectSpaces = try withStorage { try projectProtection.loadProjectSpaces() }
        let original = paths
        if enabled { paths.insert(path) } else { paths.remove(path) }
        if paths != scan.protectedPaths || protectedProjectSpaces != scan.protectedProjectSpaces || paths != original {
            let records = try withStorage { try exclusions.loadChecked() }
            if paths != original { try withStorage { try projectProtection.save(paths) } }
            refreshSession(scan, report: scan.rawReport, protectedPaths: paths,
                           protectedProjectSpaces: protectedProjectSpaces, excludedItems: records)
        }
        return .object(["isProtected": .bool(enabled)])
    }

    func listProjectSpaces(_ params: [String: RPCValue]) throws -> RPCValue {
        guard Set(params.keys).isSubset(of: ["scanId"]) else { throw RPCError.invalidParams }
        let scan = try requiredSession(params)
        let index = scan.report.projectSpaceIndex
        let displayed = scan.report.allDisplayedItems
        var summaries = index.summaries(items: displayed, platform: platform)
        let existingIDs = Set(summaries.map(\.id))

        // 已开启项目级保护的项目即使当前所有条目被排除/清理，也保留在列表中，确保用户仍可解除保护。
        for wireID in scan.protectedProjectSpaces.keys.sorted() {
            guard let project = index.project(forWireValue: wireID),
                  project != .unidentified,
                  !existingIDs.contains(project) else { continue }
            let meta = index.metadata(for: project)
            summaries.append(ProjectSpaceSummary(
                id: project,
                name: meta?.name ?? project.displayName,
                displayPath: meta?.displayPath ?? project.displayPath,
                identifiedBytes: 0,
                recommendedBytes: 0
            ))
        }

        let payload: [RPCValue] = summaries.map { summary in
            let members = index.items(for: summary.id, in: displayed, platform: platform)
            let state = index.protectionState(
                for: summary.id,
                items: members,
                legacyProtection: scan.legacyProtection,
                protectedProjectSpaces: scan.protectedProjectSpaces,
                platform: platform
            )
            let isProjectProtected = summary.id != .unidentified && scan.protectedProjectSpaces[summary.id.wireValue] != nil
            var fields: [String: RPCValue] = [
                "projectId": .string(summary.id.wireValue),
                "name": .string(summary.name),
                "identifiedBytes": .integer(summary.identifiedBytes),
                "recommendedBytes": .integer(summary.recommendedBytes),
                "protection": .string(state.rawValue),
                "isProjectProtected": .bool(isProjectProtected),
                "spaceKind": .string(summary.spaceKind.rawValue),
                "clientIds": .array(summary.clientIDs.map(RPCValue.string)),
                "itemCount": .integer(Int64(summary.itemCount)),
                "sessionCount": .integer(Int64(summary.sessionCount)),
                "taskWorkspaceCount": .integer(Int64(summary.taskWorkspaceCount)),
                "worktreeCount": .integer(Int64(summary.worktreeCount)),
            ]
            if let path = summary.displayPath {
                fields["workspacePath"] = .string(path)
            }
            return .object(fields)
        }
        return .object(["projects": .array(payload)])
    }

    func setProjectSpaceProtection(_ params: [String: RPCValue]) throws -> RPCValue {
        guard Set(params.keys).isSubset(of: ["scanId", "projectId", "enabled"]) else { throw RPCError.invalidParams }
        let scan = try requiredSession(params)
        let rawID = try requiredString("projectId", in: params)
        guard let enabled = try optionalBool("enabled", in: params) else { throw RPCError.invalidParams }
        let index = scan.report.projectSpaceIndex
        guard let project = index.project(forWireValue: rawID), project != .unidentified else {
            throw RPCError.invalidParams
        }
        let protectedPaths = try withStorage { try projectProtection.load() }
        var spaces = try withStorage { try projectProtection.loadProjectSpaces() }
        let original = spaces
        if enabled {
            var trustedPaths = Set(index.metadata(for: project)?.checkoutPaths ?? [])
            if let displayPath = index.metadata(for: project)?.displayPath ?? project.displayPath {
                trustedPaths.insert(displayPath)
            }
            let validPaths = Set(trustedPaths.filter { PlatformPath.isAbsolute($0) && !$0.contains("\0") })
            guard !validPaths.isEmpty else { throw RPCError.invalidParams }
            spaces[project.wireValue] = validPaths
        } else {
            spaces.removeValue(forKey: project.wireValue)
        }
        if spaces != original {
            try withStorage { try projectProtection.saveProjectSpaces(spaces) }
        }
        let excludedItems = try withStorage { try exclusions.loadChecked() }
        let refreshed = refreshSession(
            scan,
            report: scan.rawReport,
            protectedPaths: protectedPaths,
            protectedProjectSpaces: spaces,
            excludedItems: excludedItems
        )
        return .object(["reportRevision": .count(reportRevision), "selection": selectionResult(refreshed)])
    }

    @discardableResult
    func refreshSession(_ scan: Session, report: ScanReport, protectedPaths: Set<String>,
                                protectedProjectSpaces: [String: Set<String>],
                                excludedItems: [ExcludedItemRecord]) -> Session {
        let next = Session(id: scan.id, report: report, snapshots: scan.snapshots, protectedPaths: protectedPaths,
                           protectedProjectSpaces: protectedProjectSpaces, excludedItems: excludedItems, platform: platform)
        session = next
        cachedQueries.removeAll()
        reportRevision += 1
        preview = nil
        replaceSelection(selectedIDs.filter { id in
            guard let item = next.itemsByID[id] else { return false }
            return item.hardProtectionReason == nil
        })
        return next
    }

    func listRepoRoots() throws -> RPCValue {
        let roots = try withStorage { try repoRoots.loadChecked() }
        let statuses = Dictionary(roots.map { root in
            let exists = (try? platform.identity(at: root.url))?.kind == .directory
            return (root.id.uuidString, RPCValue.bool(exists))
        }, uniquingKeysWith: { first, _ in first })
        return try .object(["roots": .model(roots), "statuses": .object(statuses)])
    }

    func validateRepoRoot(_ params: [String: RPCValue]) throws -> RPCValue {
        guard Set(params.keys) == ["path"] else { throw RPCError.invalidParams }
        let url = try directoryURL(params)
        let decision = repoRoots.validate(url: url)
        if let reason = decision.blockReason {
            var payload: [String: RPCValue] = ["allowed": .bool(false), "reason": .string(reason)]
            if let localized = decision.localizedReason {
                payload["reasonMessage"] = RPCWire.localizedMessage(localized)
            }
            return .object(payload)
        }
        return .object(["allowed": .bool(true)])
    }

    func addRepoRoot(_ params: [String: RPCValue]) throws -> RPCValue {
        guard params["path"] != nil,
              params.keys.allSatisfy({ $0 == "path" || $0 == "displayName" }) else {
            throw RPCError.invalidParams
        }
        let url = try directoryURL(params)
        let title = try optionalString("displayName", in: params)
        do {
            let added = try repoRoots.add(url: url, displayName: title)
            return try .object(["root": .model(added)])
        } catch RepoRootError.protectedPath(let reason) {
            let decision = repoRoots.validate(url: url)
            throw safetyBlocked(reason, localized: decision.localizedReason)
        } catch let error as RepoRootError {
            throw RPCError(-32011, "Invalid path", name: "INVALID_PATH", reason: error.description, localizedMessage: error.localizedMessage())
        } catch {
            throw RPCError.storage(error)
        }
    }

    func removeRepoRoot(_ params: [String: RPCValue]) throws -> RPCValue {
        guard Set(params.keys) == ["id"] else { throw RPCError.invalidParams }
        let id = try requiredUUID("id", in: params)
        let remaining = try withStorage { try repoRoots.remove(id: id) }
        return try .object(["roots": .model(remaining)])
    }
}
