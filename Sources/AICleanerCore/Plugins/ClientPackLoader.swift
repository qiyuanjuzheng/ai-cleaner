import CPlatformSupport
#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// Loaded plugin metadata snapshots plus the merged scan profiles, install specs, and inventory sources.
public struct LoadedPluginCatalog: Sendable {
    public let snapshots: [InstalledPluginSnapshot]
    public let mergedProfiles: [AIClientProfile]
    public let mergedInstallSpecs: [String: ClientInstallSpec]
    public let pluginInventorySources: [String: [DeclaredInventorySource]]

    public init(
        snapshots: [InstalledPluginSnapshot],
        mergedProfiles: [AIClientProfile],
        mergedInstallSpecs: [String: ClientInstallSpec],
        pluginInventorySources: [String: [DeclaredInventorySource]] = [:]
    ) {
        self.snapshots = snapshots
        self.mergedProfiles = mergedProfiles
        self.mergedInstallSpecs = mergedInstallSpecs
        self.pluginInventorySources = pluginInventorySources
    }
}

/// Validates installed Client Pack v1 directories, enforces two-tier trust & SHA-256 tamper downgrade,
/// expands templates, filters rules through `SafetyGuard`, and merges active packs with built-in catalogs.
public struct ClientPackLoader: Sendable {
    public static let currentCoreVersion: String = {
        let buildVersion = String(cString: aicl_core_build_version())
        // An unversioned SwiftPM build uses the v1 client-pack compatibility baseline.
        return buildVersion == "dev" ? "2.0.0" : buildVersion
    }()

    public let platform: any PlatformAdapter
    public let safetyGuard: SafetyGuard
    public let store: ClientPackStore
    public let currentCoreVersion: String

    public init(
        platform: any PlatformAdapter = HostPlatformAdapter.shared,
        safetyGuard: SafetyGuard? = nil,
        store: ClientPackStore? = nil,
        currentCoreVersion: String = ClientPackLoader.currentCoreVersion
    ) {
        self.platform = platform
        self.safetyGuard = safetyGuard ?? SafetyGuard(platform: platform)
        self.store = store ?? ClientPackStore(platform: platform)
        self.currentCoreVersion = currentCoreVersion
    }

    public func loadAndMerge(
        builtInProfiles: [AIClientProfile],
        builtInInstallSpecs: [String: ClientInstallSpec]
    ) -> LoadedPluginCatalog {
        let state = store.loadState()
        let packDirs = store.installedPluginDirectories()
        let builtInIDs = Set(builtInProfiles.map(\.id))

        var mergedProfiles = builtInProfiles
        var mergedInstallSpecs = builtInInstallSpecs
        var pluginInventorySources: [String: [DeclaredInventorySource]] = [:]
        var profileIndexByID: [String: Int] = Dictionary(
            uniqueKeysWithValues: mergedProfiles.enumerated().map { ($0.element.id, $0.offset) }
        )

        // Pre-parse every pack directory in deterministic sorted order, separating
        // finalized snapshots (error / disabled) from pending active client & extension packs.
        var snapshotsBySlot: [Int: InstalledPluginSnapshot] = [:]
        var pendingClients: [(slot: Int, pack: ParsedPack)] = []
        var pendingExtensions: [(slot: Int, pack: ParsedPack)] = []

        for (slot, packDir) in packDirs.enumerated() {
            switch parsePack(at: packDir, state: state) {
            case let .finalized(snapshot):
                snapshotsBySlot[slot] = snapshot
            case let .activeCandidate(pack):
                switch pack.manifest.kind {
                case .client:
                    pendingClients.append((slot, pack))
                case .extension:
                    pendingExtensions.append((slot, pack))
                }
            }
        }

        // Pass 1: Merge active client packs (sorted by directory/id).
        for (slot, pack) in pendingClients {
            let manifest = pack.manifest
            if builtInIDs.contains(manifest.id) {
                snapshotsBySlot[slot] = makeErrorSnapshot(
                    from: pack,
                    reason: "插件 ID「\(manifest.id)」与内置客户端冲突",
                    message: LocalizedMessage(key: "plugin.error.idConflictsWithBuiltIn")
                )
                continue
            }
            if profileIndexByID[manifest.id] != nil {
                snapshotsBySlot[slot] = makeErrorSnapshot(
                    from: pack,
                    reason: "插件 ID「\(manifest.id)」重复",
                    message: LocalizedMessage(key: "plugin.error.duplicateId")
                )
                continue
            }

            let currentInventory = manifest.inventory?[platform.platform.rawValue] ?? []

            guard let currentPlatformEntry = manifest.platforms[platform.platform.rawValue] else {
                if !currentInventory.isEmpty {
                    pluginInventorySources[manifest.id, default: []].append(contentsOf: currentInventory)
                }
                snapshotsBySlot[slot] = makeActiveSnapshot(
                    from: pack,
                    ruleCount: 0,
                    droppedRules: [],
                    uninstallActive: false,
                    inventorySources: currentInventory
                )
                continue
            }

            let compiled = compileRules(from: currentPlatformEntry.rules)
            switch compiled {
            case let .failure(error):
                snapshotsBySlot[slot] = makeErrorSnapshot(
                    from: pack,
                    reason: error.reason,
                    message: error.message
                )
                continue
            case let .success(ruleOutcome):
                let validRules = ruleOutcome.validRules
                let droppedRules = ruleOutcome.droppedRules
                let repoWorktreePaths = additionalRepoWorktreePaths(manifest.repoWorktreePaths, existing: [])

                if !validRules.isEmpty || !repoWorktreePaths.isEmpty {
                    let profile = AIClientProfile(
                        id: manifest.id,
                        name: manifest.name,
                        symbolName: manifest.symbolName ?? "puzzlepiece.extension",
                        accentToken: manifest.id,
                        description: manifest.description,
                        protectedSummary: manifest.protectedSummary ?? "",
                        rules: validRules,
                        tempSignatures: manifest.tempSignatures ?? [],
                        kind: .builtInClient,
                        repoWorktreePaths: repoWorktreePaths,
                        projectSpaceHints: manifest.projectSpaceHints,
                        tempLockMarkers: manifest.tempLockMarkers
                    )
                    profileIndexByID[manifest.id] = mergedProfiles.count
                    mergedProfiles.append(profile)
                }

                var uninstallActive = false
                if pack.effectiveTrustTier == .officialRegistry,
                   !validRules.isEmpty,
                   let rawUninstall = currentPlatformEntry.uninstall,
                   rawUninstall.isNonEmptyUninstallObject,
                   let rawData = try? JSONEncoder().encode(rawUninstall),
                   let spec = try? InstallRuleCatalog.decodePluginSpec(
                       profileID: manifest.id,
                       from: rawData,
                       platform: platform
                   ),
                   Self.hasAnyInstallEntries(spec) {
                    mergedInstallSpecs[manifest.id] = spec
                    uninstallActive = true
                }

                if !currentInventory.isEmpty {
                    pluginInventorySources[manifest.id, default: []].append(contentsOf: currentInventory)
                }

                snapshotsBySlot[slot] = makeActiveSnapshot(
                    from: pack,
                    ruleCount: validRules.count,
                    droppedRules: droppedRules,
                    uninstallActive: uninstallActive,
                    inventorySources: currentInventory
                )
            }
        }

        // Pass 2: Merge active extension packs (append-only, sorted by directory/id).
        for (slot, pack) in pendingExtensions {
            let manifest = pack.manifest
            guard let targetID = manifest.extendsClientId,
                  let targetIndex = profileIndexByID[targetID] else {
                snapshotsBySlot[slot] = makeErrorSnapshot(
                    from: pack,
                    reason: "扩展目标客户端不存在：\(manifest.extendsClientId ?? "")",
                    message: LocalizedMessage(key: "plugin.error.targetClientMissing")
                )
                continue
            }

            let currentInventory = manifest.inventory?[platform.platform.rawValue] ?? []

            guard let currentPlatformEntry = manifest.platforms[platform.platform.rawValue] else {
                if !currentInventory.isEmpty {
                    pluginInventorySources[targetID, default: []].append(contentsOf: currentInventory)
                }
                snapshotsBySlot[slot] = makeActiveSnapshot(
                    from: pack,
                    ruleCount: 0,
                    droppedRules: [],
                    uninstallActive: false,
                    inventorySources: currentInventory
                )
                continue
            }

            let compiled = compileRules(from: currentPlatformEntry.rules, includeInUninstall: false)
            switch compiled {
            case let .failure(error):
                snapshotsBySlot[slot] = makeErrorSnapshot(
                    from: pack,
                    reason: error.reason,
                    message: error.message
                )
                continue
            case let .success(ruleOutcome):
                let targetProfile = mergedProfiles[targetIndex]
                // Snapshot existing rule IDs before iterating so a single multi-path rule
                // within this extension pack does not self-collide, while subsequent
                // extension packs still see IDs claimed by earlier packs via `mergedProfiles`.
                let targetExistingRuleIDs = Set(targetProfile.rules.map(\.id))
                var appendedRules: [ScanRule] = []
                var droppedRules = ruleOutcome.droppedRules

                for rule in ruleOutcome.validRules {
                    if targetExistingRuleIDs.contains(rule.id) {
                        droppedRules.append(
                            DroppedPluginRule(
                                ruleID: rule.id,
                                path: rule.path,
                                reason: "规则 ID 与目标客户端已有规则冲突：\(rule.id)",
                                reasonMessage: LocalizedMessage(
                                    key: "plugin.rule.dropped.idCollision",
                                    params: ["ruleID": .string(rule.id)]
                                )
                            )
                        )
                    } else {
                        appendedRules.append(rule)
                    }
                }

                let extraSignatures = (manifest.tempSignatures ?? []).filter {
                    !targetProfile.tempSignatures.contains($0)
                }
                let extraRepoWorktreePaths = additionalRepoWorktreePaths(
                    manifest.repoWorktreePaths,
                    existing: targetProfile.repoWorktreePaths
                )
                if !appendedRules.isEmpty || !extraSignatures.isEmpty || !extraRepoWorktreePaths.isEmpty {
                    mergedProfiles[targetIndex] = AIClientProfile(
                        id: targetProfile.id,
                        name: targetProfile.name,
                        symbolName: targetProfile.symbolName,
                        accentToken: targetProfile.accentToken,
                        description: targetProfile.description,
                        protectedSummary: targetProfile.protectedSummary,
                        rules: targetProfile.rules + appendedRules,
                        tempSignatures: targetProfile.tempSignatures + extraSignatures,
                        kind: targetProfile.kind,
                        repoWorktreePaths: targetProfile.repoWorktreePaths + extraRepoWorktreePaths,
                        projectSpaceHints: targetProfile.projectSpaceHints,
                        tempLockMarkers: targetProfile.tempLockMarkers,
                        sessionIndexAdapter: targetProfile.sessionIndexAdapter
                    )
                }

                if !currentInventory.isEmpty {
                    pluginInventorySources[targetID, default: []].append(contentsOf: currentInventory)
                }

                snapshotsBySlot[slot] = makeActiveSnapshot(
                    from: pack,
                    ruleCount: appendedRules.count,
                    droppedRules: droppedRules,
                    uninstallActive: false,
                    inventorySources: currentInventory
                )
            }
        }

        let orderedSnapshots = (0..<packDirs.count).compactMap { snapshotsBySlot[$0] }
        return LoadedPluginCatalog(
            snapshots: orderedSnapshots,
            mergedProfiles: mergedProfiles,
            mergedInstallSpecs: mergedInstallSpecs,
            pluginInventorySources: pluginInventorySources
        )
    }

