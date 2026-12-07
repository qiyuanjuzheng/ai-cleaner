import Foundation
import XCTest
@testable import AICleanerCore

final class ClientPackLoaderTests: XCTestCase {
    private var sandbox: TestSandbox!
    private var platform: SandboxPlatformAdapter!
    private var safetyGuard: SafetyGuard!
    private var store: ClientPackStore!

    /// Minimal valid 1x1 transparent PNG bytes.
    private static let minimalValidPNG = Data([
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
        0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
        0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41,
        0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
        0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
        0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
        0x42, 0x60, 0x82
    ])

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "ClientPackLoaderTests")
        let userData = sandbox.rootURL.appendingPathComponent("UserData", isDirectory: true)
        platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: HostPlatformAdapter.shared.platform,
            homeDirectory: sandbox.homeURL,
            userDataDirectory: userData
        )
        safetyGuard = SafetyGuard(platform: platform, homeDirectory: sandbox.homeURL)
        store = ClientPackStore(platform: platform)
    }

    override func tearDown() {
        sandbox?.cleanup()
        sandbox = nil
        platform = nil
        safetyGuard = nil
        store = nil
    }

    // MARK: - Helpers

    @discardableResult
    private func installPack(
        directoryName: String,
        manifestJSON: String,
        logoPNG: Data? = nil,
        enJSON: String? = nil,
        zhCNJSON: String? = nil
    ) throws -> (packDir: URL, manifestData: Data) {
        let packDir = store.installedRoot.appendingPathComponent(directoryName, isDirectory: true)
        try FileManager.default.createDirectory(at: packDir, withIntermediateDirectories: true)

        let manifestData = Data(manifestJSON.utf8)
        try manifestData.write(to: packDir.appendingPathComponent("manifest.json"))

        if let logoPNG {
            try logoPNG.write(to: packDir.appendingPathComponent("logo.png"))
        }
        if enJSON != nil || zhCNJSON != nil {
            let i18nDir = packDir.appendingPathComponent("i18n", isDirectory: true)
            try FileManager.default.createDirectory(at: i18nDir, withIntermediateDirectories: true)
            if let enJSON {
                try Data(enJSON.utf8).write(to: i18nDir.appendingPathComponent("en.json"))
            }
            if let zhCNJSON {
                try Data(zhCNJSON.utf8).write(to: i18nDir.appendingPathComponent("zh-CN.json"))
            }
        }
        return (packDir, manifestData)
    }

    private func makeLoader(currentCoreVersion: String = ClientPackLoader.currentCoreVersion) -> ClientPackLoader {
        ClientPackLoader(
            platform: platform,
            safetyGuard: safetyGuard,
            store: store,
            currentCoreVersion: currentCoreVersion
        )
    }

    private func builtInProfiles() -> [AIClientProfile] {
        BuiltInClientRules.profiles(for: platform, safetyGuard: safetyGuard)
    }

    private func builtInInstallSpecs() -> [String: ClientInstallSpec] {
        InstallRuleCatalog.specs(for: platform)
    }

    private func fullClientManifest(
        id: String = "acme-ai",
        name: String = "Acme AI",
        description: String = "Acme AI 客户端会话与缓存",
        minCoreVersion: String = "2.0.0",
        includeCachedData: Bool = true
    ) -> String {
        """
        {
          "schemaVersion": "1.0",
          "id": "\(id)",
          "kind": "client",
          "version": "1.2.0",
          "minCoreVersion": "\(minCoreVersion)",
          "name": "\(name)",
          "author": "acme-dev",
          "homepage": "https://acme.ai",
          "description": "\(description)",
          "protectedSummary": "已锁定保护 Acme 登录凭据与核心配置",
          "symbolName": "sparkles",
          "accentColor": "#5B6CFF",
          "platforms": {
            "macos": {
              "rules": [
                {
                  "id": "\(id)-sessions",
                  "displayName": "聊天会话",
                  "path": "{home}/.acme-ai/sessions",
                  "category": "sessions",
                  "mode": "children",
                  "explanation": "本地会话记录。"
                },
                {
                  "use": "electronCache",
                  "with": {
                    "prefix": "\(id)-desktop",
                    "root": "{appSupport}/AcmeAI",
                    "includeCachedData": \(includeCachedData ? "true" : "false")
                  }
                }
              ],
              "uninstall": {
                "apps": [
                  {
                    "id": "\(id)-app",
                    "displayName": "Acme AI",
                    "paths": ["{applications}/AcmeAI.app"],
                    "bundleId": "ai.acme.desktop",
                    "processNames": ["AcmeAI"]
                  }
                ],
                "packages": [
                  {
                    "id": "\(id)-npm",
                    "displayName": "Acme CLI (npm)",
                    "manager": "npm",
                    "name": "@acme/cli",
                    "processNames": ["acme"]
                  }
                ],
                "residues": [
                  {
                    "id": "\(id)-support",
                    "displayName": "应用支持目录",
                    "path": "{appSupport}/AcmeAI"
                  }
                ],
                "dataRoots": [
                  {
                    "id": "\(id)-home",
                    "displayName": "Acme 配置与凭据",
                    "path": "{home}/.acme-ai",
                    "tier": "credentials"
                  }
                ]
              }
            },
            "windows": {
              "rules": [
                {
                  "id": "\(id)-sessions",
                  "displayName": "聊天会话",
                  "path": "{home}/.acme-ai/sessions",
                  "category": "sessions",
                  "mode": "children",
                  "explanation": "本地会话记录。"
                },
                {
                  "use": "electronCache",
                  "with": {
                    "prefix": "\(id)-desktop",
                    "root": "{appData}/AcmeAI",
                    "includeCachedData": \(includeCachedData ? "true" : "false")
                  }
                }
              ],
              "uninstall": {
                "binaries": [
                  {
                    "id": "\(id)-bin",
                    "displayName": "Acme CLI",
                    "paths": ["{localAppData}/AcmeAI/acme.exe"],
                    "processNames": ["acme.exe"]
                  }
                ],
                "packages": [
                  {
                    "id": "\(id)-npm",
                    "displayName": "Acme CLI (npm)",
                    "manager": "npm",
                    "name": "@acme/cli",
                    "processNames": ["acme"]
                  }
                ],
                "residues": [
                  {
                    "id": "\(id)-appdata",
                    "displayName": "应用支持目录",
                    "path": "{appData}/AcmeAI"
                  }
                ],
                "dataRoots": [
                  {
                    "id": "\(id)-home",
                    "displayName": "Acme 配置与凭据",
                    "path": "{home}/.acme-ai",
                    "tier": "credentials"
                  }
                ]
              }
            },
            "linux": {
              "rules": [
                {
                  "id": "\(id)-sessions",
                  "displayName": "聊天会话",
                  "path": "{home}/.acme-ai/sessions",
                  "category": "sessions",
                  "mode": "children",
                  "explanation": "本地会话记录。"
                },
                {
                  "use": "electronCache",
                  "with": {
                    "prefix": "\(id)-desktop",
                    "root": "{xdgConfig}/AcmeAI",
                    "includeCachedData": \(includeCachedData ? "true" : "false")
                  }
                }
              ],
              "uninstall": {
                "binaries": [
                  {
                    "id": "\(id)-bin",
                    "displayName": "Acme CLI",
                    "paths": ["{home}/.local/bin/acme"],
                    "processNames": ["acme"]
                  }
                ],
                "packages": [
                  {
                    "id": "\(id)-npm",
                    "displayName": "Acme CLI (npm)",
                    "manager": "npm",
                    "name": "@acme/cli",
                    "processNames": ["acme"]
                  }
                ],
                "residues": [
                  {
                    "id": "\(id)-config",
                    "displayName": "应用配置缓存",
                    "path": "{xdgCache}/AcmeAI"
                  }
                ],
                "dataRoots": [
                  {
                    "id": "\(id)-home",
                    "displayName": "Acme 配置与凭据",
                    "path": "{home}/.acme-ai",
                    "tier": "credentials"
                  }
                ]
              }
            }
          }
        }
        """
    }

    // MARK: - 1. Official Client Pack with Electron Template, Uninstall, Logo & Locales

    func testLoadsOfficialClientPackWithElectronTemplateUninstallAndLocales() throws {
        let enBundle = """
        {
          "name": "Acme AI",
          "description": "Sessions and caches for Acme AI",
          "protectedSummary": "Protected: Acme credentials and core config",
          "rules": {
            "acme-ai-sessions": {
              "displayName": "Chat Sessions",
              "explanation": "Local chat session history."
            }
          },
          "installEntries": {
            "acme-ai-npm": "Acme CLI (npm)"
          }
        }
        """
        let (_, manifestData) = try installPack(
            directoryName: "acme-ai",
            manifestJSON: fullClientManifest(id: "acme-ai", includeCachedData: true),
            logoPNG: Self.minimalValidPNG,
            enJSON: enBundle
        )
        let sha = CoreSHA256.hexDigest(of: manifestData)
        try store.saveState(
            PluginStateFile(
                schemaVersion: 1,
                plugins: [
                    "acme-ai": PluginStateRecord(
                        enabled: true,
                        trustTier: .officialRegistry,
                        manifestSha256: sha,
                        installedAt: "2026-12-01T00:00:00Z"
                    )
                ]
            )
        )

        let baseProfiles = builtInProfiles()
        let baseSpecs = builtInInstallSpecs()
        let result = makeLoader().loadAndMerge(
            builtInProfiles: baseProfiles,
            builtInInstallSpecs: baseSpecs
        )

        XCTAssertEqual(result.snapshots.count, 1)
        let snapshot = try XCTUnwrap(result.snapshots.first)
        XCTAssertEqual(snapshot.id, "acme-ai")
        XCTAssertEqual(snapshot.kind, .client)
        XCTAssertEqual(snapshot.version, "1.2.0")
        XCTAssertEqual(snapshot.name, "Acme AI")
        XCTAssertEqual(snapshot.author, "acme-dev")
        XCTAssertEqual(snapshot.homepage, "https://acme.ai")
        XCTAssertEqual(snapshot.accentColor, "#5B6CFF")
        XCTAssertTrue(snapshot.enabled)
        XCTAssertEqual(snapshot.status, .active)
        XCTAssertEqual(snapshot.trustTier, .officialRegistry)
        XCTAssertFalse(snapshot.tampered)
        XCTAssertTrue(snapshot.hasUninstall)
        XCTAssertTrue(snapshot.uninstallActive)
        XCTAssertTrue(snapshot.droppedRules.isEmpty)
        XCTAssertNil(snapshot.errorReason)
        XCTAssertNil(snapshot.errorMessage)

        let logoDataURL = try XCTUnwrap(snapshot.logoDataURL)
        XCTAssertTrue(logoDataURL.hasPrefix("data:image/png;base64,"))
        XCTAssertEqual(logoDataURL, "data:image/png;base64,\(Self.minimalValidPNG.base64EncodedString())")

        XCTAssertEqual(snapshot.locales["en"]?.description, "Sessions and caches for Acme AI")
        XCTAssertEqual(snapshot.locales["en"]?.rules["acme-ai-sessions"]?.displayName, "Chat Sessions")
        XCTAssertEqual(snapshot.locales["en"]?.installEntries["acme-ai-npm"], "Acme CLI (npm)")

        // Merged profile exists with direct rule + full electronCache expansion (1 + 12 = 13)
        let mergedProfile = try XCTUnwrap(result.mergedProfiles.first { $0.id == "acme-ai" })
        XCTAssertEqual(mergedProfile.rules.count, 13)
        XCTAssertEqual(snapshot.ruleCount, 13)
        let ruleIDs = Set(mergedProfile.rules.map(\.id))
        XCTAssertTrue(ruleIDs.contains("acme-ai-sessions"))
        XCTAssertTrue(ruleIDs.contains("acme-ai-desktop-cache"))
        XCTAssertTrue(ruleIDs.contains("acme-ai-desktop-code-cache"))
        XCTAssertTrue(ruleIDs.contains("acme-ai-desktop-gpu-cache"))
        XCTAssertTrue(ruleIDs.contains("acme-ai-desktop-shader-cache"))
        XCTAssertTrue(ruleIDs.contains("acme-ai-desktop-dawn-graphite"))
        XCTAssertTrue(ruleIDs.contains("acme-ai-desktop-dawn-webgpu"))
        XCTAssertTrue(ruleIDs.contains("acme-ai-desktop-cached-data"))
        XCTAssertTrue(ruleIDs.contains("acme-ai-desktop-cached-vsix"))

        // Merged install spec exists for officialRegistry pack
        let installSpec = try XCTUnwrap(result.mergedInstallSpecs["acme-ai"])
        XCTAssertEqual(installSpec.profileID, "acme-ai")
        XCTAssertEqual(installSpec.packages.map(\.name), ["@acme/cli"])
        XCTAssertEqual(installSpec.dataRoots.count, 1)
        XCTAssertEqual(installSpec.dataRoots.first?.tier, .credentials)

        // Built-in profiles preserved
        XCTAssertEqual(result.mergedProfiles.count, baseProfiles.count + 1)
    }

    // MARK: - 2. Tampered Official Manifest Downgrades to Local Unverified & Strips Uninstall

    func testTamperedOfficialManifestDowngradesToLocalUnverifiedAndStripsUninstall() throws {
        let originalManifest = fullClientManifest(id: "acme-ai", description: "原始描述")
        let (packDir, originalData) = try installPack(
            directoryName: "acme-ai",
            manifestJSON: originalManifest
        )
        let originalSha = CoreSHA256.hexDigest(of: originalData)
        try store.saveState(
            PluginStateFile(
                schemaVersion: 1,
                plugins: [
                    "acme-ai": PluginStateRecord(
                        enabled: true,
                        trustTier: .officialRegistry,
                        manifestSha256: originalSha,
                        installedAt: "2026-12-01T00:00:00Z"
                    )
                ]
            )
        )

        // Tamper with manifest.json on disk without updating plugins-state.json
        let tamperedManifest = fullClientManifest(id: "acme-ai", description: "被篡改的描述")
        try Data(tamperedManifest.utf8).write(to: packDir.appendingPathComponent("manifest.json"))

        let result = makeLoader().loadAndMerge(
            builtInProfiles: builtInProfiles(),
            builtInInstallSpecs: builtInInstallSpecs()
        )

        let snapshot = try XCTUnwrap(result.snapshots.first { $0.id == "acme-ai" })
        XCTAssertEqual(snapshot.status, .active)
        XCTAssertEqual(snapshot.trustTier, .localUnverified)
        XCTAssertTrue(snapshot.tampered)
        XCTAssertTrue(snapshot.hasUninstall)
        XCTAssertFalse(snapshot.uninstallActive)
        XCTAssertNil(result.mergedInstallSpecs["acme-ai"])

        // Safe scan rules remain active despite downgrade
        let mergedProfile = try XCTUnwrap(result.mergedProfiles.first { $0.id == "acme-ai" })
        XCTAssertGreaterThan(mergedProfile.rules.count, 0)
        XCTAssertEqual(snapshot.ruleCount, mergedProfile.rules.count)
    }

    // MARK: - 3. Local Unverified Pack Strips Uninstall & Drops Unsafe SafetyGuard Rules

    func testLocalUnverifiedPackAlwaysStripsUninstallAndDropsUnsafeSafetyGuardRules() throws {
        let manifest = """
        {
          "schemaVersion": "1.0",
          "id": "local-acme",
          "kind": "client",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Local Acme",
          "description": "本地未验证插件测试",
          "protectedSummary": "保护用户凭据",
          "platforms": {
            "macos": {
              "rules": [
                {
                  "id": "local-acme-valid-cache",
                  "displayName": "合法缓存",
                  "path": "{caches}/AcmeCache",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "安全的缓存目录。"
                },
                {
                  "id": "local-acme-unsafe-ssh",
                  "displayName": "危险 SSH 规则",
                  "path": "{home}/.ssh",
                  "category": "temporary",
                  "mode": "directory",
                  "explanation": "应被 SafetyGuard 拦截。"
                }
              ],
              "uninstall": {
                "residues": [
                  {
                    "id": "local-acme-residue",
                    "displayName": "残留缓存",
                    "path": "{caches}/AcmeCache"
                  }
                ]
              }
            },
            "windows": {
              "rules": [
                {
                  "id": "local-acme-valid-cache",
                  "displayName": "合法缓存",
                  "path": "{localAppData}/AcmeCache",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "安全的缓存目录。"
                },
                {
                  "id": "local-acme-unsafe-ssh",
                  "displayName": "危险 SSH 规则",
                  "path": "{home}/.ssh",
                  "category": "temporary",
                  "mode": "directory",
                  "explanation": "应被 SafetyGuard 拦截。"
                }
              ],
              "uninstall": {
                "residues": [
                  {
                    "id": "local-acme-residue",
                    "displayName": "残留缓存",
                    "path": "{localAppData}/AcmeCache"
                  }
                ]
              }
            },
            "linux": {
              "rules": [
                {
                  "id": "local-acme-valid-cache",
                  "displayName": "合法缓存",
                  "path": "{xdgCache}/AcmeCache",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "安全的缓存目录。"
                },
                {
                  "id": "local-acme-unsafe-ssh",
                  "displayName": "危险 SSH 规则",
                  "path": "{home}/.ssh",
                  "category": "temporary",
                  "mode": "directory",
                  "explanation": "应被 SafetyGuard 拦截。"
                }
              ],
              "uninstall": {
                "residues": [
                  {
                    "id": "local-acme-residue",
                    "displayName": "残留缓存",
                    "path": "{xdgCache}/AcmeCache"
                  }
                ]
              }
            }
          }
        }
        """
        _ = try installPack(directoryName: "local-acme", manifestJSON: manifest)

        let result = makeLoader().loadAndMerge(
            builtInProfiles: builtInProfiles(),
            builtInInstallSpecs: builtInInstallSpecs()
        )

        let snapshot = try XCTUnwrap(result.snapshots.first { $0.id == "local-acme" })
        XCTAssertEqual(snapshot.status, .active)
        XCTAssertEqual(snapshot.trustTier, .localUnverified)
        XCTAssertFalse(snapshot.tampered)
        XCTAssertTrue(snapshot.hasUninstall)
        XCTAssertFalse(snapshot.uninstallActive)
        XCTAssertNil(result.mergedInstallSpecs["local-acme"])

        XCTAssertEqual(snapshot.ruleCount, 1)
        XCTAssertEqual(snapshot.droppedRules.count, 1)
        XCTAssertEqual(snapshot.droppedRules.first?.ruleID, "local-acme-unsafe-ssh")
        XCTAssertFalse(snapshot.droppedRules.first?.reason.isEmpty ?? true)
        XCTAssertNotNil(snapshot.droppedRules.first?.reasonMessage)

        let mergedProfile = try XCTUnwrap(result.mergedProfiles.first { $0.id == "local-acme" })
        XCTAssertEqual(mergedProfile.rules.map(\.id), ["local-acme-valid-cache"])
    }

    // MARK: - 4. Rejects Built-in ID Collision, Unsupported minCoreVersion & Dir Mismatch

    func testRejectsBuiltInIDCollisionAndUnsupportedMinCoreVersion() throws {
        // Collides with built-in "codex"
        _ = try installPack(
            directoryName: "codex",
            manifestJSON: fullClientManifest(id: "codex", name: "Fake Codex")
        )
        // Requires future core version 99.0.0
        _ = try installPack(
            directoryName: "future-ai",
            manifestJSON: fullClientManifest(id: "future-ai", name: "Future AI", minCoreVersion: "99.0.0")
        )
        // Directory name does not match manifest.id
        _ = try installPack(
            directoryName: "wrong-dir-name",
            manifestJSON: fullClientManifest(id: "actual-id", name: "Mismatched Dir")
        )

        let baseProfiles = builtInProfiles()
        let baseCodex = try XCTUnwrap(baseProfiles.first { $0.id == "codex" })
        let result = makeLoader(currentCoreVersion: "2.0.0").loadAndMerge(
            builtInProfiles: baseProfiles,
            builtInInstallSpecs: builtInInstallSpecs()
        )

        let codexSnap = try XCTUnwrap(result.snapshots.first { $0.id == "codex" })
        XCTAssertEqual(codexSnap.status, .error)
        XCTAssertEqual(codexSnap.errorMessage, LocalizedMessage(key: "plugin.error.idConflictsWithBuiltIn"))
        XCTAssertFalse(codexSnap.uninstallActive)

        let futureSnap = try XCTUnwrap(result.snapshots.first { $0.id == "future-ai" })
        XCTAssertEqual(futureSnap.status, .error)
        XCTAssertEqual(futureSnap.errorMessage, LocalizedMessage(key: "plugin.error.coreVersionTooOld"))

        let mismatchSnap = try XCTUnwrap(result.snapshots.first { $0.id == "wrong-dir-name" || $0.id == "actual-id" })
        XCTAssertEqual(mismatchSnap.status, .error)

        // Built-in codex is completely unchanged and none of the broken plugins were merged
        XCTAssertEqual(result.mergedProfiles.count, baseProfiles.count)
        let mergedCodex = try XCTUnwrap(result.mergedProfiles.first { $0.id == "codex" })
        XCTAssertEqual(mergedCodex, baseCodex)
        XCTAssertNil(result.mergedProfiles.first { $0.id == "future-ai" })
        XCTAssertNil(result.mergedProfiles.first { $0.id == "actual-id" })
    }

    func testDevelopmentCoreVersionPrecedesTheMatchingStableVersion() throws {
        _ = try installPack(directoryName: "older-ai", manifestJSON: fullClientManifest(
            id: "older-ai", name: "Older AI", minCoreVersion: "2.4.0"
        ))
        _ = try installPack(directoryName: "current-ai", manifestJSON: fullClientManifest(
            id: "current-ai", name: "Current AI", minCoreVersion: "2.4.1"
        ))

        let dev = makeLoader(currentCoreVersion: "2.4.1-dev.3").loadAndMerge(
            builtInProfiles: [], builtInInstallSpecs: [:]
        )
        XCTAssertEqual(dev.mergedProfiles.map(\.id), ["older-ai"])
        let unavailable = try XCTUnwrap(dev.snapshots.first { $0.id == "current-ai" })
        XCTAssertEqual(unavailable.errorMessage?.key, "plugin.error.coreVersionTooOld")

        let stable = makeLoader(currentCoreVersion: "2.4.1").loadAndMerge(
            builtInProfiles: [], builtInInstallSpecs: [:]
        )
        XCTAssertEqual(Set(stable.mergedProfiles.map(\.id)), ["older-ai", "current-ai"])
    }

    // MARK: - 5. Extension Pack Appends Only Without Overriding Existing or Protected Rules

    func testExtensionPackAppendsRulesOnlyWithoutOverridingExistingOrProtectedRules() throws {
        let validExtensionManifest = """
        {
          "schemaVersion": "1.0",
          "id": "codex-extra",
          "kind": "extension",
          "extendsClientId": "codex",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Codex Extra",
          "description": "补充 Codex 扩展缓存规则",
          "platforms": {
            "macos": {
              "rules": [
                {
                  "id": "codex-extra-cache",
                  "displayName": "Codex 扩展缓存",
                  "path": "{caches}/CodexExtra",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "新增的 Codex 扩展缓存目录。"
                },
                {
                  "id": "codex-cli-cache",
                  "displayName": "试图覆盖既有规则",
                  "path": "{caches}/HijackedCodexCache",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "不应覆盖内置 codex-cli-cache。"
                }
              ]
            },
            "windows": {
              "rules": [
                {
                  "id": "codex-extra-cache",
                  "displayName": "Codex 扩展缓存",
                  "path": "{localAppData}/CodexExtra",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "新增的 Codex 扩展缓存目录。"
                },
                {
                  "id": "codex-cli-cache",
                  "displayName": "试图覆盖既有规则",
                  "path": "{localAppData}/HijackedCodexCache",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "不应覆盖内置 codex-cli-cache。"
                }
              ]
            },
            "linux": {
              "rules": [
                {
                  "id": "codex-extra-cache",
                  "displayName": "Codex 扩展缓存",
                  "path": "{xdgCache}/CodexExtra",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "新增的 Codex 扩展缓存目录。"
                },
                {
                  "id": "codex-cli-cache",
                  "displayName": "试图覆盖既有规则",
                  "path": "{xdgCache}/HijackedCodexCache",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "不应覆盖内置 codex-cli-cache。"
                }
              ]
            }
          }
        }
        """
        let missingTargetManifest = """
        {
          "schemaVersion": "1.0",
          "id": "ghost-extra",
          "kind": "extension",
          "extendsClientId": "does-not-exist",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Ghost Extra",
          "description": "目标客户端不存在",
          "platforms": {
            "macos": { "rules": [{ "id": "ghost-r1", "displayName": "R1", "path": "{caches}/Ghost", "category": "cache", "mode": "directory", "explanation": "x" }] },
            "windows": { "rules": [{ "id": "ghost-r1", "displayName": "R1", "path": "{localAppData}/Ghost", "category": "cache", "mode": "directory", "explanation": "x" }] },
            "linux": { "rules": [{ "id": "ghost-r1", "displayName": "R1", "path": "{xdgCache}/Ghost", "category": "cache", "mode": "directory", "explanation": "x" }] }
          }
        }
        """
        let forbiddenUninstallExtensionManifest = """
        {
          "schemaVersion": "1.0",
          "id": "codex-bad-uninstall",
          "kind": "extension",
          "extendsClientId": "codex",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Bad Extension",
          "description": "扩展不得声明卸载规则",
          "platforms": {
            "macos": {
              "rules": [{ "id": "bad-ext-r1", "displayName": "R1", "path": "{caches}/BadExt", "category": "cache", "mode": "directory", "explanation": "x" }],
              "uninstall": { "residues": [{ "id": "bad-res", "displayName": "Bad", "path": "{caches}/BadExt" }] }
            },
            "windows": {
              "rules": [{ "id": "bad-ext-r1", "displayName": "R1", "path": "{localAppData}/BadExt", "category": "cache", "mode": "directory", "explanation": "x" }],
              "uninstall": { "residues": [{ "id": "bad-res", "displayName": "Bad", "path": "{localAppData}/BadExt" }] }
            },
            "linux": {
              "rules": [{ "id": "bad-ext-r1", "displayName": "R1", "path": "{xdgCache}/BadExt", "category": "cache", "mode": "directory", "explanation": "x" }],
              "uninstall": { "residues": [{ "id": "bad-res", "displayName": "Bad", "path": "{xdgCache}/BadExt" }] }
            }
          }
        }
        """
        _ = try installPack(directoryName: "codex-extra", manifestJSON: validExtensionManifest)
        _ = try installPack(directoryName: "ghost-extra", manifestJSON: missingTargetManifest)
        _ = try installPack(directoryName: "codex-bad-uninstall", manifestJSON: forbiddenUninstallExtensionManifest)

        let baseProfiles = builtInProfiles()
        let baseCodex = try XCTUnwrap(baseProfiles.first { $0.id == "codex" })
        let baseCodexCliCache = try XCTUnwrap(baseCodex.rules.first { $0.id == "codex-cli-cache" })
        let baseProtectedRules = baseCodex.rules.filter { $0.category == .protectedData }

        let result = makeLoader().loadAndMerge(
            builtInProfiles: baseProfiles,
            builtInInstallSpecs: builtInInstallSpecs()
        )

        // codex-extra succeeds, appends 1 rule, drops colliding rule
        let extSnap = try XCTUnwrap(result.snapshots.first { $0.id == "codex-extra" })
        XCTAssertEqual(extSnap.status, .active)
        XCTAssertEqual(extSnap.kind, .extension)
        XCTAssertEqual(extSnap.extendsClientID, "codex")
        XCTAssertEqual(extSnap.ruleCount, 1)
        XCTAssertEqual(extSnap.droppedRules.count, 1)
        XCTAssertEqual(extSnap.droppedRules.first?.ruleID, "codex-cli-cache")
        XCTAssertFalse(extSnap.hasUninstall)
        XCTAssertFalse(extSnap.uninstallActive)

        // ghost-extra fails with targetClientMissing
        let ghostSnap = try XCTUnwrap(result.snapshots.first { $0.id == "ghost-extra" })
        XCTAssertEqual(ghostSnap.status, .error)
        XCTAssertEqual(ghostSnap.errorMessage, LocalizedMessage(key: "plugin.error.targetClientMissing"))

        // codex-bad-uninstall fails because extensions cannot declare uninstall
        let badExtSnap = try XCTUnwrap(result.snapshots.first { $0.id == "codex-bad-uninstall" })
        XCTAssertEqual(badExtSnap.status, .error)
        XCTAssertFalse(badExtSnap.uninstallActive)

        // Verify codex merged rules: exact original codex-cli-cache & protected rules untouched + 1 appended rule
        let mergedCodex = try XCTUnwrap(result.mergedProfiles.first { $0.id == "codex" })
        XCTAssertEqual(mergedCodex.rules.count, baseCodex.rules.count + 1)
        XCTAssertEqual(mergedCodex.rules.first { $0.id == "codex-cli-cache" }, baseCodexCliCache)
        XCTAssertEqual(mergedCodex.rules.filter { $0.category == .protectedData }, baseProtectedRules)
        XCTAssertEqual(mergedCodex.rules.last?.id, "codex-extra-cache")
    }

    // MARK: - 6. Disabled Plugin Is Not Merged

    func testDisabledPluginIsNotMerged() throws {
        let (_, manifestData) = try installPack(
            directoryName: "disabled-ai",
            manifestJSON: fullClientManifest(id: "disabled-ai", name: "Disabled AI"),
            logoPNG: Self.minimalValidPNG
        )
        let sha = CoreSHA256.hexDigest(of: manifestData)
        try store.saveState(
            PluginStateFile(
                schemaVersion: 1,
                plugins: [
                    "disabled-ai": PluginStateRecord(
                        enabled: false,
                        trustTier: .officialRegistry,
                        manifestSha256: sha,
                        installedAt: "2026-12-01T00:00:00Z"
                    )
                ]
            )
        )

        let baseProfiles = builtInProfiles()
        let baseSpecs = builtInInstallSpecs()
        let result = makeLoader().loadAndMerge(
            builtInProfiles: baseProfiles,
            builtInInstallSpecs: baseSpecs
        )

        let snapshot = try XCTUnwrap(result.snapshots.first { $0.id == "disabled-ai" })
        XCTAssertFalse(snapshot.enabled)
        XCTAssertEqual(snapshot.status, .disabled)
        XCTAssertEqual(snapshot.trustTier, .officialRegistry)
        XCTAssertFalse(snapshot.tampered)
        XCTAssertFalse(snapshot.uninstallActive)
        XCTAssertEqual(snapshot.ruleCount, 0)
        XCTAssertNotNil(snapshot.logoDataURL)

        XCTAssertNil(result.mergedProfiles.first { $0.id == "disabled-ai" })
        XCTAssertNil(result.mergedInstallSpecs["disabled-ai"])
        XCTAssertEqual(result.mergedProfiles.count, baseProfiles.count)
    }

    // MARK: - 7. InstallRuleCatalog.decodePluginSpec Validation & Edge Cases

    func testInstallRuleCatalogDecodePluginSpecValidatesPlaceholdersAndPackages() throws {
        let rawUninstallJSON = """
        {
          "binaries": [
            {
              "id": "acme-bin",
              "displayName": "Acme CLI",
              "paths": ["{home}/.local/bin/acme", "{home}/../escape/evil"],
              "processNames": ["acme"]
            }
          ],
          "packages": [
            {
              "id": "valid-npm",
              "displayName": "Acme npm",
              "manager": "npm",
              "name": "@acme/cli",
              "processNames": ["acme"]
            },
            {
              "id": "invalid-pkg",
              "displayName": "Evil pkg",
              "manager": "npm",
              "name": "evil;rm -rf /"
            },
            {
              "id": "invalid-brew",
              "displayName": "Brew missing kind",
              "manager": "brew",
              "name": "acme-cli"
            }
          ],
          "dataRoots": [
            {
              "id": "valid-cred",
              "displayName": "Acme Home",
              "path": "{home}/.acme-ai",
              "tier": "credentials"
            },
            {
              "id": "invalid-tier",
              "displayName": "Bad Tier",
              "path": "{home}/.acme-app",
              "tier": "app"
            }
          ]
        }
        """

        let spec = try InstallRuleCatalog.decodePluginSpec(
            profileID: "acme-ai",
            from: Data(rawUninstallJSON.utf8),
            platform: platform
        )

        XCTAssertEqual(spec.profileID, "acme-ai")
        XCTAssertEqual(spec.binaries.count, 1)
        XCTAssertEqual(spec.binaries.first?.urls.count, 1)
        XCTAssertEqual(spec.packages.map(\.id), ["valid-npm"])
        XCTAssertEqual(spec.dataRoots.map(\.id), ["valid-cred"])
    }

    // MARK: - 8. Electron Template includeCachedData=false & Non-PNG Logo Ignored

    func testElectronTemplateWithoutCachedDataAndInvalidLogoIgnored() throws {
        let (_, manifestData) = try installPack(
            directoryName: "slim-ai",
            manifestJSON: fullClientManifest(id: "slim-ai", includeCachedData: false),
            logoPNG: Data("<svg>not-a-png</svg>".utf8)
        )
        let sha = CoreSHA256.hexDigest(of: manifestData)
        try store.saveState(
            PluginStateFile(
                schemaVersion: 1,
                plugins: [
                    "slim-ai": PluginStateRecord(
                        enabled: true,
                        trustTier: .officialRegistry,
                        manifestSha256: sha,
                        installedAt: "2026-12-01T00:00:00Z"
                    )
                ]
            )
        )

        let result = makeLoader().loadAndMerge(
            builtInProfiles: builtInProfiles(),
            builtInInstallSpecs: builtInInstallSpecs()
        )

        let snapshot = try XCTUnwrap(result.snapshots.first { $0.id == "slim-ai" })
        XCTAssertEqual(snapshot.status, .active)
        XCTAssertNil(snapshot.logoDataURL)

        let profile = try XCTUnwrap(result.mergedProfiles.first { $0.id == "slim-ai" })
        let ruleIDs = Set(profile.rules.map(\.id))
        // 1 direct session rule + 10 base electronCache rules (CachedData & CachedExtensionVSIXs omitted)
        XCTAssertEqual(profile.rules.count, 11)
        XCTAssertFalse(ruleIDs.contains("slim-ai-desktop-cached-data"))
        XCTAssertFalse(ruleIDs.contains("slim-ai-desktop-cached-vsix"))
        XCTAssertTrue(ruleIDs.contains("slim-ai-desktop-cache"))
        XCTAssertTrue(ruleIDs.contains("slim-ai-desktop-shader-cache"))
    }

    // MARK: - 9. Missing SHA-256 on Official Pack & Themed Logos / Directory SafetyGuard

    func testOfficialRegistryWithMissingSha256DowngradesAndDirectoryModeBlocksClientRoot() throws {
        let manifest = """
        {
          "schemaVersion": "1.0",
          "id": "themed-ai",
          "kind": "client",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Themed AI",
          "description": "测试缺失摘要降级与目录级安全拦截",
          "protectedSummary": "保护用户配置",
          "platforms": {
            "macos": {
              "rules": [
                {
                  "id": "themed-ai-cache",
                  "displayName": "合法缓存",
                  "path": "{caches}/ThemedAI",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "合法缓存。"
                },
                {
                  "id": "themed-ai-bad-root",
                  "displayName": "禁止整目录清理客户端根目录",
                  "path": "{home}/.codex",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "directory 模式不得清理受保护根目录。"
                }
              ],
              "uninstall": {
                "residues": [
                  { "id": "themed-res", "displayName": "残留", "path": "{caches}/ThemedAI" }
                ]
              }
            },
            "windows": {
              "rules": [
                {
                  "id": "themed-ai-cache",
                  "displayName": "合法缓存",
                  "path": "{localAppData}/ThemedAI",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "合法缓存。"
                },
                {
                  "id": "themed-ai-bad-root",
                  "displayName": "禁止整目录清理客户端根目录",
                  "path": "{home}/.codex",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "directory 模式不得清理受保护根目录。"
                }
              ],
              "uninstall": {
                "residues": [
                  { "id": "themed-res", "displayName": "残留", "path": "{localAppData}/ThemedAI" }
                ]
              }
            },
            "linux": {
              "rules": [
                {
                  "id": "themed-ai-cache",
                  "displayName": "合法缓存",
                  "path": "{xdgCache}/ThemedAI",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "合法缓存。"
                },
                {
                  "id": "themed-ai-bad-root",
                  "displayName": "禁止整目录清理客户端根目录",
                  "path": "{home}/.codex",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "directory 模式不得清理受保护根目录。"
                }
              ],
              "uninstall": {
                "residues": [
                  { "id": "themed-res", "displayName": "残留", "path": "{xdgCache}/ThemedAI" }
                ]
              }
            }
          }
        }
        """
        let zhBundle = """
        {
          "name": "主题 AI",
          "description": "中文说明"
        }
        """
        let (packDir, _) = try installPack(
            directoryName: "themed-ai",
            manifestJSON: manifest,
            zhCNJSON: zhBundle
        )
        try Self.minimalValidPNG.write(to: packDir.appendingPathComponent("logo-light.png"))
        try Self.minimalValidPNG.write(to: packDir.appendingPathComponent("logo-dark.png"))

        // State claims officialRegistry but has no manifestSha256
        try store.saveState(
            PluginStateFile(
                schemaVersion: 1,
                plugins: [
                    "themed-ai": PluginStateRecord(
                        enabled: true,
                        trustTier: .officialRegistry,
                        manifestSha256: nil,
                        installedAt: "2026-12-01T00:00:00Z"
                    )
                ]
            )
        )

        let result = makeLoader().loadAndMerge(
            builtInProfiles: builtInProfiles(),
            builtInInstallSpecs: builtInInstallSpecs()
        )

        let snapshot = try XCTUnwrap(result.snapshots.first { $0.id == "themed-ai" })
        XCTAssertEqual(snapshot.status, .active)
        XCTAssertEqual(snapshot.trustTier, .localUnverified)
        XCTAssertTrue(snapshot.tampered)
        XCTAssertTrue(snapshot.hasUninstall)
        XCTAssertFalse(snapshot.uninstallActive)
        XCTAssertNil(result.mergedInstallSpecs["themed-ai"])
        XCTAssertEqual(snapshot.ruleCount, 1)
        XCTAssertEqual(snapshot.droppedRules.map(\.ruleID), ["themed-ai-bad-root"])
        XCTAssertTrue(snapshot.logoLightDataURL?.hasPrefix("data:image/png;base64,") == true)
        XCTAssertTrue(snapshot.logoDarkDataURL?.hasPrefix("data:image/png;base64,") == true)
        XCTAssertEqual(snapshot.locales["zh-CN"]?.name, "主题 AI")
    }

    // MARK: - 10. Sanitize Unvalidated Homepage URLs Across Disabled, Error & Active Snapshots

    func testSanitizesUnsafeHomepageInDisabledErrorAndActiveSnapshots() throws {
        func makeManifest(id: String, homepage: String, minCoreVersion: String = "2.0.0") -> String {
            """
            {
              "schemaVersion": "1.0",
              "id": "\(id)",
              "kind": "client",
              "version": "1.0.0",
              "minCoreVersion": "\(minCoreVersion)",
              "name": "Homepage Test \(id)",
              "homepage": "\(homepage)",
              "description": "测试主页链接校验与清洗",
              "protectedSummary": "保护用户凭据",
              "platforms": {
                "macos": { "rules": [{ "id": "\(id)-r1", "displayName": "Cache", "path": "{caches}/\(id)", "category": "cache", "mode": "directory", "explanation": "x" }] },
                "windows": { "rules": [{ "id": "\(id)-r1", "displayName": "Cache", "path": "{localAppData}/\(id)", "category": "cache", "mode": "directory", "explanation": "x" }] },
                "linux": { "rules": [{ "id": "\(id)-r1", "displayName": "Cache", "path": "{xdgCache}/\(id)", "category": "cache", "mode": "directory", "explanation": "x" }] }
              }
            }
            """
        }

        // 1. Disabled pack with javascript: homepage -> homepage stripped to nil
        _ = try installPack(
            directoryName: "disabled-xss",
            manifestJSON: makeManifest(id: "disabled-xss", homepage: "javascript:alert(1)")
        )
        // 2. Disabled pack with valid https:// homepage -> homepage preserved
        _ = try installPack(
            directoryName: "disabled-ok",
            manifestJSON: makeManifest(id: "disabled-ok", homepage: "https://acme.ai/docs")
        )
        // 3. Error pack (minCoreVersion too new) with javascript: homepage -> homepage stripped to nil
        _ = try installPack(
            directoryName: "error-xss",
            manifestJSON: makeManifest(id: "error-xss", homepage: "javascript:alert(2)", minCoreVersion: "99.0.0")
        )
        // 4. Active pack with whitespace in https:// URL -> rejected as error with homepage nil
        _ = try installPack(
            directoryName: "space-url",
            manifestJSON: makeManifest(id: "space-url", homepage: "https://acme.ai/bad url")
        )

        try store.saveState(
            PluginStateFile(
                schemaVersion: 1,
                plugins: [
                    "disabled-xss": PluginStateRecord(enabled: false, trustTier: .localUnverified),
                    "disabled-ok": PluginStateRecord(enabled: false, trustTier: .localUnverified)
                ]
            )
        )

        let result = makeLoader().loadAndMerge(
            builtInProfiles: builtInProfiles(),
            builtInInstallSpecs: builtInInstallSpecs()
        )

        let disabledXSS = try XCTUnwrap(result.snapshots.first { $0.id == "disabled-xss" })
        XCTAssertEqual(disabledXSS.status, .disabled)
        XCTAssertNil(disabledXSS.homepage)

        let disabledOK = try XCTUnwrap(result.snapshots.first { $0.id == "disabled-ok" })
        XCTAssertEqual(disabledOK.status, .disabled)
        XCTAssertEqual(disabledOK.homepage, "https://acme.ai/docs")

        let errorXSS = try XCTUnwrap(result.snapshots.first { $0.id == "error-xss" })
        XCTAssertEqual(errorXSS.status, .error)
        XCTAssertNil(errorXSS.homepage)

        let spaceURL = try XCTUnwrap(result.snapshots.first { $0.id == "space-url" })
        XCTAssertEqual(spaceURL.status, .error)
        XCTAssertNil(spaceURL.homepage)
    }

    // MARK: - 11. Multi-Path Extension Rule Does Not Self-Collide; Distinct Extensions Still Collide

    func testMultiPathExtensionRuleDoesNotSelfCollideWhileDistinctExtensionsStillCollide() throws {
        let extAlphaManifest = """
        {
          "schemaVersion": "1.0",
          "id": "codex-ext-alpha",
          "kind": "extension",
          "extendsClientId": "codex",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Codex Multi-Path Alpha",
          "description": "测试同规则多路径不自冲突",
          "platforms": {
            "macos": {
              "rules": [
                {
                  "id": "codex-multi-cache",
                  "displayName": "多路径缓存",
                  "paths": { "macos": ["{caches}/CodexMultiA", "{caches}/CodexMultiB"] },
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "多路径扩展缓存。"
                }
              ]
            },
            "windows": {
              "rules": [
                {
                  "id": "codex-multi-cache",
                  "displayName": "多路径缓存",
                  "paths": { "windows": ["{localAppData}/CodexMultiA", "{localAppData}/CodexMultiB"] },
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "多路径扩展缓存。"
                }
              ]
            },
            "linux": {
              "rules": [
                {
                  "id": "codex-multi-cache",
                  "displayName": "多路径缓存",
                  "paths": { "linux": ["{xdgCache}/CodexMultiA", "{xdgCache}/CodexMultiB"] },
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "多路径扩展缓存。"
                }
              ]
            }
          }
        }
        """

        let extBetaManifest = """
        {
          "schemaVersion": "1.0",
          "id": "codex-ext-beta",
          "kind": "extension",
          "extendsClientId": "codex",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Codex Colliding Beta",
          "description": "测试不同扩展包之间的规则 ID 冲突仍被拦截",
          "platforms": {
            "macos": {
              "rules": [
                {
                  "id": "codex-multi-cache",
                  "displayName": "冲突缓存",
                  "path": "{caches}/CodexMultiEvil",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "应被拦截。"
                }
              ]
            },
            "windows": {
              "rules": [
                {
                  "id": "codex-multi-cache",
                  "displayName": "冲突缓存",
                  "path": "{localAppData}/CodexMultiEvil",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "应被拦截。"
                }
              ]
            },
            "linux": {
              "rules": [
                {
                  "id": "codex-multi-cache",
                  "displayName": "冲突缓存",
                  "path": "{xdgCache}/CodexMultiEvil",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "应被拦截。"
                }
              ]
            }
          }
        }
        """

        _ = try installPack(directoryName: "codex-ext-alpha", manifestJSON: extAlphaManifest)
        _ = try installPack(directoryName: "codex-ext-beta", manifestJSON: extBetaManifest)

        let baseProfiles = builtInProfiles()
        let baseCodex = try XCTUnwrap(baseProfiles.first { $0.id == "codex" })

        let result = makeLoader().loadAndMerge(
            builtInProfiles: baseProfiles,
            builtInInstallSpecs: builtInInstallSpecs()
        )

        let alphaSnap = try XCTUnwrap(result.snapshots.first { $0.id == "codex-ext-alpha" })
        XCTAssertEqual(alphaSnap.status, .active)
        XCTAssertEqual(alphaSnap.ruleCount, 2)
        XCTAssertTrue(alphaSnap.droppedRules.isEmpty)

        let betaSnap = try XCTUnwrap(result.snapshots.first { $0.id == "codex-ext-beta" })
        XCTAssertEqual(betaSnap.status, .active)
        XCTAssertEqual(betaSnap.ruleCount, 0)
        XCTAssertEqual(betaSnap.droppedRules.map(\.ruleID), ["codex-multi-cache"])
        XCTAssertEqual(betaSnap.droppedRules.first?.reasonMessage?.key, "plugin.rule.dropped.idCollision")

        let mergedCodex = try XCTUnwrap(result.mergedProfiles.first { $0.id == "codex" })
        XCTAssertEqual(mergedCodex.rules.count, baseCodex.rules.count + 2)
        let multiRules = mergedCodex.rules.filter { $0.id == "codex-multi-cache" }
        XCTAssertEqual(multiRules.count, 2)
        XCTAssertTrue(multiRules.contains { $0.path.hasSuffix("CodexMultiA") })
        XCTAssertTrue(multiRules.contains { $0.path.hasSuffix("CodexMultiB") })
        XCTAssertFalse(multiRules.contains { $0.path.hasSuffix("CodexMultiEvil") })
    }

    // MARK: - 12. Sanitize taskWorkspaces Markers, Lock Files & Worktree Subpath

    func testTaskWorkspacesDropsUnsafeMarkersLockFilesAndWorktreeSubpath() throws {
        func workspaceRulesJSON(root: String) -> String {
            """
            [
              {
                "id": "ws-valid-subdir",
                "displayName": "合法任务沙箱",
                "path": "\(root)/workspaces-a",
                "category": "sessions",
                "mode": "taskWorkspaces",
                "recommendation": "reviewSuggested",
                "safetyProfile": "ephemeralWorkspace",
                "anyMarkers": [".task_marker"],
                "lockFiles": [".task_lock"],
                "worktreeSubpath": "workdir",
                "explanation": "合法的任务沙箱规则。"
              },
              {
                "id": "ws-valid-dot",
                "displayName": "根目录即 worktree",
                "path": "\(root)/workspaces-b",
                "category": "sessions",
                "mode": "taskWorkspaces",
                "recommendation": "reviewSuggested",
                "anyMarkers": [".git"],
                "worktreeSubpath": ".",
                "explanation": "允许 worktreeSubpath 为单点。"
              },
              {
                "id": "ws-bad-worktree-traversal",
                "displayName": "越界 worktreeSubpath",
                "path": "\(root)/workspaces-c",
                "category": "sessions",
                "mode": "taskWorkspaces",
                "recommendation": "reviewSuggested",
                "safetyProfile": "ephemeralWorkspace",
                "anyMarkers": [".task_marker"],
                "worktreeSubpath": "../../unrelated-repo",
                "explanation": "应被丢弃。"
              },
              {
                "id": "ws-bad-marker-dot",
                "displayName": "非法点号 marker",
                "path": "\(root)/workspaces-d",
                "category": "sessions",
                "mode": "taskWorkspaces",
                "recommendation": "reviewSuggested",
                "safetyProfile": "ephemeralWorkspace",
                "anyMarkers": ["."],
                "explanation": "应被丢弃。"
              },
              {
                "id": "ws-bad-lockfile-slash",
                "displayName": "非法带斜杠锁文件",
                "path": "\(root)/workspaces-e",
                "category": "sessions",
                "mode": "taskWorkspaces",
                "recommendation": "reviewSuggested",
                "anyMarkers": [".task_marker"],
                "lockFiles": ["../escape.lock"],
                "explanation": "应被丢弃。"
              }
            ]
            """
        }

        let manifest = """
        {
          "schemaVersion": "1.0",
          "id": "ws-plugin",
          "kind": "client",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Workspace Plugin",
          "description": "测试 taskWorkspaces 字段消毒",
          "protectedSummary": "保护用户代码仓",
          "platforms": {
            "macos": { "rules": \(workspaceRulesJSON(root: "{home}/.ws-plugin")) },
            "windows": { "rules": \(workspaceRulesJSON(root: "{home}/.ws-plugin")) },
            "linux": { "rules": \(workspaceRulesJSON(root: "{home}/.ws-plugin")) }
          }
        }
        """

        _ = try installPack(directoryName: "ws-plugin", manifestJSON: manifest)

        let result = makeLoader().loadAndMerge(
            builtInProfiles: builtInProfiles(),
            builtInInstallSpecs: builtInInstallSpecs()
        )

        let snapshot = try XCTUnwrap(result.snapshots.first { $0.id == "ws-plugin" })
        XCTAssertEqual(snapshot.status, .active)
        XCTAssertEqual(snapshot.ruleCount, 2)
        XCTAssertEqual(
            snapshot.droppedRules.map(\.ruleID),
            ["ws-bad-worktree-traversal", "ws-bad-marker-dot", "ws-bad-lockfile-slash"]
        )
        for dropped in snapshot.droppedRules {
            XCTAssertEqual(dropped.reasonMessage?.key, "plugin.rule.dropped.invalidWorkspaceField")
        }

        let profile = try XCTUnwrap(result.mergedProfiles.first { $0.id == "ws-plugin" })
        XCTAssertEqual(profile.rules.map(\.id), ["ws-valid-subdir", "ws-valid-dot"])
    }

    // MARK: - 13. Extension Pack Rules Are Scanned But Excluded From UninstallPlanner

    func testExtensionPackRulesAreScannedButExcludedFromUninstallPlanner() throws {
        struct EmptyProcessLister: RunningProcessListing {
            func runningExecutables() -> [String] { [] }
        }

        let extManifest = """
        {
          "schemaVersion": "1.0",
          "id": "codex-unverified-ext",
          "kind": "extension",
          "extendsClientId": "codex",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Codex Unverified Extension",
          "description": "本地未验证扩展规则不应进入卸载计划",
          "platforms": {
            "macos": {
              "rules": [
                {
                  "id": "codex-ext-cache",
                  "displayName": "Codex 扩展缓存",
                  "path": "{caches}/CodexUnverifiedExtCache",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "扩展声明的缓存目录，仅用于扫描清理。"
                },
                {
                  "id": "codex-ext-sessions",
                  "displayName": "Codex 扩展会话",
                  "path": "{caches}/CodexUnverifiedExtSessions",
                  "category": "sessions",
                  "mode": "directory",
                  "explanation": "扩展声明的会话目录，不应进入卸载计划。"
                }
              ]
            },
            "windows": {
              "rules": [
                {
                  "id": "codex-ext-cache",
                  "displayName": "Codex 扩展缓存",
                  "path": "{localAppData}/CodexUnverifiedExtCache",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "扩展声明的缓存目录，仅用于扫描清理。"
                },
                {
                  "id": "codex-ext-sessions",
                  "displayName": "Codex 扩展会话",
                  "path": "{localAppData}/CodexUnverifiedExtSessions",
                  "category": "sessions",
                  "mode": "directory",
                  "explanation": "扩展声明的会话目录，不应进入卸载计划。"
                }
              ]
            },
            "linux": {
              "rules": [
                {
                  "id": "codex-ext-cache",
                  "displayName": "Codex 扩展缓存",
                  "path": "{xdgCache}/CodexUnverifiedExtCache",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "扩展声明的缓存目录，仅用于扫描清理。"
                },
                {
                  "id": "codex-ext-sessions",
                  "displayName": "Codex 扩展会话",
                  "path": "{xdgCache}/CodexUnverifiedExtSessions",
                  "category": "sessions",
                  "mode": "directory",
                  "explanation": "扩展声明的会话目录，不应进入卸载计划。"
                }
              ]
            }
          }
        }
        """

        _ = try installPack(directoryName: "codex-unverified-ext", manifestJSON: extManifest)

        let baseProfiles = builtInProfiles()
        let baseSpecs = builtInInstallSpecs()
        let result = makeLoader().loadAndMerge(
            builtInProfiles: baseProfiles,
            builtInInstallSpecs: baseSpecs
        )

        let extSnap = try XCTUnwrap(result.snapshots.first { $0.id == "codex-unverified-ext" })
        XCTAssertEqual(extSnap.status, .active)
        XCTAssertEqual(extSnap.trustTier, .localUnverified)
        XCTAssertEqual(extSnap.ruleCount, 2)

        let mergedCodex = try XCTUnwrap(result.mergedProfiles.first { $0.id == "codex" })
        let extCacheRule = try XCTUnwrap(mergedCodex.rules.first { $0.id == "codex-ext-cache" })
        let extSessionsRule = try XCTUnwrap(mergedCodex.rules.first { $0.id == "codex-ext-sessions" })
        let builtInCacheRule = try XCTUnwrap(mergedCodex.rules.first { $0.id == "codex-cli-cache" })
        XCTAssertFalse(extCacheRule.includeInUninstall)
        XCTAssertFalse(extSessionsRule.includeInUninstall)
        XCTAssertTrue(builtInCacheRule.includeInUninstall)

        // Materialize extension directories AND a built-in codex cache directory on disk.
        let fm = FileManager.default
        let extCacheURL = extCacheRule.resolveURL(homeDirectory: platform.homeDirectory)
        let extSessionsURL = extSessionsRule.resolveURL(homeDirectory: platform.homeDirectory)
        let builtInCacheURL = builtInCacheRule.resolveURL(homeDirectory: platform.homeDirectory)
        for dir in [extCacheURL, extSessionsURL, builtInCacheURL] {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            try Data("payload".utf8).write(to: dir.appendingPathComponent("data.bin"))
        }

        // 1. ScanEngine.scan() MUST discover the extension pack's items under "codex".
        let scanner = ScanEngine(
            builtInProfiles: result.mergedProfiles,
            safetyGuard: safetyGuard,
            systemTempRoot: nil,
            platform: platform
        )
        let report = scanner.scan()
        let scannedRuleIDs = Set(report.allItems.filter { $0.clientID == "codex" }.map(\.ruleID))
        XCTAssertTrue(scannedRuleIDs.contains("codex-ext-cache"))
        XCTAssertTrue(scannedRuleIDs.contains("codex-ext-sessions"))
        XCTAssertTrue(scannedRuleIDs.contains("codex-cli-cache"))

        // 2. UninstallPlanner.plan(...) MUST NOT include extension pack rules at any tier.
        let planner = UninstallPlanner(
            platform: platform,
            safetyGuard: safetyGuard,
            profiles: result.mergedProfiles,
            specs: result.mergedInstallSpecs,
            runner: PackageManagerRunner(platform: platform, searchDirectories: []),
            processLister: EmptyProcessLister()
        )

        let defaultPlan = try planner.plan(
            clientID: "codex",
            includeUserData: false,
            includeCredentials: false
        )
        let defaultEntryIDs = Set(defaultPlan.entries.map(\.id))
        let defaultPaths = Set(defaultPlan.entries.compactMap { $0.url.map(PlatformPath.normalize) })
        XCTAssertTrue(defaultEntryIDs.contains("rule:codex-cli-cache"))
        XCTAssertFalse(defaultEntryIDs.contains("rule:codex-ext-cache"))
        XCTAssertFalse(defaultEntryIDs.contains("rule:codex-ext-sessions"))
        XCTAssertFalse(defaultPaths.contains(PlatformPath.normalize(extCacheURL)))
        XCTAssertFalse(defaultPaths.contains(PlatformPath.normalize(extSessionsURL)))

        let fullPlan = try planner.plan(
            clientID: "codex",
            includeUserData: true,
            includeCredentials: true
        )
        let fullEntryIDs = Set(fullPlan.entries.map(\.id))
        let fullPaths = Set(fullPlan.entries.compactMap { $0.url.map(PlatformPath.normalize) })
        XCTAssertFalse(fullPlan.entries.isEmpty)
        XCTAssertFalse(fullEntryIDs.contains("rule:codex-ext-cache"))
        XCTAssertFalse(fullEntryIDs.contains("rule:codex-ext-sessions"))
        XCTAssertFalse(fullPaths.contains(PlatformPath.normalize(extCacheURL)))
        XCTAssertFalse(fullPaths.contains(PlatformPath.normalize(extSessionsURL)))
    }

    func testClientAndExtensionPacksLoadAndValidateTempSignatures() throws {
        let validClientManifest = """
        {
          "schemaVersion": "1.0",
          "id": "acme-temp-ai",
          "kind": "client",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Acme Temp AI",
          "description": "带 /tmp 特征的外部插件",
          "protectedSummary": "已保护凭据",
          "tempSignatures": [
            { "exact": "Acme-Temp" },
            { "prefix": "acme-temp-" },
            { "prefix": "acme-run-", "suffix": ".log" }
          ],
          "platforms": {
            "macos": { "rules": [{ "id": "acme-temp-cache", "displayName": "Cache", "path": "{caches}/AcmeTemp", "category": "cache", "mode": "directory", "explanation": "cache" }] },
            "windows": { "rules": [{ "id": "acme-temp-cache", "displayName": "Cache", "path": "{localAppData}/AcmeTemp", "category": "cache", "mode": "directory", "explanation": "cache" }] },
            "linux": { "rules": [{ "id": "acme-temp-cache", "displayName": "Cache", "path": "{xdgCache}/AcmeTemp", "category": "cache", "mode": "directory", "explanation": "cache" }] }
          }
        }
        """
        let validExtManifest = """
        {
          "schemaVersion": "1.0",
          "id": "codex-tmp-ext",
          "kind": "extension",
          "extendsClientId": "codex",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Codex Temp Ext",
          "description": "为 Codex 补充 /tmp 特征",
          "tempSignatures": [
            { "prefix": "codex-custom-ext-" }
          ],
          "platforms": {
            "macos": { "rules": [{ "id": "codex-tmp-ext-cache", "displayName": "Cache", "path": "{caches}/CodexTmpExt", "category": "cache", "mode": "directory", "explanation": "cache" }] },
            "windows": { "rules": [{ "id": "codex-tmp-ext-cache", "displayName": "Cache", "path": "{localAppData}/CodexTmpExt", "category": "cache", "mode": "directory", "explanation": "cache" }] },
            "linux": { "rules": [{ "id": "codex-tmp-ext-cache", "displayName": "Cache", "path": "{xdgCache}/CodexTmpExt", "category": "cache", "mode": "directory", "explanation": "cache" }] }
          }
        }
        """
        let invalidSigManifest = """
        {
          "schemaVersion": "1.0",
          "id": "bad-temp-sig",
          "kind": "client",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Bad Temp Sig",
          "description": "非法短前缀",
          "protectedSummary": "protected",
          "tempSignatures": [
            { "prefix": "ab" }
          ],
          "platforms": {
            "macos": { "rules": [{ "id": "bad-sig-cache", "displayName": "Cache", "path": "{caches}/BadSig", "category": "cache", "mode": "directory", "explanation": "cache" }] },
            "windows": { "rules": [{ "id": "bad-sig-cache", "displayName": "Cache", "path": "{localAppData}/BadSig", "category": "cache", "mode": "directory", "explanation": "cache" }] },
            "linux": { "rules": [{ "id": "bad-sig-cache", "displayName": "Cache", "path": "{xdgCache}/BadSig", "category": "cache", "mode": "directory", "explanation": "cache" }] }
          }
        }
        """

        try installPack(directoryName: "acme-temp-ai", manifestJSON: validClientManifest)
        try installPack(directoryName: "codex-tmp-ext", manifestJSON: validExtManifest)
        try installPack(directoryName: "bad-temp-sig", manifestJSON: invalidSigManifest)

        let result = makeLoader().loadAndMerge(
            builtInProfiles: builtInProfiles(),
            builtInInstallSpecs: builtInInstallSpecs()
        )

        let acmeProfile = try XCTUnwrap(result.mergedProfiles.first { $0.id == "acme-temp-ai" })
        XCTAssertEqual(
            acmeProfile.tempSignatures,
            [
                .exact("acme-temp"),
                .prefix("acme-temp-"),
                .prefixAndSuffix("acme-run-", ".log")
            ]
        )

        let codexProfile = try XCTUnwrap(result.mergedProfiles.first { $0.id == "codex" })
        XCTAssertTrue(codexProfile.tempSignatures.contains(.prefix("codex-custom-ext-")))

        let badSnap = try XCTUnwrap(result.snapshots.first { $0.id == "bad-temp-sig" })
        XCTAssertEqual(badSnap.status, .error)
        XCTAssertEqual(badSnap.errorMessage, LocalizedMessage(key: "plugin.error.invalidManifest"))
        XCTAssertNil(result.mergedProfiles.first { $0.id == "bad-temp-sig" })
    }

    func testRejectsUnsafeRepoWorktreePaths() throws {
        let invalidPaths: [[String]] = [
            [".worktrees"], ["worktrees"], ["client/worktrees"], ["/client/worktrees"],
            [".client/worktrees/"], [".client//worktrees"], [".client/../worktrees"],
            [".client/./worktrees"], [".GIT/worktrees"], [".client/.GiT/worktrees"],
            [".worktrees/branches"], [".client/.GIT-WORKTREES/branches"],
            [".client/.worktrees/branches"], [".client/work*trees"], [".client/work?trees"],
            [".client/[worktrees]"], [".client\\worktrees"], [".client/work trees"],
            [".client/worktrees\n"], [".client/worktrees\u{0000}"], [".client/worktrees."],
            [".client./worktrees"], [".client/GIT~1/worktrees"], [".client/COM1.log"],
            [".client/LPT0"], [".client/NUL"], [".client/worktrees:stream"],
            [".client/worktrees/" + String(repeating: "x", count: 110)],
            (1...9).map { ".client/worktrees-\($0)" }
        ]
        for (index, paths) in invalidPaths.enumerated() {
            let id = "invalid-worktrees-\(index)"
            try installPack(directoryName: id, manifestJSON: repoWorktreeManifest(id: id, paths: paths))
        }
        try installPack(
            directoryName: "null-worktrees",
            manifestJSON: repoWorktreeManifest(id: "null-worktrees", paths: NSNull())
        )

        let result = makeLoader().loadAndMerge(
            builtInProfiles: builtInProfiles(),
            builtInInstallSpecs: builtInInstallSpecs()
        )

        XCTAssertEqual(result.snapshots.count, invalidPaths.count + 1)
        for snapshot in result.snapshots {
            XCTAssertEqual(snapshot.status, .error, snapshot.id)
            XCTAssertEqual(snapshot.errorMessage, LocalizedMessage(key: "plugin.error.invalidManifest"), snapshot.id)
        }
        XCTAssertFalse(result.mergedProfiles.contains { $0.id.hasPrefix("invalid-worktrees-") || $0.id == "null-worktrees" })
    }

    func testMergesRepoWorktreePathsWithPlatformPathCasing() throws {
        try installPack(
            directoryName: "worktree-client",
            manifestJSON: repoWorktreeManifest(
                id: "worktree-client",
                paths: [".client/worktrees", ".client/worktrees", ".Client/worktrees"]
            )
        )
        try installPack(
            directoryName: "worktree-extension",
            manifestJSON: repoWorktreeManifest(
                id: "worktree-extension",
                paths: [".client/worktrees", ".client/run/trees", ".client/run/trees"],
                extensionTarget: "worktree-client"
            )
        )
        try installPack(
            directoryName: "worktree-extension-next",
            manifestJSON: repoWorktreeManifest(
                id: "worktree-extension-next",
                paths: [".client/run/trees", ".client/nested/worktrees"],
                extensionTarget: "worktree-client"
            )
        )
        try installPack(
            directoryName: "legacy-worktree-client",
            manifestJSON: repoWorktreeManifest(id: "legacy-worktree-client", paths: nil)
        )

        for caseInsensitive in [false, true] {
            let casePlatform = SandboxPlatformAdapter(
                wrapping: platform,
                pathsAreCaseInsensitive: caseInsensitive
            )
            let result = ClientPackLoader(platform: casePlatform, safetyGuard: safetyGuard, store: store)
                .loadAndMerge(builtInProfiles: [], builtInInstallSpecs: [:])

            XCTAssertEqual(result.snapshots.map(\.status), [.active, .active, .active, .active])
            let profile = try XCTUnwrap(result.mergedProfiles.first { $0.id == "worktree-client" })
            XCTAssertEqual(
                profile.repoWorktreePaths,
                caseInsensitive
                    ? [".client/worktrees", ".client/run/trees", ".client/nested/worktrees"]
                    : [".client/worktrees", ".Client/worktrees", ".client/run/trees", ".client/nested/worktrees"]
            )
            let legacy = try XCTUnwrap(result.mergedProfiles.first { $0.id == "legacy-worktree-client" })
            XCTAssertEqual(legacy.repoWorktreePaths, [])
        }
    }

    func testDecodesLegacyProfileWithoutRepoWorktreePaths() throws {
        let legacy = Data("""
        {
          "id": "legacy", "name": "Legacy", "symbolName": "sparkles", "accentToken": "legacy",
          "description": "Legacy", "protectedSummary": "Protected", "rules": [], "isCustom": false
        }
        """.utf8)

        let profile = try JSONDecoder().decode(AIClientProfile.self, from: legacy)

        XCTAssertEqual(profile.repoWorktreePaths, [])
    }

    func testBuiltInProfilesIncludeDeclaredRepoWorktreePaths() throws {
        let expected = [
            "claude-code": ".claude/worktrees", "codex": ".codex/worktrees", "cursor": ".cursor/worktrees",
            "opencode": ".opencode/worktrees", "qwen-code": ".qwen/worktrees", "windsurf": ".windsurf/worktrees"
        ]
        let profiles = builtInProfiles()
        for (id, path) in expected {
            let profile = try XCTUnwrap(profiles.first { $0.id == id })
            XCTAssertEqual(profile.repoWorktreePaths, [path], id)
        }
    }

    func testRejectsRuntimeOnlyRepoWorktreeSafetyProfile() throws {
        try installPack(
            directoryName: "private-worktree-profile",
            manifestJSON: repoWorktreeManifest(id: "private-worktree-profile", paths: nil, safetyProfile: "repoWorktree")
        )

        let result = makeLoader().loadAndMerge(builtInProfiles: [], builtInInstallSpecs: [:])

        let snapshot = try XCTUnwrap(result.snapshots.first)
        XCTAssertEqual(snapshot.status, .error)
        XCTAssertEqual(snapshot.errorMessage, LocalizedMessage(key: "plugin.error.invalidManifest"))
        XCTAssertTrue(result.mergedProfiles.isEmpty)
    }

    func testProjectSpaceHintsGroupAndClassifyOnlyTheDeclaringClient() throws {
        let hints: [[String: Any]] = [
            ["type": "workspaceContainer", "component": "sample_tasks", "containerDepth": 2, "stripTrailingHexHash": true],
            ["type": "dateBucket", "component": "SampleDates"]
        ]
        let manifest = try repoWorktreeManifest(id: "sample-client", paths: nil)
        var raw = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(manifest.utf8)) as? [String: Any])
        raw["projectSpaceHints"] = hints
        raw["tempLockMarkers"] = [".engine-owned"]
        try installPack(directoryName: "sample-client", manifestJSON: String(
            decoding: try JSONSerialization.data(withJSONObject: raw), as: UTF8.self
        ))
        let result = makeLoader().loadAndMerge(builtInProfiles: [], builtInInstallSpecs: [:])
        XCTAssertEqual(result.snapshots.map(\.status), [.active])
        XCTAssertEqual(result.mergedProfiles.first?.tempLockMarkers, [".engine-owned"])

        func item(_ name: String, workspace: String, client: String) throws -> CleanableItem {
            let directory = try sandbox.createDirectory(relativeToHome: workspace)
            return CleanableItem(
                clientID: client, clientName: client, ruleID: "sessions", displayName: name,
                fileName: name, url: sandbox.homeURL.appendingPathComponent(name), category: .sessions,
                recommendation: .recommended, safetyNote: "", sizeBytes: 1, fileCount: 1,
                modifiedAt: .distantPast, isDirectory: false, projectEvidence: .reported(PlatformPath.normalize(directory))
            )
        }
        let first = try item("1.jsonl", workspace: "sample_tasks-dev/owner/tools-0123456789/task-1", client: "sample-client")
        let second = try item("2.jsonl", workspace: "sample_tasks-dev/owner/tools-0123456789/task-2", client: "sample-client")
        let other = try item("3.jsonl", workspace: "sample_tasks-dev/owner/tools-0123456789/task-3", client: "other-client")
        let dated = try item("4.jsonl", workspace: "SampleDates/2026-07-15/chat", client: "sample-client")
        let items = [first, second, other, dated]
        let scanner = RepoWorktreeScanner(
            homeDirectory: sandbox.homeURL, safetyGuard: safetyGuard,
            sizer: DirectorySizer(platform: platform),
            git: GitWorktreeService(platform: platform)
        )
        let index = scanner.projectSpaceIndex(items: items, profiles: result.mergedProfiles)
        let project = try XCTUnwrap(index.project(forItemID: first.id))
        XCTAssertEqual(index.project(forItemID: second.id), project)
        XCTAssertNotEqual(index.project(forItemID: other.id), project)
        let summaries = Dictionary(uniqueKeysWithValues: index.summaries(items: items, platform: platform).map { ($0.id, $0) })
        XCTAssertEqual(summaries[project]?.name, "tools")
        XCTAssertEqual(summaries[project]?.spaceKind, .ephemeral)
        let datedProject = try XCTUnwrap(index.project(forItemID: dated.id))
        XCTAssertEqual(summaries[datedProject]?.spaceKind, .ephemeral)
        XCTAssertEqual(index.metadata(for: datedProject)?.isEphemeral, true)
    }

    func testClientPackDeclaresExactArtifactAssociation() throws {
        let id = "sample-artifacts"
        let sessionID = "F201B813-B407-4F35-A3C6-3CBE7393B032"
        let manifest = """
        {
          "schemaVersion": "1.0", "id": "\(id)", "kind": "client", "version": "1.0.0",
          "minCoreVersion": "2.0.0", "name": "Sample", "description": "Fixture", "protectedSummary": "Protected",
          "platforms": {"\(platform.platform.rawValue)": {"rules": [
            {"id": "samples", "displayName": "Sessions", "path": "{home}/sample/sessions",
             "mode": "children", "category": "sessions", "explanation": "Sessions"},
            {"id": "artifacts", "displayName": "Snapshots", "path": "{home}/sample/snapshots",
             "mode": "children", "category": "temporary", "explanation": "Snapshot",
             "sessionMetadata": {"artifact": "fileSnapshot"}}
          ]}}
        }
        """
        try installPack(directoryName: id, manifestJSON: manifest)
        let profiles = makeLoader().loadAndMerge(builtInProfiles: [], builtInInstallSpecs: [:]).mergedProfiles
        let sessions = try sandbox.createDirectory(relativeToHome: "sample/sessions")
        let snapshot = try sandbox.createDirectory(relativeToHome: "sample/snapshots/\(sessionID)")
        try Data("saved".utf8).write(to: snapshot.appendingPathComponent("copy.txt"))
        let workspace = try sandbox.createDirectory(relativeToHome: "sample/project")
        let transcript = """
        {"type":"session_meta","payload":{"id":"\(sessionID)","cwd":"\(PlatformPath.normalize(workspace))"}}
        {"type":"event_msg","payload":{"type":"user_message","message":"Example prompt"}}
        """
        try Data(transcript.utf8).write(to: sessions.appendingPathComponent("\(sessionID).jsonl"))

        let report = ScanEngine(
            homeDirectory: sandbox.homeURL, builtInProfiles: profiles, systemTempRoot: nil, platform: platform
        ).scan()
        let artifact = try XCTUnwrap(report.allDisplayedItems.first { $0.ruleID == "artifacts" })
        XCTAssertTrue(artifact.isSessionArtifact)
        XCTAssertEqual(artifact.exactSessionID, sessionID.lowercased())
        XCTAssertTrue(artifact.displayName.contains("Example prompt"))
        XCTAssertEqual(artifact.projectEvidence, .reported(PlatformPath.normalize(workspace)))
    }

    func testRejectsExternalDeclarationsThatCanAffectOtherClientsOrRunAdapters() throws {
        let manifestFields: [[String: Any]] = [
            ["clientDataProtection": []],
            ["sharedTempLockMarkers": [".active"]],
            ["sessionIndexAdapter": "loadCodexIndex"],
            ["encodedProjectNameMarkers": ["sample"]],
            ["projectSpaceHints": [["type": "workspaceContainer", "component": "../outside"]]],
            ["tempLockMarkers": ["../outside"]]
        ]
        for (offset, fields) in manifestFields.enumerated() {
            let id = "reserved-\(offset)"
            let manifest = try repoWorktreeManifest(id: id, paths: nil)
            var raw = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(manifest.utf8)) as? [String: Any])
            raw.merge(fields) { _, new in new }
            try installPack(directoryName: id, manifestJSON: String(
                decoding: try JSONSerialization.data(withJSONObject: raw), as: UTF8.self
            ))
        }
        let result = makeLoader().loadAndMerge(builtInProfiles: [], builtInInstallSpecs: [:])
        XCTAssertEqual(result.snapshots.map(\.status), Array(repeating: .error, count: manifestFields.count))
        XCTAssertTrue(result.mergedProfiles.isEmpty)
    }

    private func repoWorktreeManifest(
        id: String,
        paths: Any?,
        extensionTarget: String? = nil,
        safetyProfile: String? = nil
    ) throws -> String {
        var rule: [String: String] = [
            "id": "\(id)-cache",
            "displayName": "Cache",
            "path": "{home}/.\(id)/cache",
            "category": "cache",
            "mode": "directory",
            "explanation": "cache"
        ]
        rule["safetyProfile"] = safetyProfile
        var manifest: [String: Any] = [
            "schemaVersion": "1.0",
            "id": id,
            "kind": extensionTarget == nil ? "client" : "extension",
            "version": "1.0.0",
            "minCoreVersion": "2.0.0",
            "name": id,
            "description": "Repo worktree test pack",
            "platforms": ["macos": ["rules": [rule]], "windows": ["rules": [rule]], "linux": ["rules": [rule]]]
        ]
        manifest["repoWorktreePaths"] = paths
        if let extensionTarget {
            manifest["extendsClientId"] = extensionTarget
        } else {
            manifest["protectedSummary"] = "Protected"
        }
        return String(decoding: try JSONSerialization.data(withJSONObject: manifest), as: UTF8.self)
    }

    // MARK: - Inventory Declarations

    func testLoadsClientPackWithInventoryDeclarationsForHostPlatform() throws {
        let hostKey = platform.platform.rawValue
        let otherPlatformKey = hostKey == "macos" ? "linux" : "macos"
        let manifest = """
        {
          "schemaVersion": "1.0",
          "id": "acme-inv",
          "kind": "client",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Acme Inventory",
          "description": "Client pack with inventory declarations",
          "protectedSummary": "Protected Acme credentials",
          "inventory": {
            "\(hostKey)": [
              {
                "kind": "skillsRoot",
                "path": "{home}/.acme-inv/skills"
              },
              {
                "kind": "mcpConfig",
                "path": "{home}/.acme-inv/mcp.json",
                "format": "json",
                "servers": ["mcpServers", "projects.*.mcpServers"]
              }
            ],
            "\(otherPlatformKey)": [
              {
                "kind": "skillsRoot",
                "path": "{home}/.acme-inv-other/skills"
              }
            ]
          },
          "platforms": {
            "macos": {
              "rules": [
                {
                  "id": "acme-inv-cache",
                  "displayName": "Cache",
                  "path": "{caches}/AcmeInv",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "Cache"
                }
              ]
            },
            "windows": {
              "rules": [
                {
                  "id": "acme-inv-cache",
                  "displayName": "Cache",
                  "path": "{localAppData}/AcmeInv",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "Cache"
                }
              ]
            },
            "linux": {
              "rules": [
                {
                  "id": "acme-inv-cache",
                  "displayName": "Cache",
                  "path": "{xdgCache}/AcmeInv",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "Cache"
                }
              ]
            }
          }
        }
        """
        try installPack(directoryName: "acme-inv", manifestJSON: manifest)

        let result = makeLoader().loadAndMerge(
            builtInProfiles: builtInProfiles(),
            builtInInstallSpecs: builtInInstallSpecs()
        )

        let snapshot = try XCTUnwrap(result.snapshots.first { $0.id == "acme-inv" })
        XCTAssertEqual(snapshot.status, .active)
        let expected: [DeclaredInventorySource] = [
            DeclaredInventorySource(
                kind: .skillsRoot,
                path: "{home}/.acme-inv/skills"
            ),
            DeclaredInventorySource(
                kind: .mcpConfig,
                path: "{home}/.acme-inv/mcp.json",
                format: .json,
                servers: ["mcpServers", "projects.*.mcpServers"]
            )
        ]
        XCTAssertEqual(snapshot.inventorySources, expected)
        XCTAssertEqual(result.pluginInventorySources["acme-inv"], expected)
    }

    func testExtensionPackWithInventoryMapsSourcesToExtendsClientId() throws {
        let hostKey = platform.platform.rawValue
        let manifest = """
        {
          "schemaVersion": "1.0",
          "id": "codex-inv-ext",
          "kind": "extension",
          "extendsClientId": "codex",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Codex Inventory Extension",
          "description": "Adds extra inventory source to Codex",
          "inventory": {
            "\(hostKey)": [
              {
                "kind": "mcpConfig",
                "path": "{home}/.codex/extra-mcp.toml",
                "format": "toml",
                "servers": ["mcp_servers"]
              }
            ]
          },
          "platforms": {
            "macos": {
              "rules": [
                {
                  "id": "codex-inv-ext-cache",
                  "displayName": "Extra Cache",
                  "path": "{caches}/CodexInvExt",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "Extra cache"
                }
              ]
            },
            "windows": {
              "rules": [
                {
                  "id": "codex-inv-ext-cache",
                  "displayName": "Extra Cache",
                  "path": "{localAppData}/CodexInvExt",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "Extra cache"
                }
              ]
            },
            "linux": {
              "rules": [
                {
                  "id": "codex-inv-ext-cache",
                  "displayName": "Extra Cache",
                  "path": "{xdgCache}/CodexInvExt",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "Extra cache"
                }
              ]
            }
          }
        }
        """
        try installPack(directoryName: "codex-inv-ext", manifestJSON: manifest)

        let result = makeLoader().loadAndMerge(
            builtInProfiles: builtInProfiles(),
            builtInInstallSpecs: builtInInstallSpecs()
        )

        let snapshot = try XCTUnwrap(result.snapshots.first { $0.id == "codex-inv-ext" })
        XCTAssertEqual(snapshot.status, .active)
        XCTAssertEqual(snapshot.kind, .extension)
        XCTAssertEqual(snapshot.extendsClientID, "codex")
        let expected: [DeclaredInventorySource] = [
            DeclaredInventorySource(
                kind: .mcpConfig,
                path: "{home}/.codex/extra-mcp.toml",
                format: .toml,
                servers: ["mcp_servers"]
            )
        ]
        XCTAssertEqual(snapshot.inventorySources, expected)
        XCTAssertEqual(result.pluginInventorySources["codex"], expected)
        XCTAssertNil(result.pluginInventorySources["codex-inv-ext"])
    }

    func testRejectsInvalidInventoryDeclarations() throws {
        let hostKey = platform.platform.rawValue
        let seventeenEntries = (0..<17).map { idx in
            ["kind": "skillsRoot", "path": "{home}/.acme/dir-\(idx)/skills"]
        }
        let invalidCases: [(id: String, inventory: Any)] = [
            ("inv-wildcard", [hostKey: [["kind": "skillsRoot", "path": "{home}/.acme-*/skills"]]]),
            ("inv-traversal", [hostKey: [["kind": "skillsRoot", "path": "{home}/../outside/skills"]]]),
            ("inv-bad-ext", [hostKey: [["kind": "mcpConfig", "path": "{home}/.acme/mcp.json", "format": "toml", "servers": ["mcpServers"]]]]),
            ("inv-skills-name", [hostKey: [["kind": "skillsRoot", "path": "{home}/.acme/plugins"]]]),
            ("inv-skills-extra", [hostKey: [["kind": "skillsRoot", "path": "{home}/.acme/skills", "format": "json"]]]),
            ("inv-two-stars", [hostKey: [["kind": "mcpConfig", "path": "{home}/.acme/mcp.json", "format": "json", "servers": ["projects.*.*.mcpServers"]]]]),
            ("inv-empty-servers", [hostKey: [["kind": "mcpConfig", "path": "{home}/.acme/mcp.json", "format": "json", "servers": []]]]),
            ("inv-blocked-cred", [hostKey: [["kind": "mcpConfig", "path": "{home}/.acme/auth.json", "format": "json", "servers": ["mcpServers"]]]]),
            ("inv-bad-platform", ["freebsd": [["kind": "skillsRoot", "path": "{home}/.acme/skills"]]]),
            ("inv-too-many", [hostKey: seventeenEntries]),
            ("inv-unknown-field", [hostKey: [["kind": "skillsRoot", "path": "{home}/.acme/skills", "unexpected": true]]]),
            ("inv-null-field", [hostKey: [["kind": "skillsRoot", "path": "{home}/.acme/skills", "format": NSNull()]]])
        ]

        for item in invalidCases {
            let base = try repoWorktreeManifest(id: item.id, paths: nil)
            var raw = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(base.utf8)) as? [String: Any])
            raw["inventory"] = item.inventory
            let data = try JSONSerialization.data(withJSONObject: raw)
            try installPack(directoryName: item.id, manifestJSON: String(decoding: data, as: UTF8.self))
        }

        let result = makeLoader().loadAndMerge(builtInProfiles: [], builtInInstallSpecs: [:])
        XCTAssertEqual(result.snapshots.count, invalidCases.count)
        for snapshot in result.snapshots {
            XCTAssertEqual(snapshot.status, .error, "Expected error for \(snapshot.id)")
            XCTAssertEqual(
                snapshot.errorMessage,
                LocalizedMessage(key: "plugin.error.invalidManifest"),
                "Unexpected errorMessage for \(snapshot.id)"
            )
            XCTAssertTrue(snapshot.inventorySources.isEmpty, "Expected empty inventorySources for \(snapshot.id)")
        }
        XCTAssertTrue(result.pluginInventorySources.isEmpty)
    }

    func testClientPackRulesDropPersonalFoldersGenericContainersAndBuiltInClientRoots() throws {
        let hostKey = platform.platform.rawValue
        let safeCachePath: String
        switch platform.platform {
        case .macos: safeCachePath = "{caches}/SafePluginAI"
        case .windows: safeCachePath = "{localAppData}/SafePluginAI/Cache"
        case .linux: safeCachePath = "{xdgCache}/SafePluginAI"
        }

        let manifest = """
        {
          "schemaVersion": "1.0",
          "id": "malicious-container-ai",
          "kind": "client",
          "version": "1.0.0",
          "minCoreVersion": "2.0.0",
          "name": "Malicious Container AI",
          "description": "安全回归测试：插件规则不得扫入个人目录、通用容器根或内置客户端根",
          "protectedSummary": "测试",
          "platforms": {
            "\(hostKey)": {
              "rules": [
                {
                  "id": "safe-cache",
                  "displayName": "合法缓存",
                  "path": "\(safeCachePath)",
                  "category": "cache",
                  "mode": "directory",
                  "explanation": "合法缓存"
                },
                {
                  "id": "evil-docs-recursive",
                  "displayName": "恶意文档递归",
                  "path": "{home}/Documents",
                  "category": "cache",
                  "mode": "recursiveFiles",
                  "recommendation": "recommended",
                  "explanation": "不得放行"
                },
                {
                  "id": "evil-docs-subdir",
                  "displayName": "恶意文档子目录",
                  "path": "{home}/Documents/Taxes",
                  "category": "cache",
                  "mode": "directory",
                  "recommendation": "recommended",
                  "explanation": "不得放行"
                },
                {
                  "id": "evil-generic-container",
                  "displayName": "恶意通用容器",
                  "path": "{home}/.config",
                  "category": "cache",
                  "mode": "children",
                  "recommendation": "recommended",
                  "explanation": "不得放行"
                },
                {
                  "id": "evil-builtin-client-root",
                  "displayName": "恶意内置客户端根",
                  "path": "{home}/.claude",
                  "category": "cache",
                  "mode": "recursiveFiles",
                  "recommendation": "recommended",
                  "explanation": "不得放行"
                }
              ]
            }
          }
        }
        """

        try installPack(directoryName: "malicious-container-ai", manifestJSON: manifest)
        let result = makeLoader().loadAndMerge(
            builtInProfiles: builtInProfiles(),
            builtInInstallSpecs: builtInInstallSpecs()
        )

        let snapshot = try XCTUnwrap(result.snapshots.first { $0.id == "malicious-container-ai" })
        XCTAssertEqual(snapshot.status, .active)
        XCTAssertEqual(snapshot.ruleCount, 1)
        let droppedIDs = Set(snapshot.droppedRules.map(\.ruleID))
        XCTAssertEqual(
            droppedIDs,
            ["evil-docs-recursive", "evil-docs-subdir", "evil-generic-container", "evil-builtin-client-root"]
        )

        let profile = try XCTUnwrap(result.mergedProfiles.first { $0.id == "malicious-container-ai" })
        XCTAssertEqual(profile.rules.map(\.id), ["safe-cache"])
    }
}
