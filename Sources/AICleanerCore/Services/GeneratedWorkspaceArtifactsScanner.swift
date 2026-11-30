#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

/// `.task_lock` 风格活跃锁的探测结果。
enum TaskLockProbeResult: Equatable {
    /// 锁被其他进程持有：任务仍在运行，必须整目录跳过。
    case heldByActiveProcess
    /// 未被持有（含锁文件不存在）：任务已结束。
    case free
    /// 平台不支持探测或无法打开锁文件：保守视为未知。
    case unsupported
}

/// `taskWorkspaces` 规则模式的通用执行器：代理平台生成的任务工作区产物清理。
///
/// 此类平台把每个任务的持久化工作区放在某个根目录下（如
/// `{home}/multica_workspaces_<server>/<工作区>-<哈希>/<任务段>/workdir`），任务结束后
/// 仓库检出里的构建产物动辄数 GB 且无人回收。哪些平台适用、如何识别任务与活跃状态，
/// 全部由规则数据声明（`rules/*.json` 的 `taskMetaFile`/`taskLockFile`/`artifactDirNames` 等字段），
/// 核心不针对任何具体客户端写死逻辑。
///
/// 设计边界：
/// - 任务目录整体不可认领——工作区内含 `.git`（软保护）与潜在凭据副本，
///   整目录回收会被 SafetyGuard 拦截；因此只认领「工具链自有、可再生成」的产物目录本身；
/// - 活跃任务保护：若规则声明了元数据标记文件，则必须能从中解析出完成时间才算已结束；
///   若声明了锁文件，则 flock 非阻塞独占探测，仍被持有即整目录跳过，探测不可用时保守跳过；
/// - 严格只读，绝不跟随符号链接/重解析点，产物目录一旦认领不再深入（避免重复认领）；
/// - `path` 支持**恰好一个**含 `*` 的路径段作为工作区根模式（如 `{home}/multica_workspaces_*`）。
struct GeneratedWorkspaceArtifactsScanner: Sendable {
    let rule: ScanRule
    let homeDirectory: URL
    let sizer: DirectorySizer
    let platform: any PlatformAdapter

    init(rule: ScanRule, homeDirectory: URL, sizer: DirectorySizer, platform: any PlatformAdapter = HostPlatformAdapter.shared) {
        self.rule = rule
        self.homeDirectory = homeDirectory
        self.sizer = sizer
        self.platform = platform
    }

    struct FinishedTask: Sendable {
        let taskURL: URL
        /// 搜索产物目录的根：规则声明的 `workdirName` 子目录（缺省为任务目录本身）。
        let searchRootURL: URL
        /// 展示上下文（如 `ai-cleaner · task-09d5897b8ac1`），仅用于条目说明文字。
        let contextLabel: String
    }

    // MARK: - 活跃锁探测

    /// 探测锁文件是否仍被运行中的进程持有（flock 独占、非阻塞）。
    static func probeTaskLock(at lockURL: URL) -> TaskLockProbeResult {
        #if canImport(Darwin) || canImport(Glibc)
        let path = lockURL.path
        guard !path.isEmpty else { return .unsupported }
        let fd = open(path, O_RDWR)
        guard fd >= 0 else {
            // 锁文件不存在则不可能有持锁者；其余打开失败（权限等）按未知处理。
            return errno == ENOENT ? .free : .unsupported
        }
        defer { close(fd) }
        if flock(fd, LOCK_EX | LOCK_NB) == 0 {
            flock(fd, LOCK_UN)
            return .free
        }
        return errno == EWOULDBLOCK || errno == EAGAIN ? .heldByActiveProcess : .unsupported
        #else
        return .unsupported
        #endif
    }

    // MARK: - 元数据解析

    /// 解析任务元数据 JSON 中 `key` 对应的 RFC3339 时间（兼容带/不带小数秒）。
    static func completedAt(
        ofMetaAt metaURL: URL,
        key: String,
        fileManager: FileManager
    ) -> Date? {
        guard let data = fileManager.contents(atPath: metaURL.path),
              let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let raw = object[key] as? String else { return nil }
        if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(raw) { return date }
        return try? Date.ISO8601FormatStyle().parse(raw)
    }

    /// 剥离目录名尾部追加的 `-[12 位十六进制]` 哈希：`ai-cleaner-e6d4d93c2628` → `ai-cleaner`。
    static func readableWorkspaceName(_ segment: String) -> String {
        if let hashRange = segment.range(of: #"-[0-9a-fA-F]{12}$"#, options: .regularExpression) {
            let base = String(segment[segment.startIndex..<hashRange.lowerBound])
            if !base.isEmpty { return base }
        }
        return segment
    }

