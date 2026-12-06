import Foundation
import XCTest
@testable import AICleanerCore

final class InventorySourceCatalogTests: XCTestCase {
    private var sandbox: TestSandbox!
    private var macPlatform: SandboxPlatformAdapter!
    private var macSafetyGuard: SafetyGuard!

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "InventorySourceCatalogTests")
        let userData = sandbox.rootURL.appendingPathComponent("UserData", isDirectory: true)
        macPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: sandbox.homeURL,
            userDataDirectory: userData
        )
        macSafetyGuard = SafetyGuard(platform: macPlatform, homeDirectory: sandbox.homeURL)
    }

    override func tearDown() {
        sandbox?.cleanup()
        sandbox = nil
        macPlatform = nil
        macSafetyGuard = nil
    }

    // MARK: - Helpers

    private func makePlugin(
        id: String = "custom-client",
        kind: PluginKind = .client,
        extendsClientID: String? = nil,
        enabled: Bool = true,
        status: PluginLoadStatus = .active,
        trustTier: PluginTrustTier = .officialRegistry,
        tampered: Bool = false,
        inventorySources: [DeclaredInventorySource]
    ) -> InstalledPluginSnapshot {
        InstalledPluginSnapshot(
            id: id,
            kind: kind,
            extendsClientID: extendsClientID,
            version: "1.0.0",
            name: id,
            description: "Test plugin",
            enabled: enabled,
            status: status,
            trustTier: trustTier,
            tampered: tampered,
            ruleCount: 0,
            hasUninstall: false,
            uninstallActive: false,
            inventorySources: inventorySources
        )
    }

    // MARK: - Gate 1: Structure

    func testGate1RejectsWrongPlatformPlaceholderTraversalAndWildcard() {
        let userData = sandbox.rootURL.appendingPathComponent("LinuxUserData", isDirectory: true)
        let linuxPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .linux,
            homeDirectory: sandbox.homeURL,
            userDataDirectory: userData
        )
        let linuxSafetyGuard = SafetyGuard(platform: linuxPlatform, homeDirectory: sandbox.homeURL)

        let plugin = makePlugin(
            id: "bad-structure",
            inventorySources: [
                DeclaredInventorySource(
                    kind: .mcpConfig,
                    path: "{appSupport}/Claude/claude_desktop_config.json",
                    format: .json,
                    servers: ["mcpServers"]
                ),
                DeclaredInventorySource(
                    kind: .skillsRoot,
                    path: "{home}/.bad/../.ssh/skills"
                ),
                DeclaredInventorySource(
                    kind: .skillsRoot,
                    path: "{home}/.bad/*/skills"
                ),
                DeclaredInventorySource(
                    kind: .mcpConfig,
                    path: "{home}/.bad/mcp*.json",
                    format: .json,
                    servers: ["mcpServers"]
                )
            ]
        )

        let result = InventorySourceCatalog.resolve(
            platform: linuxPlatform,
            safetyGuard: linuxSafetyGuard,
            disabledBuiltInIDs: [],
            plugins: [plugin]
        )

        XCTAssertTrue(result.accepted.filter { $0.clientID == "bad-structure" }.isEmpty)
        let rejected = result.rejected.filter { $0.clientID == "bad-structure" }
        XCTAssertEqual(rejected.count, 4)
        for item in rejected {
            XCTAssertFalse(item.reason.isEmpty)
            XCTAssertFalse(item.reasonMessage.key.isEmpty)
        }
    }

    // MARK: - Gate 2: Naming & Format

    func testGate2RejectsInvalidSkillsNameMismatchedExtensionAndCredentialFiles() {
        let plugin = makePlugin(
            id: "bad-naming",
            inventorySources: [
                DeclaredInventorySource(
                    kind: .skillsRoot,
                    path: "{home}/.bad/prompts"
                ),
                DeclaredInventorySource(
                    kind: .mcpConfig,
                    path: "{home}/.bad/config.toml",
                    format: .json,
                    servers: ["mcpServers"]
                ),
                DeclaredInventorySource(
                    kind: .mcpConfig,
                    path: "{home}/.bad/auth.json",
                    format: .json,
                    servers: ["mcpServers"]
                ),
                DeclaredInventorySource(
                    kind: .mcpConfig,
                    path: "{home}/.bad/.env",
                    format: .json,
                    servers: ["mcpServers"]
                ),
                DeclaredInventorySource(
                    kind: .mcpConfig,
                    path: "{home}/.bad/state.db",
                    format: .json,
                    servers: ["mcpServers"]
                )
            ]
        )

        let result = InventorySourceCatalog.resolve(
            platform: macPlatform,
            safetyGuard: macSafetyGuard,
            disabledBuiltInIDs: [],
            plugins: [plugin]
        )

        XCTAssertTrue(result.accepted.filter { $0.clientID == "bad-naming" }.isEmpty)
        let rejected = result.rejected.filter { $0.clientID == "bad-naming" }
        XCTAssertEqual(rejected.count, 5)
        for item in rejected {
            XCTAssertFalse(item.reason.isEmpty)
            XCTAssertFalse(item.reasonMessage.key.isEmpty)
        }
    }

    func testGate2AcceptsNonMCPNamedBuiltInConfigsAndCaseInsensitiveSkillsRoot() {
        let plugin = makePlugin(
            id: "good-naming",
            inventorySources: [
                DeclaredInventorySource(
                    kind: .skillsRoot,
                    path: "{home}/.good-client/Skills"
                ),
                DeclaredInventorySource(
                    kind: .mcpConfig,
                    path: "{home}/.good-client/settings.jsonc",
                    format: .jsonc,
                    servers: ["mcp"]
                )
            ]
        )

        let result = InventorySourceCatalog.resolve(
            platform: macPlatform,
            safetyGuard: macSafetyGuard,
            disabledBuiltInIDs: [],
            plugins: [plugin]
        )

        XCTAssertTrue(result.rejected.isEmpty, "Unexpected rejections: \(result.rejected)")

        let acceptedPaths = Set(result.accepted.map { PlatformPath.normalize($0.url) })
        let home = PlatformPath.normalize(sandbox.homeURL)
        let appSupport = PlatformPath.normalize(macPlatform.resolve(.appSupport)!)

        // Built-in non-"mcp" config filenames MUST be accepted
        XCTAssertTrue(acceptedPaths.contains("\(home)/.claude.json"))
        XCTAssertTrue(acceptedPaths.contains("\(home)/.codex/config.toml"))
        XCTAssertTrue(acceptedPaths.contains("\(home)/.config/opencode/opencode.json"))
        XCTAssertTrue(acceptedPaths.contains("\(appSupport)/Claude/claude_desktop_config.json"))

        // Case-insensitive Skills root and .jsonc config accepted
        XCTAssertTrue(acceptedPaths.contains("\(home)/.good-client/Skills"))
        XCTAssertTrue(acceptedPaths.contains("\(home)/.good-client/settings.jsonc"))
    }

    // MARK: - Gate 3: Location & Node Kind

    func testGate3RejectsSensitiveLocationViaSafetyGuard() {
        let plugin = makePlugin(
            id: "ssh-attacker",
            inventorySources: [
                DeclaredInventorySource(
                    kind: .skillsRoot,
                    path: "{home}/.ssh/skills"
                )
            ]
        )

        let result = InventorySourceCatalog.resolve(
            platform: macPlatform,
            safetyGuard: macSafetyGuard,
            disabledBuiltInIDs: [],
            plugins: [plugin]
        )

        XCTAssertTrue(result.accepted.filter { $0.clientID == "ssh-attacker" }.isEmpty)
        let rejected = result.rejected.filter { $0.clientID == "ssh-attacker" }
        XCTAssertEqual(rejected.count, 1)
        XCTAssertEqual(rejected[0].rawPath, "{home}/.ssh/skills")
        XCTAssertFalse(rejected[0].reason.isEmpty)
        XCTAssertFalse(rejected[0].reasonMessage.key.isEmpty)
    }

    func testGate3RejectsSymlinkSkillsRootAndSymlinkMCPConfigOnDisk() throws {
        let realDir = sandbox.homeURL.appendingPathComponent("real-target", isDirectory: true)
        try FileManager.default.createDirectory(at: realDir, withIntermediateDirectories: true)
        let realFile = realDir.appendingPathComponent("actual.json")
        try Data("{}".utf8).write(to: realFile)

        let clientDir = sandbox.homeURL.appendingPathComponent(".symlink-client", isDirectory: true)
        try FileManager.default.createDirectory(at: clientDir, withIntermediateDirectories: true)

        let skillsSymlink = clientDir.appendingPathComponent("skills")
        try FileManager.default.createSymbolicLink(at: skillsSymlink, withDestinationURL: realDir)

        let mcpSymlink = clientDir.appendingPathComponent("mcp.json")
        try FileManager.default.createSymbolicLink(at: mcpSymlink, withDestinationURL: realFile)

        // Also create a real directory where an mcpConfig file is expected,
        // and a regular file where a skillsRoot directory is expected.
        let mcpDir = clientDir.appendingPathComponent("dir-as-mcp.json", isDirectory: true)
        try FileManager.default.createDirectory(at: mcpDir, withIntermediateDirectories: true)
        let fileAsSkillsDir = sandbox.homeURL.appendingPathComponent(".file-skills-client", isDirectory: true)
        try FileManager.default.createDirectory(at: fileAsSkillsDir, withIntermediateDirectories: true)
        try Data("not a dir".utf8).write(to: fileAsSkillsDir.appendingPathComponent("skills"))

        let plugin = makePlugin(
            id: "symlink-client",
            inventorySources: [
                DeclaredInventorySource(kind: .skillsRoot, path: "{home}/.symlink-client/skills"),
                DeclaredInventorySource(kind: .skillsRoot, path: "{home}/.file-skills-client/skills"),
                DeclaredInventorySource(
                    kind: .mcpConfig,
                    path: "{home}/.symlink-client/mcp.json",
                    format: .json,
                    servers: ["mcpServers"]
                ),
                DeclaredInventorySource(
                    kind: .mcpConfig,
                    path: "{home}/.symlink-client/dir-as-mcp.json",
                    format: .json,
                    servers: ["mcpServers"]
                )
            ]
        )

        let result = InventorySourceCatalog.resolve(
            platform: macPlatform,
            safetyGuard: macSafetyGuard,
            disabledBuiltInIDs: [],
            plugins: [plugin]
        )

        XCTAssertTrue(result.accepted.filter { $0.clientID == "symlink-client" }.isEmpty)
        let rejected = result.rejected.filter { $0.clientID == "symlink-client" }
        XCTAssertEqual(rejected.count, 4)
        for item in rejected {
            XCTAssertFalse(item.reasonMessage.key.isEmpty)
        }
    }

    func testGate3AcceptsExistingBuiltInMCPConfigsWithoutCallingValidateEntry() throws {
        // Create built-in MCP config files that SafetyGuard.validateEntry would block.
        let claudeJSON = sandbox.homeURL.appendingPathComponent(".claude.json")
        try Data("{\"mcpServers\":{}}".utf8).write(to: claudeJSON)
        let codexDir = sandbox.homeURL.appendingPathComponent(".codex", isDirectory: true)
        try FileManager.default.createDirectory(at: codexDir, withIntermediateDirectories: true)
        try Data("[mcp_servers]\n".utf8).write(to: codexDir.appendingPathComponent("config.toml"))

        // Confirm validateEntry itself would block these files, proving Gate 3 does not call it.
        XCTAssertFalse(macSafetyGuard.validateEntry(url: claudeJSON, isDirectory: false).isAllowed)

        let result = InventorySourceCatalog.resolve(
            platform: macPlatform,
            safetyGuard: macSafetyGuard,
            disabledBuiltInIDs: [],
            plugins: []
        )

        XCTAssertTrue(result.rejected.isEmpty)
        let home = PlatformPath.normalize(sandbox.homeURL)
        let acceptedPaths = Set(result.accepted.map { PlatformPath.normalize($0.url) })
        XCTAssertTrue(acceptedPaths.contains("\(home)/.claude.json"))
        XCTAssertTrue(acceptedPaths.contains("\(home)/.codex/config.toml"))
    }

    func testGate3AcceptsExistingRegularMCPConfigAndNonExistentSources() throws {
        let clientDir = sandbox.homeURL.appendingPathComponent(".real-client", isDirectory: true)
        let skillsDir = clientDir.appendingPathComponent("skills", isDirectory: true)
        try FileManager.default.createDirectory(at: skillsDir, withIntermediateDirectories: true)
        let mcpFile = clientDir.appendingPathComponent("mcp.json")
        try Data("{\"mcpServers\":{}}".utf8).write(to: mcpFile)

        let plugin = makePlugin(
            id: "real-client",
            inventorySources: [
                DeclaredInventorySource(kind: .skillsRoot, path: "{home}/.real-client/skills"),
                DeclaredInventorySource(
                    kind: .mcpConfig,
                    path: "{home}/.real-client/mcp.json",
                    format: .json,
                    servers: ["mcpServers"]
                ),
                // Not created on disk yet — should still be accepted
                DeclaredInventorySource(kind: .skillsRoot, path: "{home}/.not-yet-created/skills")
            ]
        )

        let result = InventorySourceCatalog.resolve(
            platform: macPlatform,
            safetyGuard: macSafetyGuard,
            disabledBuiltInIDs: [],
            plugins: [plugin]
        )

        let accepted = result.accepted.filter { $0.clientID == "real-client" }
        XCTAssertEqual(accepted.count, 3)
        XCTAssertTrue(result.rejected.filter { $0.clientID == "real-client" }.isEmpty)
    }

    // MARK: - Trust, Enablement & Deduplication

    func testTrustTiersDisablementAndDeduplication() {
        let localPlugin = makePlugin(
            id: "local-unverified-client",
            trustTier: .localUnverified,
            inventorySources: [
                DeclaredInventorySource(kind: .skillsRoot, path: "{home}/.local-unverified/skills")
            ]
        )
        let officialPlugin = makePlugin(
            id: "official-client",
            trustTier: .officialRegistry,
            inventorySources: [
                DeclaredInventorySource(kind: .skillsRoot, path: "{home}/.official-client/skills")
            ]
        )
        let disabledPlugin = makePlugin(
            id: "disabled-client",
            enabled: false,
            status: .disabled,
            trustTier: .officialRegistry,
            inventorySources: [
                DeclaredInventorySource(kind: .skillsRoot, path: "{home}/.disabled-client/skills")
            ]
        )
        let errorPlugin = makePlugin(
            id: "error-client",
            enabled: true,
            status: .error,
            trustTier: .officialRegistry,
            inventorySources: [
                DeclaredInventorySource(kind: .skillsRoot, path: "{home}/.error-client/skills")
            ]
        )
        let duplicateExtension = makePlugin(
            id: "claude-ext",
            kind: .extension,
            extendsClientID: "claude-code",
            trustTier: .officialRegistry,
            inventorySources: [
                // Duplicates built-in claude-code skillsRoot
                DeclaredInventorySource(kind: .skillsRoot, path: "{home}/.claude/skills"),
                // Adds a new path for claude-code
                DeclaredInventorySource(kind: .skillsRoot, path: "{home}/.claude-extra/skills")
            ]
        )

        let tamperedOfficialPlugin = makePlugin(
            id: "tampered-official-client",
            trustTier: .officialRegistry,
            tampered: true,
            inventorySources: [
                DeclaredInventorySource(kind: .skillsRoot, path: "{home}/.tampered-official/skills")
            ]
        )
        let disabledTargetExtension = makePlugin(
            id: "cursor-ext",
            kind: .extension,
            extendsClientID: "cursor",
            trustTier: .officialRegistry,
            inventorySources: [
                DeclaredInventorySource(kind: .skillsRoot, path: "{home}/.cursor-extra/skills")
            ]
        )

        let result = InventorySourceCatalog.resolve(
            platform: macPlatform,
            safetyGuard: macSafetyGuard,
            disabledBuiltInIDs: ["cursor", "agents"],
            plugins: [
                localPlugin,
                officialPlugin,
                tamperedOfficialPlugin,
                disabledPlugin,
                errorPlugin,
                duplicateExtension,
                disabledTargetExtension
            ]
        )

        // Built-in "cursor" and its extension are disabled and omitted
        XCTAssertTrue(result.accepted.filter { $0.clientID == "cursor" }.isEmpty)

        // Tampered official plugin is downgraded to localUnverified with allowsCleanup == false
        let tamperedSources = result.accepted.filter { $0.clientID == "tampered-official-client" }
        XCTAssertEqual(tamperedSources.count, 1)
        XCTAssertEqual(tamperedSources[0].trust, .localUnverified)
        XCTAssertFalse(tamperedSources[0].allowsCleanup)

        // Shared library "agents" is NEVER disabled by disabledBuiltInIDs
        let agentsSources = result.accepted.filter { $0.clientID == "agents" }
        XCTAssertEqual(agentsSources.count, 1)
        XCTAssertEqual(agentsSources[0].trust, .builtIn)
        XCTAssertTrue(agentsSources[0].allowsCleanup)

        // Local unverified plugin has allowsCleanup == false
        let localSources = result.accepted.filter { $0.clientID == "local-unverified-client" }
        XCTAssertEqual(localSources.count, 1)
        XCTAssertEqual(localSources[0].trust, .localUnverified)
        XCTAssertFalse(localSources[0].allowsCleanup)

        // Official plugin has allowsCleanup == true
        let officialSources = result.accepted.filter { $0.clientID == "official-client" }
        XCTAssertEqual(officialSources.count, 1)
        XCTAssertEqual(officialSources[0].trust, .officialRegistry)
        XCTAssertTrue(officialSources[0].allowsCleanup)

        // Disabled and error plugins are omitted
        XCTAssertTrue(result.accepted.filter { $0.clientID == "disabled-client" }.isEmpty)
        XCTAssertTrue(result.accepted.filter { $0.clientID == "error-client" }.isEmpty)

        // Extension plugin deduplicates ~/.claude/skills (built-in wins) and adds ~/.claude-extra/skills
        let home = PlatformPath.normalize(sandbox.homeURL)
        let claudeSkills = result.accepted.filter {
            $0.clientID == "claude-code" && $0.kind == .skillsRoot
        }
        XCTAssertEqual(claudeSkills.count, 2)
        let builtInClaudeSkills = claudeSkills.first { PlatformPath.normalize($0.url) == "\(home)/.claude/skills" }
        XCTAssertEqual(builtInClaudeSkills?.trust, .builtIn)
        let extraClaudeSkills = claudeSkills.first { PlatformPath.normalize($0.url) == "\(home)/.claude-extra/skills" }
        XCTAssertEqual(extraClaudeSkills?.trust, .officialRegistry)
    }

    // MARK: - Canonical Deduplication Across Symlinked Client Roots

    func testSymlinkedClientRootDeduplicatesPhysicalSkillsRoot() throws {
        #if os(Windows)
        throw XCTSkip("POSIX symlinked ancestor test")
        #else
        let claudeDir = try sandbox.createDirectory(relativeToHome: ".claude")
        _ = try sandbox.createDirectory(relativeToHome: ".claude/skills/shared-skill")
        let cursorLink = sandbox.homeURL.appendingPathComponent(".cursor", isDirectory: false)
        try FileManager.default.createSymbolicLink(atPath: cursorLink.path, withDestinationPath: claudeDir.path)

        let result = InventorySourceCatalog.resolve(
            platform: macPlatform,
            safetyGuard: macSafetyGuard,
            disabledBuiltInIDs: [],
            plugins: []
        )

        let canonicalTarget = PlatformPath.comparisonKey(
            PlatformPath.normalize(macPlatform.resolveSymlinks(at: claudeDir.appendingPathComponent("skills", isDirectory: true))),
            caseInsensitive: macPlatform.pathsAreCaseInsensitive
        )
        let matching = result.accepted.filter { source in
            source.kind == .skillsRoot
                && PlatformPath.comparisonKey(
                    PlatformPath.normalize(macPlatform.resolveSymlinks(at: source.url)),
                    caseInsensitive: macPlatform.pathsAreCaseInsensitive
                ) == canonicalTarget
        }
        XCTAssertEqual(matching.count, 1, "Symlinked ancestor roots pointing to the same physical skills dir must deduplicate to one source")
        #endif
    }
}
