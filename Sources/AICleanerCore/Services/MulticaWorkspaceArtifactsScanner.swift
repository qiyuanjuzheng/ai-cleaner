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

/// `.task_lock` 独占锁探测结果。
enum TaskLockProbeResult: Equatable {
    /// 锁被其他进程持有：任务仍在运行，必须整目录跳过。
    case heldByActiveProcess
    /// 未被持有（含锁文件不存在）：任务已结束。
    case free
    /// 平台不支持探测或无法打开锁文件：保守视为未知。
    case unsupported
}

/// Multica 任务工作区的构建产物扫描器。
///
/// Multica 桌面端把每个任务的持久化工作区放在
/// `{home}/multica_workspaces_<server>/<工作区>-<哈希>/<任务段>/`，其中 `workdir/` 内是仓库检出，
/// 构建产物（Cargo `target`、SwiftPM `.build`、`node_modules` 等）动辄数 GB，且任务结束后台daemon 不会回收。
///
/// 设计边界：
/// - 任务目录整体不可认领——内含 `.git`（软保护）与 `codex-home/` 凭据副本，
///   整目录回收会被 SafetyGuard 拦截；因此只认领「工具链自有、可再生成」的产物目录本身；
/// - 只认领**已结束**的任务：`.gc_meta.json` 存在且含可解析的 `completed_at`，
///   且 `.task_lock` 未被任何进程持有（flock 独占探测；探测不可用时保守跳过）；
/// - 严格只读，绝不跟随符号链接/重解析点，产物目录一旦认领不再深入（避免重复认领）。
struct MulticaWorkspaceArtifactsScanner: Sendable {
    /// 对应内置规则里 Multica 客户端 profile 的 id（rules/macos.json）。
    static let multicaProfileID = "multica"
    static let ruleID = "multica-task-artifacts"

    /// 认领的产物目录名：包管理器/工具链生成、删除后可自动重建；
    /// 刻意排除 `build`/`dist` 等可能存放手写产物的通用目录名。
    static let artifactDirectoryNames: Set<String> = [
        "node_modules", "target", ".build", "DerivedData", ".gradle", ".next", ".turbo", "Pods",
    ]
    /// 搜索产物时绝不深入的目录名（版本控制内部状态等）。
    static let prunedDirectoryNames: Set<String> = [".git"]
    /// `workdir/` 下搜索产物的最大深度（monorepo 嵌套足够，防止全树深扫）。
    static let maxSearchDepth = 6

    let homeDirectory: URL
    let sizer: DirectorySizer
    let platform: any PlatformAdapter

    init(homeDirectory: URL, sizer: DirectorySizer = DirectorySizer(), platform: any PlatformAdapter = HostPlatformAdapter.shared) {
        self.homeDirectory = homeDirectory
        self.sizer = sizer
        self.platform = platform
    }

    struct FinishedTask: Sendable {
        let taskURL: URL
        /// `workdir/` 子目录（不存在时为 nil，此时无可认领产物）。
        let workdirURL: URL?
        let workspaceLabel: String
        let taskSegment: String
    }

    /// 探测 `.task_lock` 是否仍被运行中的进程持有（flock 独占、非阻塞）。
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

    /// 解析 `.gc_meta.json` 的 `completed_at`（RFC3339，兼容带/不带小数秒）。
    static func completedAt(ofGcMetaAt metaURL: URL, fileManager: FileManager) -> Date? {
        guard let data = fileManager.contents(atPath: metaURL.path),
              let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let raw = object["completed_at"] as? String else { return nil }
        if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(raw) { return date }
        return try? Date.ISO8601FormatStyle().parse(raw)
    }

    /// 剥离工作区目录名尾部追加的 `-[12 位十六进制]` 哈希：`ai-cleaner-e6d4d93c2628` → `ai-cleaner`。
    static func readableWorkspaceName(_ segment: String) -> String {
        if let hashRange = segment.range(of: #"-[0-9a-fA-F]{12}$"#, options: .regularExpression) {
            let base = String(segment[segment.startIndex..<hashRange.lowerBound])
            if !base.isEmpty { return base }
        }
        return segment
    }

