import AICleanerCore
import CPlatformSupport
import Dispatch
#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif
#if os(Windows)
import CRT
#elseif canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#elseif canImport(Musl)
import Musl
#endif

/// Optional E2E / test sandbox wrapper activated strictly when `AI_CLEANER_HOME` is set.
/// Delegates all filesystem inspection, locking, disk capacity, and native recycle operations
/// to `HostPlatformAdapter.shared` while confining home / app-data / temp roots to the sandbox.
private struct SandboxOverridePlatformAdapter: PlatformAdapter {
    private let base: HostPlatformAdapter
    let homeDirectory: URL
    private let userDataDir: URL
    private let userTmpDir: URL
    private let sharedTmpDir: URL?

    init(homeDirectory: URL, sharedTempDirectory: URL? = nil, base: HostPlatformAdapter = .shared) {
        self.base = base
        self.homeDirectory = homeDirectory.standardizedFileURL
        self.userDataDir = self.homeDirectory.appendingPathComponent(".aicleaner-data", isDirectory: true)
        self.userTmpDir = self.homeDirectory.appendingPathComponent(".aicleaner-tmp", isDirectory: true)
        self.sharedTmpDir = sharedTempDirectory?.standardizedFileURL
    }

    var platform: PlatformKind { base.platform }
    var currentPrincipal: Principal { base.currentPrincipal }
    var selfIdentifiers: [String] { base.selfIdentifiers }
    var pathsAreCaseInsensitive: Bool { base.pathsAreCaseInsensitive }
    var protectedUserDirectories: [URL] { [] }
    var currentExecutableURL: URL? { base.currentExecutableURL }
    var startupVolumeURL: URL { base.startupVolumeURL }

    func resolve(_ placeholder: PathPlaceholder) -> URL? {
        switch (platform, placeholder) {
        case (_, .home): return homeDirectory
        case (_, .tmp): return userTmpDir
        case (.macos, .appSupport): return homeDirectory.appendingPathComponent("Library/Application Support", isDirectory: true)
        case (.macos, .caches): return homeDirectory.appendingPathComponent("Library/Caches", isDirectory: true)
        case (.macos, .logs): return homeDirectory.appendingPathComponent("Library/Logs", isDirectory: true)
        case (.macos, .applications): return homeDirectory.appendingPathComponent("SystemApplications", isDirectory: true)
        case (.windows, .appData): return homeDirectory.appendingPathComponent("AppData/Roaming", isDirectory: true)
        case (.windows, .localAppData): return homeDirectory.appendingPathComponent("AppData/Local", isDirectory: true)
        case (.linux, .xdgConfig): return homeDirectory.appendingPathComponent(".config", isDirectory: true)
        case (.linux, .xdgCache): return homeDirectory.appendingPathComponent(".cache", isDirectory: true)
        case (.linux, .xdgData): return homeDirectory.appendingPathComponent(".local/share", isDirectory: true)
        default: return nil
        }
    }

    func userDataDirectory() -> URL { userDataDir }

    func temporaryRoots() -> TemporaryRoots {
        TemporaryRoots(shared: sharedTmpDir, user: userTmpDir)
    }

    func identity(at url: URL) throws -> FileIdentity { try base.identity(at: url) }
    func diskCapacity(for url: URL) -> DiskCapacity? { base.diskCapacity(for: url) }
    func contentsOfDirectory(at url: URL) throws -> [URL] { try base.contentsOfDirectory(at: url) }
    func environmentVariable(_ name: String) -> String? { base.environmentVariable(name) }
    func hasActiveFileLock(at url: URL) -> Bool { base.hasActiveFileLock(at: url) }
    func resolveSymlinks(at url: URL) -> URL { base.resolveSymlinks(at: url) }
    func readLink(at url: URL) -> String? { base.readLink(at: url) }
    func volumeIsCaseSensitive(at url: URL) -> Bool { base.volumeIsCaseSensitive(at: url) }

    func moveToTrash(_ url: URL) throws -> TrashOutcome {
        try base.moveToTrash(url)
    }
}

/// Build-time handlers receive the JSON-RPC parameters object and active platform.
/// Validate each method's fields and keep handlers short so the request loop stays responsive.
public typealias SidecarExtensionHandler = @Sendable ([String: RPCValue], any PlatformAdapter) throws -> RPCValue

private final class SafeStdoutWriter: @unchecked Sendable {
    private let lock = CoreLock(initialState: ())
    private let encoder = JSONEncoder()

    func write(_ message: RPCValue) {
        lock.withLock { _ in
            guard var data = try? encoder.encode(message) else { return }
            data.append(0x0a)
            data.withUnsafeBytes { raw in
                guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
                _ = aicl_write_stdout(base, raw.count)
            }
        }
    }
}

public enum SidecarRuntime {
    static func writeDiagnostic(_ message: String) {
        let bytes = Array("\(message)\n".utf8)
        bytes.withUnsafeBufferPointer { buf in
            guard let base = buf.baseAddress else { return }
            _ = aicl_write_stderr(base, buf.count)
        }
    }

    /// Runs the standard sidecar with optional, explicitly registered `pro.*` methods.
    public static func run(extensionMethods: [String: SidecarExtensionHandler] = [:]) async {
        let platform: any PlatformAdapter
        if let rawHome = HostPlatformAdapter.shared.environmentVariable("AI_CLEANER_HOME")?.trimmedWhitespaceAndNewlines(),
           !rawHome.isEmpty {
            let homeURL = URL(fileURLWithPath: rawHome, isDirectory: true).standardizedFileURL
            let sharedTmp = HostPlatformAdapter.shared.environmentVariable("AI_CLEANER_SYSTEM_TMP")?
                .trimmedWhitespaceAndNewlines()
            let sharedTmpURL = (sharedTmp?.isEmpty == false)
                ? URL(fileURLWithPath: sharedTmp!, isDirectory: true).standardizedFileURL
                : nil
            platform = SandboxOverridePlatformAdapter(homeDirectory: homeURL, sharedTempDirectory: sharedTmpURL)
        } else {
            platform = HostPlatformAdapter.shared
        }

        let lock: DataDirectoryLock
        do {
            lock = try DataDirectoryLock(directory: platform.userDataDirectory())
        } catch {
            writeDiagnostic("aicleaner-core: failed to acquire core.lock: \(error)")
            exit(1)
        }
        let stdoutWriter = SafeStdoutWriter()
        let server = SidecarServer(platform: platform, extensionMethods: extensionMethods) { message in
            stdoutWriter.write(message)
        }
        let maxConcurrentRequests = 16
        let input = AsyncStream<String>.makeStream(bufferingPolicy: .bufferingOldest(maxConcurrentRequests))
        let inFlightSlots = DispatchSemaphore(value: maxConcurrentRequests)
        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine() {
                inFlightSlots.wait()
                if case .terminated = input.continuation.yield(line) {
                    inFlightSlots.signal()
                    break
                }
            }
            input.continuation.finish()
        }
        let timeout = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                if await server.isIdle() {
                    input.continuation.finish()
                    break
                }
            }
        }
        var shutdownRequested = false
        for await line in input.stream {
            let keepRunning = await server.dispatch(line) {
                inFlightSlots.signal()
            }
            if !keepRunning {
                shutdownRequested = true
                input.continuation.finish()
                break
            }
        }
        if !shutdownRequested {
            await server.waitForInFlightTasks()
        }
        timeout.cancel()
        await server.stop()
        withExtendedLifetime(lock) {
            // A host may leave stdin open after shutdown or while idle. The reader can
            // still be blocked in readLine; bypass stdio finalization after writing the reply.
            _exit(0)
        }
    }
}
