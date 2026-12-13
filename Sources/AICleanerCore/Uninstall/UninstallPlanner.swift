#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

public enum UninstallError: Error, Equatable, Sendable {
    case unknownClient(String)
}

/// 由规则声明（`rules/install/*.json` + 扫描规则）生成卸载计划。计划只包含规则白名单内、
/// 已存在且通过 `SafetyGuard.validateUninstallTarget` 的目标；前端无法影响路径或命令。
public struct UninstallPlanner: Sendable {
    public let platform: any PlatformAdapter
    public let safetyGuard: SafetyGuard
    private let sizer: DirectorySizer
    private let runner: PackageManagerRunner
    private let processLister: any RunningProcessListing
    private let projectProtection: ProjectProtectionStore?
    private let profiles: [String: AIClientProfile]
    private let specs: [String: ClientInstallSpec]

    public init(
        platform: any PlatformAdapter,
        safetyGuard: SafetyGuard? = nil,
        profiles: [AIClientProfile]? = nil,
        specs: [String: ClientInstallSpec]? = nil,
        runner: PackageManagerRunner? = nil,
        processLister: (any RunningProcessListing)? = nil,
        projectProtection: ProjectProtectionStore? = nil
    ) {
        let guardToUse = safetyGuard ?? SafetyGuard(platform: platform)
        self.platform = platform
        self.safetyGuard = guardToUse
        self.sizer = DirectorySizer(platform: platform)
        self.runner = runner ?? PackageManagerRunner(platform: platform)
        self.processLister = processLister ?? SystemRunningProcessLister(platform: platform.platform)
        self.projectProtection = projectProtection
        let resolvedProfiles = profiles ?? BuiltInClientRules.profiles(for: platform, safetyGuard: guardToUse)
        self.profiles = Dictionary(resolvedProfiles.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        self.specs = specs ?? InstallRuleCatalog.specs(for: platform)
    }

    /// 当前平台上声明了安装规则的客户端 ID。
    public var supportedClientIDs: Set<String> {
        Set(specs.keys).intersection(profiles.keys)
    }

    // MARK: - Install status

    /// 廉价的安装状态：仅检查应用 / 二进制是否存在，以及包管理器 bin 目录中是否有同名可执行文件。
    public func installStatuses() -> [String: ClientInstallStatus] {
        var installedSpecs: [String: ClientInstallSpec] = [:]
        for (id, spec) in specs where profiles[id] != nil && spec.hasInstallableArtifacts {
            if isInstalledCheaply(spec) { installedSpecs[id] = spec }
        }
        let executables = installedSpecs.isEmpty ? [] : processLister.runningExecutables()
        return Dictionary(uniqueKeysWithValues: specs.keys.compactMap { id -> (String, ClientInstallStatus)? in
            guard profiles[id] != nil else { return nil }
            guard let spec = installedSpecs[id] else { return (id, ClientInstallStatus(installed: false, running: false)) }
            let running = RunningProcessMatcher.firstMatch(
                in: executables, appURLs: spec.appURLs, processNames: spec.processNames,
                caseInsensitive: platform.pathsAreCaseInsensitive,
                excludedAppURLs: otherAppURLs(excluding: id)
            ) != nil
            return (id, ClientInstallStatus(installed: true, running: running))
        })
    }

    private func isInstalledCheaply(_ spec: ClientInstallSpec) -> Bool {
        if spec.apps.contains(where: { $0.urls.contains(where: exists) }) { return true }
        if spec.binaries.contains(where: { $0.urls.contains(where: exists) }) { return true }
        let hints = spec.packages.flatMap(\.processNames)
        return !hints.isEmpty && runner.binaryHintExists(named: hints)
    }

    private func exists(_ url: URL) -> Bool {
        (try? platform.identity(at: url)) != nil
    }

    // MARK: - Plan

    private struct Candidate {
        let id: String
        let kind: UninstallEntryKind
        let tier: UninstallTier
        let displayName: String
        let url: URL
    }

    public func plan(
        clientID: String,
        includeUserData: Bool,
        includeCredentials: Bool,
        isCancelled: @Sendable () -> Bool = { false }
    ) throws -> UninstallPlan {
        guard let profile = profiles[clientID], let spec = specs[clientID] else {
            throw UninstallError.unknownClient(clientID)
        }
        // 凭据层是「彻底清除」，隐含用户数据层。
        let userData = includeUserData || includeCredentials
        let allowed: Set<UninstallTier> = includeCredentials
            ? [.app, .residual, .userData, .credentials]
            : (userData ? [.app, .residual, .userData] : [.app, .residual])

        var candidates: [Candidate] = []
        for app in spec.apps {
            for (index, url) in app.urls.enumerated() {
                candidates.append(Candidate(id: "app:\(app.id):\(index)", kind: .appBundle, tier: .app,
                                            displayName: app.displayName, url: url))
            }
        }
        for binary in spec.binaries {
            for (index, url) in binary.urls.enumerated() {
                candidates.append(Candidate(id: "bin:\(binary.id):\(index)", kind: .binary, tier: .app,
                                            displayName: binary.displayName, url: url))
            }
        }
        for residue in spec.residues {
            candidates.append(Candidate(id: "residue:\(residue.id)", kind: .residue, tier: .residual,
                                        displayName: residue.displayName, url: residue.url))
        }
        for root in spec.dataRoots {
            candidates.append(Candidate(id: "root:\(root.id)", kind: .data, tier: root.tier,
                                        displayName: root.displayName, url: root.url))
        }
        for rule in profile.rules where rule.includeInUninstall {
            let tier: UninstallTier
            switch rule.category {
            case .cache, .temporary, .logs:
                guard rule.recommendation != .notRecommended else { continue }
                tier = .residual
            case .sessions: tier = .userData
            case .protectedData: tier = .credentials
            case .custom: continue
            }
            let resolvedURLs = rule.resolveURLs(homeDirectory: platform.homeDirectory, platform: platform)
            for (index, url) in resolvedURLs.enumerated() {
                let candidateID = resolvedURLs.count == 1 ? "rule:\(rule.id)" : "rule:\(rule.id):\(index)"
                candidates.append(Candidate(id: candidateID, kind: .data, tier: tier, displayName: rule.displayName,
                                            url: url))
            }
        }

        var protectedProjects: Set<String> = []
        var protectionUnreadable = false
        if let projectProtection {
            do {
                protectedProjects = try projectProtection.loadUninstallProtectedPaths()
            } catch {
                protectionUnreadable = true
            }
        }
        let protectedPaths = protectedProjects.map(PlatformPath.normalize)
        let caseInsensitive = platform.pathsAreCaseInsensitive

        var skipped: [UninstallSkippedEntry] = []
        var kept: [(candidate: Candidate, identity: FileIdentity)] = []
        for candidate in candidates where allowed.contains(candidate.tier) {
            if isCancelled() { break }
            guard let identity = try? platform.identity(at: candidate.url) else { continue }
            let path = PlatformPath.normalize(candidate.url)
            let safetyCheck = safetyGuard.validateUninstallTarget(candidate.url)
            if let reason = safetyCheck.blockReason {
                skipped.append(UninstallSkippedEntry(
                    displayName: candidate.displayName,
                    path: path,
                    reason: reason,
                    reasonMessage: safetyCheck.localizedReason
                ))
                continue
            }
            if let detail = Self.projectProtectionReasonDetail(
                tier: candidate.tier, path: path, protectedPaths: protectedPaths, caseInsensitive: caseInsensitive
            ) {
                skipped.append(UninstallSkippedEntry(
                    displayName: candidate.displayName,
                    path: path,
                    reason: detail.reason,
                    reasonMessage: detail.localized
                ))
                continue
            }
            kept.append((candidate, identity))
        }

        // 去重：父目录已在计划中时，丢弃其后代与重复路径（同路径时保留较低层级）。
        let tierOrder: [UninstallTier: Int] = [.app: 0, .residual: 1, .userData: 2, .credentials: 3]
        let ordered = kept.sorted { lhs, rhs in
            let l = PlatformPath.normalize(lhs.candidate.url)
            let r = PlatformPath.normalize(rhs.candidate.url)
            if l.count != r.count { return l.count < r.count }
            return (tierOrder[lhs.candidate.tier] ?? 0) < (tierOrder[rhs.candidate.tier] ?? 0)
        }
        var keptPaths: [String] = []
        var entries: [UninstallEntry] = []
        for item in ordered {
            if isCancelled() { break }
            let path = PlatformPath.normalize(item.candidate.url)
            if keptPaths.contains(where: { PlatformPath.isEqualOrDescendant(path, of: $0, caseInsensitive: caseInsensitive) }) {
                continue
            }
            keptPaths.append(path)
            let inspection = sizer.inspect(url: item.candidate.url, safetyGuard: nil, isCancelled: isCancelled)
            entries.append(UninstallEntry(
                id: item.candidate.id, kind: item.candidate.kind, tier: item.candidate.tier,
                displayName: item.candidate.displayName, url: item.candidate.url,
                sizeBytes: inspection?.sizeBytes ?? item.identity.size,
                fileCount: inspection?.fileCount ?? 1,
                isDirectory: inspection?.isDirectory ?? (item.identity.kind == .directory),
                packageStep: nil, identityToken: FileIdentityToken(item.identity)
            ))
        }

        // 包管理器步骤：只有确认由该管理器安装才生成。
        for package in spec.packages {
            if isCancelled() { break }
            let detection = runner.detect(package)
            guard detection.state == .installed, let step = detection.step else { continue }
            entries.append(UninstallEntry(
                id: "pkg:\(package.id)", kind: .package, tier: .app, displayName: package.displayName,
                url: nil, sizeBytes: 0, fileCount: 0, isDirectory: false, packageStep: step, identityToken: nil
            ))
        }

        entries.sort { lhs, rhs in
            let l = tierOrder[lhs.tier] ?? 0, r = tierOrder[rhs.tier] ?? 0
            if l != r { return l < r }
            if lhs.sizeBytes != rhs.sizeBytes { return lhs.sizeBytes > rhs.sizeBytes }
            return lhs.id < rhs.id
        }

        let runningCheck = RunningCheck(
            appURLs: spec.appURLs,
            processNames: spec.processNames,
            excludedAppURLs: otherAppURLs(excluding: clientID)
        )
        var blockers: [UninstallBlocker] = []
        if let process = RunningProcessMatcher.firstMatch(
            in: processLister.runningExecutables(), appURLs: runningCheck.appURLs,
            processNames: runningCheck.processNames, caseInsensitive: caseInsensitive,
            excludedAppURLs: runningCheck.excludedAppURLs
        ) {
            blockers.append(.running(process: process))
        }
        if protectionUnreadable { blockers.append(.protectionUnreadable) }
        if entries.isEmpty { blockers.append(.nothingToUninstall) }

        var warnings: [String] = []
        var warningMessages: [LocalizedMessage] = []
        if !entries.contains(where: { $0.tier == .app }) && !entries.isEmpty {
            warnings.append("未检测到应用本体，仅会清理数据与残留")
            warningMessages.append(LocalizedMessage(key: "core.uninstall.warn.noAppBinary"))
        }
        if entries.contains(where: \.isPackage) {
            warnings.append("通过包管理器卸载的软件不会进入废纸篓，需要时可重新安装")
            warningMessages.append(LocalizedMessage(key: "core.uninstall.warn.packageNoTrash"))
        }
        if userData && !protectedProjects.isEmpty {
            warnings.append("已设置受保护项目，涉及会话与用户数据的条目已被跳过")
            warningMessages.append(LocalizedMessage(key: "core.uninstall.warn.protectedProjectsSkipped"))
        }
        if includeCredentials {
            warnings.append("将移除配置、登录态与主数据库，重新使用需要重新登录并重新配置")
            warningMessages.append(LocalizedMessage(key: "core.uninstall.warn.credentialsRemoval"))
        } else if userData {
            warnings.append("聊天会话与用户数据将被移入废纸篓")
            warningMessages.append(LocalizedMessage(key: "core.uninstall.warn.userDataTrash"))
        }
        let overlappingClients = overlappingOtherClientNames(for: entries, excluding: clientID, caseInsensitive: caseInsensitive)
        if !overlappingClients.isEmpty {
            let joined = overlappingClients.joined(separator: "、")
            warnings.append("清理范围包含其他客户端的数据目录（\(joined)），继续将一并移除")
            warningMessages.append(LocalizedMessage(
                key: "core.uninstall.warn.overlappingClients",
                params: ["clients": .string(overlappingClients.joined(separator: ", "))]
            ))
        }

        return UninstallPlan(
            clientID: clientID, clientName: profile.name,
            includeUserData: userData, includeCredentials: includeCredentials,
            entries: entries, skipped: skipped, blockers: blockers, warnings: warnings,
            warningMessages: warningMessages,
            runningCheck: runningCheck
        )
    }

    private func otherAppURLs(excluding clientID: String) -> [URL] {
        specs.values
            .filter { $0.profileID != clientID }
            .flatMap(\.appURLs)
    }

    /// 检查当前卸载计划中待移除的目录是否包含其他客户端已存在的数据目录（例如 ~/.kiro 包含 ~/.kiro/crew）。
    private func overlappingOtherClientNames(
        for entries: [UninstallEntry],
        excluding clientID: String,
        caseInsensitive: Bool
    ) -> [String] {
        let entryPaths = entries.compactMap { entry -> String? in
            guard let url = entry.url else { return nil }
            return PlatformPath.normalize(url)
        }
        guard !entryPaths.isEmpty else { return [] }

        var affected: Set<String> = []
        for (otherID, otherSpec) in specs where otherID != clientID {
            guard let otherProfile = profiles[otherID] else { continue }
            for otherRoot in otherSpec.dataRoots where exists(otherRoot.url) {
                let otherPath = PlatformPath.normalize(otherRoot.url)
                if entryPaths.contains(where: { PlatformPath.isEqualOrDescendant(otherPath, of: $0, caseInsensitive: caseInsensitive) }) {
                    affected.insert(otherProfile.name)
                    break
                }
            }
        }
        return affected.sorted()
    }

    /// 受保护项目的统一判定：目标包含或位于受保护项目内一律拒绝；
    /// 涉及会话与用户数据的层级在存在受保护项目时整体跳过，避免误删受保护项目的会话。
    static func projectProtectionReason(
        tier: UninstallTier,
        path: String,
        protectedPaths: [String],
        caseInsensitive: Bool
    ) -> String? {
        projectProtectionReasonDetail(
            tier: tier, path: path, protectedPaths: protectedPaths, caseInsensitive: caseInsensitive
        )?.reason
    }

    static func projectProtectionReasonDetail(
        tier: UninstallTier,
        path: String,
        protectedPaths: [String],
        caseInsensitive: Bool
    ) -> (reason: String, localized: LocalizedMessage)? {
        guard !protectedPaths.isEmpty else { return nil }
        for project in protectedPaths {
            if PlatformPath.isEqualOrDescendant(project, of: path, caseInsensitive: caseInsensitive)
                || PlatformPath.isEqualOrDescendant(path, of: project, caseInsensitive: caseInsensitive) {
                return ("此条目属于受保护的项目，或包含该项目的数据", LocalizedMessage(key: "core.projectProtected"))
            }
        }
        if tier == .userData || tier == .credentials {
            return (
                "已设置受保护项目；请先取消项目保护，或仅卸载应用本体与缓存",
                LocalizedMessage(key: "core.uninstall.protectedProjectTierSkipped")
            )
        }
        return nil
    }
}
