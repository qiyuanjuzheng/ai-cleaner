import Foundation
import XCTest
@testable import AICleanerCore
#if os(Windows)
import CPlatformSupport
#endif

/// 测试专用隔离沙箱：在系统临时目录下构造独立假 Home 目录，严禁触碰宿主机真实用户目录。
final class TestSandbox {
    let rootURL: URL
    let homeURL: URL
    private let fileManager = FileManager.default

    init(prefix: String = "AICleanerCoreTests") throws {
        let base = fileManager.temporaryDirectory
        let unique = base.appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
        let home = unique.appendingPathComponent("FakeHome", isDirectory: true)
        try fileManager.createDirectory(at: home, withIntermediateDirectories: true)
        self.rootURL = unique.standardizedFileURL
        self.homeURL = home.standardizedFileURL
    }

    func cleanup() {
        try? fileManager.removeItem(at: rootURL)
    }

    @discardableResult
    func createDirectory(relativeToHome relativePath: String) throws -> URL {
        let dirURL = homeURL.appendingPathComponent(relativePath, isDirectory: true)
        try fileManager.createDirectory(at: dirURL, withIntermediateDirectories: true)
        return dirURL.standardizedFileURL
    }

    @discardableResult
    func createFile(
        relativeToHome relativePath: String,
        byteCount: Int,
        modifiedAt: Date? = nil
    ) throws -> URL {
        let fileURL = homeURL.appendingPathComponent(relativePath)
        try fileManager.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = Data(repeating: 0x41, count: max(0, byteCount))
        try data.write(to: fileURL)
        if let modifiedAt {
            try fileManager.setAttributes([.modificationDate: modifiedAt], ofItemAtPath: fileURL.path)
        }
        return fileURL.standardizedFileURL
    }

    /// 创建指向 `target` 的硬链接。Windows 上 `FileManager.linkItem` 实际创建的是符号链接而非硬链接，
    /// 因此必须直接调用 Win32 `CreateHardLinkW` 才能得到真实的 `NumberOfLinks > 1`。
    @discardableResult
    func createHardLink(at linkURL: URL, to target: URL) throws -> URL {
        let linkPath = PlatformPath.fileSystemPath(for: linkURL)
        let targetPath = PlatformPath.fileSystemPath(for: target)
        try fileManager.createDirectory(at: linkURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        #if os(Windows)
        XCTAssertTrue(aicl_windows_create_hard_link(linkPath, targetPath), "CreateHardLinkW failed for \(linkPath)")
        #else
        try fileManager.linkItem(atPath: targetPath, toPath: linkPath)
        #endif
        return linkURL.standardizedFileURL
    }

    @discardableResult
    func createSymlink(
        relativeToHome relativePath: String,
        destination: URL
    ) throws -> URL {
        let linkURL = homeURL.appendingPathComponent(relativePath)
        try fileManager.createDirectory(at: linkURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fileManager.createSymbolicLink(at: linkURL, withDestinationURL: destination)
        return linkURL.standardizedFileURL
    }
}
