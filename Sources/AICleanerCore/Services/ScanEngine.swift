#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif
import Dispatch

/// 抽象只读扫描引擎执行器，生产环境默认由 `ScanEngine` 实现，
/// 单元测试可注入计数或桩对象以验证扫描触发次数与边界行为。
public protocol ScanPerforming: Sendable {
    var homeDirectory: URL { get }
    var safetyGuard: SafetyGuard { get }
    func scan(
        customDirectories: [CustomScanDirectory],
        excludedItems: [ExcludedItemRecord],
        now: Date?
    ) -> ScanReport
    /// 带进度上报的只读扫描：`onProgress` 在后台线程收到整包快照事件
    /// （阶段切换、客户端发现 / 量出体积、统计增量），不依赖 UI 侧定时器。
    func scan(
        customDirectories: [CustomScanDirectory],
        excludedItems: [ExcludedItemRecord],
        now: Date?,
        onProgress: ScanProgressHandler?
    ) -> ScanReport
    /// 带进度上报与跨线程取消检查的只读扫描：`isCancelled` 可在 GCD 并发线程中安全读取。
    func scan(
        customDirectories: [CustomScanDirectory],
        excludedItems: [ExcludedItemRecord],
        now: Date?,
        onProgress: ScanProgressHandler?,
        isCancelled: @escaping @Sendable () -> Bool
    ) -> ScanReport
    /// 带额外用户配置代码目录的只读扫描。
    func scan(
        customDirectories: [CustomScanDirectory],
        repoRoots: [RepoRoot],
        excludedItems: [ExcludedItemRecord],
        now: Date?,
        onProgress: ScanProgressHandler?,
        isCancelled: @escaping @Sendable () -> Bool
    ) -> ScanReport
}

extension ScanPerforming {
    /// 默认实现：未支持进度上报的执行器退化为普通扫描（事件流为空）
    public func scan(
        customDirectories: [CustomScanDirectory],
        excludedItems: [ExcludedItemRecord],
        now: Date?,
        onProgress: ScanProgressHandler?
    ) -> ScanReport {
        scan(
            customDirectories: customDirectories,
            excludedItems: excludedItems,
            now: now
        )
    }

    public func scan(
        customDirectories: [CustomScanDirectory],
        excludedItems: [ExcludedItemRecord],
        now: Date?,
        onProgress: ScanProgressHandler?,
        isCancelled: @escaping @Sendable () -> Bool
    ) -> ScanReport {
        scan(
            customDirectories: customDirectories,
            excludedItems: excludedItems,
            now: now,
            onProgress: onProgress
        )
    }

    public func scan(
        customDirectories: [CustomScanDirectory],
        repoRoots: [RepoRoot],
        excludedItems: [ExcludedItemRecord],
        now: Date?,
        onProgress: ScanProgressHandler?,
        isCancelled: @escaping @Sendable () -> Bool
    ) -> ScanReport {
        scan(
            customDirectories: customDirectories,
            excludedItems: excludedItems,
            now: now,
            onProgress: onProgress,
            isCancelled: isCancelled
        )
    }
}

/// 多客户端只读扫描引擎：
/// - 严格只读，不修改任何目标目录内容；
/// - 并发扫描所有内置 AI 客户端规则，仅展示本机实际存在的客户端；
/// - 分层扫描 `/private/tmp` 与系统用户临时目录，将高置信度 AI 临时项归属到对应客户端，并为未归属项提供仅手选区；
/// - 自动区分「建议清理」「按需清理」与「不建议清理」三类条目，让用户一眼辨别清理价值与风险；
/// - 结合 SafetyGuard 自动拦截可清理列表中混入的登录态、凭据、核心配置、项目记忆与主数据库。
public struct ScanEngine: ScanPerforming, Sendable {
    public let homeDirectory: URL
    public let builtInProfiles: [AIClientProfile]
    public let safetyGuard: SafetyGuard
    public let sizer: DirectorySizer
    public let sessionReader: SessionMetadataReader
    public let gitWorktreeService: GitWorktreeService
    /// 聊天会话超过该天数未活跃时，归入「按需清理」并标注历史未活跃提示（默认 14 天）
    public let staleSessionDays: Int
    /// `/tmp` 与系统用户临时目录中 AI 临时项的安全冷却时间（默认 24 小时）
    public let tempCooldownHours: Int
    /// 系统临时目录根路径（生产默认 `/private/tmp`，测试环境可注入隔离目录或传 `nil` 禁用）
    public let systemTempRoot: URL?
    /// 当前用户系统临时目录根路径（生产默认 `DARWIN_USER_TEMP_DIR` / `NSTemporaryDirectory()`，测试环境可注入隔离目录或传 `nil` 禁用）
    public let userTempRoot: URL?
    public let platform: any PlatformAdapter
    public let currentPrincipal: Principal
    /// 当前运行环境 `TMPDIR`（用于活跃目录保护，测试可注入模拟路径）
    public let activeTempDirectoryPath: String?
    /// 可选固定参考时间（便于单元测试确定性验证冷却期与旧会话阈值）
    public let fixedNow: Date?
    /// 活跃会话守卫注册表（client ID → 归属 client 模块实现的守卫）：
    /// 扫描引擎在把任何 client 会话目录纳入可清理清单前，先向归属模块查询是否活跃会话；
    /// 判定为活跃的目录默认排除出清理项并置灰展示，仅在用户显式风险确认后纳入清理。
    /// 核心引擎不持有任何 client 专属判定细节，具体实现由组合根注入。
    public let sessionActivityGuards: [String: any SessionActivityGuard]
    private let ownerResolver: (@Sendable (URL) -> Principal?)?

    /// 可注入平台及扫描根目录，便于在隔离目录中测试。
    public init(
        homeDirectory: URL? = nil,
        builtInProfiles: [AIClientProfile]? = nil,
        safetyGuard: SafetyGuard? = nil,
        sizer: DirectorySizer? = nil,
        sessionReader: SessionMetadataReader? = nil,
        gitWorktreeService: GitWorktreeService? = nil,
        staleSessionDays: Int = 14,
        tempCooldownHours: Int = 24,
        systemTempRoot: URL?,
        userTempRoot: URL? = nil,
        currentUID: UInt32? = nil,
        activeTempDirectoryPath: String? = nil,
        now: Date? = nil,
        ownerUIDResolver: (@Sendable (URL) -> UInt32?)? = nil,
        sessionActivityGuards: [String: any SessionActivityGuard] = [:],
        platform: any PlatformAdapter = HostPlatformAdapter.shared
    ) {
        let base = safetyGuard?.platform ?? platform
        self.platform = base
        self.homeDirectory = (homeDirectory ?? base.homeDirectory).standardizedFileURL
        let guardToUse = safetyGuard ?? SafetyGuard(platform: base, homeDirectory: self.homeDirectory)
        self.safetyGuard = guardToUse
        self.builtInProfiles = builtInProfiles ?? (base.platform == .macos
            ? BuiltInClientRules.allProfiles
            : BuiltInClientRules.profiles(for: base, safetyGuard: guardToUse))
        self.sizer = sizer ?? DirectorySizer(platform: base)
        self.sessionReader = sessionReader ?? SessionMetadataReader(platform: base)
        self.gitWorktreeService = gitWorktreeService ?? GitWorktreeService(platform: base)
        self.staleSessionDays = staleSessionDays
        self.tempCooldownHours = max(1, tempCooldownHours)
        self.systemTempRoot = systemTempRoot?.standardizedFileURL
        self.userTempRoot = userTempRoot?.standardizedFileURL
        self.currentPrincipal = currentUID.map(Principal.uid) ?? base.currentPrincipal
        self.activeTempDirectoryPath = activeTempDirectoryPath
        self.fixedNow = now
        self.sessionActivityGuards = sessionActivityGuards
        if let ownerUIDResolver {
            self.ownerResolver = { url in ownerUIDResolver(url).map(Principal.uid) }
        } else {
            self.ownerResolver = nil
        }
    }

