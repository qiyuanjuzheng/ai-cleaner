#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif
import AICleanerCore

/// Multica 内置 client 模块的活跃会话判定（client 专属层，实现核心 `SessionActivityGuard` 契约）：
///
/// 携带 Multica 专属判定细节，核心通用代码不含以下任何知识：
/// 1. **标记文件（身份）**：目录含 `.task_lock` 或 `.managed_env.json` → 视为受保护的会话目录；
/// 2. **登记表反查（活跃性）**：以 `~/.multica_workspaces*/.task_roots/<hash>/root.json` 注册表
///    交叉验证目录归属任务——登记表中仍登记为任务目录且未带完成标记（`.gc_meta.json`）时，
///    守护进程仍持有该任务，判定为活跃；
/// 3. **活跃窗口（活跃性）**：目录最近修改时间在 N 小时内（默认 24 小时，可配置）视为活跃，
///    覆盖注册表可能滞后（守护进程尚未登记/已注销）的场景。
///
/// 判定为活跃的目录默认排除出清理项并置灰展示；用户显式风险确认后仍可纳入清理，
/// 本模块只有判定权，没有对用户最终决定权的否决权。
public struct MulticaSessionActivityGuard: SessionActivityGuard {
    /// 判定「受保护会话目录」身份的标记文件名（Multica 任务沙箱的专属标志）
    public let managedMarkerNames: Set<String>
    /// 活跃窗口小时数（默认 24，可配置）
    public let activeWindowHours: Int
    /// 登记表判定「任务已完成」的完成标记文件名；存在时登记表反查信号不再判活
    public let registryCompletionMarkerName: String
    /// 登记表快照缓存有效期（秒）：登记表随守护进程活动持续更新，过期后重建快照
    public let registryCacheTTLSeconds: Double

    private let platform: any PlatformAdapter
    private let homeDirectory: URL
    private let workspaceRootPrefix: String
    private let registryDirectoryName = ".task_roots"
    private let registryEntryFileName = "root.json"
    private let markerRecencyDetector: MarkerRecencyActivityDetector
    private let registryCache = CoreLock<(builtAt: Date, paths: Set<String>)?>(initialState: nil)

    /// 登记表条目最小结构：只需相对路径即可反查任务目录位置
    private struct RegistryEntry: Codable {
        let relativePath: String

        init(relativePath: String) {
            self.relativePath = relativePath
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            self.relativePath = try container.decode(String.self, forKey: .relativePath)
        }

        enum CodingKeys: String, CodingKey {
            case relativePath = "relative_path"
        }
    }

    public init(
        platform: any PlatformAdapter,
        homeDirectory: URL? = nil,
        managedMarkerNames: Set<String> = [".task_lock", ".managed_env.json"],
        activeWindowHours: Int = 24,
        registryCompletionMarkerName: String = ".gc_meta.json",
        registryCacheTTLSeconds: Double = 5
    ) {
        self.platform = platform
        self.homeDirectory = (homeDirectory ?? platform.homeDirectory).standardizedFileURL
        self.managedMarkerNames = managedMarkerNames
        self.activeWindowHours = max(0, activeWindowHours)
        self.registryCompletionMarkerName = registryCompletionMarkerName
        self.registryCacheTTLSeconds = max(0, registryCacheTTLSeconds)
        self.workspaceRootPrefix = "multica_workspaces"
        self.markerRecencyDetector = MarkerRecencyActivityDetector(
            platform: platform,
            managedMarkerNames: managedMarkerNames,
            activeWindowHours: activeWindowHours
        )
    }

    public func evaluateActivity(
        of sessionDirectory: URL,
        modifiedAt: Date?,
        referenceNow: Date
    ) -> SessionActivityVerdict {
        // 身份判定：非受管会话目录不属于本守卫的管辖范围
        guard isManagedSessionDirectory(at: sessionDirectory) else { return .inactive }

        var reasons: [SessionActivityReason] = []
        // 信号一：目录最近修改时间落在活跃窗口内
        let recencyVerdict = markerRecencyDetector.evaluateActivity(
            of: sessionDirectory,
            modifiedAt: modifiedAt,
            referenceNow: referenceNow
        )
        reasons.append(contentsOf: recencyVerdict.reasons)

        // 信号二：守护进程登记表仍登记为进行中任务（未带完成标记）
        if let registryReason = registryActiveReason(for: sessionDirectory) {
            reasons.append(registryReason)
        }

        return SessionActivityVerdict(reasons: reasons)
    }

