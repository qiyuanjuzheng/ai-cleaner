import Foundation
import XCTest
@testable import AICleanerCore

final class ClientPackStoreTests: XCTestCase {
    // MARK: - CoreSHA256

    func testCoreSHA256MatchesNISTVectors() {
        XCTAssertEqual(
            CoreSHA256.hexDigest(of: Data()),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        )
        XCTAssertEqual(
            CoreSHA256.hexDigest(of: Data("abc".utf8)),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        )
        // 56-byte NIST vector (padding spills into a second 64-byte block)
        XCTAssertEqual(
            CoreSHA256.hexDigest(of: Data("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq".utf8)),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        )
        // 112-byte multi-block NIST vector (> 64 bytes)
        XCTAssertEqual(
            CoreSHA256.hexDigest(
                of: Data("abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu".utf8)
            ),
            "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1"
        )
        // 64-byte exact block boundary ("a" * 64)
        XCTAssertEqual(
            CoreSHA256.hexDigest(of: Data(repeating: UInt8(ascii: "a"), count: 64)),
            "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb"
        )
        // Non-zero startIndex Data slice
        let sliced: Data = Data("xxabc".utf8).dropFirst(2)
        XCTAssertEqual(sliced.startIndex, 2)
        XCTAssertEqual(
            CoreSHA256.hexDigest(of: sliced),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        )
    }

    // MARK: - ClientPackValidation

    func testClientPackValidationPluginIDs() {
        // Valid IDs
        XCTAssertTrue(ClientPackValidation.isValidPluginID("ab"))
        XCTAssertTrue(ClientPackValidation.isValidPluginID("0-"))
        XCTAssertTrue(ClientPackValidation.isValidPluginID("my-ai-client"))
        XCTAssertTrue(ClientPackValidation.isValidPluginID("client01"))
        XCTAssertTrue(ClientPackValidation.isValidPluginID("a" + String(repeating: "b", count: 38))) // 39 chars

        // Invalid length / characters / traversal
        XCTAssertFalse(ClientPackValidation.isValidPluginID(""))
        XCTAssertFalse(ClientPackValidation.isValidPluginID("a")) // too short (1 char)
        XCTAssertFalse(ClientPackValidation.isValidPluginID("a" + String(repeating: "b", count: 39))) // too long (40 chars)
        XCTAssertFalse(ClientPackValidation.isValidPluginID("-abc")) // leading hyphen
        XCTAssertFalse(ClientPackValidation.isValidPluginID("MyClient")) // uppercase
        XCTAssertFalse(ClientPackValidation.isValidPluginID("my_client")) // underscore
        XCTAssertFalse(ClientPackValidation.isValidPluginID("my.client")) // dot
        XCTAssertFalse(ClientPackValidation.isValidPluginID("../evil")) // traversal
        XCTAssertFalse(ClientPackValidation.isValidPluginID("dir/name")) // slash
        XCTAssertFalse(ClientPackValidation.isValidPluginID("客户端")) // non-ASCII

        // Windows reserved device names
        for reserved in [
            "con", "prn", "aux", "nul",
            "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
            "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9"
        ] {
            XCTAssertFalse(ClientPackValidation.isValidPluginID(reserved), "Expected reserved name '\(reserved)' to be rejected")
        }
    }