    /// 使用真实用户主目录时启用本机临时目录扫描。
    public init(
        homeDirectory: URL? = nil,
        builtInProfiles: [AIClientProfile]? = nil,
        safetyGuard: SafetyGuard? = nil,
        sizer: DirectorySizer? = nil,
        sessionReader: SessionMetadataReader? = nil,
        gitWorktreeService: GitWorktreeService? = nil,
        staleSessionDays: Int = 14,
        tempCooldownHours: Int = 24,
        sessionActivityGuards: [String: any SessionActivityGuard] = [:],
        platform: any PlatformAdapter = HostPlatformAdapter.shared
    ) {
        let base = safetyGuard?.platform ?? platform
        let home = homeDirectory ?? base.homeDirectory
        let isRealUserHome = PlatformPath.normalize(base.resolveSymlinks(at: home))
            == PlatformPath.normalize(base.resolveSymlinks(at: base.homeDirectory))
        let roots = isRealUserHome ? base.temporaryRoots() : nil
        self.init(
            homeDirectory: home,
            builtInProfiles: builtInProfiles,
            safetyGuard: safetyGuard,
            sizer: sizer,
            sessionReader: sessionReader,
            gitWorktreeService: gitWorktreeService,
            staleSessionDays: staleSessionDays,
            tempCooldownHours: tempCooldownHours,
            systemTempRoot: roots?.shared,
            userTempRoot: roots?.user,
            activeTempDirectoryPath: base.environmentVariable("TMPDIR"),
            sessionActivityGuards: sessionActivityGuards,
            platform: base
        )
    }

    /// 执行全量只读扫描（自动跳过用户已排除条目及其目录子树）
    public func scan(
        customDirectories: [CustomScanDirectory] = [],
        excludedItems: [ExcludedItemRecord] = [],
        now: Date? = nil
    ) -> ScanReport {
        scan(
            customDirectories: customDirectories,
            excludedItems: excludedItems,
            now: now,
            onProgress: nil
        )
    }

    /// 执行全量只读扫描并按需上报进度快照（阶段切换 / 客户端发现 / 统计增量）
    public func scan(
        customDirectories: [CustomScanDirectory] = [],
        excludedItems: [ExcludedItemRecord] = [],
        now: Date? = nil,
        onProgress: ScanProgressHandler? = nil
    ) -> ScanReport {
        scan(
            customDirectories: customDirectories,
            excludedItems: excludedItems,
            now: now,
            onProgress: onProgress,
            isCancelled: { Task.isCancelled }
        )
    }

    /// 执行全量只读扫描，支持跨 GCD 工作线程安全读取的取消回调
    public func scan(
        customDirectories: [CustomScanDirectory] = [],
        excludedItems: [ExcludedItemRecord] = [],
        now: Date? = nil,
        onProgress: ScanProgressHandler? = nil,
        isCancelled: @escaping @Sendable () -> Bool
    ) -> ScanReport {
        scan(
            customDirectories: customDirectories,
            repoRoots: [],
            excludedItems: excludedItems,
            now: now,
            onProgress: onProgress,
            isCancelled: isCancelled
        )
    }

