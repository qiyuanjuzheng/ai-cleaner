#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 单次目录/文件只读体积与安全检测的统计结果
public struct PathInspectionResult: Sendable {
    public let sizeBytes: Int64
    public let fileCount: Int
    public let modifiedAt: Date
    public let isDirectory: Bool
    /// 若在目录内发现受保护文件/目录，记录首个命中信息以触发安全拦截
    public let protectedDescendantReason: String?
    /// 当 `captureSnapshot == true` 且完整遍历无异常时，单次遍历同步捕获的 TOCTOU 快照
    public let cleanupSnapshot: FileCleanupSnapshot?

    public init(
        sizeBytes: Int64,
        fileCount: Int,
        modifiedAt: Date,
        isDirectory: Bool,
        protectedDescendantReason: String? = nil,
        cleanupSnapshot: FileCleanupSnapshot? = nil
    ) {
        self.sizeBytes = sizeBytes
        self.fileCount = fileCount
        self.modifiedAt = modifiedAt
        self.isDirectory = isDirectory
        self.protectedDescendantReason = protectedDescendantReason
        self.cleanupSnapshot = cleanupSnapshot
    }
}

/// 严格只读的目录体积与元数据计算器：
/// - 全部经由 `PlatformAdapter` 读取文件身份与目录子项，不修改任何文件或目录属性；
/// - 绝不递归穿透符号链接或 Windows 重解析点/目录联接，避免循环引用、越界与重复计费；
/// - 同步检测内部是否存在受保护的凭据/配置/数据库文件或特殊系统节点；
/// - 可选在同一次遍历内构建 `FileCleanupSnapshot`，消除二次全树递归扫描。
public struct DirectorySizer: Sendable {
    public let platform: any PlatformAdapter

    public init(platform: any PlatformAdapter = HostPlatformAdapter.shared) {
        self.platform = platform
    }

    public func inspect(
        url: URL,
        safetyGuard: SafetyGuard? = nil,
        safetyProfile: RuleSafetyProfile = .standard,
        fileManager: FileManager = .default,
        descendantValidator: ((URL, FileIdentity) -> String?)? = nil,
        captureSnapshot: Bool = false,
        continueSizingWhenProtected: Bool = false,
        isCancelled: @Sendable () -> Bool = { Task.isCancelled }
    ) -> PathInspectionResult? {
        var overrideChecks: OverrideChecks? = nil
        return inspect(
            url: url, safetyGuard: safetyGuard, safetyProfile: safetyProfile,
            descendantValidator: descendantValidator, captureSnapshot: captureSnapshot,
            continueSizingWhenProtected: continueSizingWhenProtected, isCancelled: isCancelled,
            overrideChecks: &overrideChecks
        )
    }

    /// Size a protected rule and determine whether it can be explicitly overridden in the same walk.
    static func inspectForOverride(
        url: URL,
        safetyGuard: SafetyGuard,
        isCancelled: @Sendable () -> Bool
    ) -> (inspection: PathInspectionResult, protection: SafetyDecision)? {
        guard !isCancelled() else { return nil }
        var checks: OverrideChecks? = OverrideChecks(
            guardPolicy: safetyGuard, decision: safetyGuard.validateUserOverrideTarget(url)
        )
        // Sizing, safety, and the snapshot all read from the adapter responsible for cleanup.
        let sizer = DirectorySizer(platform: safetyGuard.platform)
        guard let inspection = sizer.inspect(
            url: url, safetyGuard: nil, safetyProfile: .standard, descendantValidator: nil,
            captureSnapshot: true, continueSizingWhenProtected: true, isCancelled: isCancelled,
            overrideChecks: &checks
        ), let checks else { return nil }
        return (inspection, checks.decision)
    }

    private struct HardLinkKey: Hashable {
        let volumeID: UInt64
        let fileID: UInt64
        let fileIDHigh: UInt64
    }

    private struct OverrideChecks {
        let guardPolicy: SafetyGuard
        var decision: SafetyDecision

        mutating func record(_ result: SafetyDecision) {
            if decision.isAllowed { decision = result }
        }
    }

