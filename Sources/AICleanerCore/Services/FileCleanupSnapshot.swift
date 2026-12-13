#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 通过 `PlatformAdapter` 捕获扫描条目及其目录后代的文件身份快照（绝不穿透符号链接或 Windows 重解析点）。
///
/// 采用顺序无关的 192 位结构指纹（`O(1)` 常量内存），可在单次遍历中精确捕获任意后代的新增、删除、重命名、
/// 类型变更、体积变化或纳秒级时间戳改动，避免在大目录（如含 `node_modules` 的 worktree）上分配巨量路径字典。
public struct FileCleanupSnapshot: Hashable, Sendable {
    struct Entry: Hashable, Sendable {
        struct Identity: Hashable, Sendable {
            let volumeID: UInt64
            let fileID: UInt64
            let fileIDHigh: UInt64
            /// 有 birthtime 时优先比对创建时间戳；Linux 等读不到 birthtime 的平台回退比对 ctime（ADR 0001 第 5.2 节）。
            let creationAnchor: FileTimestamp?
        }

        let identity: Identity
        let kind: FileKind
        let size: Int64
        let changed: FileTimestamp?
        let modified: FileTimestamp

        init?(from info: FileIdentity) {
            guard info.fileID != 0 || info.fileIDHigh != 0 else {
                return nil
            }
            let anchor = info.createdTimestamp ?? info.changedTimestamp
            self.identity = Identity(
                volumeID: info.volumeID,
                fileID: info.fileID,
                fileIDHigh: info.fileIDHigh,
                creationAnchor: anchor
            )
            self.kind = info.kind
            self.size = info.size
            self.changed = info.changedTimestamp
            self.modified = info.modifiedTimestamp
        }

        init?(at url: URL, platform: any PlatformAdapter) {
            guard let info = try? platform.identity(at: url) else {
                return nil
            }
            self.init(from: info)
        }

        var isDirectory: Bool { kind == .directory }
        var isRegularFile: Bool { kind == .regular }
    }

    private struct DescendantDigest: Hashable, Sendable {
        var count: Int = 0
        var sumA: UInt64 = 0
        var sumB: UInt64 = 0
        var xorC: UInt64 = 0

        mutating func mix(relativePath: String, entry: Entry) {
            var hA: UInt64 = 0xcbf29ce484222325
            var hB: UInt64 = 0x9e3779b97f4a7c15
            var hC: UInt64 = 0x517cc1b727220a95

            @inline(__always)
            func feed(_ value: UInt64) {
                hA = Self.splitMix64(hA ^ value)
                hB = Self.splitMix64((hB &+ value) &* 0xbf58476d1ce4e5b9)
                hC = Self.splitMix64((hC ^ (value &<< 13 | value &>> 51)) &+ 0x94d049bb133111eb)
            }

            // 按相对路径的精确 UTF-8 字节编码，捕获重命名、移动及大小写变化
            for byte in relativePath.utf8 {
                hA = (hA ^ UInt64(byte)) &* 0x100000001b3
                hB = (hB &+ UInt64(byte) &+ 1) &* 0x9e3779b185ebca87
                hC = ((hC &<< 5) &+ hC) ^ UInt64(byte)
            }
            feed(UInt64(relativePath.utf8.count))

            feed(entry.identity.volumeID)
            feed(entry.identity.fileID)
            feed(entry.identity.fileIDHigh)
            feedTimestamp(entry.identity.creationAnchor, feed: feed)
            feedKind(entry.kind, feed: feed)
            feed(UInt64(bitPattern: entry.size))
            feedTimestamp(entry.changed, feed: feed)
            feedTimestamp(entry.modified, feed: feed)

            count &+= 1
            sumA &+= hA
            sumB &+= hB
            xorC ^= hC
        }

        @inline(__always)
        private func feedTimestamp(_ ts: FileTimestamp?, feed: (UInt64) -> Void) {
            if let ts {
                feed(1)
                feed(UInt64(bitPattern: ts.seconds))
                feed(UInt64(bitPattern: Int64(ts.nanoseconds)))
            } else {
                feed(0)
            }
        }

        @inline(__always)
        private func feedKind(_ kind: FileKind, feed: (UInt64) -> Void) {
            switch kind {
            case .regular: feed(1)
            case .directory: feed(2)
            case .symlink: feed(3)
            case let .reparsePoint(tag):
                feed(4)
                feed(UInt64(tag))
            case .fifo: feed(5)
            case .socket: feed(6)
            case .device: feed(7)
            case .other: feed(8)
            }
        }

        @inline(__always)
        private static func splitMix64(_ x: UInt64) -> UInt64 {
            var z = x &+ 0x9e3779b97f4a7c15
            z = (z ^ (z &>> 30)) &* 0xbf58476d1ce4e5b9
            z = (z ^ (z &>> 27)) &* 0x94d049bb133111eb
            return z ^ (z &>> 31)
        }
    }

    /// 供 `DirectorySizer.inspect` 在单次目录遍历中同步构造快照，消除二次全树扫描。
    struct Builder {
        private let root: Entry
        private var latest: FileTimestamp?
        private var digest = DescendantDigest()
        private var failed = false

