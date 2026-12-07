#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 抽象「移入系统回收站」动作：生产环境固定由各平台 `PlatformAdapter.moveToTrash(_:)` 实现，
/// 单元测试可注入隔离替身以验证完整清理链路。任何实现都绝不允许降级为永久删除。
public protocol TrashPerforming: Sendable {
    func trashItem(at url: URL) throws -> URL?
}

/// System trash for the current platform.
public struct SystemTrashPerformer: TrashPerforming {
    public init() {}

    public func trashItem(at url: URL) throws -> URL? {
        try PlatformTrashPerformer(platform: HostPlatformAdapter.shared).trashItem(at: url)
    }
}

/// 安全清理服务：
/// - 每次移入回收站前再次执行 SafetyGuard 深度校验；
/// - 统一通过 `TrashPerforming` 执行可恢复移除；
/// - 统计已移入回收站的大小与异常项。
public struct TrashCleaner: Sendable {
    public let safetyGuard: SafetyGuard
    public let performer: any TrashPerforming
    public var sizer: DirectorySizer { sizingOverride ?? DirectorySizer(platform: safetyGuard.platform) }
    private let sizingOverride: DirectorySizer?
    public let gitWorktreeService: GitWorktreeService

    public init(
        safetyGuard: SafetyGuard = SafetyGuard(),
        performer: (any TrashPerforming)? = nil,
        sizer: DirectorySizer? = nil,
        gitWorktreeService: GitWorktreeService? = nil
    ) {
        self.safetyGuard = safetyGuard
        self.performer = performer ?? PlatformTrashPerformer(platform: safetyGuard.platform)
        self.sizingOverride = sizer
        self.gitWorktreeService = gitWorktreeService ?? GitWorktreeService(platform: safetyGuard.platform)
    }

    public init(
        platform: any PlatformAdapter,
        safetyGuard: SafetyGuard? = nil,
        performer: (any TrashPerforming)? = nil,
        sizer: DirectorySizer? = nil,
        gitWorktreeService: GitWorktreeService? = nil
    ) {
        let resolvedGuard = safetyGuard ?? SafetyGuard(platform: platform)
        self.init(
            safetyGuard: resolvedGuard,
            performer: performer ?? PlatformTrashPerformer(platform: platform),
            sizer: sizer,
            gitWorktreeService: gitWorktreeService ?? GitWorktreeService(platform: platform)
        )
    }