    /// 执行全量只读扫描（支持用户显式配置的代码根目录与跨线程取消回调）
    public func scan(
        customDirectories: [CustomScanDirectory] = [],
        repoRoots: [RepoRoot],
        excludedItems: [ExcludedItemRecord] = [],
        now: Date? = nil,
        onProgress: ScanProgressHandler? = nil,
        isCancelled: @escaping @Sendable () -> Bool = { Task.isCancelled }
    ) -> ScanReport {
        let referenceNow = now ?? fixedNow ?? Date()
        let excludedMatcher = ExcludedItemMatcher(records: excludedItems, caseInsensitive: platform.pathsAreCaseInsensitive)
        let progress = onProgress.map { ScanProgressEmitter(handler: $0) }
        let resultsLock = CoreLock(
            initialState: [ProfileScanOutcome?](repeating: nil, count: builtInProfiles.count)
        )
        let shouldDiscoverRepoWorktrees = !builtInProfiles.isEmpty || !repoRoots.isEmpty

        // 1. 并发扫描所有内置 AI 客户端（每线程使用独立 FileManager 实例保证线程安全）
        progress?.update(stage: .scanningClients)
        let profiles = builtInProfiles
        DispatchQueue.concurrentPerform(iterations: profiles.count) { index in
            if isCancelled() { return }
            let localFM = FileManager()
            let outcome = scanProfile(
                profiles[index],
                referenceNow: referenceNow,
                excludedMatcher: excludedMatcher,
                fileManager: localFM,
                progress: progress,
                collectWorkspaceHints: shouldDiscoverRepoWorktrees,
                isCancelled: isCancelled
            )
            resultsLock.withLock { state in
                state[index] = outcome
            }
        }

        let builtInResults = resultsLock.withLock { $0 }.compactMap { $0 }

        // 2. 分层扫描 `/private/tmp` 与系统用户临时目录（若已配置），并合并归属到对应客户端
        if !isCancelled() {
            progress?.update(stage: .analyzingCacheFiles)
        }
        let tempScanResult: TempDirectoryScanResult
        if !isCancelled() && (systemTempRoot != nil || userTempRoot != nil) {
            let tempScanner = TempDirectoryScanner(
                safetyGuard: safetyGuard,
                sizer: sizer,
                cooldownHours: tempCooldownHours,
                currentPrincipal: currentPrincipal,
                activeTempDirectoryPath: activeTempDirectoryPath,
                useDefaultActiveTempPath: false,
                ownerResolver: ownerResolver
            )
            tempScanResult = tempScanner.scan(
                systemTempRoot: systemTempRoot,
                userTempRoot: userTempRoot,
                builtInProfiles: builtInProfiles,
                referenceNow: referenceNow,
                excludedMatcher: excludedMatcher,
                fileManager: FileManager(),
                isCancelled: isCancelled
            )
        } else {
            tempScanResult = TempDirectoryScanResult()
        }

        var repoWorktreeResult = RepoWorktreeScanner.Result()
        if shouldDiscoverRepoWorktrees && !isCancelled() {
            var workspaceHints = Set<String>()
            var commonGitDirHints = Set<URL>()
            var existingItems: [CleanableItem] = []
            for outcome in builtInResults {
                workspaceHints.formUnion(outcome.workspaceHints)
                commonGitDirHints.formUnion(outcome.commonGitDirHints)
                existingItems.append(contentsOf: outcome.summary.items)
                existingItems.append(contentsOf: outcome.summary.protectedItems)
            }
            existingItems.append(contentsOf: tempScanResult.builtInClientItems.values.joined())
            existingItems.append(contentsOf: tempScanResult.otherAITempSummary?.items ?? [])
            existingItems.append(contentsOf: tempScanResult.unattributedTempSummary?.items ?? [])
            repoWorktreeResult = RepoWorktreeScanner(homeDirectory: homeDirectory, safetyGuard: safetyGuard,
                                                    sizer: sizer, git: gitWorktreeService).scan(
                profiles: profiles, workspaceHints: workspaceHints, commonGitDirHints: commonGitDirHints,
                repoRoots: repoRoots, existingItems: existingItems, exclusions: excludedMatcher, isCancelled: isCancelled
            )
        }

        var summaries: [ClientScanSummary] = []
        var detectedBuiltInCount = 0
        var totalSkippedProtected = tempScanResult.skippedProtectedCount

        for outcome in builtInResults {
            let result = outcome.summary
            let clientID = result.profile.id
            let extraRepoItems = repoWorktreeResult.itemsByClient[clientID, default: []]
            let extraItems = (tempScanResult.builtInClientItems[clientID] ?? []) + extraRepoItems.filter(\.isCleanable)
            let skipped = result.skippedProtectedCount + repoWorktreeResult.skippedByClient[clientID, default: 0]
            totalSkippedProtected += skipped
            var mergedItems = result.items
            if !extraItems.isEmpty {
                var seenPaths = Set(result.items.map { PlatformPath.normalize(platform.resolveSymlinks(at: $0.url)) })
                let addedItems = extraItems.filter { item in
                    seenPaths.insert(PlatformPath.normalize(platform.resolveSymlinks(at: item.url))).inserted
                }
                mergedItems = ScanItemSort.sizeDescending.sorting(mergedItems + addedItems)
                progress?.addScanStats(fileCount: addedItems.reduce(0) { $0 + $1.fileCount },
                                       bytes: addedItems.reduce(0) { $0 + $1.sizeBytes })
            }
            let mergedSummary = ClientScanSummary(profile: result.profile, items: mergedItems,
                                                  protectedItems: result.protectedItems + extraRepoItems.filter { !$0.isCleanable },
                                                   skippedProtectedCount: skipped)
            if !mergedSummary.items.isEmpty || !mergedSummary.protectedItems.isEmpty {
                detectedBuiltInCount += 1
                summaries.append(mergedSummary)
            }
            progress?.measureClient(
                id: clientID,
                name: result.profile.name,
                symbolName: result.profile.symbolName,
                accentToken: result.profile.accentToken,
                kind: result.profile.kind,
                cleanableBytes: mergedSummary.totalSizeBytes,
                itemCount: mergedSummary.items.count,
                insertIfMissing: !extraRepoItems.isEmpty
            )
        }

        // 内置客户端优先按「可清理空间」降序排列，其次按受保护空间降序，确保高收益清理项始终排在最前面
        summaries.sort { lhs, rhs in
            if lhs.totalSizeBytes != rhs.totalSizeBytes {
                return lhs.totalSizeBytes > rhs.totalSizeBytes
            }
            if lhs.protectedSizeBytes != rhs.protectedSizeBytes {
                return lhs.protectedSizeBytes > rhs.protectedSizeBytes
            }
            return CoreTextCompare.caseInsensitiveAscending(lhs.profile.name, rhs.profile.name)
        }

        // 3. 追加系统临时目录独立分组（「其他 AI 临时文件（/tmp）」与「/tmp 未归属临时项」）
        if let otherAITempSummary = tempScanResult.otherAITempSummary {
            let groupFiles = otherAITempSummary.items.reduce(0) { $0 + $1.fileCount }
            let groupBytes = otherAITempSummary.items.reduce(Int64(0)) { $0 + $1.sizeBytes }
            progress?.addScanStats(fileCount: groupFiles, bytes: groupBytes)
            progress?.measureClient(
                id: otherAITempSummary.profile.id,
                name: otherAITempSummary.profile.name,
                symbolName: otherAITempSummary.profile.symbolName,
                accentToken: otherAITempSummary.profile.accentToken,
                kind: otherAITempSummary.profile.kind,
                cleanableBytes: otherAITempSummary.totalSizeBytes,
                itemCount: otherAITempSummary.items.count,
                insertIfMissing: true
            )
            summaries.append(otherAITempSummary)
        }
        if let unattributedTempSummary = tempScanResult.unattributedTempSummary {
            let groupFiles = unattributedTempSummary.items.reduce(0) { $0 + $1.fileCount }
            let groupBytes = unattributedTempSummary.items.reduce(Int64(0)) { $0 + $1.sizeBytes }
            progress?.addScanStats(fileCount: groupFiles, bytes: groupBytes)
            progress?.measureClient(
                id: unattributedTempSummary.profile.id,
                name: unattributedTempSummary.profile.name,
                symbolName: unattributedTempSummary.profile.symbolName,
                accentToken: unattributedTempSummary.profile.accentToken,
                kind: unattributedTempSummary.profile.kind,
                cleanableBytes: unattributedTempSummary.totalSizeBytes,
                itemCount: unattributedTempSummary.items.count,
                insertIfMissing: true
            )
            summaries.append(unattributedTempSummary)
        }

        let genericProfile = RepoWorktreeScanner.genericProfile
        let genericItems = repoWorktreeResult.itemsByClient[genericProfile.id, default: []]
        let genericSkipped = repoWorktreeResult.skippedByClient[genericProfile.id, default: 0]
        totalSkippedProtected += genericSkipped
        if !genericItems.isEmpty {
            let items = genericItems.filter(\.isCleanable)
            summaries.append(ClientScanSummary(profile: genericProfile, items: items,
                                               protectedItems: genericItems.filter { !$0.isCleanable },
                                               skippedProtectedCount: genericSkipped))
            progress?.addScanStats(fileCount: items.reduce(0) { $0 + $1.fileCount },
                                   bytes: items.reduce(0) { $0 + $1.sizeBytes })
        }

        // 4. 扫描用户自定义目录（即便当前为空也保留分组，便于在侧栏查看或移除）
        let customFM = FileManager()
        for customDirectory in customDirectories {
            if isCancelled() { break }
            let profile = customDirectory.toClientProfile()
            let result = scanProfile(
                profile,
                referenceNow: referenceNow,
                excludedMatcher: excludedMatcher,
                fileManager: customFM,
                progress: progress,
                isCancelled: isCancelled
            )
            totalSkippedProtected += result.summary.skippedProtectedCount
            summaries.append(result.summary)
        }

        // 5. 汇总各客户端条目、构建项目空间归属索引、过滤排除项并生成最终报告
        if !isCancelled() {
            progress?.update(stage: .tallyingCleanableSpace)
        }
        let projectSpaceIndex: ProjectSpaceIndex
        if !isCancelled() {
            let rawItems = summaries.flatMap(\.allDisplayedItems)
            projectSpaceIndex = RepoWorktreeScanner(
                homeDirectory: homeDirectory,
                safetyGuard: safetyGuard,
                sizer: sizer,
                git: gitWorktreeService
            ).projectSpaceIndex(items: rawItems, repoRoots: repoRoots, isCancelled: isCancelled)
        } else {
            projectSpaceIndex = .empty
        }
        let report = ScanReport(
            scannedAt: referenceNow,
            clientSummaries: summaries,
            totalBuiltInProfilesCount: builtInProfiles.count,
            detectedBuiltInClientsCount: detectedBuiltInCount,
            skippedProtectedCount: totalSkippedProtected,
            projectSpaceIndex: projectSpaceIndex
        ).filtering(excludedItems: excludedItems, platform: platform)
        if !isCancelled() {
            progress?.flush()
        }

        return report
    }

    // MARK: - Private

    private struct ProfileScanOutcome: Sendable {
        let summary: ClientScanSummary
        let workspaceHints: Set<String>
        let commonGitDirHints: Set<URL>
    }