    // MARK: - 工作区根模式

    /// 单段 `*` 通配匹配（模式必须来自规则数据；不含 `*` 时退化为精确比较）。
    static func wildcardMatch(_ value: String, pattern: String) -> Bool {
        guard pattern.contains("*") else { return value == pattern }
        let parts = pattern.split(separator: "*", omittingEmptySubsequences: false).map(String.init)
        var cursor = value.startIndex
        for (index, part) in parts.enumerated() {
            if index == 0 {
                guard value.hasPrefix(part) else { return false }
                cursor = value.index(cursor, offsetBy: part.count)
            } else if index == parts.count - 1 {
                guard value.hasSuffix(part) else { return false }
                guard part.count <= value.distance(from: cursor, to: value.endIndex) else { return false }
                cursor = value.endIndex
            } else {
                guard let range = value.range(of: part, range: cursor..<value.endIndex) else { return false }
                cursor = range.upperBound
            }
        }
        return true
    }

    /// 解析规则的 `path`：含一个 `*` 通配段时枚举父目录做匹配，否则原样返回。
    func workspaceRoots() -> [URL] {
        let root = rule.resolveURL(homeDirectory: homeDirectory)
        let parts = root.path.split(separator: "/").map(String.init)
        guard let wildcardIndex = parts.firstIndex(where: { $0.contains("*") }) else { return [root] }
        guard parts[(wildcardIndex + 1)...].allSatisfy({ !$0.contains("*") }) else { return [] }
        let parentPath = "/" + parts.prefix(wildcardIndex).joined(separator: "/")
        let children = (try? platform.contentsOfDirectory(at: URL(fileURLWithPath: parentPath))) ?? []
        return children.filter { Self.wildcardMatch($0.lastPathComponent, pattern: parts[wildcardIndex]) }
    }

    // MARK: - 任务目录识别

    /// 任务目录的三态判定。
    private enum TaskMarkerStatus {
        /// 任务标记齐备且已结束（活跃锁已释放）。
        case finished
        /// 是任务目录但仍在运行或状态未知：整目录保守跳过，也不再深入。
        case unfinished
        /// 不具备任务标记：视为容器层级（如「服务端/工作区」目录），继续向下发现任务。
        case notTask
    }

    /// 按规则数据判定目录的任务状态：声明了 `taskMetaFile` 时以元数据为任务标记、
    /// 锁文件只作活跃探测；仅声明 `taskLockFile` 时以锁文件存在为任务标记。
    private func taskMarkerStatus(of dir: URL, fileManager: FileManager) -> TaskMarkerStatus {
        if let metaFile = rule.taskMetaFile {
            let metaURL = dir.appendingPathComponent(metaFile)
            let key = rule.completedAtKey ?? "completed_at"
            if Self.completedAt(ofMetaAt: metaURL, key: key, fileManager: fileManager) == nil {
                // 无标记文件 → 普通容器目录继续下钻；有标记但解析失败 → 状态未知，保守跳过
                let hasMeta = ((try? platform.identity(at: metaURL))?.kind) == .regular
                return hasMeta ? .unfinished : .notTask
            }
        } else if let lockFile = rule.taskLockFile {
            // 无元数据声明的平台形态：以锁文件存在作为任务目录标记
            guard ((try? platform.identity(at: dir.appendingPathComponent(lockFile)))?.kind) == .regular else {
                return .notTask
            }
        } else {
            return .notTask
        }
        if let lockFile = rule.taskLockFile {
            guard Self.probeTaskLock(at: dir.appendingPathComponent(lockFile)) == .free else {
                return .unfinished
            }
        }
        return .finished
    }