    /// 将选中的条目批量安全移入系统回收站。
    /// - Parameter allowNotRecommendedOverride: 默认 `false`（严格拦截任何「不建议清理」项）；
    ///   仅在用户通过双重风险提醒并显式确认覆盖后才应传入 `true`，此时仍会校验目标及其后代的硬保护规则。
    public func trash(
        items: [CleanableItem],
        allowNotRecommendedOverride: Bool = false,
        projectCatalog: ProjectSessionCatalog? = nil,
        projectSpaceIndex: ProjectSpaceIndex = .empty,
        projectProtectionStore: ProjectProtectionStore? = nil,
        verifyProjectSelection: Bool = false,
        scannedSnapshots: [String: FileCleanupSnapshot]? = nil,
        excludedItemStore: ExcludedItemStore? = nil
    ) -> CleanupResult {
        let platform = safetyGuard.platform
        let fileManager = FileManager.default
        var trashed: [TrashedItemRecord] = []
        var skippedProtected: [CleanupFailure] = []
        var failed: [CleanupFailure] = []
        var trashedBytes: Int64 = 0
        // 活跃会话守卫生效统计（写入清理记录，便于复盘：本次保护了多少目录、是否含用户显式覆盖）
        var guardedActiveSessionNames: [String] = []
        var overriddenActiveSessionNames: [String] = []
        var runningLockBlockedCount = 0

        let catalog = projectCatalog ?? ProjectSessionCatalog(items: items)
        var checkedProjectPaths: Set<String> = []
        var checkedProjectSpaces: [String: Set<String>] = [:]
        var projectProtection = catalog.protection(
            for: checkedProjectPaths,
            projectSpaceIndex: projectSpaceIndex,
            protectedProjectSpaces: checkedProjectSpaces,
            platform: platform
        )
        let sorted = items.sorted {
            PlatformPath.normalize(SafetyGuard.normalizeTempPath($0.url, platform: platform)).count
                < PlatformPath.normalize(SafetyGuard.normalizeTempPath($1.url, platform: platform)).count
        }
        var trashedNormalizedPaths: [String] = []

        for item in sorted {
            let freshURL = URL(fileURLWithPath: PlatformPath.fileSystemPath(for: item.url))
            let isRepoWorktree = item.safetyProfile == .repoWorktree
            let url = isRepoWorktree ? freshURL : SafetyGuard.normalizeTempPath(freshURL, platform: platform)
            let normalizedPath = PlatformPath.normalize(url)
            if trashedNormalizedPaths.contains(where: {
                PlatformPath.isEqualOrDescendant(
                    normalizedPath,
                    of: $0,
                    caseInsensitive: platform.pathsAreCaseInsensitive
                )
            }) {
                continue
            }
            let isOverride = !item.isCleanable && allowNotRecommendedOverride
            if let reason = item.hardProtectionReason {
                skippedProtected.append(CleanupFailure(item: item, reason: reason, reasonMessage: item.hardProtectionMessage))
                continue
            }
            guard item.isCleanable || isOverride else {
                if item.isGuardedActiveSession {
                    guardedActiveSessionNames.append(item.preferredDisplayTitle)
                }
                skippedProtected.append(CleanupFailure(
                    item: item,
                    reason: item.isGuardedActiveSession
                        ? "活跃会话守卫已默认拦截该目录，未确认风险覆盖前不可移入废纸篓"
                        : "该条目已标记为「不建议清理」，未确认风险覆盖前不可移入废纸篓",
                    reasonMessage: LocalizedMessage(
                        key: item.isGuardedActiveSession
                            ? "safety.sessionGuard.guardedBlocked"
                            : "core.cleanup.notRecommendedBlocked"
                    )
                ))
                continue
            }

            let targetCheck = isOverride
                ? safetyGuard.validateUserOverrideTarget(url, fileManager: fileManager)
                : safetyGuard.validateTarget(url, fileManager: fileManager, safetyProfile: item.safetyProfile)
            if let reason = targetCheck.blockReason {
                skippedProtected.append(CleanupFailure(item: item, reason: reason, reasonMessage: targetCheck.localizedReason))
                continue
            }

            // 通过 platform.identity(at:) 原子检测存在性（含悬空符号链接与重解析点，绝不穿透）
            guard (try? platform.identity(at: url)) != nil else {
                failed.append(CleanupFailure(
                    item: item,
                    reason: "条目不存在或已被外部移除",
                    reasonMessage: LocalizedMessage(key: "core.cleanup.missingOrRemoved")
                ))
                continue
            }

            // 移入前复核任务工作区是否仍被活跃进程持锁（OS 级 flock/fcntl 锁）
            if item.activeLockFileNames.contains(where: { lockFile in
                let lockURL = url.appendingPathComponent(lockFile)
                guard (try? platform.identity(at: lockURL))?.kind == .regular else { return false }
                return platform.hasActiveFileLock(at: lockURL)
            }) {
                runningLockBlockedCount += 1
                skippedProtected.append(CleanupFailure(
                    item: item,
                    reason: "任务目录正在被进程使用（检测到活跃锁文件），请等待任务结束后再清理",
                    reasonMessage: LocalizedMessage(key: "safety.workspace.activeTaskLock")
                ))
                continue
            }

            // 若条目关联 linked Git worktree，清理前复核锁定状态并预先捕获主仓库信息（供移入废纸篓后 prune）
            var verifiedWorktrees: [GitWorktreeInfo] = []
            if !isRepoWorktree, let subpath = item.worktreeSubpath {
                let candidateURLs = resolveWorktreeURLs(in: url, subpath: subpath, platform: platform)
                var worktreeCheckFailed = false
                for worktreeURL in candidateURLs {
                    guard let info = gitWorktreeService.inspectWorktree(at: worktreeURL, checkDirtyStatus: false) else {
                        failed.append(CleanupFailure(item: item, reason: "工作树登记已变更，请重新扫描",
                                                     reasonMessage: LocalizedMessage(key: "core.cleanup.itemModified")))
                        worktreeCheckFailed = true
                        break
                    }
                    if info.isLocked {
                        skippedProtected.append(CleanupFailure(
                            item: item,
                            reason: "Git worktree 已被锁定，请先解除锁定后再清理",
                            reasonMessage: LocalizedMessage(key: "safety.worktree.locked")
                        ))
                        worktreeCheckFailed = true
                        break
                    }
                    verifiedWorktrees.append(info)
                }
                if worktreeCheckFailed { continue }
                if verifiedWorktrees.isEmpty {
                    failed.append(CleanupFailure(item: item, reason: "工作树登记已变更，请重新扫描",
                                                 reasonMessage: LocalizedMessage(key: "core.cleanup.itemModified")))
                    continue
                }
            }

            let configuredSize = sizingOverride.map {
                $0.inspect(url: url, fileManager: fileManager)?.sizeBytes ?? item.sizeBytes
            }
            // Read live sizes during the safety walk. The scan snapshot is checked independently below.
            var liveBytes: Int64?
            let safetyDecision = safetyGuard.validateTargetRecursively(
                URL(fileURLWithPath: PlatformPath.fileSystemPath(for: url)),
                allowUserOverride: isOverride,
                safetyProfile: item.safetyProfile,
                tempLockPolicy: item.tempLockPolicy,
                observeEntry: configuredSize == nil ? { identity, isRoot in
                    if isRoot {
                        liveBytes = identity.kind == .directory ? 0 : max(0, identity.size)
                    } else if identity.kind == .regular || identity.kind.isLinkOrReparsePoint {
                        liveBytes = (liveBytes ?? 0) + max(0, identity.size)
                    }
                } : nil
            )
            if let reason = safetyDecision.blockReason {
                skippedProtected.append(CleanupFailure(item: item, reason: reason, reasonMessage: safetyDecision.localizedReason))
                continue
            }
            let liveSize = configuredSize ?? liveBytes ?? item.sizeBytes

            do {
                let currentProjectPaths = try projectProtectionStore?.load() ?? []
                let currentProjectSpaces = try projectProtectionStore?.loadProjectSpaces() ?? [:]
                if currentProjectPaths != checkedProjectPaths || currentProjectSpaces != checkedProjectSpaces {
                    projectProtection = catalog.protection(
                        for: currentProjectPaths,
                        projectSpaceIndex: projectSpaceIndex,
                        protectedProjectSpaces: currentProjectSpaces,
                        platform: platform
                    )
                    checkedProjectPaths = currentProjectPaths
                    checkedProjectSpaces = currentProjectSpaces
                }
            } catch {
                failed.append(CleanupFailure(
                    item: item,
                    reason: "无法读取项目保护设置，请检查设置后重试",
                    reasonMessage: LocalizedMessage(key: "core.cleanup.projectProtectionUnreadable")
                ))
                continue
            }
            if projectProtection.blocks(item, platform: platform) {
                skippedProtected.append(CleanupFailure(
                    item: item,
                    reason: "此条目属于受保护的项目，或包含该项目的数据",
                    reasonMessage: LocalizedMessage(key: "core.projectProtected")
                ))
                continue
            }
            if verifyProjectSelection
                && item.safetyProfile == .standard
                && catalog.wouldRemoveWorkspace(item, platform: platform) {
                skippedProtected.append(CleanupFailure(
                    item: item,
                    reason: "此条目是项目工作区，或包含项目工作区",
                    reasonMessage: LocalizedMessage(key: "core.cleanup.containsWorkspace")
                ))
                continue
            }

            do {
                if let excludedItemStore {
                    let records = try excludedItemStore.loadChecked()
                    let matcher = ExcludedItemMatcher(records: records, caseInsensitive: platform.pathsAreCaseInsensitive)
                    let isDirectory = (try? platform.identity(at: url))?.kind == .directory
                    if matcher.blocksCleanup(at: url, isDirectory: isDirectory) {
                        skippedProtected.append(CleanupFailure(
                            item: item,
                            reason: "此条目已排除，或包含已排除的条目",
                            reasonMessage: LocalizedMessage(key: "core.cleanup.excluded")
                        ))
                        continue
                    }
                }
            } catch {
                failed.append(CleanupFailure(
                    item: item,
                    reason: "无法读取清理排除列表，请检查设置后重试",
                    reasonMessage: LocalizedMessage(key: "core.cleanup.exclusionsUnreadable")
                ))
                continue
            }

            if isRepoWorktree || verifyProjectSelection || scannedSnapshots != nil {
                let snapshot = scannedSnapshots?[item.id] ?? item.cleanupSnapshot
                guard let snapshot, snapshot.modifiedAt != nil else {
                    failed.append(CleanupFailure(
                        item: item,
                        reason: "扫描时无法验证条目的文件身份或修改时间，请重新扫描",
                        reasonMessage: LocalizedMessage(key: "core.cleanup.snapshotUnverifiable")
                    ))
                    continue
                }
                // 用户显式风险确认覆盖的活跃会话目录：扫描后内容持续变化属预期，
                // 放行内容变化，仅复核根身份（防止路径上已被替换成另一个目录）。
                if isOverride && item.isGuardedActiveSession {
                    if let detail = snapshot.rootIdentityChangeReason(at: url, platform: platform) {
                        failed.append(CleanupFailure(item: item, reason: detail.reason, reasonMessage: detail.localized))
                        continue
                    }
                } else if let detail = snapshot.changeReasonDetail(at: url, platform: platform) {
                    failed.append(CleanupFailure(item: item, reason: detail.reason, reasonMessage: detail.localized))
                    continue
                }
            }

            if isRepoWorktree {
                guard let repoPath = item.projectEvidence?.path,
                      let registrationSnapshot = item.worktreeRegistrationSnapshot,
                      let info = gitWorktreeService.inspectWorktree(
                        at: url, checkDirtyStatus: false,
                        expectedCommonGitDir: URL(fileURLWithPath: repoPath, isDirectory: true)
                            .appendingPathComponent(".git", isDirectory: true)
                      ) else {
                    failed.append(CleanupFailure(item: item, reason: "工作树登记已变更，请重新扫描",
                                                 reasonMessage: LocalizedMessage(key: "core.cleanup.itemModified")))
                    continue
                }
                if info.isLocked || RepoWorktreeScanner.hasGitLock(in: info, platform: platform) {
                    skippedProtected.append(CleanupFailure(item: item, reason: "检测到活跃的 Git 锁。请等待 Git 操作结束后重新扫描。",
                                                         reasonMessage: LocalizedMessage(key: "safety.worktree.activeGitLock")))
                    continue
                }
                if let detail = registrationSnapshot.changeReasonDetail(at: info.gitDirURL, platform: platform) {
                    failed.append(CleanupFailure(item: item, reason: detail.reason, reasonMessage: detail.localized))
                    continue
                }
                verifiedWorktrees = [info]
            }

            do {
                let resultingURL = try performer.trashItem(at: url)
                trashedNormalizedPaths.append(normalizedPath)
                for worktreeInfo in verifiedWorktrees {
                    let pruned = isRepoWorktree
                        ? trashVerifiedRegistration(worktreeInfo, snapshot: item.worktreeRegistrationSnapshot)
                        : gitWorktreeService.pruneWorktree(info: worktreeInfo)
                    if !pruned {
                        CoreLogger.shared.warning(
                            "移入废纸篓成功但清理 Git worktree 登记失败",
                            metadata: [
                                "worktree": .string(PlatformPath.normalize(worktreeInfo.worktreeURL)),
                                "commonGitDir": .string(PlatformPath.normalize(worktreeInfo.commonGitDirURL))
                            ]
                        )
                    }
                }
                let record = TrashedItemRecord(item: item, resultingTrashURL: resultingURL, trashedBytes: liveSize)
                trashed.append(record)
                trashedBytes += record.trashedBytes
                // 用户显式风险确认覆盖的活跃会话目录：在清理记录中标注「含用户显式覆盖」
                if isOverride && item.isGuardedActiveSession {
                    overriddenActiveSessionNames.append(item.preferredDisplayTitle)
                }
            } catch let trashError as TrashError {
                failed.append(
                    CleanupFailure(
                        item: item,
                        reason: "移入废纸篓失败：\(trashError.description)",
                        reasonMessage: LocalizedMessage(key: "core.cleanup.trashFailed", params: ["detail": .string(trashError.description)])
                    )
                )
            } catch {
                let detail = String(describing: error)
                failed.append(
                    CleanupFailure(
                        item: item,
                        reason: "移入废纸篓失败：\(detail)",
                        reasonMessage: LocalizedMessage(key: "core.cleanup.trashFailed", params: ["detail": .string(detail)])
                    )
                )
            }
        }

        return CleanupResult(
            trashedItems: trashed,
            skippedProtectedItems: skippedProtected,
            failedItems: failed,
            freedBytes: trashedBytes,
            completedAt: Date(),
            sessionGuard: SessionGuardSummary(
                guardedActiveSessionCount: guardedActiveSessionNames.count,
                overriddenActiveSessionCount: overriddenActiveSessionNames.count,
                runningLockBlockedCount: runningLockBlockedCount,
                guardedActiveSessionNames: guardedActiveSessionNames,
                overriddenActiveSessionNames: overriddenActiveSessionNames
            )
        )
    }