    private func scanProfile(
        _ profile: AIClientProfile,
        referenceNow: Date,
        excludedMatcher userExclusions: ExcludedItemMatcher,
        fileManager: FileManager,
        progress: ScanProgressEmitter? = nil,
        collectWorkspaceHints: Bool = false,
        isCancelled: @escaping @Sendable () -> Bool = { Task.isCancelled }
    ) -> ProfileScanOutcome {
        var commonGitDirHints = Set<URL>()
        var discoveredItems: [CleanableItem] = []
        var protectedItems: [CleanableItem] = []
        var seenCleanablePaths: Set<String> = []
        var seenProtectedPaths: Set<String> = []
        var skippedProtectedCount = 0
        var hasDetectedClient = false
        var sessionIndex = profile.isCustom || isCancelled()
            ? ClientSessionIndex()
            : sessionReader.loadClientSessionIndex(
                clientID: profile.id,
                homeDirectory: homeDirectory,
                safetyGuard: safetyGuard,
                fileManager: fileManager
            )

        // 优先扫描会话规则，使本轮扫描解析出的会话标题与项目名可立即反哺给图片缓存、回滚快照、调试日志等关联产物规则
        let orderedRules = Self.prioritizedRulesForSessionAssociation(profile.rules)

        for rule in orderedRules {
            if isCancelled() { break }
            // Keep project ownership available even when a session is hidden by an exclusion.
            let isProjectRule = !profile.isCustom && (rule.category == .sessions
                || SessionMetadataReader.exclusiveArtifactRuleIDs.contains(rule.id))
            let excludedMatcher = isProjectRule ? ExcludedItemMatcher() : userExclusions
            let resolvedTargetURLs = rule.resolveURLs(homeDirectory: homeDirectory, platform: platform)
            for targetURL in resolvedTargetURLs {
            if isCancelled() { break }
            guard let targetIdentity = try? platform.identity(at: targetURL) else {
                continue
            }
            let isDirectory = targetIdentity.kind == .directory

            // 首个真实存在的规则目标即认定客户端安装在本机：先弹「检测中」占位卡片
            if !hasDetectedClient {
                hasDetectedClient = true
                progress?.detectClient(
                    ScanProgressClient(
                        id: profile.id,
                        name: profile.name,
                        symbolName: profile.symbolName,
                        accentToken: profile.accentToken,
                        kind: profile.kind,
                        state: .detecting,
                        cleanableBytes: 0,
                        itemCount: 0
                    )
                )
            }

            if excludedMatcher.isExcluded(targetURL) {
                continue
            }

            // 统计「不建议清理」条目的占用，并判断是否允许风险覆盖。
            if rule.recommendation == .notRecommended {
                guard let inspection = sizer.inspect(
                    url: targetURL,
                    safetyGuard: nil,
                    fileManager: fileManager,
                    captureSnapshot: true,
                    isCancelled: isCancelled
                ) else {
                    continue
                }
                if isCancelled() { break }

                // 跳过完全空的受保护目录（如新建尚未使用的空 skills 目录），避免视觉噪音
                if inspection.isDirectory && inspection.fileCount == 0 && inspection.sizeBytes == 0 {
                    continue
                }

                let canonicalPath = targetURL.standardizedFileURL.path
                guard seenProtectedPaths.insert(canonicalPath).inserted else { continue }

                let hardProtectionDecision = safetyGuard.validateTargetRecursively(
                    targetURL, fileManager: fileManager, allowUserOverride: true, isCancelled: isCancelled
                )
                if isCancelled() { break }
                protectedItems.append(
                    CleanableItem(
                        clientID: profile.id,
                        clientName: profile.name,
                        ruleID: rule.id,
                        displayName: rule.displayName,
                        fileName: targetURL.lastPathComponent,
                        url: targetURL,
                        category: .protectedData,
                        recommendation: .notRecommended,
                        safetyNote: rule.explanation,
                        sizeBytes: inspection.sizeBytes,
                        fileCount: inspection.fileCount,
                        modifiedAt: inspection.modifiedAt,
                        isDirectory: inspection.isDirectory,
                        isCustom: false,
                        hardProtectionReason: hardProtectionDecision.blockReason,
                        cleanupSnapshot: hardProtectionDecision.blockReason == nil ? inspection.cleanupSnapshot : nil,
                        hardProtectionMessage: hardProtectionDecision.localizedReason
                    )
                )
                continue
            }

            switch rule.mode {
            case .directory:
                let baseCheck = safetyGuard.validateTarget(targetURL, fileManager: fileManager)
                guard baseCheck.isAllowed else {
                    skippedProtectedCount += 1
                    continue
                }

                guard let inspection = sizer.inspect(
                    url: targetURL,
                    safetyGuard: safetyGuard,
                    fileManager: fileManager,
                    captureSnapshot: true,
                    isCancelled: isCancelled
                ) else {
                    continue
                }
                if isCancelled() { break }

                // 若目录内包含受保护凭据/配置/数据库，则出于安全原则整目录跳过
                if inspection.protectedDescendantReason != nil {
                    skippedProtectedCount += 1
                    continue
                }

                // 内置规则跳过完全空目录（0 字节且 0 文件），避免界面噪音
                if !profile.isCustom && inspection.isDirectory && inspection.fileCount == 0 && inspection.sizeBytes == 0 {
                    continue
                }

                let canonicalPath = targetURL.standardizedFileURL.path
                guard seenCleanablePaths.insert(canonicalPath).inserted else { continue }

                let (recommendation, note, requiresIndividualSelection, noteMessage) = resolveRecommendation(
                    rule: rule,
                    url: targetURL,
                    modifiedAt: inspection.modifiedAt,
                    referenceNow: referenceNow
                )

                discoveredItems.append(
                    CleanableItem(
                        clientID: profile.id,
                        clientName: profile.name,
                        ruleID: rule.id,
                        displayName: rule.displayName,
                        fileName: targetURL.lastPathComponent,
                        url: targetURL,
                        category: rule.category,
                        recommendation: recommendation,
                        safetyNote: note,
                        sizeBytes: inspection.sizeBytes,
                        fileCount: inspection.fileCount,
                        modifiedAt: inspection.modifiedAt,
                        isDirectory: inspection.isDirectory,
                        isCustom: profile.isCustom,
                        requiresIndividualSelection: requiresIndividualSelection,
                        cleanupSnapshot: inspection.cleanupSnapshot,
                        safetyNoteMessage: noteMessage
                    )
                )
                if !userExclusions.isExcluded(targetURL) {
                    progress?.addScanStats(fileCount: inspection.fileCount, bytes: inspection.sizeBytes)
                }

            case .children:
                let rootCheck = profile.isCustom
                    ? safetyGuard.validateCustomDirectoryRoot(targetURL)
                    : safetyGuard.validateBuiltInContainer(targetURL)
                guard rootCheck.isAllowed else {
                    skippedProtectedCount += 1
                    continue
                }

                guard isDirectory else {
                    let fileCheck = safetyGuard.validateTarget(targetURL, fileManager: fileManager)
                    guard fileCheck.isAllowed,
                          let inspection = sizer.inspect(url: targetURL, safetyGuard: safetyGuard, fileManager: fileManager, captureSnapshot: true, isCancelled: isCancelled) else {
                        skippedProtectedCount += 1
                        continue
                    }
                    let canonicalPath = targetURL.standardizedFileURL.path
                    guard seenCleanablePaths.insert(canonicalPath).inserted else { continue }

                    let (recommendation, note, requiresIndividualSelection, noteMessage) = resolveRecommendation(
                        rule: rule,
                        url: targetURL,
                        modifiedAt: inspection.modifiedAt,
                        referenceNow: referenceNow
                    )

                    discoveredItems.append(
                        CleanableItem(
                            clientID: profile.id,
                            clientName: profile.name,
                            ruleID: rule.id,
                            displayName: rule.displayName.isEmpty ? targetURL.lastPathComponent : rule.displayName,
                            fileName: targetURL.lastPathComponent,
                            url: targetURL,
                            category: rule.category,
                            recommendation: recommendation,
                            safetyNote: note,
                            sizeBytes: inspection.sizeBytes,
                            fileCount: inspection.fileCount,
                            modifiedAt: inspection.modifiedAt,
                            isDirectory: false,
                            isCustom: profile.isCustom,
                            requiresIndividualSelection: requiresIndividualSelection,
                            cleanupSnapshot: inspection.cleanupSnapshot,
                            safetyNoteMessage: noteMessage
                        )
                    )
                    if !userExclusions.isExcluded(targetURL) {
                        progress?.addScanStats(fileCount: 1, bytes: inspection.sizeBytes)
                    }
                    continue
                }

                guard let children = try? platform.contentsOfDirectory(at: targetURL) else {
                    continue
                }

                for childURL in children {
                    if isCancelled() { break }
                    if childURL.lastPathComponent == ".DS_Store" { continue }
                    if excludedMatcher.isExcluded(childURL) { continue }

                    let childCheck = safetyGuard.validateTarget(childURL, fileManager: fileManager)
                    guard childCheck.isAllowed else {
                        skippedProtectedCount += 1
                        continue
                    }

                    guard let inspection = sizer.inspect(
                        url: childURL,
                        safetyGuard: safetyGuard,
                        fileManager: fileManager,
                        captureSnapshot: true,
                        isCancelled: isCancelled
                    ) else {
                        continue
                    }
                    if isCancelled() { break }

                    if inspection.protectedDescendantReason != nil {
                        skippedProtectedCount += 1
                        continue
                    }

                    if !profile.isCustom && inspection.isDirectory && inspection.fileCount == 0 && inspection.sizeBytes == 0 {
                        continue
                    }

                    let canonicalPath = childURL.standardizedFileURL.path
                    guard seenCleanablePaths.insert(canonicalPath).inserted else { continue }

                    let snapshot = inspection.cleanupSnapshot
                    let metadata: SessionItemMetadata
                    if rule.category == .sessions {
                        metadata = sessionReader.flatSessionMetadata(
                            itemURL: childURL,
                            isDirectory: inspection.isDirectory,
                            clientID: profile.id,
                            ruleID: rule.id,
                            sessionIndex: sessionIndex,
                            promptExtraction: rule.promptExtraction,
                            fileManager: fileManager
                        )
                        sessionIndex.registerScannedSession(metadata)
                    } else if !profile.isCustom {
                        let display = sessionReader.sessionArtifactMetadata(
                            itemURL: childURL,
                            isDirectory: inspection.isDirectory,
                            clientID: profile.id,
                            rule: rule,
                            fileCount: inspection.fileCount,
                            sessionIndex: sessionIndex,
                            fileManager: fileManager
                        )
                        metadata = sessionReader.exactArtifactOwnership(
                            for: display, at: childURL, isDirectory: inspection.isDirectory, rule: rule, index: sessionIndex
                        )
                    } else {
                        metadata = SessionItemMetadata(displayName: childURL.lastPathComponent)
                    }

                    // 活跃会话守卫：会话目录纳入可清理清单前，先向归属的 client 模块查询是否活跃会话；
                    // 判定为活跃的目录默认排除出清理项，置灰归入受保护展示，仅在用户显式风险确认后纳入清理。
                    if rule.category == .sessions, !profile.isCustom,
                       let activityGuard = sessionActivityGuards[profile.id] {
                        let verdict = activityGuard.evaluateActivity(
                            of: childURL,
                            modifiedAt: inspection.modifiedAt,
                            referenceNow: referenceNow
                        )
                        if verdict.isActive {
                            let canonicalChildPath = childURL.standardizedFileURL.path
                            guard seenProtectedPaths.insert(canonicalChildPath).inserted else { continue }
                            protectedItems.append(Self.makeGuardedActiveSessionItem(
                                profile: profile,
                                rule: rule,
                                taskURL: childURL,
                                metadata: metadata,
                                inspection: inspection,
                                worktreeInfo: nil,
                                resolvedWorktreeSubpath: nil,
                                verdict: verdict
                            ))
                            continue
                        }
                    }

                    let (recommendation, note, requiresIndividualSelection, noteMessage) = resolveRecommendation(
                        rule: rule,
                        url: childURL,
                        modifiedAt: inspection.modifiedAt,
                        referenceNow: referenceNow
                    )

                    discoveredItems.append(
                        CleanableItem(
                            clientID: profile.id,
                            clientName: profile.name,
                            ruleID: rule.id,
                            displayName: metadata.displayName,
                            fileName: childURL.lastPathComponent,
                            url: childURL,
                            category: rule.category,
                            recommendation: recommendation,
                            safetyNote: metadata.safetyNoteOverride ?? note,
                            sizeBytes: inspection.sizeBytes,
                            fileCount: inspection.fileCount,
                            modifiedAt: inspection.modifiedAt,
                            isDirectory: inspection.isDirectory,
                            isCustom: profile.isCustom,
                            requiresIndividualSelection: requiresIndividualSelection,
                            sessionTitle: metadata.title,
                            sessionProjectName: metadata.projectName,
                            exactSessionID: metadata.exactSessionID,
                            projectEvidence: metadata.projectEvidence,
                            isSessionArtifact: metadata.isSessionArtifact,
                            cleanupSnapshot: snapshot,
                            safetyNoteMessage: metadata.safetyNoteOverrideMessage ?? noteMessage
                        )
                    )
                    if !userExclusions.isExcluded(childURL) {
                        progress?.addScanStats(fileCount: inspection.fileCount, bytes: inspection.sizeBytes)
                    }
                }

            case .projectSessions:
                let containerCheck = safetyGuard.validateBuiltInContainer(targetURL)
                guard containerCheck.isAllowed, isDirectory else {
                    skippedProtectedCount += 1
                    continue
                }

                guard let projectDirs = try? platform.contentsOfDirectory(at: targetURL) else {
                    continue
                }

                for projectDirURL in projectDirs {
                    if isCancelled() { break }
                    if excludedMatcher.isExcluded(projectDirURL) { continue }
                    guard (try? platform.identity(at: projectDirURL))?.kind == .directory,
                          let rawSessionEntries = try? platform.contentsOfDirectory(at: projectDirURL) else {
                        continue
                    }

                    // 优先解析主会话文件（.jsonl/.zst），再解析同级子代理目录与 .file-rollback.ndjson，确保索引命中
                    let sessionEntries = rawSessionEntries.sorted { lhs, rhs in
                        let lhsPrimary = SessionMetadataReader.isJSONLOrCompressedJSONL(lhs.lastPathComponent.lowercased())
                        let rhsPrimary = SessionMetadataReader.isJSONLOrCompressedJSONL(rhs.lastPathComponent.lowercased())
                        if lhsPrimary != rhsPrimary { return lhsPrimary }
                        return lhs.lastPathComponent < rhs.lastPathComponent
                    }

                    let projectFolderName = projectDirURL.lastPathComponent
                    for sessionURL in sessionEntries {
                        if isCancelled() { break }
                        let entryName = sessionURL.lastPathComponent
                        if entryName == ".DS_Store" { continue }
                        if excludedMatcher.isExcluded(sessionURL) { continue }

                        let entryCheck = safetyGuard.validateTarget(sessionURL, fileManager: fileManager)
                        guard entryCheck.isAllowed else {
                            skippedProtectedCount += 1
                            continue
                        }

                        guard let inspection = sizer.inspect(
                            url: sessionURL,
                            safetyGuard: safetyGuard,
                            fileManager: fileManager,
                            captureSnapshot: true,
                            isCancelled: isCancelled
                        ) else {
                            continue
                        }
                        if isCancelled() { break }

                        if inspection.protectedDescendantReason != nil {
                            skippedProtectedCount += 1
                            continue
                        }

                        if inspection.isDirectory && inspection.fileCount == 0 && inspection.sizeBytes == 0 {
                            continue
                        }

                        let canonicalPath = sessionURL.standardizedFileURL.path
                        guard seenCleanablePaths.insert(canonicalPath).inserted else { continue }

                        let snapshot = inspection.cleanupSnapshot
                        let metadata = sessionReader.projectSessionMetadata(
                            itemURL: sessionURL,
                            projectFolderName: projectFolderName,
                            isDirectory: inspection.isDirectory,
                            sessionIndex: sessionIndex,
                            fileManager: fileManager
                        )
                        sessionIndex.registerScannedSession(metadata)

                        let (recommendation, note, requiresIndividualSelection, noteMessage) = resolveRecommendation(
                            rule: rule,
                            url: sessionURL,
                            modifiedAt: inspection.modifiedAt,
                            referenceNow: referenceNow
                        )

                        discoveredItems.append(
                            CleanableItem(
                                clientID: profile.id,
                                clientName: profile.name,
                                ruleID: rule.id,
                                displayName: metadata.displayName,
                                fileName: entryName,
                                url: sessionURL,
                                category: rule.category,
                                recommendation: recommendation,
                                safetyNote: metadata.safetyNoteOverride ?? note,
                                sizeBytes: inspection.sizeBytes,
                                fileCount: inspection.fileCount,
                                modifiedAt: inspection.modifiedAt,
                                isDirectory: inspection.isDirectory,
                                isCustom: profile.isCustom,
                                requiresIndividualSelection: requiresIndividualSelection,
                                sessionTitle: metadata.title,
                                sessionProjectName: metadata.projectName,
                                exactSessionID: metadata.exactSessionID,
                                projectEvidence: metadata.projectEvidence,
                                isSessionArtifact: metadata.isSessionArtifact,
                                cleanupSnapshot: snapshot,
                                safetyNoteMessage: metadata.safetyNoteOverrideMessage ?? noteMessage
                            )
                        )
                        if !userExclusions.isExcluded(sessionURL) {
                            progress?.addScanStats(fileCount: inspection.fileCount, bytes: inspection.sizeBytes)
                        }
                    }
                }

            case .recursiveFiles:
                let containerCheck = safetyGuard.validateBuiltInContainer(targetURL)
                guard containerCheck.isAllowed, isDirectory else {
                    skippedProtectedCount += 1
                    continue
                }

                let loweredSuffixes = rule.allowedFileSuffixes.map { $0.lowercased() }
                var pending = (try? platform.contentsOfDirectory(at: targetURL))?.reversed().map { $0 } ?? []

                while let fileURL = pending.popLast() {
                    if isCancelled() { break }
                    guard !fileURL.lastPathComponent.hasPrefix("."), !excludedMatcher.isExcluded(fileURL),
                          let identity = try? platform.identity(at: fileURL), !identity.isHiddenOrSystem else { continue }
                    if identity.kind == .directory {
                        if let children = try? platform.contentsOfDirectory(at: fileURL) {
                            pending.append(contentsOf: children.reversed())
                        }
                        continue
                    }
                    guard identity.kind == .regular else { continue }

                    let fileName = fileURL.lastPathComponent
                    if fileName == ".DS_Store" { continue }

                    if !loweredSuffixes.isEmpty {
                        let lowerName = fileName.lowercased()
                        guard loweredSuffixes.contains(where: { lowerName.hasSuffix($0) }) else {
                            continue
                        }
                    }

                    let fileCheck = safetyGuard.validateTarget(fileURL, fileManager: fileManager)
                    guard fileCheck.isAllowed else {
                        skippedProtectedCount += 1
                        continue
                    }

                    guard let inspection = sizer.inspect(
                        url: fileURL,
                        safetyGuard: nil,
                        fileManager: fileManager,
                        captureSnapshot: true,
                        isCancelled: isCancelled
                    ) else {
                        continue
                    }
                    if isCancelled() { break }

                    let canonicalPath = fileURL.standardizedFileURL.path
                    guard seenCleanablePaths.insert(canonicalPath).inserted else { continue }

                    let snapshot = inspection.cleanupSnapshot
                    let metadata = sessionReader.flatSessionMetadata(
                        itemURL: fileURL,
                        isDirectory: false,
                        clientID: profile.id,
                        ruleID: rule.id,
                        sessionIndex: sessionIndex,
                        promptExtraction: rule.promptExtraction,
                        fileManager: fileManager
                    )
                    if rule.category == .sessions {
                        sessionIndex.registerScannedSession(metadata)
                    }

                    let (recommendation, note, requiresIndividualSelection, noteMessage) = resolveRecommendation(
                        rule: rule,
                        url: fileURL,
                        modifiedAt: inspection.modifiedAt,
                        referenceNow: referenceNow
                    )

                    discoveredItems.append(
                        CleanableItem(
                            clientID: profile.id,
                            clientName: profile.name,
                            ruleID: rule.id,
                            displayName: metadata.displayName,
                            fileName: fileName,
                            url: fileURL,
                            category: rule.category,
                            recommendation: recommendation,
                            safetyNote: metadata.safetyNoteOverride ?? note,
                            sizeBytes: inspection.sizeBytes,
                            fileCount: 1,
                            modifiedAt: inspection.modifiedAt,
                            isDirectory: false,
                            isCustom: profile.isCustom,
                            requiresIndividualSelection: requiresIndividualSelection,
                            sessionTitle: metadata.title,
                            sessionProjectName: metadata.projectName,
                            exactSessionID: metadata.exactSessionID,
                            projectEvidence: metadata.projectEvidence,
                            isSessionArtifact: metadata.isSessionArtifact,
                            cleanupSnapshot: snapshot,
                            safetyNoteMessage: metadata.safetyNoteOverrideMessage ?? noteMessage
                        )
                    )
                    if !userExclusions.isExcluded(fileURL) {
                        progress?.addScanStats(fileCount: 1, bytes: inspection.sizeBytes)
                    }
                }

            case .taskWorkspaces:
                let containerCheck = safetyGuard.validateBuiltInContainer(targetURL)
                guard containerCheck.isAllowed, isDirectory else {
                    skippedProtectedCount += 1
                    continue
                }

                let workspaceCandidates = discoverTaskWorkspaceCandidates(
                    rootURL: targetURL,
                    rule: rule,
                    excludedMatcher: excludedMatcher,
                    isCancelled: isCancelled
                )

                for candidate in workspaceCandidates {
                    if isCancelled() { break }
                    let taskURL = candidate.url

                    if hasActiveDeclaredLock(in: taskURL, lockFiles: rule.lockFiles) {
                        CoreLogger.shared.debug(
                            "跳过正在运行的任务工作区（检测到活跃 OS 锁）",
                            metadata: [
                                "ruleID": .string(rule.id),
                                "path": .string(PlatformPath.normalize(taskURL))
                            ]
                        )
                        continue
                    }

                    let targetCheck = safetyGuard.validateTarget(
                        taskURL,
                        fileManager: fileManager,
                        safetyProfile: rule.safetyProfile
                    )
                    guard targetCheck.isAllowed else {
                        skippedProtectedCount += 1
                        continue
                    }

                    var worktreeInfo: GitWorktreeInfo? = nil
                    var resolvedWorktreeSubpath: String? = nil
                    if let subpath = rule.worktreeSubpath {
                        let targets = resolveWorktreeTargets(in: taskURL, subpath: subpath)
                        var verifiedTargets: [(relativeSubpath: String, info: GitWorktreeInfo)] = []
                        var blockedWorktree = false
                        for target in targets {
                            if let info = gitWorktreeService.inspectWorktree(at: target.url, checkDirtyStatus: true) {
                                if collectWorkspaceHints { commonGitDirHints.insert(info.commonGitDirURL) }
                                if info.isLocked {
                                    skippedProtectedCount += 1
                                    CoreLogger.shared.debug(
                                        "跳过已锁定的 Git worktree",
                                        metadata: [
                                            "ruleID": .string(rule.id),
                                            "path": .string(PlatformPath.normalize(taskURL))
                                        ]
                                    )
                                    blockedWorktree = true
                                    break
                                }
                                verifiedTargets.append((target.relativeSubpath, info))
                            } else if gitWorktreeService.mayContainGitMetadata(at: target.url) {
                                skippedProtectedCount += 1
                                blockedWorktree = true
                                break
                            }
                        }
                        if blockedWorktree { continue }
                        if verifiedTargets.count == 1, let only = verifiedTargets.first {
                            worktreeInfo = only.info
                            resolvedWorktreeSubpath = only.relativeSubpath
                        } else if let primary = verifiedTargets.first {
                            let dirtyValues = verifiedTargets.map(\.info.hasUncommittedChanges)
                            let unmergedValues = verifiedTargets.map(\.info.hasUnmergedCommits)
                            let anyDirty: Bool? = dirtyValues.contains(true)
                                ? true
                                : (dirtyValues.allSatisfy { $0 == false } ? false : nil)
                            let anyUnmerged: Bool? = unmergedValues.contains(true)
                                ? true
                                : (unmergedValues.allSatisfy { $0 == false } ? false : nil)
                            worktreeInfo = GitWorktreeInfo(
                                worktreeURL: primary.info.worktreeURL,
                                gitDirURL: primary.info.gitDirURL,
                                commonGitDirURL: primary.info.commonGitDirURL,
                                isLocked: false,
                                hasUncommittedChanges: anyDirty,
                                hasUnmergedCommits: anyUnmerged
                            )
                            resolvedWorktreeSubpath = subpath
                        }
                    }

                    guard let inspection = sizer.inspect(
                        url: taskURL,
                        safetyGuard: safetyGuard,
                        safetyProfile: rule.safetyProfile,
                        fileManager: fileManager,
                        captureSnapshot: true,
                        isCancelled: isCancelled
                    ) else {
                        continue
                    }
                    if isCancelled() { break }

                    if let protectedReason = inspection.protectedDescendantReason {
                        skippedProtectedCount += 1
                        CoreLogger.shared.debug(
                            "跳过含受保护后代的任务工作区",
                            metadata: [
                                "ruleID": .string(rule.id),
                                "path": .string(PlatformPath.normalize(taskURL)),
                                "reason": .string(protectedReason)
                            ]
                        )
                        continue
                    }

                    if inspection.isDirectory && inspection.fileCount == 0 && inspection.sizeBytes == 0 {
                        continue
                    }

                    let canonicalPath = taskURL.standardizedFileURL.path
                    let completionMarker = rule.workspaceCompletion.map {
                        taskURL.appendingPathComponent($0.markerFile)
                    }
                    let existingCompletionMarker = completionMarker.flatMap { marker in
                        (try? platform.identity(at: marker)) == nil ? nil : marker
                    }
                    let completedTaskTitle = existingCompletionMarker.flatMap {
                        sessionReader.taskWorkspaceCompletionTitle(at: $0, titleKeys: rule.workspaceCompletion?.titleKeys ?? [])
                    }
                    let snapshot = inspection.cleanupSnapshot
                    let metadata = sessionReader.taskWorkspaceMetadata(
                        itemURL: taskURL,
                        parentFolderName: candidate.parentFolderName,
                        worktreeInfo: worktreeInfo,
                        completedTaskTitle: completedTaskTitle,
                        sessionIndex: sessionIndex
                    )

                    // 活跃会话守卫：把任务目录纳入可清理清单前，先向归属的 client 模块查询是否活跃会话；
                    // 判定为活跃的目录默认排除出清理项，置灰归入受保护展示，仅在用户显式风险确认后纳入清理。
                    if let activityGuard = sessionActivityGuards[profile.id] {
                        let verdict = activityGuard.evaluateActivity(
                            of: taskURL,
                            modifiedAt: inspection.modifiedAt,
                            referenceNow: referenceNow
                        )
                        if verdict.isActive {
                            guard seenProtectedPaths.insert(canonicalPath).inserted else { continue }
                            protectedItems.append(Self.makeGuardedActiveSessionItem(
                                profile: profile,
                                rule: rule,
                                taskURL: taskURL,
                                metadata: metadata,
                                inspection: inspection,
                                worktreeInfo: worktreeInfo,
                                resolvedWorktreeSubpath: resolvedWorktreeSubpath,
                                verdict: verdict
                            ))
                            continue
                        }
                    }

                    guard seenCleanablePaths.insert(canonicalPath).inserted else { continue }

                    let (note, noteMessage, requiresIndividual) = Self.resolveTaskWorkspaceGuidance(
                        rule: rule,
                        worktreeInfo: worktreeInfo,
                        hasCompletionMarker: existingCompletionMarker != nil
                    )

                    discoveredItems.append(
                        CleanableItem(
                            clientID: profile.id,
                            clientName: profile.name,
                            ruleID: rule.id,
                            displayName: metadata.displayName,
                            fileName: taskURL.lastPathComponent,
                            url: taskURL,
                            category: rule.category,
                            recommendation: .reviewSuggested,
                            safetyNote: note,
                            sizeBytes: inspection.sizeBytes,
                            fileCount: inspection.fileCount,
                            modifiedAt: inspection.modifiedAt,
                            isDirectory: inspection.isDirectory,
                            isCustom: profile.isCustom,
                            requiresIndividualSelection: requiresIndividual,
                            sessionTitle: metadata.title,
                            sessionProjectName: metadata.projectName,
                            projectEvidence: metadata.projectEvidence,
                            cleanupSnapshot: snapshot,
                            safetyNoteMessage: noteMessage,
                            safetyProfile: rule.safetyProfile,
                            activeLockFileNames: rule.lockFiles,
                            worktreeSubpath: resolvedWorktreeSubpath
                        )
                    )
                    if !userExclusions.isExcluded(taskURL) {
                        progress?.addScanStats(fileCount: inspection.fileCount, bytes: inspection.sizeBytes)
                    }
                }
            }
            }
        }

        // 条目默认按体积降序排列
        discoveredItems.sort { lhs, rhs in
            if lhs.sizeBytes != rhs.sizeBytes {
                return lhs.sizeBytes > rhs.sizeBytes
            }
            return lhs.modifiedAt > rhs.modifiedAt
        }
        protectedItems.sort { lhs, rhs in
            if lhs.sizeBytes != rhs.sizeBytes {
                return lhs.sizeBytes > rhs.sizeBytes
            }
            return CoreTextCompare.caseInsensitiveAscending(lhs.displayName, rhs.displayName)
        }

        // 本机检测到的客户端把卡片从「检测中」刷新为已量出的体积（与结果页 totalSizeBytes 同口径）
        if hasDetectedClient, let progress {
            let totalBytes = discoveredItems.reduce(Int64(0)) { $0 + $1.sizeBytes }
            progress.measureClient(
                id: profile.id,
                name: profile.name,
                symbolName: profile.symbolName,
                accentToken: profile.accentToken,
                kind: profile.kind,
                cleanableBytes: totalBytes,
                itemCount: discoveredItems.count,
                insertIfMissing: false
            )
        }

        let summary = ClientScanSummary(profile: profile, items: discoveredItems, protectedItems: protectedItems,
                                        skippedProtectedCount: skippedProtectedCount)
        var workspaceHints = Set<String>()
        if collectWorkspaceHints {
            workspaceHints = sessionIndex.workspacePaths
            workspaceHints.formUnion(discoveredItems.compactMap { $0.projectEvidence?.path })
        }
        return ProfileScanOutcome(summary: summary, workspaceHints: workspaceHints, commonGitDirHints: commonGitDirHints)
    }