    // MARK: - Identity

    private func isManagedSessionDirectory(at directoryURL: URL) -> Bool {
        for marker in managedMarkerNames.sorted() {
            let markerURL = directoryURL.appendingPathComponent(marker)
            guard let identity = try? platform.identity(at: markerURL) else { continue }
            // 只认常规文件或目录本体，绝不穿透符号链接/重解析点
            if identity.kind == .regular || identity.kind == .directory {
                return true
            }
        }
        return false
    }

    // MARK: - Registry Lookup

    private func registryActiveReason(for sessionDirectory: URL) -> SessionActivityReason? {
        let registeredPaths = loadRegisteredTaskDirectoryPaths()
        guard registeredPaths.contains(Self.normalizedPath(sessionDirectory, caseInsensitive: platform.pathsAreCaseInsensitive))
        else { return nil }

        // 已带完成标记的历史任务目录：登记表条目只是注销滞后的残留，不再判活
        let completionMarkerURL = sessionDirectory.appendingPathComponent(registryCompletionMarkerName)
        if (try? platform.identity(at: completionMarkerURL)) != nil {
            return nil
        }

        return SessionActivityReason(
            key: SessionActivityReasonKey.ownershipRegistryActive,
            detail: PlatformPath.normalize(sessionDirectory),
            message: LocalizedMessage(key: "core.sessionGuard.ownershipRegistryActive")
        )
    }

    /// 加载登记表中仍登记的任务目录路径集合（带 TTL 缓存，避免每个候选目录重复枚举登记表）
    private func loadRegisteredTaskDirectoryPaths() -> Set<String> {
        let now = Date()
        if let cached = registryCache.withLock({ $0 }),
           now.timeIntervalSince(cached.builtAt) < registryCacheTTLSeconds {
            return cached.paths
        }

        let caseInsensitive = platform.pathsAreCaseInsensitive
        var paths: Set<String> = []
        let homeChildren = (try? platform.contentsOfDirectory(at: homeDirectory)) ?? []
        for childURL in homeChildren where childURL.lastPathComponent.hasPrefix(workspaceRootPrefix) {
            let registryRoot = childURL.appendingPathComponent(registryDirectoryName, isDirectory: true)
            guard (try? platform.identity(at: registryRoot))?.kind == .directory,
                  let entries = try? platform.contentsOfDirectory(at: registryRoot) else {
                continue
            }
            let workspaceRoot = childURL.standardizedFileURL
            for entryURL in entries {
                let entryFileURL = entryURL.appendingPathComponent(registryEntryFileName)
                guard let data = try? Data(contentsOf: entryFileURL),
                      let entry = try? JSONDecoder().decode(RegistryEntry.self, from: data) else {
                    continue
                }
                let taskDirectoryURL = workspaceRoot.appendingPathComponent(entry.relativePath)
                paths.insert(Self.normalizedPath(taskDirectoryURL, caseInsensitive: caseInsensitive))
            }
        }

        registryCache.withLock { $0 = (builtAt: now, paths: paths) }
        return paths
    }

    private static func normalizedPath(_ url: URL, caseInsensitive: Bool) -> String {
        let normalized = PlatformPath.normalize(url.standardizedFileURL)
        return caseInsensitive ? normalized.lowercased() : normalized
    }
}

/// 内置 client 模块的活跃会话守卫注册表（组合根装配用）：
/// 每个 client ID 只映射到归属 client 模块提供的守卫实现；核心通用层不感知任何 client 专属判定。
public enum BuiltInClientSessionGuards {
    /// 当前内置 client 模块提供的全部活跃会话守卫
    public static func defaultGuards(
        platform: any PlatformAdapter,
        homeDirectory: URL? = nil
    ) -> [String: any SessionActivityGuard] {
        [
            "multica": MulticaSessionActivityGuard(platform: platform, homeDirectory: homeDirectory)
        ]
    }
}