    // MARK: - Pack Parsing & Validation

    private enum ParseOutcome {
        case finalized(InstalledPluginSnapshot)
        case activeCandidate(ParsedPack)
    }

    private struct ParsedPack {
        let manifest: RawPluginManifest
        let enabled: Bool
        let effectiveTrustTier: PluginTrustTier
        let tampered: Bool
        let hasUninstall: Bool
        let logoDataURL: String?
        let logoLightDataURL: String?
        let logoDarkDataURL: String?
        let locales: [String: PluginLocaleBundle]
    }

    private func parsePack(at packDir: URL, state: PluginStateFile) -> ParseOutcome {
        let dirName = packDir.lastPathComponent
        let stateRecord = state.plugins[dirName]
        let enabled = stateRecord?.enabled ?? true
        let storedTrustTier = stateRecord?.trustTier ?? .localUnverified

        guard let manifestData = store.readWhitelistedFile(
            in: packDir,
            relativePath: "manifest.json",
            maxBytes: ClientPackValidation.maxManifestBytes
        ) else {
            return .finalized(
                InstalledPluginSnapshot(
                    id: dirName,
                    kind: .client,
                    version: "",
                    name: dirName,
                    description: "",
                    enabled: enabled,
                    status: .error,
                    trustTier: .localUnverified,
                    tampered: false,
                    ruleCount: 0,
                    droppedRules: [],
                    hasUninstall: false,
                    uninstallActive: false,
                    errorReason: "缺少或无法读取 manifest.json",
                    errorMessage: LocalizedMessage(key: "plugin.error.manifestUnreadable")
                )
            )
        }

        // Verify SHA-256 integrity for officialRegistry packs before trusting manifest contents.
        let effectiveTrustTier: PluginTrustTier
        let tampered: Bool
        if storedTrustTier == .officialRegistry {
            let actualSha = CoreSHA256.hexDigest(of: manifestData)
            if let expectedSha = stateRecord?.manifestSha256?.lowercased(),
               !expectedSha.isEmpty,
               expectedSha == actualSha {
                effectiveTrustTier = .officialRegistry
                tampered = false
            } else {
                effectiveTrustTier = .localUnverified
                tampered = true
            }
        } else {
            effectiveTrustTier = .localUnverified
            tampered = false
        }

        let manifest: RawPluginManifest
        do {
            manifest = try JSONDecoder().decode(RawPluginManifest.self, from: manifestData)
        } catch {
            return .finalized(
                InstalledPluginSnapshot(
                    id: dirName,
                    kind: .client,
                    version: "",
                    name: dirName,
                    description: "",
                    enabled: enabled,
                    status: .error,
                    trustTier: effectiveTrustTier,
                    tampered: tampered,
                    ruleCount: 0,
                    droppedRules: [],
                    hasUninstall: false,
                    uninstallActive: false,
                    errorReason: "manifest.json 解析失败：\(String(describing: error))",
                    errorMessage: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        let logoDataURL = loadPNGDataURL(in: packDir, relativePath: "logo.png")
        let logoLightDataURL = loadPNGDataURL(in: packDir, relativePath: "logo-light.png")
        let logoDarkDataURL = loadPNGDataURL(in: packDir, relativePath: "logo-dark.png")
        let locales = loadLocaleBundles(in: packDir)

        let currentPlatformEntry = manifest.platforms[platform.platform.rawValue]
        let hasUninstall = currentPlatformEntry?.uninstall?.isNonEmptyUninstallObject ?? false

        let parsed = ParsedPack(
            manifest: manifest,
            enabled: enabled,
            effectiveTrustTier: effectiveTrustTier,
            tampered: tampered,
            hasUninstall: hasUninstall,
            logoDataURL: logoDataURL,
            logoLightDataURL: logoLightDataURL,
            logoDarkDataURL: logoDarkDataURL,
            locales: locales
        )

        // Structural validation that must always hold before even considering disabled status.
        if manifest.schemaVersion != "1.0" {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "不支持的插件清单版本：\(manifest.schemaVersion)",
                    message: LocalizedMessage(key: "plugin.error.unsupportedSchemaVersion")
                )
            )
        }

        if !ClientPackValidation.isValidPluginID(manifest.id) {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "无效的插件 ID：\(manifest.id)",
                    message: LocalizedMessage(key: "plugin.error.invalidId")
                )
            )
        }