    /// 按依赖顺序排列扫描规则：主会话（projectSessions / recursiveFiles）-> 其他会话 -> 关联产物与常规规则
    private static func prioritizedRulesForSessionAssociation(_ rules: [ScanRule]) -> [ScanRule] {
        func priority(_ rule: ScanRule) -> Int {
            guard rule.recommendation != .notRecommended else { return 5 }
            if rule.category == .sessions {
                switch rule.mode {
                case .projectSessions, .recursiveFiles:
                    return 0
                case .children:
                    return 1
                case .taskWorkspaces:
                    return 2
                case .directory:
                    return 3
                }
            }
            return 4
        }
        return rules.enumerated()
            .sorted { lhs, rhs in
                let lp = priority(lhs.element)
                let rp = priority(rhs.element)
                if lp != rp { return lp < rp }
                return lhs.offset < rhs.offset
            }
            .map(\.element)
    }

    /// 旧会话和归档会话统一归入「按需清理」，支持在分组头一键全选/取消本组或逐条勾选。
    private func resolveRecommendation(
        rule: ScanRule,
        url: URL,
        modifiedAt: Date,
        referenceNow: Date
    ) -> (CleanupRecommendation, String, Bool, LocalizedMessage?) {
        guard rule.category == .sessions else {
            return (rule.recommendation, rule.explanation, false, nil)
        }

        let ext = url.pathExtension.lowercased()
        if rule.isSessionArchive == true || ext == "zst" || ext == "zstd" {
            return (
                .reviewSuggested,
                "已归档的历史会话，确认无需保留后可勾选清理。",
                false,
                LocalizedMessage(key: "core.session.archived")
            )
        }

        let staleCutoff = Calendar.current.date(byAdding: .day, value: -staleSessionDays, to: referenceNow) ?? referenceNow
        if modifiedAt < staleCutoff {
            return (
                .reviewSuggested,
                "超过 \(staleSessionDays) 天未活跃的历史会话，确认无需保留后可勾选清理。",
                false,
                LocalizedMessage(key: "core.session.stale", params: ["days": .int(staleSessionDays)])
            )
        }

        return (rule.recommendation, rule.explanation, false, nil)
    }