    /// 在工作区根下**按标记发现**所有已结束的任务目录：不带任务标记的目录视为容器层级
    /// 继续下钻（兼容「服务端/工作区/任务」等任意层数，深度受 `maxSearchDepth` 约束），
    /// 活跃或未知状态的任务整目录跳过且不深入。
    func finishedTasks(fileManager: FileManager, isCancelled: @escaping @Sendable () -> Bool) -> [FinishedTask] {
        guard !rule.artifactDirNames.isEmpty else { return [] }
        var tasks: [FinishedTask] = []
        for root in workspaceRoots() {
            if isCancelled() { break }
            var stack: [(url: URL, depth: Int)] = [(root, 0)]
            while let current = stack.popLast() {
                if isCancelled() { break }
                guard current.depth < rule.maxSearchDepth,
                      let children = try? platform.contentsOfDirectory(at: current.url) else { continue }
                for candidate in children {
                    if isCancelled() { break }
                    guard let identity = try? platform.identity(at: candidate),
                          identity.kind == .directory, !identity.kind.isLinkOrReparsePoint else { continue }
                    switch taskMarkerStatus(of: candidate, fileManager: fileManager) {
                    case .unfinished:
                        continue
                    case .notTask:
                        stack.append((candidate, current.depth + 1))
                    case .finished:
                        let searchRoot: URL
                        if let workdirName = rule.workdirName {
                            let workdir = candidate.appendingPathComponent(workdirName, isDirectory: true)
                            guard ((try? platform.identity(at: workdir))?.kind) == .directory else { continue }
                            searchRoot = workdir
                        } else {
                            searchRoot = candidate
                        }
                        // 展示上下文取任务目录的父级（工作区）名，如 `ai-cleaner · task-09d5897b8ac1`
                        let workspaceSegment = candidate.deletingLastPathComponent().lastPathComponent
                        tasks.append(
                            FinishedTask(
                                taskURL: candidate,
                                searchRootURL: searchRoot,
                                contextLabel: "\(Self.readableWorkspaceName(workspaceSegment)) · \(candidate.lastPathComponent)"
                            )
                        )
                    }
                }
            }
        }
        return tasks
    }

    // MARK: - 产物目录认领

    /// 在任务目录限定深度内搜索可认领的产物目录；认领后不再深入，剪枝目录永不深入。
    func artifactDirectories(
        under searchRootURL: URL,
        isCancelled: @escaping @Sendable () -> Bool
    ) -> [URL] {
        let artifactNames = Set(rule.artifactDirNames.map { $0.lowercased() })
        let prunedNames = Set(rule.prunedDirNames.map { $0.lowercased() })
        var found: [URL] = []
        var stack: [(url: URL, depth: Int)] = [(searchRootURL, 0)]
        while let current = stack.popLast() {
            if isCancelled() { break }
            guard current.depth < rule.maxSearchDepth,
                  let children = try? platform.contentsOfDirectory(at: current.url) else { continue }
            for child in children {
                if isCancelled() { break }
                guard let identity = try? platform.identity(at: child),
                      identity.kind == .directory, !identity.kind.isLinkOrReparsePoint else { continue }
                let name = child.lastPathComponent.lowercased()
                if artifactNames.contains(name) {
                    found.append(child)
                    continue
                }
                if prunedNames.contains(name) { continue }
                stack.append((child, current.depth + 1))
            }
        }
        return found
    }

    /// 输出已结束任务的构建产物清理条目（已按用户排除规则过滤）。
    func scanItems(
        clientID: String,
        clientName: String,
        fileManager: FileManager = .default,
        excludedMatcher: ExcludedItemMatcher,
        isCancelled: @escaping @Sendable () -> Bool
    ) -> [CleanableItem] {
        var items: [CleanableItem] = []
        for task in finishedTasks(fileManager: fileManager, isCancelled: isCancelled) {
            if isCancelled() { break }
            for artifactURL in artifactDirectories(under: task.searchRootURL, isCancelled: isCancelled) {
                if isCancelled() { break }
                guard !excludedMatcher.isExcluded(artifactURL),
                      let inspection = sizer.inspect(
                        url: artifactURL,
                        safetyGuard: nil,
                        fileManager: fileManager,
                        isCancelled: isCancelled
                      ) else { continue }
                if isCancelled() { break }
                // 跳过空目录，避免界面噪音
                if inspection.fileCount == 0 && inspection.sizeBytes == 0 { continue }

                let searchRootPath = task.searchRootURL.path
                let relative = artifactURL.path.hasPrefix(searchRootPath + "/")
                    ? String(artifactURL.path.dropFirst(searchRootPath.count + 1))
                    : artifactURL.lastPathComponent
                items.append(
                    CleanableItem(
                        clientID: clientID,
                        clientName: clientName,
                        ruleID: rule.id,
                        displayName: relative,
                        fileName: artifactURL.lastPathComponent,
                        url: artifactURL,
                        category: rule.category,
                        recommendation: rule.recommendation,
                        safetyNote: "\(task.contextLabel)：\(rule.explanation)",
                        sizeBytes: inspection.sizeBytes,
                        fileCount: inspection.fileCount,
                        modifiedAt: inspection.modifiedAt,
                        isDirectory: true,
                        isCustom: false
                    )
                )
            }
        }
        return items
    }
}