        if dirName != manifest.id {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    overrideID: dirName,
                    reason: "插件目录名「\(dirName)」与清单 ID「\(manifest.id)」不一致",
                    message: LocalizedMessage(key: "plugin.error.directoryMismatch")
                )
            )
        }

        guard Self.parseSemVer(manifest.version) != nil else {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "无效的插件版本号：\(manifest.version)",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        let coreVersionParts = currentCoreVersion.components(separatedBy: "-dev.")
        let isDevBuild = coreVersionParts.count == 2 && Int(coreVersionParts[1]).map { $0 >= 0 } == true
        let releaseVersion = isDevBuild ? coreVersionParts[0] : currentCoreVersion
        guard let requiredCoreVersion = Self.parseSemVer(manifest.minCoreVersion),
              let runningCoreVersion = Self.parseSemVer(releaseVersion) else {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "无效的 minCoreVersion：\(manifest.minCoreVersion)",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        // Disabled packs skip merge and compatibility/rule evaluation once identity is verified.
        if !enabled {
            return .finalized(
                InstalledPluginSnapshot(
                    id: manifest.id,
                    kind: manifest.kind,
                    extendsClientID: manifest.extendsClientId,
                    version: manifest.version,
                    name: manifest.name,
                    author: manifest.author,
                    homepage: Self.sanitizedHomepage(manifest.homepage),
                    description: manifest.description,
                    enabled: false,
                    status: .disabled,
                    trustTier: effectiveTrustTier,
                    tampered: tampered,
                    ruleCount: 0,
                    droppedRules: [],
                    hasUninstall: hasUninstall,
                    uninstallActive: false,
                    accentColor: manifest.accentColor.flatMap { ClientPackValidation.isValidHexColor($0) ? $0 : nil },
                    logoDataURL: logoDataURL,
                    logoLightDataURL: logoLightDataURL,
                    logoDarkDataURL: logoDarkDataURL,
                    locales: locales
                )
            )
        }

        if runningCoreVersion < requiredCoreVersion || (isDevBuild && runningCoreVersion == requiredCoreVersion) {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "插件需要核心版本 \(manifest.minCoreVersion)，当前版本为 \(currentCoreVersion)",
                    message: LocalizedMessage(key: "plugin.error.coreVersionTooOld")
                )
            )
        }

        // Field constraints from client-pack-v1.schema.json.
        if manifest.name.isEmpty || manifest.name.count > 64 ||
           manifest.description.isEmpty || manifest.description.count > 300 {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "插件名称或描述超出允许长度范围",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        if let author = manifest.author, author.isEmpty || author.count > 64 {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "插件作者字段格式无效",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        if let homepage = manifest.homepage, !Self.isValidHTTPSURL(homepage) {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "插件主页链接必须使用 https:// 协议",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        if let accentColor = manifest.accentColor, !ClientPackValidation.isValidHexColor(accentColor) {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "插件主题色格式无效：\(accentColor)",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        if let symbolName = manifest.symbolName, symbolName.isEmpty || symbolName.count > 64 {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "插件图标符号名格式无效",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        if let tempSignatures = manifest.tempSignatures {
            if tempSignatures.count > 32 || !tempSignatures.allSatisfy(Self.isValidTempSignature) {
                return .finalized(
                    makeErrorSnapshot(
                        from: parsed,
                        reason: "插件 tempSignatures 配置无效",
                        message: LocalizedMessage(key: "plugin.error.invalidManifest")
                    )
                )
            }
        }

        if manifest.repoWorktreePaths.count > 8 || !manifest.repoWorktreePaths.allSatisfy(Self.isValidRepoWorktreePath) {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "插件 repoWorktreePaths 配置无效",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        if manifest.projectSpaceHints.count > 8
            || !manifest.projectSpaceHints.allSatisfy(\.isValid)
            || (manifest.kind == .extension && manifest.hasProjectSpaceHints) {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "插件 projectSpaceHints 配置无效",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        if manifest.tempLockMarkers.count > 16
            || !manifest.tempLockMarkers.allSatisfy(ClientPackField.isPortableComponent)
            || (manifest.kind == .extension && manifest.hasTempLockMarkers)
            || manifest.hasSharedTempLockMarkers {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "插件临时锁标记配置无效",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        if manifest.hasSessionIndexAdapter || manifest.hasEncodedProjectNameMarkers || manifest.platforms.values.contains(where: { entry in
            entry.rules.contains { rule in
                if case .direct(let direct) = rule { return direct.sessionMetadata?.isValidForClientPack == false }
                return false
            }
        }) {
            return .finalized(makeErrorSnapshot(
                from: parsed, reason: "插件会话元数据配置无效",
                message: LocalizedMessage(key: "plugin.error.invalidManifest")
            ))
        }

        if manifest.hasClientDataProtection {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "插件不能声明内置客户端数据保护",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        if let inventory = manifest.inventory, !Self.isValidInventory(inventory) {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "插件 inventory 配置无效",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        let validPlatformKeys: Set<String> = ["macos", "windows", "linux"]
        if manifest.platforms.isEmpty || !Set(manifest.platforms.keys).isSubset(of: validPlatformKeys) {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "插件 platforms 配置无效",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        for entry in manifest.platforms.values where entry.rules.isEmpty {
            return .finalized(
                makeErrorSnapshot(
                    from: parsed,
                    reason: "插件平台规则列表不能为空",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        switch manifest.kind {
        case .client:
            if manifest.extendsClientId != nil {
                return .finalized(
                    makeErrorSnapshot(
                        from: parsed,
                        reason: "client 类型插件不得声明 extendsClientId",
                        message: LocalizedMessage(key: "plugin.error.invalidManifest")
                    )
                )
            }
            guard let summary = manifest.protectedSummary, !summary.isEmpty, summary.count <= 300 else {
                return .finalized(
                    makeErrorSnapshot(
                        from: parsed,
                        reason: "client 类型插件必须提供非空的 protectedSummary",
                        message: LocalizedMessage(key: "plugin.error.invalidManifest")
                    )
                )
            }
        case .extension:
            guard let targetID = manifest.extendsClientId, ClientPackValidation.isValidPluginID(targetID) else {
                return .finalized(
                    makeErrorSnapshot(
                        from: parsed,
                        reason: "extension 类型插件必须声明合法的 extendsClientId",
                        message: LocalizedMessage(key: "plugin.error.invalidManifest")
                    )
                )
            }
            let declaresUninstall = manifest.platforms.values.contains { $0.uninstall != nil }
            if declaresUninstall {
                return .finalized(
                    makeErrorSnapshot(
                        from: parsed,
                        reason: "extension 类型插件不得声明 uninstall 规则",
                        message: LocalizedMessage(key: "plugin.error.extensionUninstallNotAllowed")
                    )
                )
            }
        }

        return .activeCandidate(parsed)
    }

    // MARK: - Rule Expansion, Path Validation & SafetyGuard Filtering

    private struct CompiledRulesResult {
        let validRules: [ScanRule]
        let droppedRules: [DroppedPluginRule]
    }

    private struct RuleCompileError: Error {
        let reason: String
        let message: LocalizedMessage
    }

    private func compileRules(
        from entries: [RawRuleEntry],
        includeInUninstall: Bool = true
    ) -> Result<CompiledRulesResult, RuleCompileError> {
        var expandedRules: [RawDirectRule] = []
        for entry in entries {
            switch entry {
            case let .direct(rule):
                expandedRules.append(rule)
            case let .template(useEntry):
                switch expandTemplate(useEntry) {
                case let .success(rules):
                    expandedRules.append(contentsOf: rules)
                case let .failure(error):
                    return .failure(error)
                }
            }
        }

        var seenRuleIDs: Set<String> = []
        var validRules: [ScanRule] = []
        var droppedRules: [DroppedPluginRule] = []
        let currentPlatformKey = platform.platform.rawValue

        for rawRule in expandedRules {
            guard !rawRule.id.isEmpty, !rawRule.displayName.isEmpty, !rawRule.explanation.isEmpty else {
                return .failure(
                    RuleCompileError(
                        reason: "扫描规则缺少必填字段（id / displayName / explanation）",
                        message: LocalizedMessage(key: "plugin.error.invalidManifest")
                    )
                )
            }

            // Resolve raw path(s) for current platform.
            let rawPaths: [String]
            if let singlePath = rawRule.path, rawRule.paths == nil {
                rawPaths = [singlePath]
            } else if rawRule.path == nil, let platformPaths = rawRule.paths {
                guard let matched = platformPaths[currentPlatformKey] else {
                    continue
                }
                rawPaths = matched.values
            } else {
                return .failure(
                    RuleCompileError(
                        reason: "规则「\(rawRule.id)」必须且只能声明 path 或 paths 之一",
                        message: LocalizedMessage(key: "plugin.error.invalidManifest")
                    )
                )
            }

            if !seenRuleIDs.insert(rawRule.id).inserted {
                droppedRules.append(
                    DroppedPluginRule(
                        ruleID: rawRule.id,
                        path: rawPaths.first ?? "",
                        reason: "插件内存在重复规则 ID：\(rawRule.id)",
                        reasonMessage: LocalizedMessage(
                            key: "plugin.rule.dropped.duplicateId",
                            params: ["ruleID": .string(rawRule.id)]
                        )
                    )
                )
                continue
            }

            // Validate category / mode / recommendation / protected invariants.
            let isProtectedFlag = rawRule.protected == true
            let category: ScanCategory
            let mode: ScanTargetMode
            let recommendation: CleanupRecommendation?

            if isProtectedFlag {
                if let declaredCategory = rawRule.category, declaredCategory != .protectedData {
                    return .failure(
                        RuleCompileError(
                            reason: "受保护规则「\(rawRule.id)」的 category 必须为 protectedData",
                            message: LocalizedMessage(key: "plugin.error.invalidManifest")
                        )
                    )
                }
                if let declaredMode = rawRule.mode, declaredMode != .directory {
                    return .failure(
                        RuleCompileError(
                            reason: "受保护规则「\(rawRule.id)」的 mode 必须为 directory",
                            message: LocalizedMessage(key: "plugin.error.invalidManifest")
                        )
                    )
                }
                if let declaredRec = rawRule.recommendation, declaredRec != .notRecommended {
                    return .failure(
                        RuleCompileError(
                            reason: "受保护规则「\(rawRule.id)」的 recommendation 必须为 notRecommended",
                            message: LocalizedMessage(key: "plugin.error.invalidManifest")
                        )
                    )
                }
                category = .protectedData
                mode = .directory
                recommendation = .notRecommended
            } else {
                guard let declaredCategory = rawRule.category, let declaredMode = rawRule.mode else {
                    return .failure(
                        RuleCompileError(
                            reason: "非受保护规则「\(rawRule.id)」必须声明 category 与 mode",
                            message: LocalizedMessage(key: "plugin.error.invalidManifest")
                        )
                    )
                }
                if declaredCategory == .protectedData,
                   let declaredRec = rawRule.recommendation,
                   declaredRec != .notRecommended {
                    return .failure(
                        RuleCompileError(
                            reason: "protectedData 规则「\(rawRule.id)」的 recommendation 必须为 notRecommended",
                            message: LocalizedMessage(key: "plugin.error.invalidManifest")
                        )
                    )
                }
                category = declaredCategory
                mode = declaredMode
                recommendation = rawRule.recommendation
            }

            let safetyProfile = rawRule.safetyProfile ?? .standard
            guard safetyProfile == .standard || safetyProfile == .ephemeralWorkspace else {
                return .failure(
                    RuleCompileError(
                        reason: "规则「\(rawRule.id)」的 safetyProfile 配置无效",
                        message: LocalizedMessage(key: "plugin.error.invalidManifest")
                    )
                )
            }
            let anyMarkers = rawRule.anyMarkers ?? []
            if mode == .taskWorkspaces {
                if anyMarkers.isEmpty {
                    return .failure(
                        RuleCompileError(
                            reason: "taskWorkspaces 规则「\(rawRule.id)」必须声明非空 anyMarkers",
                            message: LocalizedMessage(key: "plugin.error.invalidManifest")
                        )
                    )
                }
                if let declaredRec = recommendation, declaredRec != .reviewSuggested {
                    return .failure(
                        RuleCompileError(
                            reason: "taskWorkspaces 规则「\(rawRule.id)」的 recommendation 必须为 reviewSuggested",
                            message: LocalizedMessage(key: "plugin.error.invalidManifest")
                        )
                    )
                }
            }
            if safetyProfile == .ephemeralWorkspace {
                if mode != .taskWorkspaces || anyMarkers.isEmpty ||
                   (recommendation != nil && recommendation != .reviewSuggested) {
                    return .failure(
                        RuleCompileError(
                            reason: "ephemeralWorkspace 仅允许用于带 anyMarkers 的 taskWorkspaces 规则",
                            message: LocalizedMessage(key: "plugin.error.invalidManifest")
                        )
                    )
                }
            }

            let effectiveRecommendation: CleanupRecommendation? =
                (mode == .taskWorkspaces && recommendation == nil) ? .reviewSuggested : recommendation

            let lockFiles = rawRule.lockFiles ?? []
            let markersValid = anyMarkers.allSatisfy(Self.isSafeSingleFileName)
            let lockFilesValid = lockFiles.allSatisfy(Self.isSafeSingleFileName)
            let worktreeValid = rawRule.worktreeSubpath.map(Self.isSafeWorktreeSubpath) ?? true
            if !markersValid || !lockFilesValid || !worktreeValid {
                droppedRules.append(
                    DroppedPluginRule(
                        ruleID: rawRule.id,
                        path: rawPaths.first ?? "",
                        reason: "规则包含不安全的任务工作区字段（anyMarkers / lockFiles / worktreeSubpath）",
                        reasonMessage: LocalizedMessage(
                            key: "plugin.rule.dropped.invalidWorkspaceField",
                            params: ["ruleID": .string(rawRule.id)]
                        )
                    )
                )
                continue
            }

            for rawPath in rawPaths {
                guard let resolvedPath = resolveScanRulePath(rawPath) else {
                    droppedRules.append(
                        DroppedPluginRule(
                            ruleID: rawRule.id,
                            path: rawPath,
                            reason: "规则路径不合法或不适用于当前平台：\(rawPath)",
                            reasonMessage: LocalizedMessage(
                                key: "plugin.rule.dropped.invalidPath",
                                params: ["path": .string(rawPath)]
                            )
                        )
                    )
                    continue
                }

                let candidate = ScanRule(
                    id: rawRule.id,
                    displayName: rawRule.displayName,
                    path: resolvedPath,
                    category: category,
                    mode: mode,
                    recommendation: effectiveRecommendation,
                    explanation: rawRule.explanation,
                    allowedFileSuffixes: rawRule.allowedFileSuffixes ?? [],
                    isSessionArchive: rawRule.isSessionArchive,
                    safetyProfile: safetyProfile,
                    workspaceMaxDepth: rawRule.workspaceMaxDepth ?? 2,
                    excludeDirNames: rawRule.excludeDirNames ?? [],
                    skipHiddenDirs: rawRule.skipHiddenDirs ?? true,
                    anyMarkers: anyMarkers,
                    lockFiles: lockFiles,
                    worktreeSubpath: rawRule.worktreeSubpath,
                    promptExtraction: rawRule.promptExtraction,
                    sessionMetadata: rawRule.sessionMetadata,
                    includeInUninstall: includeInUninstall
                )

                // Every non-protected rule MUST pass SafetyGuard before entering the catalog.
                let isProtectedRule = (candidate.category == .protectedData && candidate.recommendation == .notRecommended)
                if !isProtectedRule {
                    let resolvedURL = candidate.resolveURL(homeDirectory: safetyGuard.homeDirectory)
                    let decision: SafetyDecision
                    switch candidate.mode {
                    case .directory:
                        decision = safetyGuard.validateTarget(resolvedURL, safetyProfile: candidate.safetyProfile)
                    case .children, .projectSessions, .recursiveFiles, .taskWorkspaces:
                        decision = safetyGuard.validateBuiltInContainer(resolvedURL)
                    }

                    if case let .blocked(reason, localized) = decision {
                        droppedRules.append(
                            DroppedPluginRule(
                                ruleID: candidate.id,
                                path: rawPath,
                                reason: reason,
                                reasonMessage: localized
                            )
                        )
                        continue
                    }
                }

                validRules.append(candidate)
            }
        }

        return .success(CompiledRulesResult(validRules: validRules, droppedRules: droppedRules))
    }

    /// Expands the built-in `electronCache` template matching `rules/{macos,windows,linux}.json`
    /// and `scripts/generate-built-in-rules.py` / `scripts/validate-client-pack.py`.
    private func expandTemplate(_ entry: RawTemplateUse) -> Result<[RawDirectRule], RuleCompileError> {
        guard entry.use == "electronCache" else {
            return .failure(
                RuleCompileError(
                    reason: "不支持的规则模板：\(entry.use)",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        let allowedArgs: Set<String> = ["prefix", "root", "includeCachedData"]
        if !Set(entry.with.keys).isSubset(of: allowedArgs) {
            return .failure(
                RuleCompileError(
                    reason: "electronCache 模板包含未知参数",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        guard case let .string(prefix)? = entry.with["prefix"], !prefix.isEmpty,
              case let .string(root)? = entry.with["root"], !root.isEmpty else {
            return .failure(
                RuleCompileError(
                    reason: "electronCache 模板必须提供字符串类型的 prefix 与 root 参数",
                    message: LocalizedMessage(key: "plugin.error.invalidManifest")
                )
            )
        }

        let includeCachedData: Bool
        if let rawInclude = entry.with["includeCachedData"] {
            guard case let .bool(flag) = rawInclude else {
                return .failure(
                    RuleCompileError(
                        reason: "electronCache 模板参数 includeCachedData 必须为布尔值",
                        message: LocalizedMessage(key: "plugin.error.invalidManifest")
                    )
                )
            }
            includeCachedData = flag
        } else {
            includeCachedData = false
        }

        var rules: [RawDirectRule] = [
            .electron(
                id: "\(prefix)-cache",
                displayName: "应用网络缓存 (Cache)",
                path: "\(root)/Cache",
                category: .cache,
                explanation: "应用静态资源与网络缓存，清理后按需自动重建，不影响登录。"
            ),
            .electron(
                id: "\(prefix)-code-cache",
                displayName: "脚本编译缓存 (Code Cache)",
                path: "\(root)/Code Cache",
                category: .cache,
                explanation: "JS/WASM 编译缓存，下次启动时自动重建。"
            ),
            .electron(
                id: "\(prefix)-gpu-cache",
                displayName: "GPU 渲染缓存",
                path: "\(root)/GPUCache",
                category: .cache,
                explanation: "图形渲染管线缓存，重启自动重建。"
            ),
            .electron(
                id: "\(prefix)-gpu-persistent-cache",
                displayName: "GPU 持久缓存",
                path: "\(root)/GPUPersistentCache",
                category: .cache,
                explanation: "持久化图形渲染缓存，清理后按需重建。"
            ),
            .electron(
                id: "\(prefix)-shader-cache",
                displayName: "着色器缓存 (GrShaderCache)",
                path: "\(root)/GrShaderCache",
                category: .cache,
                explanation: "Skia 图形着色器编译缓存，清理后按需重建。"
            ),
            .electron(
                id: "\(prefix)-graphite-dawn-cache",
                displayName: "Graphite Dawn 缓存",
                path: "\(root)/GraphiteDawnCache",
                category: .cache,
                explanation: "图形引擎着色器缓存，清理后按需重建。"
            ),
            .electron(
                id: "\(prefix)-dawn-graphite",
                displayName: "Dawn Graphite 缓存",
                path: "\(root)/DawnGraphiteCache",
                category: .cache,
                explanation: "图形后端着色器缓存，清理后按需重建。"
            ),
            .electron(
                id: "\(prefix)-dawn-webgpu",
                displayName: "Dawn WebGPU 缓存",
                path: "\(root)/DawnWebGPUCache",
                category: .cache,
                explanation: "WebGPU 图形缓存，清理后按需重建。"
            ),
            .electron(
                id: "\(prefix)-crashpad",
                displayName: "崩溃转储日志 (Crashpad)",
                path: "\(root)/Crashpad",
                category: .logs,
                explanation: "应用异常退出时生成的崩溃诊断日志。"
            ),
            .electron(
                id: "\(prefix)-app-logs",
                displayName: "应用运行日志",
                path: "\(root)/logs",
                category: .logs,
                explanation: "按日期归档的客户端运行日志，清理不影响业务数据。"
            )
        ]

        if includeCachedData {
            rules.append(
                .electron(
                    id: "\(prefix)-cached-data",
                    displayName: "字节码缓存 (CachedData)",
                    path: "\(root)/CachedData",
                    category: .cache,
                    explanation: "V8 字节码与内置脚本缓存，体积常较大，启动后自动重建。"
                )
            )
            rules.append(
                .electron(
                    id: "\(prefix)-cached-vsix",
                    displayName: "扩展安装包缓存 (CachedExtensionVSIXs)",
                    path: "\(root)/CachedExtensionVSIXs",
                    category: .temporary,
                    explanation: "插件安装/更新后遗留的 VSIX 压缩包，不影响已安装扩展。"
                )
            )
        }

        return .success(rules)
    }

    private static func allowedScanRoots(for platform: PlatformKind) -> Set<String> {
        switch platform {
        case .macos:
            ["home", "appSupport", "caches", "logs", "tmp"]
        case .windows:
            ["home", "appData", "localAppData", "tmp"]
        case .linux:
            ["home", "xdgConfig", "xdgCache", "xdgData", "tmp"]
        }
    }

    private func resolveScanRulePath(_ rawPath: String) -> String? {
        guard let parsed = Self.parsePlaceholderPath(rawPath) else {
            return nil
        }

        // Scan rules may not use install-only `{applications}`.
        let allowedRoots = Self.allowedScanRoots(for: platform.platform)

        guard allowedRoots.contains(parsed.root),
              Self.isSafeScanRelativePath(parsed.relativePath, platform: platform.platform),
              let placeholder = PathPlaceholder(rawValue: parsed.root),
              let baseURL = platform.resolve(placeholder) else {
            return nil
        }

        return PlatformPath.normalize(baseURL.appendingPathComponent(parsed.relativePath))
    }

    // MARK: - Assets & Helpers

    private func loadPNGDataURL(in packDir: URL, relativePath: String) -> String? {
        guard let data = store.readWhitelistedFile(
            in: packDir,
            relativePath: relativePath,
            maxBytes: ClientPackValidation.maxAssetBytes
        ), ClientPackValidation.isValidPNG(data) else {
            return nil
        }
        return "data:image/png;base64,\(data.base64EncodedString())"
    }

    private func loadLocaleBundles(in packDir: URL) -> [String: PluginLocaleBundle] {
        var result: [String: PluginLocaleBundle] = [:]
        let candidates: [(locale: String, relativePath: String)] = [
            ("en", "i18n/en.json"),
            ("zh-CN", "i18n/zh-CN.json")
        ]
        for (locale, relPath) in candidates {
            guard let data = store.readWhitelistedFile(
                in: packDir,
                relativePath: relPath,
                maxBytes: ClientPackValidation.maxAssetBytes
            ), let bundle = try? JSONDecoder().decode(PluginLocaleBundle.self, from: data) else {
                continue
            }
            result[locale] = bundle
        }
        return result
    }

    private func makeActiveSnapshot(
        from pack: ParsedPack,
        ruleCount: Int,
        droppedRules: [DroppedPluginRule],
        uninstallActive: Bool,
        inventorySources: [DeclaredInventorySource] = []
    ) -> InstalledPluginSnapshot {
        let m = pack.manifest
        return InstalledPluginSnapshot(
            id: m.id,
            kind: m.kind,
            extendsClientID: m.extendsClientId,
            version: m.version,
            name: m.name,
            author: m.author,
            homepage: Self.sanitizedHomepage(m.homepage),
            description: m.description,
            enabled: pack.enabled,
            status: .active,
            trustTier: pack.effectiveTrustTier,
            tampered: pack.tampered,
            ruleCount: ruleCount,
            droppedRules: droppedRules,
            hasUninstall: pack.hasUninstall,
            uninstallActive: uninstallActive,
            accentColor: m.accentColor,
            logoDataURL: pack.logoDataURL,
            logoLightDataURL: pack.logoLightDataURL,
            logoDarkDataURL: pack.logoDarkDataURL,
            locales: pack.locales,
            inventorySources: inventorySources
        )
    }

    private func makeErrorSnapshot(
        from pack: ParsedPack,
        overrideID: String? = nil,
        reason: String,
        message: LocalizedMessage
    ) -> InstalledPluginSnapshot {
        let m = pack.manifest
        return InstalledPluginSnapshot(
            id: overrideID ?? m.id,
            kind: m.kind,
            extendsClientID: m.extendsClientId,
            version: m.version,
            name: m.name,
            author: m.author,
            homepage: Self.sanitizedHomepage(m.homepage),
            description: m.description,
            enabled: pack.enabled,
            status: .error,
            trustTier: pack.effectiveTrustTier,
            tampered: pack.tampered,
            ruleCount: 0,
            droppedRules: [],
            hasUninstall: pack.hasUninstall,
            uninstallActive: false,
            accentColor: m.accentColor.flatMap { ClientPackValidation.isValidHexColor($0) ? $0 : nil },
            logoDataURL: pack.logoDataURL,
            logoLightDataURL: pack.logoLightDataURL,
            logoDarkDataURL: pack.logoDarkDataURL,
            locales: pack.locales,
            errorReason: reason,
            errorMessage: message
        )
    }

    private static func hasAnyInstallEntries(_ spec: ClientInstallSpec) -> Bool {
        !spec.apps.isEmpty ||
        !spec.packages.isEmpty ||
        !spec.binaries.isEmpty ||
        !spec.residues.isEmpty ||
        !spec.dataRoots.isEmpty
    }

    /// Validates an HTTPS URL with a non-empty host/path and no whitespace or ASCII control characters.
    private static func isValidHTTPSURL(_ raw: String) -> Bool {
        guard raw.hasPrefix("https://"), raw.count > "https://".count else {
            return false
        }
        for byte in raw.utf8 where byte <= 0x20 || byte == 0x7F {
            return false
        }
        return !raw.unicodeScalars.contains { $0.properties.isWhitespace }
    }

    private static func sanitizedHomepage(_ raw: String?) -> String? {
        guard let raw, isValidHTTPSURL(raw) else { return nil }
        return raw
    }

    /// Validates a single relative filename for `anyMarkers` / `lockFiles` (no path separators, `.`/`..`, or control chars).
    private static func isSafeSingleFileName(_ name: String) -> Bool {
        guard !name.isEmpty, name != ".", name != ".." else {
            return false
        }
        for byte in name.utf8 {
            if byte < 0x20 || byte == 0x7F || byte == 0x2F || byte == 0x5C {
                return false
            }
        }
        return true
    }

    private func additionalRepoWorktreePaths(_ paths: [String], existing: [String]) -> [String] {
        func key(_ path: String) -> String {
            platform.pathsAreCaseInsensitive ? path.lowercased() : path
        }
        var seen = Set(existing.map(key))
        return paths.filter { seen.insert(key($0)).inserted }
    }

    /// Mirrors the portable path constraints in client-pack-v1.schema.json.
    private static func isValidRepoWorktreePath(_ path: String) -> Bool {
        func isASCIIAlphanumeric(_ byte: UInt8) -> Bool {
            (0x30...0x39).contains(byte) || (0x41...0x5A).contains(byte) || (0x61...0x7A).contains(byte)
        }
        guard (3...120).contains(path.utf8.count) else { return false }
        let segments = path.split(separator: "/", omittingEmptySubsequences: false)
        guard segments.count >= 2, let first = segments.first, first.hasPrefix("."),
              first.utf8.dropFirst().contains(where: isASCIIAlphanumeric) else { return false }

        let reservedSegments: Set<String> = [".git", ".worktrees", ".git-worktrees"]
        let reservedDevices: Set<Substring> = ["con", "prn", "aux", "nul"]
        for segment in segments {
            guard !segment.isEmpty, !segment.hasSuffix("."),
                  segment.utf8.allSatisfy({ isASCIIAlphanumeric($0) || $0 == 0x2E || $0 == 0x2D || $0 == 0x5F }) else {
                return false
            }
            let lowercased = segment.lowercased()
            guard !reservedSegments.contains(lowercased) else { return false }
            let stem = lowercased.prefix { $0 != "." }
            let numberedDevice = stem.count == 4 && stem.last?.isNumber == true
                && (stem.hasPrefix("com") || stem.hasPrefix("lpt"))
            guard !reservedDevices.contains(stem), !numberedDevice else { return false }
        }
        return true
    }

    private static func isValidTempSignature(_ signature: TempSignatureMatcher) -> Bool {
        func isValidPart(_ value: String, minLength: Int, maxLength: Int) -> Bool {
            guard value.count >= minLength, value.count <= maxLength, value != ".", value != ".." else {
                return false
            }
            for byte in value.utf8 {
                if byte < 0x20 || byte == 0x7F || byte == 0x2F || byte == 0x5C {
                    return false
                }
            }
            return true
        }

        switch signature {
        case let .exact(expected):
            return isValidPart(expected, minLength: 2, maxLength: 80)
        case let .prefix(prefix):
            return isValidPart(prefix, minLength: 3, maxLength: 80)
        case let .prefixAndSuffix(prefix, suffix):
            return isValidPart(prefix, minLength: 3, maxLength: 80)
                && isValidPart(suffix, minLength: 2, maxLength: 40)
        }
    }

    /// Validates `worktreeSubpath`: `"."`, `"*"`, or a clean relative subpath (optionally ending with `"/*"`)
    /// with no leading/trailing `/`, no `\`, no control chars, and no empty/`.`/`..` segments.
    private static func isSafeWorktreeSubpath(_ subpath: String) -> Bool {
        if subpath == "." || subpath == "*" {
            return true
        }
        guard !subpath.isEmpty, !subpath.hasPrefix("/"), !subpath.hasSuffix("/") else {
            return false
        }
        for byte in subpath.utf8 {
            if byte < 0x20 || byte == 0x7F || byte == 0x5C {
                return false
            }
        }
        let segments = subpath.split(separator: "/", omittingEmptySubsequences: false)
        guard !segments.isEmpty else { return false }
        for (index, segment) in segments.enumerated() {
            if segment.isEmpty || segment == "." || segment == ".." {
                return false
            }
            if segment.contains("*") && !(segment == "*" && index == segments.count - 1) {
                return false
            }
        }
        return true
    }

    /// Strict SemVer `MAJOR.MINOR.PATCH` parser (`^[0-9]+\.[0-9]+\.[0-9]+$`).
    private struct SemVer: Comparable {
        let major: Int
        let minor: Int
        let patch: Int

        static func < (lhs: SemVer, rhs: SemVer) -> Bool {
            (lhs.major, lhs.minor, lhs.patch) < (rhs.major, rhs.minor, rhs.patch)
        }
    }

    private static func parseSemVer(_ raw: String) -> SemVer? {
        let parts = raw.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3 else { return nil }
        var nums: [Int] = []
        nums.reserveCapacity(3)
        for part in parts {
            guard !part.isEmpty,
                  part.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }),
                  let value = Int(part) else {
                return nil
            }
            nums.append(value)
        }
        return SemVer(major: nums[0], minor: nums[1], patch: nums[2])
    }

    private static func parsePlaceholderPath(_ raw: String) -> (root: String, relativePath: String)? {
        guard raw.hasPrefix("{"),
              let closeIndex = raw.firstIndex(of: "}") else {
            return nil
        }
        let rootStart = raw.index(after: raw.startIndex)
        let rootSlice = raw[rootStart..<closeIndex]
        guard !rootSlice.isEmpty,
              rootSlice.utf8.allSatisfy({ ($0 >= 0x41 && $0 <= 0x5A) || ($0 >= 0x61 && $0 <= 0x7A) }) else {
            return nil
        }
        let afterBrace = raw.index(after: closeIndex)
        guard afterBrace < raw.endIndex, raw[afterBrace] == "/" else {
            return nil
        }
        let relStart = raw.index(after: afterBrace)
        guard relStart < raw.endIndex else {
            return nil
        }
        return (String(rootSlice), String(raw[relStart...]))
    }

    private static func isSafeScanRelativePath(_ relativePath: String, platform: PlatformKind) -> Bool {
        guard !relativePath.isEmpty else { return false }
        let components = relativePath.split(separator: "/", omittingEmptySubsequences: false)
        guard !components.isEmpty else { return false }

        var wildcardCount = 0
        for component in components {
            if component.isEmpty || component == "." || component == ".." {
                return false
            }
            for byte in component.utf8 {
                if byte < 0x20 || byte == 0x7E || byte == 0x5C || byte == 0x7B || byte == 0x7D || byte == 0x3A {
                    // Control chars, '~', '\\', '{', '}', ':'
                    return false
                }
            }

            let checkPart: Substring
            if component.contains("*") {
                guard component.hasSuffix("*"),
                      component.filter({ $0 == "*" }).count == 1 else {
                    return false
                }
                wildcardCount += 1
                guard wildcardCount <= 1 else { return false }
                let prefix = component.dropLast()
                guard prefix.count >= 3, !prefix.hasPrefix(".") else {
                    return false
                }
                checkPart = prefix
            } else {
                checkPart = component
            }

            if platform == .windows {
                if checkPart.hasSuffix(" ") || checkPart.hasSuffix(".") {
                    return false
                }
                for byte in checkPart.utf8 {
                    if byte == 0x2A || byte == 0x3F || byte == 0x3C || byte == 0x3E || byte == 0x7C || byte == 0x22 {
                        // '*', '?', '<', '>', '|', '"'
                        return false
                    }
                }
            }
        }
        return true
    }

    private static let inventoryBlockedFilenames: Set<String> = [
        "auth.json",
        "credentials.json",
        "oauth_creds.json",
        "google_accounts.json",
        "token.json",
        "tokens.json",
        "secrets.json",
        "secret.json",
        ".env",
        ".netrc",
        ".npmrc",
        ".pypirc",
        "cookies",
        "local state",
        "login data",
        "login data for account",
        "id_rsa",
        "id_ed25519"
    ]

    private static let inventoryBlockedPrefixes = [".env.", "auth.json."]
    private static let inventoryBlockedExtensions = [
        ".db", ".sqlite", ".sqlite3", ".db-wal", ".db-shm", ".db-journal", ".env"
    ]

    private static func isValidInventory(_ inventory: [String: [DeclaredInventorySource]]) -> Bool {
        for (platformKey, sources) in inventory {
            guard let entryPlatform = PlatformKind(rawValue: platformKey),
                  sources.count <= 16 else {
                return false
            }
            if !sources.allSatisfy({ isValidInventorySource($0, platform: entryPlatform) }) {
                return false
            }
        }
        return true
    }

    private static func isValidInventorySource(
        _ source: DeclaredInventorySource,
        platform: PlatformKind
    ) -> Bool {
        guard (4...260).contains(source.path.count),
              let parsed = parsePlaceholderPath(source.path),
              allowedScanRoots(for: platform).contains(parsed.root),
              !parsed.relativePath.contains("*"),
              isSafeScanRelativePath(parsed.relativePath, platform: platform) else {
            return false
        }
        let lastComponent = parsed.relativePath
            .split(separator: "/")
            .last
            .map { String($0).lowercased() } ?? ""

        switch source.kind {
        case .skillsRoot:
            return source.format == nil
                && source.servers == nil
                && lastComponent == "skills"
        case .mcpConfig:
            guard let format = source.format,
                  let servers = source.servers,
                  (1...8).contains(servers.count),
                  servers.allSatisfy(isValidMCPServersPath),
                  !isBlockedMCPConfigFilename(lastComponent) else {
                return false
            }
            switch format {
            case .json:
                return lastComponent.hasSuffix(".json")
            case .jsonc:
                return lastComponent.hasSuffix(".json") || lastComponent.hasSuffix(".jsonc")
            case .toml:
                return lastComponent.hasSuffix(".toml")
            }
        }
    }

    private static func isBlockedMCPConfigFilename(_ lowercasedFilename: String) -> Bool {
        if inventoryBlockedFilenames.contains(lowercasedFilename) {
            return true
        }
        if inventoryBlockedPrefixes.contains(where: { lowercasedFilename.hasPrefix($0) }) {
            return true
        }
        return inventoryBlockedExtensions.contains(where: { lowercasedFilename.hasSuffix($0) })
    }

    /// Validates `^[A-Za-z0-9_-]+(\.([A-Za-z0-9_-]+|\*))*$` with at most one `*` wildcard segment.
    private static func isValidMCPServersPath(_ expr: String) -> Bool {
        func isIdentifierByte(_ byte: UInt8) -> Bool {
            (0x30...0x39).contains(byte)
                || (0x41...0x5A).contains(byte)
                || (0x61...0x7A).contains(byte)
                || byte == 0x5F // '_'
                || byte == 0x2D // '-'
        }
        let segments = expr.split(separator: ".", omittingEmptySubsequences: false)
        guard let first = segments.first, !first.isEmpty, first.utf8.allSatisfy(isIdentifierByte) else {
            return false
        }
        var wildcardCount = 0
        for segment in segments.dropFirst() {
            if segment == "*" {
                wildcardCount += 1
                if wildcardCount > 1 {
                    return false
                }
            } else if segment.isEmpty || !segment.utf8.allSatisfy(isIdentifierByte) {
                return false
            }
        }
        return true
    }

    // MARK: - Raw Manifest Decodable Models

    private struct RawPluginManifest: Decodable {
        let schemaVersion: String
        let id: String
        let kind: PluginKind
        let extendsClientId: String?
        let version: String
        let minCoreVersion: String
        let name: String
        let author: String?
        let homepage: String?
        let description: String
        let protectedSummary: String?
        let symbolName: String?
        let accentColor: String?
        let tempSignatures: [TempSignatureMatcher]?
        let repoWorktreePaths: [String]
        let projectSpaceHints: [ProjectSpaceHint]
        let hasProjectSpaceHints: Bool
        let tempLockMarkers: [String]
        let hasTempLockMarkers: Bool
        let hasSharedTempLockMarkers: Bool
        let hasClientDataProtection: Bool
        let hasSessionIndexAdapter: Bool
        let hasEncodedProjectNameMarkers: Bool
        let inventory: [String: [DeclaredInventorySource]]?
        let platforms: [String: RawPlatformEntry]

        private enum CodingKeys: String, CodingKey {
            case schemaVersion, id, kind, extendsClientId, version, minCoreVersion, name, author, homepage
            case tempLockMarkers, sharedTempLockMarkers, clientDataProtection, sessionIndexAdapter, encodedProjectNameMarkers
            case description, protectedSummary, symbolName, accentColor, tempSignatures, repoWorktreePaths, projectSpaceHints, inventory, platforms
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            schemaVersion = try container.decode(String.self, forKey: .schemaVersion)
            id = try container.decode(String.self, forKey: .id)
            kind = try container.decode(PluginKind.self, forKey: .kind)
            extendsClientId = try container.decodeIfPresent(String.self, forKey: .extendsClientId)
            version = try container.decode(String.self, forKey: .version)
            minCoreVersion = try container.decode(String.self, forKey: .minCoreVersion)
            name = try container.decode(String.self, forKey: .name)
            author = try container.decodeIfPresent(String.self, forKey: .author)
            homepage = try container.decodeIfPresent(String.self, forKey: .homepage)
            description = try container.decode(String.self, forKey: .description)
            protectedSummary = try container.decodeIfPresent(String.self, forKey: .protectedSummary)
            symbolName = try container.decodeIfPresent(String.self, forKey: .symbolName)
            accentColor = try container.decodeIfPresent(String.self, forKey: .accentColor)
            tempSignatures = try container.decodeIfPresent([TempSignatureMatcher].self, forKey: .tempSignatures)
            repoWorktreePaths = container.contains(.repoWorktreePaths)
                ? try container.decode([String].self, forKey: .repoWorktreePaths)
                : []
            hasProjectSpaceHints = container.contains(.projectSpaceHints)
            projectSpaceHints = hasProjectSpaceHints
                ? try container.decode([ProjectSpaceHint].self, forKey: .projectSpaceHints)
                : []
            hasTempLockMarkers = container.contains(.tempLockMarkers)
            tempLockMarkers = hasTempLockMarkers ? try container.decode([String].self, forKey: .tempLockMarkers) : []
            hasSharedTempLockMarkers = container.contains(.sharedTempLockMarkers)
            hasClientDataProtection = container.contains(.clientDataProtection)
            hasSessionIndexAdapter = container.contains(.sessionIndexAdapter)
            hasEncodedProjectNameMarkers = container.contains(.encodedProjectNameMarkers)
            inventory = container.contains(.inventory)
                ? try container.decode([String: [DeclaredInventorySource]].self, forKey: .inventory)
                : nil
            platforms = try container.decode([String: RawPlatformEntry].self, forKey: .platforms)
        }
    }

    private struct RawPlatformEntry: Decodable {
        let rules: [RawRuleEntry]
        let uninstall: RawJSONValue?
    }

    private enum RawRuleEntry: Decodable {
        case template(RawTemplateUse)
        case direct(RawDirectRule)

        private enum PeekKeys: String, CodingKey {
            case use, sessionMetadata, workspaceCompletion
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: PeekKeys.self)
            if container.contains(.workspaceCompletion) {
                throw DecodingError.dataCorruptedError(
                    forKey: .workspaceCompletion, in: container,
                    debugDescription: "Task workspace completion markers require a built-in client"
                )
            }
            if container.contains(.sessionMetadata),
               try container.contains(.use) || container.decodeNil(forKey: .sessionMetadata) {
                throw DecodingError.dataCorruptedError(
                    forKey: .sessionMetadata, in: container,
                    debugDescription: "Session metadata must be an object on a direct rule"
                )
            }
            if container.contains(.use) {
                self = .template(try RawTemplateUse(from: decoder))
            } else {
                self = .direct(try RawDirectRule(from: decoder))
            }
        }
    }

    private struct RawTemplateUse: Decodable {
        let use: String
        let with: [String: RawTemplateArgument]
    }

    private enum RawTemplateArgument: Decodable {
        case string(String)
        case bool(Bool)

        init(from decoder: Decoder) throws {
            let container = try decoder.singleValueContainer()
            if let boolVal = try? container.decode(Bool.self) {
                self = .bool(boolVal)
            } else if let strVal = try? container.decode(String.self) {
                self = .string(strVal)
            } else {
                throw DecodingError.typeMismatch(
                    String.self,
                    DecodingError.Context(
                        codingPath: decoder.codingPath,
                        debugDescription: "Template argument must be string or boolean"
                    )
                )
            }
        }
    }

    private enum RawRulePathValue: Decodable {
        case single(String)
        case multiple([String])

        var values: [String] {
            switch self {
            case let .single(path): [path]
            case let .multiple(paths): paths
            }
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.singleValueContainer()
            if let str = try? container.decode(String.self) {
                self = .single(str)
            } else if let arr = try? container.decode([String].self) {
                self = .multiple(arr)
            } else {
                throw DecodingError.typeMismatch(
                    String.self,
                    DecodingError.Context(
                        codingPath: decoder.codingPath,
                        debugDescription: "Rule path value must be string or string array"
                    )
                )
            }
        }
    }

    private struct RawDirectRule: Decodable {
        let id: String
        let displayName: String
        let explanation: String
        let path: String?
        let paths: [String: RawRulePathValue]?
        let protected: Bool?
        let category: ScanCategory?
        let mode: ScanTargetMode?
        let recommendation: CleanupRecommendation?
        let allowedFileSuffixes: [String]?
        let isSessionArchive: Bool?
        let safetyProfile: RuleSafetyProfile?
        let workspaceMaxDepth: Int?
        let excludeDirNames: [String]?
        let skipHiddenDirs: Bool?
        let anyMarkers: [String]?
        let lockFiles: [String]?
        let worktreeSubpath: String?
        let promptExtraction: PromptExtractionRule?
        let sessionMetadata: SessionMetadataRule?

        static func electron(
            id: String,
            displayName: String,
            path: String,
            category: ScanCategory,
            explanation: String
        ) -> RawDirectRule {
            RawDirectRule(
                id: id,
                displayName: displayName,
                explanation: explanation,
                path: path,
                paths: nil,
                protected: nil,
                category: category,
                mode: .directory,
                recommendation: nil,
                allowedFileSuffixes: nil,
                isSessionArchive: nil,
                safetyProfile: nil,
                workspaceMaxDepth: nil,
                excludeDirNames: nil,
                skipHiddenDirs: nil,
                anyMarkers: nil,
                lockFiles: nil,
                worktreeSubpath: nil,
                promptExtraction: nil,
                sessionMetadata: nil
            )
        }
    }

    /// Minimal `FoundationEssentials`-safe recursive JSON value used to forward raw `uninstall`
    /// objects straight to `InstallRuleCatalog.decodePluginSpec` without `JSONSerialization`.
    private enum RawJSONValue: Codable {
        case object([String: RawJSONValue])
        case array([RawJSONValue])
        case string(String)
        case int(Int)
        case double(Double)
        case bool(Bool)
        case null

        var isNonEmptyUninstallObject: Bool {
            guard case let .object(dict) = self else { return false }
            let sections = ["apps", "packages", "binaries", "residues", "dataRoots"]
            for section in sections {
                if case let .array(items) = dict[section], !items.isEmpty {
                    return true
                }
            }
            return false
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.singleValueContainer()
            if container.decodeNil() {
                self = .null
            } else if let boolVal = try? container.decode(Bool.self) {
                self = .bool(boolVal)
            } else if let intVal = try? container.decode(Int.self) {
                self = .int(intVal)
            } else if let doubleVal = try? container.decode(Double.self) {
                self = .double(doubleVal)
            } else if let stringVal = try? container.decode(String.self) {
                self = .string(stringVal)
            } else if let arrayVal = try? container.decode([RawJSONValue].self) {
                self = .array(arrayVal)
            } else if let dictVal = try? container.decode([String: RawJSONValue].self) {
                self = .object(dictVal)
            } else {
                throw DecodingError.dataCorruptedError(
                    in: container,
                    debugDescription: "Unsupported JSON value"
                )
            }
        }

        func encode(to encoder: Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case let .object(dict):
                try container.encode(dict)
            case let .array(arr):
                try container.encode(arr)
            case let .string(str):
                try container.encode(str)
            case let .int(val):
                try container.encode(val)
            case let .double(val):
                try container.encode(val)
            case let .bool(val):
                try container.encode(val)
            case .null:
                try container.encodeNil()
            }
        }
    }
}