    // MARK: - Task Workspace Helpers

    /// 构造被活跃会话守卫判定保护的条目：
    /// - 归入 protectedData 展示（置灰、不参与默认勾选与一键全选）；
    /// - 不设硬保护原因，保留「我了解风险，仍要清理」的用户显式覆盖入口；
    /// - 安全说明说明守卫已默认拦截，并列出守卫判定原因供界面本地化展示。
    private static func makeGuardedActiveSessionItem(
        profile: AIClientProfile,
        rule: ScanRule,
        taskURL: URL,
        metadata: SessionItemMetadata,
        inspection: PathInspectionResult,
        worktreeInfo: GitWorktreeInfo?,
        resolvedWorktreeSubpath: String?,
        verdict: SessionActivityVerdict
    ) -> CleanableItem {
        let note = "活跃会话守卫：该目录被归属的 AI 客户端模块判定为进行中的会话目录，已默认排除出清理项；确认会话已结束后，可经双重风险确认显式纳入本次清理。"
        let noteMessage = LocalizedMessage(key: "core.sessionGuard.protectedItemNote")
        return CleanableItem(
            clientID: profile.id,
            clientName: profile.name,
            ruleID: rule.id,
            displayName: metadata.displayName,
            fileName: taskURL.lastPathComponent,
            url: taskURL,
            category: .protectedData,
            recommendation: .notRecommended,
            safetyNote: note,
            sizeBytes: inspection.sizeBytes,
            fileCount: inspection.fileCount,
            modifiedAt: inspection.modifiedAt,
            isDirectory: inspection.isDirectory,
            isCustom: profile.isCustom,
            hardProtectionReason: nil,
            requiresIndividualSelection: true,
            sessionTitle: metadata.title,
            sessionProjectName: metadata.projectName,
            exactSessionID: metadata.exactSessionID,
            projectEvidence: metadata.projectEvidence,
            isSessionArtifact: metadata.isSessionArtifact,
            cleanupSnapshot: inspection.cleanupSnapshot,
            safetyNoteMessage: noteMessage,
            safetyProfile: rule.safetyProfile,
            activeLockFileNames: rule.lockFiles,
            worktreeSubpath: resolvedWorktreeSubpath,
            sessionActivityGuardReasons: verdict.reasons
        )
    }