    private func resolveWorktreeURLs(in taskURL: URL, subpath: String, platform: any PlatformAdapter) -> [URL] {
        guard subpath == "*" || subpath.hasSuffix("/*") else {
            return [(subpath == "." || subpath.isEmpty) ? taskURL : taskURL.appendingPathComponent(subpath)]
        }
        let baseSubpath = subpath == "*" ? "" : String(subpath.dropLast(2))
        let baseURL = baseSubpath.isEmpty ? taskURL : taskURL.appendingPathComponent(baseSubpath)
        var urls: [URL] = []
        if gitWorktreeService.mayContainGitMetadata(at: baseURL) {
            urls.append(baseURL)
        }
        guard (try? platform.identity(at: baseURL))?.kind == .directory,
              let children = try? platform.contentsOfDirectory(at: baseURL) else {
            return urls
        }
        for child in children.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
            if child.lastPathComponent.hasPrefix(".") { continue }
            guard (try? platform.identity(at: child))?.kind == .directory else { continue }
            if gitWorktreeService.mayContainGitMetadata(at: child) {
                urls.append(child)
            }
        }
        return urls
    }

    private func trashVerifiedRegistration(_ info: GitWorktreeInfo, snapshot: FileCleanupSnapshot?) -> Bool {
        let platform = safetyGuard.platform
        guard let snapshot,
              gitWorktreeService.registrationCanBeTrashed(info),
              safetyGuard.validateTargetRecursively(info.gitDirURL, safetyProfile: .repoWorktree).isAllowed,
              snapshot.changeReason(at: info.gitDirURL, platform: platform) == nil,
              !RepoWorktreeScanner.hasGitLock(in: info, platform: platform),
              gitWorktreeService.registrationCanBeTrashed(info) else { return false }
        do {
            _ = try performer.trashItem(at: info.gitDirURL)
            return true
        } catch {
            return false
        }
    }
}