    private func inspect(
        url: URL,
        safetyGuard: SafetyGuard?,
        safetyProfile: RuleSafetyProfile,
        descendantValidator: ((URL, FileIdentity) -> String?)?,
        captureSnapshot: Bool,
        continueSizingWhenProtected: Bool,
        isCancelled: @Sendable () -> Bool,
        overrideChecks: inout OverrideChecks?
    ) -> PathInspectionResult? {
        if isCancelled() {
            return nil
        }
        guard let rootIdentity = try? platform.identity(at: url) else {
            return nil
        }

        if safetyGuard != nil, rootIdentity.kind.isSpecialNode {
            return PathInspectionResult(
                sizeBytes: 0,
                fileCount: 0,
                modifiedAt: rootIdentity.modifiedAt,
                isDirectory: false,
                protectedDescendantReason: "\(url.lastPathComponent)：特殊系统节点（Socket/FIFO/设备文件）不允许清理"
            )
        }

        let isDirectory = rootIdentity.kind == .directory
        var latestModified = rootIdentity.modifiedAt
        var snapshotBuilder = captureSnapshot ? FileCleanupSnapshot.Builder(rootIdentity: rootIdentity) : nil

        if overrideChecks?.decision.isAllowed == false { snapshotBuilder?.invalidate() }
        if !isDirectory {
            return PathInspectionResult(
                sizeBytes: max(0, rootIdentity.size),
                fileCount: 1,
                modifiedAt: latestModified,
                isDirectory: false,
                protectedDescendantReason: nil,
                cleanupSnapshot: snapshotBuilder?.finishNonDirectory()
            )
        }

        var totalBytes: Int64 = 0
        var totalFiles = 0
        var protectedReason: String?
        var seenHardLinks: Set<HardLinkKey> = []

        var dirStack: [(url: URL, prefix: String)] = [(url, "")]
        while let current = dirStack.popLast(), (continueSizingWhenProtected || protectedReason == nil) {
            if isCancelled() {
                snapshotBuilder?.invalidate()
                break
            }
            let currentDir = current.url
            let children: [URL]
            do {
                children = try withCoreAutoreleasePool {
                    try platform.contentsOfDirectory(at: currentDir)
                }
            } catch {
                snapshotBuilder?.invalidate()
                overrideChecks?.record(.blocked("无法检查目录内容", key: "safety.cannotInspectDir"))
                if safetyGuard != nil && (platform.platform != .macos || safetyProfile == .repoWorktree || safetyProfile == .devCache) {
                    if protectedReason == nil {
                        protectedReason = "无法检查目录：\(currentDir.lastPathComponent)"
                    }
                }
                continue
            }

            for childURL in children {
                if isCancelled() {
                    snapshotBuilder?.invalidate()
                    break
                }
                guard let identity = try? platform.identity(at: childURL) else {
                    snapshotBuilder?.invalidate()
                    overrideChecks?.record(.blocked(
                        "无法检查目录内的条目：\(childURL.lastPathComponent)",
                        key: "safety.cannotInspectDirEntry",
                        params: ["name": .string(childURL.lastPathComponent)]
                    ))
                    if safetyGuard != nil && (platform.platform != .macos || safetyProfile == .repoWorktree || safetyProfile == .devCache) {
                        if protectedReason == nil {
                            protectedReason = "无法检查目录内的条目：\(childURL.lastPathComponent)"
                        }
                        if !continueSizingWhenProtected { break }
                    }
                    continue
                }

                if let checks = overrideChecks {
                    if checks.decision.isAllowed {
                        let decision = checks.guardPolicy.validateRecursiveDescendant(
                            childURL, identity: identity, rootURL: url, rootIdentity: rootIdentity,
                            allowUserOverride: true, safetyProfile: safetyProfile
                        )
                        overrideChecks?.record(decision)
                        if !decision.isAllowed { snapshotBuilder?.invalidate() }
                    }
                    if checks.guardPolicy.isNestedMount(identity, in: rootIdentity, safetyProfile: safetyProfile) {
                        continue
                    }
                }

                let childIsLink = identity.kind.isLinkOrReparsePoint
                let childIsDir = identity.kind == .directory

                if let safetyGuard {
                    if (platform.platform == .linux || safetyProfile == .repoWorktree || safetyProfile == .devCache)
                        && childIsDir && identity.volumeID != rootIdentity.volumeID {
                        snapshotBuilder?.invalidate()
                        if protectedReason == nil {
                            protectedReason = "目录内包含其他挂载卷：\(childURL.lastPathComponent)"
                        }
                        if !continueSizingWhenProtected { break }
                        continue
                    }
                    let decision = safetyGuard.validateDescendant(
                        at: childURL,
                        identity: identity,
                        safetyProfile: safetyProfile,
                        worktreeRoot: url
                    )
                    if let reason = decision.blockReason {
                        snapshotBuilder?.invalidate()
                        if protectedReason == nil {
                            protectedReason = "\(childURL.lastPathComponent)：\(reason)"
                        }
                        if !continueSizingWhenProtected { break }
                    }
                }

                if let descendantValidator, let reason = descendantValidator(childURL, identity) {
                    snapshotBuilder?.invalidate()
                    if protectedReason == nil {
                        protectedReason = reason
                    }
                    if !continueSizingWhenProtected { break }
                }

                let relativePath: String
                if snapshotBuilder != nil {
                    let name = childURL.lastPathComponent
                    relativePath = current.prefix.isEmpty ? name : "\(current.prefix)/\(name)"
                    snapshotBuilder?.recordDescendant(relativePath: relativePath, identity: identity)
                } else {
                    relativePath = ""
                }

                if identity.modifiedAt > latestModified {
                    latestModified = identity.modifiedAt
                }

                if childIsLink {
                    // 绝不跟随符号链接或 Windows 重解析点/目录联接深入子目录，按链接本身大小计入 1 项
                    totalBytes += max(0, identity.size)
                    totalFiles += 1
                    continue
                }

                if identity.kind == .regular {
                    let shouldCountBytes: Bool
                    if let linkCount = identity.linkCount, linkCount > 1,
                       (identity.fileID != 0 || identity.fileIDHigh != 0) {
                        let key = HardLinkKey(
                            volumeID: identity.volumeID,
                            fileID: identity.fileID,
                            fileIDHigh: identity.fileIDHigh
                        )
                        shouldCountBytes = seenHardLinks.insert(key).inserted
                    } else {
                        shouldCountBytes = true
                    }
                    if shouldCountBytes {
                        totalBytes += max(0, identity.size)
                    }
                    totalFiles += 1
                } else if childIsDir {
                    dirStack.append((childURL, relativePath))
                }
            }
        }

        let snapshot = (protectedReason == nil && !isCancelled())
            ? snapshotBuilder?.finishDirectory(at: url, platform: platform)
            : nil

        return PathInspectionResult(
            sizeBytes: totalBytes,
            fileCount: totalFiles,
            modifiedAt: latestModified,
            isDirectory: true,
            protectedDescendantReason: protectedReason,
            cleanupSnapshot: snapshot
        )
    }
}