    private struct TaskWorkspaceCandidate {
        let url: URL
        let parentFolderName: String?
    }

    private func discoverTaskWorkspaceCandidates(
        rootURL: URL,
        rule: ScanRule,
        excludedMatcher: ExcludedItemMatcher,
        isCancelled: @escaping @Sendable () -> Bool
    ) -> [TaskWorkspaceCandidate] {
        guard !rule.anyMarkers.isEmpty else { return [] }
        let caseInsensitive = platform.pathsAreCaseInsensitive
        let excludedNames = Set(rule.excludeDirNames.map { caseInsensitive ? $0.lowercased() : $0 })

        func shouldSkipDirectory(_ url: URL) -> Bool {
            let name = url.lastPathComponent
            if name == ".DS_Store" { return true }
            if rule.skipHiddenDirs && name.hasPrefix(".") { return true }
            let key = caseInsensitive ? name.lowercased() : name
            if excludedNames.contains(key) { return true }
            if excludedMatcher.isExcluded(url) { return true }
            return false
        }

        guard let level1Entries = try? platform.contentsOfDirectory(at: rootURL) else {
            return []
        }

        var candidates: [TaskWorkspaceCandidate] = []
        for entryURL in level1Entries {
            if isCancelled() { break }
            if shouldSkipDirectory(entryURL) { continue }
            guard let identity = try? platform.identity(at: entryURL),
                  identity.kind == .directory else {
                continue
            }

            if matchesAnyMarker(in: entryURL, markers: rule.anyMarkers) {
                candidates.append(TaskWorkspaceCandidate(url: entryURL, parentFolderName: nil))
                continue
            }

            guard rule.workspaceMaxDepth >= 2,
                  let level2Entries = try? platform.contentsOfDirectory(at: entryURL) else {
                continue
            }

            let parentName = entryURL.lastPathComponent
            for nestedURL in level2Entries {
                if isCancelled() { break }
                if shouldSkipDirectory(nestedURL) { continue }
                guard let nestedIdentity = try? platform.identity(at: nestedURL),
                      nestedIdentity.kind == .directory else {
                    continue
                }
                if matchesAnyMarker(in: nestedURL, markers: rule.anyMarkers) {
                    candidates.append(TaskWorkspaceCandidate(url: nestedURL, parentFolderName: parentName))
                }
            }
        }
        return candidates
    }

