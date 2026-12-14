import AICleanerCore
import CPlatformSupport
import Dispatch
#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SidecarServer {
    func previewUninstall(_ params: [String: RPCValue]) async throws -> RPCValue {
        let clientID = try requiredString("clientId", in: params)
        let includeUserData = try optionalBool("includeUserData", in: params) ?? false
        let includeCredentials = try optionalBool("includeCredentials", in: params) ?? false
        let planner = uninstallPlanner
        let plan: UninstallPlan
        do {
            plan = try await Task.detached(priority: .userInitiated) {
                try planner.plan(
                    clientID: clientID,
                    includeUserData: includeUserData,
                    includeCredentials: includeCredentials
                )
            }.value
        } catch UninstallError.unknownClient {
            throw RPCError.invalidParams
        }
        let token: String?
        if plan.isExecutable {
            let issued = UUID().uuidString
            uninstallPreview = UninstallPreview(token: issued, plan: plan)
            token = issued
        } else {
            uninstallPreview = nil
            token = nil
        }
        return .object([
            "confirmationToken": token.map(RPCValue.string) ?? .null,
            "plan": RPCWire.uninstallPlan(plan)
        ])
    }

    func executeUninstall(_ params: [String: RPCValue]) async throws -> RPCValue {
        let token = try requiredString("confirmationToken", in: params)
        guard let current = uninstallPreview, current.token == token else {
            throw RPCError.invalidConfirmation
        }
        let acknowledged = try optionalBool("acknowledgedDataLoss", in: params) ?? false
        if current.plan.includeCredentials && !acknowledged {
            throw RPCError.riskConfirmation
        }
        uninstallPreview = nil
        let executor = uninstallExecutor
        let plan = current.plan
        let result = await Task.detached(priority: .userInitiated) {
            executor.execute(plan: plan)
        }.value
        let cleanupResult = result.asCleanupResult()
        if let scan = session, !cleanupResult.trashedItems.isEmpty {
            let protectedPaths = (try? withStorage { try projectProtection.load() }) ?? scan.protectedPaths
            let protectedProjectSpaces = (try? withStorage { try projectProtection.loadProjectSpaces() }) ?? scan.protectedProjectSpaces
            let excludedItems = (try? withStorage { try exclusions.loadChecked() }) ?? scan.excludedItems
            let report = scan.rawReport.removing(trashedRecords: cleanupResult.trashedItems)
            refreshSession(scan, report: report, protectedPaths: protectedPaths,
                           protectedProjectSpaces: protectedProjectSpaces, excludedItems: excludedItems)
        }
        var reply: [String: RPCValue] = [
            "result": RPCWire.uninstallResult(result),
            "reportRevision": .count(reportRevision)
        ]
        appendHistory(result: cleanupResult, kind: .uninstall, to: &reply)
        return .object(reply)
    }
}
