#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 执行卸载计划：先包管理器步骤，再逐个把文件目标移入系统废纸篓。
///
/// 每个目标在移动前都会重新校验：运行状态、`validateUninstallTarget`（含目录后代）、
/// 受保护项目、根节点身份是否与预览一致。任何校验失败只影响该条目，不会升级为永久删除。
public struct UninstallExecutor: Sendable {
    public let safetyGuard: SafetyGuard
    private let platform: any PlatformAdapter
    private let runner: PackageManagerRunner
    private let processLister: any RunningProcessListing
    private let performer: any TrashPerforming
    private let projectProtection: ProjectProtectionStore?

    public init(
        platform: any PlatformAdapter,
        safetyGuard: SafetyGuard? = nil,
        runner: PackageManagerRunner? = nil,
        processLister: (any RunningProcessListing)? = nil,
        performer: (any TrashPerforming)? = nil,
        projectProtection: ProjectProtectionStore? = nil
    ) {
        self.platform = platform
        self.safetyGuard = safetyGuard ?? SafetyGuard(platform: platform)
        self.runner = runner ?? PackageManagerRunner(platform: platform)
        self.processLister = processLister ?? SystemRunningProcessLister(platform: platform.platform)
        self.performer = performer ?? PlatformTrashPerformer(platform: platform)
        self.projectProtection = projectProtection
    }

    public func execute(plan: UninstallPlan, isCancelled: @Sendable () -> Bool = { false }) -> UninstallResult {
        var trashed: [TrashedUninstallRecord] = []
        var packageOutcomes: [UninstallPackageOutcome] = []
        var skipped: [UninstallFailure] = []
        var failed: [UninstallFailure] = []
        var freed: Int64 = 0

        func finish() -> UninstallResult {
            UninstallResult(clientID: plan.clientID, clientName: plan.clientName, trashed: trashed,
                            packageOutcomes: packageOutcomes, skipped: skipped, failed: failed,
                            freedBytes: freed, completedAt: Date())
        }

        // 执行前再次阻断：客户端在预览之后可能已被重新启动。
        var blockers = plan.blockers
        if let process = RunningProcessMatcher.firstMatch(
            in: processLister.runningExecutables(), appURLs: plan.runningCheck.appURLs,
            processNames: plan.runningCheck.processNames, caseInsensitive: platform.pathsAreCaseInsensitive,
            excludedAppURLs: plan.runningCheck.excludedAppURLs
        ), !blockers.contains(.running(process: process)) {
            blockers.append(.running(process: process))
        }
        if let blocker = blockers.first {
            skipped = plan.entries.map { UninstallFailure(entry: $0, reason: blocker.message) }
            return finish()
        }

        var protectedPaths: [String] = []
        var protectionUnreadable = false
        if let projectProtection {
            do {
                protectedPaths = try projectProtection.loadUninstallProtectedPaths().map(PlatformPath.normalize)
            } catch {
                protectionUnreadable = true
            }
        }
        let caseInsensitive = platform.pathsAreCaseInsensitive

        for entry in plan.entries where entry.isPackage {
            guard let step = entry.packageStep else { continue }
            if isCancelled() { break }
            let outcome = runner.uninstall(step)
            packageOutcomes.append(UninstallPackageOutcome(
                entry: entry, commandLine: step.commandLine, success: outcome.success,
                message: outcome.message, messageDetail: outcome.messageDetail
            ))
        }

        for entry in plan.entries where !entry.isPackage {
            if isCancelled() { break }
            guard let url = entry.url else { continue }
            let normalized = PlatformPath.normalize(url)

            let targetCheck = safetyGuard.validateUninstallTarget(url)
            if let reason = targetCheck.blockReason {
                skipped.append(UninstallFailure(entry: entry, reason: reason, reasonMessage: targetCheck.localizedReason))
                continue
            }
            if protectionUnreadable {
                failed.append(UninstallFailure(
                    entry: entry,
                    reason: "无法读取项目保护设置，请检查设置后重试",
                    reasonMessage: LocalizedMessage(key: "core.cleanup.projectProtectionUnreadable")
                ))
                continue
            }
            if let detail = UninstallPlanner.projectProtectionReasonDetail(
                tier: entry.tier, path: normalized, protectedPaths: protectedPaths, caseInsensitive: caseInsensitive
            ) {
                skipped.append(UninstallFailure(entry: entry, reason: detail.reason, reasonMessage: detail.localized))
                continue
            }
            guard let identity = try? platform.identity(at: url) else {
                failed.append(UninstallFailure(
                    entry: entry,
                    reason: "条目不存在或已被外部移除",
                    reasonMessage: LocalizedMessage(key: "core.cleanup.missingOrRemoved")
                ))
                continue
            }
            if let token = entry.identityToken, token != FileIdentityToken(identity) {
                failed.append(UninstallFailure(
                    entry: entry,
                    reason: "条目在预览后被替换，请重新预览",
                    reasonMessage: LocalizedMessage(key: "core.uninstall.replacedAfterPreview")
                ))
                continue
            }
            let recursiveCheck = safetyGuard.validateUninstallTargetRecursively(url, isCancelled: isCancelled)
            if isCancelled() { break }
            if let reason = recursiveCheck.blockReason {
                skipped.append(UninstallFailure(entry: entry, reason: reason, reasonMessage: recursiveCheck.localizedReason))
                continue
            }

            do {
                let location = try performer.trashItem(at: url)
                trashed.append(TrashedUninstallRecord(entry: entry, resultingTrashURL: location, trashedBytes: max(0, entry.sizeBytes)))
                freed += max(0, entry.sizeBytes)
            } catch {
                let detail = (error as? TrashError)?.description ?? String(describing: error)
                let hint = entry.kind == .appBundle ? "（若应用由管理员安装，请在访达中手动移除）" : ""
                failed.append(UninstallFailure(
                    entry: entry,
                    reason: "移入废纸篓失败：\(detail)\(hint)",
                    reasonMessage: LocalizedMessage(
                        key: entry.kind == .appBundle ? "core.uninstall.trashAppFailed" : "core.cleanup.trashFailed",
                        params: ["detail": .string(detail)]
                    )
                ))
            }
        }
        return finish()
    }
}