    private func matchesAnyMarker(in directoryURL: URL, markers: [String]) -> Bool {
        for marker in markers {
            let markerURL = directoryURL.appendingPathComponent(marker)
            guard let identity = try? platform.identity(at: markerURL) else {
                continue
            }
            // `.git` 标记仅匹配 linked worktree 的常规文本指针文件，绝不匹配普通主仓库的 `.git/` 目录或符号链接
            if marker == ".git" {
                if identity.kind == .regular {
                    return true
                }
                continue
            }
            if identity.kind == .regular || identity.kind == .directory {
                return true
            }
        }
        return false
    }

    private func hasActiveDeclaredLock(in directoryURL: URL, lockFiles: [String]) -> Bool {
        for lockFile in lockFiles {
            let lockURL = directoryURL.appendingPathComponent(lockFile)
            guard let identity = try? platform.identity(at: lockURL),
                  identity.kind == .regular else {
                continue
            }
            if platform.hasActiveFileLock(at: lockURL) {
                return true
            }
        }
        return false
    }

    private func resolveWorktreeTargets(in taskURL: URL, subpath: String) -> [(relativeSubpath: String, url: URL)] {
        guard subpath == "*" || subpath.hasSuffix("/*") else {
            return [(subpath, Self.resolveWorktreeURL(in: taskURL, subpath: subpath))]
        }
        let baseSubpath = subpath == "*" ? "" : String(subpath.dropLast(2))
        let baseURL = baseSubpath.isEmpty ? taskURL : taskURL.appendingPathComponent(baseSubpath)
        var targets: [(relativeSubpath: String, url: URL)] = []
        if gitWorktreeService.mayContainGitMetadata(at: baseURL) {
            targets.append((baseSubpath.isEmpty ? "." : baseSubpath, baseURL))
        }
        guard (try? platform.identity(at: baseURL))?.kind == .directory,
              let children = try? platform.contentsOfDirectory(at: baseURL) else {
            return targets
        }
        for child in children.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
            let name = child.lastPathComponent
            if name.hasPrefix(".") { continue }
            guard let identity = try? platform.identity(at: child),
                  identity.kind == .directory else {
                continue
            }
            if gitWorktreeService.mayContainGitMetadata(at: child) {
                let rel = baseSubpath.isEmpty ? name : "\(baseSubpath)/\(name)"
                targets.append((rel, child))
            }
        }
        return targets
    }

    private static func resolveWorktreeURL(in taskURL: URL, subpath: String) -> URL {
        if subpath == "." || subpath.isEmpty {
            return taskURL
        }
        return taskURL.appendingPathComponent(subpath)
    }

    private static func resolveTaskWorkspaceGuidance(
        rule: ScanRule,
        worktreeInfo: GitWorktreeInfo?,
        hasCompletionMarker: Bool
    ) -> (String, LocalizedMessage?, Bool) {
        if worktreeInfo?.hasUnmergedCommits == true {
            if worktreeInfo?.hasUncommittedChanges == true {
                return (
                    "当前工作树包含未提交改动，也包含无法从任何其他本地分支或本地远程跟踪引用到达的提交。请确认无需保留后再逐条勾选。",
                    LocalizedMessage(key: "core.workspace.dirtyAndUnmerged"),
                    true
                )
            }
            return (
                "当前工作树包含无法从任何其他本地分支或本地远程跟踪引用到达的提交。请确认无需保留后再逐条勾选。",
                LocalizedMessage(key: "core.workspace.unmergedCommits"),
                true
            )
        }
        if worktreeInfo?.hasUncommittedChanges == true {
            return (
                "工作树包含未提交改动，请确认无需保留后再逐条勾选；移入废纸篓后将自动注销 Git worktree 登记。",
                LocalizedMessage(key: "core.workspace.uncommittedChanges"),
                true
            )
        }
        if worktreeInfo?.hasUncommittedChanges == false && worktreeInfo?.hasUnmergedCommits == false && hasCompletionMarker {
            return (
                "已完成的历史任务沙箱，移入废纸篓后将自动清理对应的 Git worktree 登记，确认无需保留后可勾选清理。",
                LocalizedMessage(key: "core.workspace.completedWorktree"),
                false
            )
        }
        if worktreeInfo != nil {
            return (
                "隔离 Git worktree 工作目录，移入废纸篓后将自动注销主仓库 worktree 登记，请确认分支已合并后再逐条勾选。",
                LocalizedMessage(key: "core.workspace.gitWorktree"),
                true
            )
        }
        if hasCompletionMarker {
            return (
                "已完成的历史任务沙箱目录，确认无需保留后可勾选移入废纸篓。",
                LocalizedMessage(key: "core.workspace.completed"),
                false
            )
        }
        return (rule.explanation, nil, true)
    }
}