    func testClientPackValidationPNGMagic() {
        let validHeader = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        XCTAssertTrue(ClientPackValidation.isValidPNG(validHeader))
        XCTAssertTrue(ClientPackValidation.isValidPNG(validHeader + Data([0x00, 0x01, 0x02])))

        XCTAssertFalse(ClientPackValidation.isValidPNG(Data()))
        XCTAssertFalse(ClientPackValidation.isValidPNG(Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A]))) // 7 bytes
        XCTAssertFalse(ClientPackValidation.isValidPNG(Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46]))) // JPEG
        XCTAssertFalse(ClientPackValidation.isValidPNG(Data("<svg></svg>".utf8)))
    }

    func testClientPackValidationHexColor() {
        XCTAssertTrue(ClientPackValidation.isValidHexColor("#000000"))
        XCTAssertTrue(ClientPackValidation.isValidHexColor("#ffffff"))
        XCTAssertTrue(ClientPackValidation.isValidHexColor("#5B6CFF"))
        XCTAssertTrue(ClientPackValidation.isValidHexColor("#12aB34"))

        XCTAssertFalse(ClientPackValidation.isValidHexColor(""))
        XCTAssertFalse(ClientPackValidation.isValidHexColor("5B6CFF"))
        XCTAssertFalse(ClientPackValidation.isValidHexColor("#FFF"))
        XCTAssertFalse(ClientPackValidation.isValidHexColor("#12345"))
        XCTAssertFalse(ClientPackValidation.isValidHexColor("#1234567"))
        XCTAssertFalse(ClientPackValidation.isValidHexColor("#12345678"))
        XCTAssertFalse(ClientPackValidation.isValidHexColor("#12345G"))
        XCTAssertFalse(ClientPackValidation.isValidHexColor("rgb(0,0,0)"))
    }

    func testClientPackValidationConstants() {
        XCTAssertEqual(
            ClientPackValidation.allowedRelativePaths,
            ["manifest.json", "logo.png", "logo-light.png", "logo-dark.png", "i18n/en.json", "i18n/zh-CN.json", "i18n/ja.json"]
        )
        XCTAssertEqual(ClientPackValidation.maxManifestBytes, 256 * 1024)
        XCTAssertEqual(ClientPackValidation.maxAssetBytes, 128 * 1024)
    }

    // MARK: - ClientPackModels & ClientPackStore

    func testDefaultPluginsRootUsesPlatformUserDataDirectory() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }
        let userData = sandbox.homeURL.appendingPathComponent("AppData", isDirectory: true)
        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            homeDirectory: sandbox.homeURL,
            userDataDirectory: userData
        )
        let store = ClientPackStore(platform: platform)
        XCTAssertEqual(store.pluginsRoot, userData.appendingPathComponent("plugins", isDirectory: true).standardizedFileURL)
        XCTAssertEqual(store.installedRoot, store.pluginsRoot.appendingPathComponent("installed", isDirectory: true))
        XCTAssertEqual(store.stateFileURL, store.pluginsRoot.appendingPathComponent("plugins-state.json"))
    }

    func testLoadStateDefaultsToEmptyWhenMissingOrCorrupt() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }
        let pluginsRoot = sandbox.homeURL.appendingPathComponent("plugins", isDirectory: true)
        let platform = SandboxPlatformAdapter(wrapping: HostPlatformAdapter.shared, homeDirectory: sandbox.homeURL)
        let store = ClientPackStore(platform: platform, pluginsRoot: pluginsRoot)

        // Missing file
        XCTAssertEqual(store.loadState(), PluginStateFile(schemaVersion: 1, plugins: [:]))

        // Corrupt JSON
        try FileManager.default.createDirectory(at: pluginsRoot, withIntermediateDirectories: true)
        try Data("{corrupt json".utf8).write(to: store.stateFileURL)
        XCTAssertEqual(store.loadState(), PluginStateFile(schemaVersion: 1, plugins: [:]))
    }

    func testLoadStateLenientlyDecodesUnknownFieldsAndTrustTier() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }
        let pluginsRoot = try sandbox.createDirectory(relativeToHome: "plugins")
        let platform = SandboxPlatformAdapter(wrapping: HostPlatformAdapter.shared, homeDirectory: sandbox.homeURL)
        let store = ClientPackStore(platform: platform, pluginsRoot: pluginsRoot)

        let rawJSON = """
        {
          "schemaVersion": 1,
          "futureTopLevelKey": "ignored",
          "plugins": {
            "official-pack": {
              "enabled": true,
              "trustTier": "officialRegistry",
              "manifestSha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
              "installedAt": "2026-12-01T00:00:00Z",
              "extraField": 42
            },
            "future-tier-pack": {
              "trustTier": "signedEnterprise",
              "extraNested": { "a": 1 }
            }
          }
        }
        """
        try Data(rawJSON.utf8).write(to: store.stateFileURL)

        let loaded = store.loadState()
        XCTAssertEqual(loaded.schemaVersion, 1)
        XCTAssertEqual(
            loaded.plugins["official-pack"],
            PluginStateRecord(
                enabled: true,
                trustTier: .officialRegistry,
                manifestSha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                installedAt: "2026-12-01T00:00:00Z"
            )
        )
        XCTAssertEqual(
            loaded.plugins["future-tier-pack"],
            PluginStateRecord(
                enabled: true,
                trustTier: .localUnverified,
                manifestSha256: nil,
                installedAt: nil
            )
        )
    }

    func testSetEnabledPersistsAtomicallyAndPreservesMetadata() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }
        let pluginsRoot = sandbox.homeURL.appendingPathComponent("nested/plugins", isDirectory: true)
        let platform = SandboxPlatformAdapter(wrapping: HostPlatformAdapter.shared, homeDirectory: sandbox.homeURL)
        let store = ClientPackStore(platform: platform, pluginsRoot: pluginsRoot)

        let initial = PluginStateFile(
            schemaVersion: 1,
            plugins: [
                "alpha": PluginStateRecord(
                    enabled: true,
                    trustTier: .officialRegistry,
                    manifestSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    installedAt: "2026-12-01T00:00:00Z"
                )
            ]
        )
        try store.saveState(initial)
        XCTAssertTrue(FileManager.default.fileExists(atPath: store.stateFileURL.path))

        // Toggle existing plugin off — metadata must be preserved
        let disabledState = try store.setEnabled(pluginID: "alpha", enabled: false)
        XCTAssertEqual(disabledState.plugins["alpha"]?.enabled, false)
        XCTAssertEqual(disabledState.plugins["alpha"]?.trustTier, .officialRegistry)
        XCTAssertEqual(
            disabledState.plugins["alpha"]?.manifestSha256,
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        )
        XCTAssertEqual(disabledState.plugins["alpha"]?.installedAt, "2026-12-01T00:00:00Z")

        // Toggle previously unknown plugin — creates localUnverified record
        let withBeta = try store.setEnabled(pluginID: "beta", enabled: false)
        XCTAssertEqual(
            withBeta.plugins["beta"],
            PluginStateRecord(enabled: false, trustTier: .localUnverified, manifestSha256: nil, installedAt: nil)
        )

        // Reload from disk to confirm persistence
        let reloaded = store.loadState()
        XCTAssertEqual(reloaded, withBeta)

        // Verify exact JSON schema keys on disk
        let raw = try Data(contentsOf: store.stateFileURL)
        let json = try XCTUnwrap(CoreJSONValue.decodeObject(from: raw))
        XCTAssertEqual(json["schemaVersion"] as? Int, 1)
        let pluginsObj = try XCTUnwrap(json["plugins"] as? [String: Any])
        let alphaObj = try XCTUnwrap(pluginsObj["alpha"] as? [String: Any])
        let betaObj = try XCTUnwrap(pluginsObj["beta"] as? [String: Any])
        XCTAssertEqual(alphaObj["enabled"] as? Bool, false)
        XCTAssertEqual(alphaObj["trustTier"] as? String, "officialRegistry")
        XCTAssertEqual(
            alphaObj["manifestSha256"] as? String,
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        )
        XCTAssertEqual(alphaObj["installedAt"] as? String, "2026-12-01T00:00:00Z")
        XCTAssertEqual(betaObj["enabled"] as? Bool, false)
        XCTAssertEqual(betaObj["trustTier"] as? String, "localUnverified")
    }

    func testInstalledPluginDirectoriesSortedAndSkipsFilesAndSymlinks() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }
        let pluginsRoot = try sandbox.createDirectory(relativeToHome: "plugins")
        let platform = SandboxPlatformAdapter(wrapping: HostPlatformAdapter.shared, homeDirectory: sandbox.homeURL)
        let store = ClientPackStore(platform: platform, pluginsRoot: pluginsRoot)

        // Missing installed/ returns empty
        XCTAssertEqual(store.installedPluginDirectories(), [])

        // Create directories out of order plus a regular file
        _ = try sandbox.createDirectory(relativeToHome: "plugins/installed/zeta-pack")
        _ = try sandbox.createDirectory(relativeToHome: "plugins/installed/alpha-pack")
        _ = try sandbox.createFile(relativeToHome: "plugins/installed/stray.txt", byteCount: 8)

        #if !os(Windows)
        let outsideDir = try sandbox.createDirectory(relativeToHome: "outside-pack")
        _ = try sandbox.createSymlink(
            relativeToHome: "plugins/installed/linked-pack",
            destination: outsideDir
        )
        #endif

        let dirs = store.installedPluginDirectories()
        XCTAssertEqual(dirs.map(\.lastPathComponent), ["alpha-pack", "zeta-pack"])
    }

    func testReadWhitelistedFileAcceptsValidAndRejectsUnsafeOrOversized() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }
        let pluginsRoot = try sandbox.createDirectory(relativeToHome: "plugins")
        let packDir = try sandbox.createDirectory(relativeToHome: "plugins/installed/demo-pack")
        let platform = SandboxPlatformAdapter(wrapping: HostPlatformAdapter.shared, homeDirectory: sandbox.homeURL)
        let store = ClientPackStore(platform: platform, pluginsRoot: pluginsRoot)

        let manifestBytes = Data("{\"id\":\"demo-pack\"}".utf8)
        try manifestBytes.write(to: packDir.appendingPathComponent("manifest.json"))

        let i18nDir = try sandbox.createDirectory(relativeToHome: "plugins/installed/demo-pack/i18n")
        let enBytes = Data("{\"name\":\"Demo\"}".utf8)
        try enBytes.write(to: i18nDir.appendingPathComponent("en.json"))

        // Exact maxBytes boundary succeeds
        XCTAssertEqual(
            store.readWhitelistedFile(in: packDir, relativePath: "manifest.json", maxBytes: manifestBytes.count),
            manifestBytes
        )
        // Nested whitelisted i18n file succeeds
        XCTAssertEqual(
            store.readWhitelistedFile(in: packDir, relativePath: "i18n/en.json", maxBytes: ClientPackValidation.maxAssetBytes),
            enBytes
        )
        // Oversized by 1 byte returns nil
        XCTAssertNil(
            store.readWhitelistedFile(in: packDir, relativePath: "manifest.json", maxBytes: manifestBytes.count - 1)
        )
        // Empty regular file succeeds
        try Data().write(to: packDir.appendingPathComponent("logo.png"))
        XCTAssertEqual(
            store.readWhitelistedFile(in: packDir, relativePath: "logo.png", maxBytes: 16),
            Data()
        )
        // Missing whitelisted file returns nil
        XCTAssertNil(
            store.readWhitelistedFile(in: packDir, relativePath: "logo-dark.png", maxBytes: 128)
        )

        // Non-whitelisted and traversal paths are rejected even when files exist
        _ = try sandbox.createFile(relativeToHome: "plugins/installed/demo-pack/evil.json", byteCount: 16)
        _ = try sandbox.createFile(relativeToHome: "plugins/installed/secret.json", byteCount: 16)
        XCTAssertNil(store.readWhitelistedFile(in: packDir, relativePath: "evil.json", maxBytes: 1024))
        XCTAssertNil(store.readWhitelistedFile(in: packDir, relativePath: "../secret.json", maxBytes: 1024))
        XCTAssertNil(store.readWhitelistedFile(in: packDir, relativePath: "i18n/../manifest.json", maxBytes: 1024))
        XCTAssertNil(store.readWhitelistedFile(in: packDir, relativePath: "/etc/passwd", maxBytes: 1024))

        #if !os(Windows)
        // Symlinked whitelisted file is rejected
        let secret = try sandbox.createFile(relativeToHome: "secret-outside.png", byteCount: 32)
        try FileManager.default.createSymbolicLink(
            at: packDir.appendingPathComponent("logo-light.png"),
            withDestinationURL: secret
        )
        XCTAssertNil(
            store.readWhitelistedFile(in: packDir, relativePath: "logo-light.png", maxBytes: ClientPackValidation.maxAssetBytes)
        )

        // Symlinked intermediate i18n directory is rejected
        let linkedPackDir = try sandbox.createDirectory(relativeToHome: "plugins/installed/symlink-i18n-pack")
        let outsideI18n = try sandbox.createDirectory(relativeToHome: "outside-i18n")
        try Data("{\"name\":\"Escape\"}".utf8).write(to: outsideI18n.appendingPathComponent("zh-CN.json"))
        try FileManager.default.createSymbolicLink(
            at: linkedPackDir.appendingPathComponent("i18n"),
            withDestinationURL: outsideI18n
        )
        XCTAssertNil(
            store.readWhitelistedFile(in: linkedPackDir, relativePath: "i18n/zh-CN.json", maxBytes: ClientPackValidation.maxAssetBytes)
        )
        #endif
    }

    func testPluginLocaleBundleLenientDecoding() throws {
        let minimal = Data("{\"name\":\"My Pack\",\"unknown\":123}".utf8)
        let bundle = try JSONDecoder().decode(PluginLocaleBundle.self, from: minimal)
        XCTAssertEqual(bundle.name, "My Pack")
        XCTAssertNil(bundle.description)
        XCTAssertNil(bundle.protectedSummary)
        XCTAssertEqual(bundle.rules, [:])
        XCTAssertEqual(bundle.installEntries, [:])
    }

    func testReparsePointDirectoriesAndFilesAreSkipped() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }
        let pluginsRoot = try sandbox.createDirectory(relativeToHome: "plugins")
        let normalPack = try sandbox.createDirectory(relativeToHome: "plugins/installed/normal-pack")
        let fakeJunctionPack = try sandbox.createDirectory(relativeToHome: "plugins/installed/junction-pack")
        let manifestURL = normalPack.appendingPathComponent("manifest.json")
        try Data("{\"id\":\"normal-pack\"}".utf8).write(to: manifestURL)

        let junctionName = fakeJunctionPack.lastPathComponent
        let manifestPath = manifestURL.standardizedFileURL.path
        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            homeDirectory: sandbox.homeURL,
            identityOverride: { url in
                if url.lastPathComponent == junctionName {
                    return FileIdentity(
                        kind: .reparsePoint(tag: 0xA000_0003),
                        owner: nil,
                        volumeID: 1,
                        fileID: 1,
                        size: 0,
                        modifiedAt: Date()
                    )
                }
                if url.standardizedFileURL.path == manifestPath {
                    return FileIdentity(
                        kind: .reparsePoint(tag: 0xA000_000C),
                        owner: nil,
                        volumeID: 1,
                        fileID: 2,
                        size: 16,
                        modifiedAt: Date()
                    )
                }
                return nil
            }
        )

        let store = ClientPackStore(platform: platform, pluginsRoot: pluginsRoot)
        XCTAssertEqual(store.installedPluginDirectories().map(\.lastPathComponent), ["normal-pack"])
        XCTAssertNil(store.readWhitelistedFile(in: normalPack, relativePath: "manifest.json", maxBytes: 1024))
    }
}