    /// 枚举本机所有已结束的 Multica 任务目录。
    func finishedTasks(fileManager: FileManager, isCancelled: @escaping @Sendable () -> Bool) -> [FinishedTask] {
        let roots = ((try? platform.contentsOfDirectory(at: homeDirectory)) ?? [])
            .filter { $0.lastPathComponent.hasPrefix("multica_workspaces_") }

        var tasks: [FinishedTask] = []
        for root in roots {
            if isCancelled() { break }
            let workspaceDirs = (try? platform.contentsOfDirectory(at: root)) ?? []
            for workspace in workspaceDirs {
                if isCancelled() { break }
                let taskDirs = (try? platform.contentsOfDirectory(at: workspace)) ?? []
                for task in taskDirs {
                    if isCancelled() { break }
                    guard let taskIdentity = try? platform.identity(at: task),
                          taskIdentity.kind == .directory else { continue }
                    let metaURL = task.appendingPathComponent(".gc_meta.json")
                    guard Self.completedAt(ofGcMetaAt: metaURL, fileManager: fileManager) != nil else { continue }
                    let lockProbe = Self.probeTaskLock(at: task.appendingPathComponent(".task_lock"))
                    guard lockProbe == .free else { continue }
                    let workdir = task.appendingPathComponent("workdir", isDirectory: true)
                    let workdirExists = ((try? platform.identity(at: workdir))?.kind) == .directory
                    tasks.append(
                        FinishedTask(
                            taskURL: task,
                            workdirURL: workdirExists ? workdir : nil,
                            workspaceLabel: Self.readableWorkspaceName(workspace.lastPathComponent),
                            taskSegment: task.lastPathComponent
                        )
                    )
                }
            }
        }
        return tasks
    }

    /// 在 `workdir` 限定深度内搜索可认领的产物目录；认领后不再深入，`.git` 永不深入。
    func artifactDirectories(
        under workdirURL: URL,
        isCancelled: @escaping @Sendable () -> Bool
    ) -> [URL] {
        var found: [URL] = []
        var stack: [(url: URL, depth: Int)] = [(workdirURL, 0)]
        while let current = stack.popLast() {
            if isCancelled() { break }
            guard current.depth < Self.maxSearchDepth,
                  let children = try? platform.contentsOfDirectory(at: current.url) else { continue }
            for child in children {
                if isCancelled() { break }
                guard let identity = try? platform.identity(at: child),
                      identity.kind == .directory, !identity.kind.isLinkOrReparsePoint else { continue }
                let name = child.lastPathComponent
                if Self.artifactDirectoryNames.contains(name) {
                    found.append(child)
                    continue
                }
                if Self.prunedDirectoryNames.contains(name) { continue }
                stack.append((child, current.depth + 1))
            }
        }
        return found
    }

    /// 输出已结束任务的构建产物清理条目（已按用户排除规则过滤）。
    func scanItems(
        fileManager: FileManager = .default,
        excludedMatcher: ExcludedItemMatcher,
        isCancelled: @escaping @Sendable () -> Bool
    ) -> [CleanableItem] {
        var items: [CleanableItem] = []
        for task in finishedTasks(fileManager: fileManager, isCancelled: isCancelled) {
            if isCancelled() { break }
            guard let workdirURL = task.workdirURL else { continue }
            for artifactURL in artifactDirectories(under: workdirURL, isCancelled: isCancelled) {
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

                let relative = artifactURL.path
                    .hasPrefix(workdirURL.path + "/")
                    ? String(artifactURL.path.dropFirst(workdirURL.path.count + 1))
                    : artifactURL.lastPathComponent
                items.append(
                    CleanableItem(
                        clientID: Self.multicaProfileID,
                        clientName: "Multica",
                        ruleID: Self.ruleID,
                        displayName: relative,
                        fileName: artifactURL.lastPathComponent,
                        url: artifactURL,
                        category: .cache,
                        recommendation: .reviewSuggested,
                        safetyNote: "Multica 已结束任务（\(task.workspaceLabel) · \(task.taskSegment)）工作区内的构建产物，删除后可由包管理器/编译工具重新生成；移入废纸篑可恢复，首次重建或重装依赖耗时较长。",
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