        init?(rootIdentity: FileIdentity) {
            guard let root = Entry(from: rootIdentity) else { return nil }
            self.root = root
            self.latest = root.isRegularFile ? root.modified : nil
        }

        mutating func invalidate() {
            failed = true
        }

        mutating func recordDescendant(relativePath: String, identity: FileIdentity) {
            guard !failed else { return }
            guard let entry = Entry(from: identity) else {
                failed = true
                return
            }
            if entry.isRegularFile {
                latest = max(latest ?? entry.modified, entry.modified)
            }
            digest.mix(relativePath: relativePath, entry: entry)
        }

        func finishNonDirectory() -> FileCleanupSnapshot? {
            guard !failed, !root.isDirectory else { return nil }
            return FileCleanupSnapshot(root: root, digest: digest, modifiedAt: latest?.date)
        }

        func finishDirectory(at rawURL: URL, platform: any PlatformAdapter) -> FileCleanupSnapshot? {
            guard !failed, root.isDirectory else { return nil }
            let url = SafetyGuard.normalizeTempPath(rawURL, platform: platform).standardizedFileURL
            guard Entry(at: url, platform: platform) == root else { return nil }
            return FileCleanupSnapshot(root: root, digest: digest, modifiedAt: latest?.date)
        }
    }

    private let root: Entry
    private let digest: DescendantDigest
    /// Directory-backed sessions use the latest modification time of their regular files.
    public let modifiedAt: Date?

    public static func capture(at url: URL, fileManager: FileManager = .default) -> Self? {
        capture(at: url, platform: HostPlatformAdapter.shared)
    }

    public static func capture(
        at rawURL: URL,
        platform: any PlatformAdapter,
        isCancelled: () -> Bool = { Task.isCancelled }
    ) -> Self? {
        let url = SafetyGuard.normalizeTempPath(rawURL, platform: platform).standardizedFileURL
        guard !isCancelled(), let root = Entry(at: url, platform: platform) else { return nil }
        var latest: FileTimestamp? = root.isRegularFile ? root.modified : nil
        var digest = DescendantDigest()

        if root.isDirectory {
            var stack: [(url: URL, prefix: String)] = [(url, "")]
            while let current = stack.popLast() {
                guard !isCancelled(),
                      let children = try? platform.contentsOfDirectory(at: current.url) else {
                    return nil
                }
                for child in children {
                    guard !isCancelled(),
                          let entry = Entry(at: child, platform: platform) else {
                        return nil
                    }
                    let name = child.lastPathComponent
                    let relativePath = current.prefix.isEmpty ? name : "\(current.prefix)/\(name)"
                    if entry.isRegularFile {
                        latest = max(latest ?? entry.modified, entry.modified)
                    }
                    digest.mix(relativePath: relativePath, entry: entry)
                    if entry.isDirectory {
                        stack.append((child, relativePath))
                    }
                }
            }
            guard Entry(at: url, platform: platform) == root else { return nil }
        }

        return Self(root: root, digest: digest, modifiedAt: latest?.date)
    }

    func changeReason(at url: URL, platform: any PlatformAdapter) -> String? {
        changeReasonDetail(at: url, platform: platform)?.reason
    }

    /// 仅复核条目根身份（卷 ID 与文件 ID 不变）：
    /// 供用户显式风险确认覆盖的活跃会话条目使用——活跃会话目录在扫描后内容持续变化属预期，
    /// 不应因内容变化阻断用户显式覆盖的清理；但根身份变化说明路径上已是另一个目录，仍须拦截。
    func rootIdentityChangeReason(
        at url: URL,
        platform: any PlatformAdapter
    ) -> (reason: String, localized: LocalizedMessage)? {
        let normalizedURL = SafetyGuard.normalizeTempPath(url, platform: platform).standardizedFileURL
        guard let currentRoot = Entry(at: normalizedURL, platform: platform) else {
            return (
                "无法重新验证条目的文件身份或修改时间，请重新扫描",
                LocalizedMessage(key: "core.cleanup.snapshotReverifyFailed")
            )
        }
        if currentRoot.identity != root.identity {
            return (
                "条目已被替换，请重新扫描",
                LocalizedMessage(key: "core.cleanup.itemReplaced")
            )
        }
        return nil
    }

    func changeReasonDetail(at url: URL, platform: any PlatformAdapter) -> (reason: String, localized: LocalizedMessage)? {
        guard let current = Self.capture(at: url, platform: platform) else {
            return (
                "无法重新验证条目的文件身份或修改时间，请重新扫描",
                LocalizedMessage(key: "core.cleanup.snapshotReverifyFailed")
            )
        }
        if current.root.identity != root.identity {
            return (
                "条目已被替换，请重新扫描",
                LocalizedMessage(key: "core.cleanup.itemReplaced")
            )
        }
        if current != self {
            return (
                "条目或其内容已更新，请重新扫描",
                LocalizedMessage(key: "core.cleanup.itemModified")
            )
        }
        return nil
    }
}
