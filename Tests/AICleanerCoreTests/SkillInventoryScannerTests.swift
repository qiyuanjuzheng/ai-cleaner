import Foundation
import XCTest
@testable import AICleanerCore

final class SkillInventoryScannerTests: XCTestCase {
    private var sandbox: TestSandbox!
    private var platform: SandboxPlatformAdapter!

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "SkillInventoryScannerTests")
        let userData = sandbox.rootURL.appendingPathComponent("UserData", isDirectory: true)
        platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: sandbox.homeURL,
            userDataDirectory: userData
        )
    }

    override func tearDown() {
        sandbox?.cleanup()
        sandbox = nil
        platform = nil
    }

    // MARK: - Helpers

    private func makeSource(
        sourceID: String,
        clientID: String,
        relativePath: String,
        kind: InventorySourceKind = .skillsRoot,
        trust: InventoryTrustTier = .builtIn
    ) -> ResolvedInventorySource {
        let url = sandbox.homeURL.appendingPathComponent(relativePath, isDirectory: kind == .skillsRoot)
        return ResolvedInventorySource(
            sourceID: sourceID,
            clientID: clientID,
            kind: kind,
            url: url,
            trust: trust,
            allowsCleanup: trust.allowsCleanup
        )
    }

    @discardableResult
    private func writeTextFile(relativeToHome relativePath: String, content: String) throws -> URL {
        let url = sandbox.homeURL.appendingPathComponent(relativePath, isDirectory: false)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(content.utf8).write(to: url)
        return url.standardizedFileURL
    }

    // MARK: - 1. Direct-Children-Only Enumeration & Source Statuses

    func testDirectChildrenOnlySkipsRegularFilesAndReportsSourceStatuses() throws {
        let skillsDir = try sandbox.createDirectory(relativeToHome: ".claude/skills")
        // Stray regular files at root level must be skipped
        try writeTextFile(relativeToHome: ".claude/skills/.DS_Store", content: "junk")
        try writeTextFile(relativeToHome: ".claude/skills/README.md", content: "# Notes")
        // Real skill directory with a nested subdirectory (nested dir must NOT become its own entity)
        try writeTextFile(relativeToHome: ".claude/skills/alpha/SKILL.md", content: "---\nname: alpha\n---\n")
        try writeTextFile(relativeToHome: ".claude/skills/alpha/nested-sub/SKILL.md", content: "---\nname: nested\n---\n")

        // Empty existing directory (only stray regular file) -> .empty
        try writeTextFile(relativeToHome: ".cursor/skills/.DS_Store", content: "junk")

        let populatedSource = makeSource(sourceID: "src-claude", clientID: "claude-code", relativePath: ".claude/skills")
        let emptyExistingSource = makeSource(sourceID: "src-cursor", clientID: "cursor", relativePath: ".cursor/skills")
        let missingSource = makeSource(sourceID: "src-missing", clientID: "codex", relativePath: ".codex/skills")
        let mcpSource = makeSource(sourceID: "src-mcp", clientID: "claude-code", relativePath: ".claude.json", kind: .mcpConfig)

        let output = SkillInventoryScanner.scan(
            sources: [populatedSource, emptyExistingSource, missingSource, mcpSource],
            platform: platform
        )

        XCTAssertEqual(output.entities.count, 1)
        XCTAssertEqual(output.entities.first?.name, "alpha")
        XCTAssertEqual(output.entities.first?.path, PlatformPath.normalize(skillsDir.appendingPathComponent("alpha")))
        XCTAssertEqual(output.unlinkedMounts.count, 0)

        XCTAssertEqual(output.sourceStatuses["src-claude"], .ok)
        XCTAssertEqual(output.sourceStatuses["src-cursor"], .empty)
        XCTAssertEqual(output.sourceStatuses["src-missing"], .empty)
        XCTAssertNil(output.sourceStatuses["src-mcp"])
    }

    // MARK: - 2. Real Directory Entity, Frontmatter (4 KiB Cap), Fallback Name & Deterministic ID

    func testRealDirectoryEntityParsesFrontmatterWith4KiBCapAndFallsBackToDirName() throws {
        // Skill 1: valid frontmatter with name, description, version
        try writeTextFile(
            relativeToHome: ".claude/skills/my-dir/SKILL.md",
            content: """
            ---
            name: "Custom Skill Name"
            description: 'Helps with code reviews'
            version: 1.2.3
            ---
            # Body
            """
        )

        // Skill 2: no SKILL.md -> fallback to directory name
        try writeTextFile(relativeToHome: ".claude/skills/fallback-skill/notes.txt", content: "hello")

        // Skill 3: frontmatter where version appears past the 4 KiB read cap -> version must not be parsed
        let padding = String(repeating: "a", count: 4200)
        try writeTextFile(
            relativeToHome: ".claude/skills/capped-skill/SKILL.md",
            content: "---\nname: Capped Skill\ndescription: \(padding)\nversion: 9.9.9\n---\n"
        )

        let source = makeSource(sourceID: "src-claude", clientID: "claude-code", relativePath: ".claude/skills")
        let output = SkillInventoryScanner.scan(sources: [source], platform: platform)

        XCTAssertEqual(output.entities.count, 3)

        let byPath = Dictionary(uniqueKeysWithValues: output.entities.map { (URL(fileURLWithPath: $0.path).lastPathComponent, $0) })

        let skill1 = try XCTUnwrap(byPath["my-dir"])
        let expectedIdentity = try platform.identity(at: sandbox.homeURL.appendingPathComponent(".claude/skills/my-dir"))
        XCTAssertEqual(skill1.entityKey, SkillEntityKey(volumeID: expectedIdentity.volumeID, fileID: expectedIdentity.fileID, fileIDHigh: expectedIdentity.fileIDHigh))
        XCTAssertEqual(skill1.name, "Custom Skill Name")
        XCTAssertEqual(skill1.description, "Helps with code reviews")
        XCTAssertEqual(skill1.version, "1.2.3")
        let expectedEntryID = CoreSHA256.hexDigest(of: Data("skill|claude-code|\(skill1.path)".utf8))
        XCTAssertEqual(skill1.entryID, expectedEntryID)

        let skill2 = try XCTUnwrap(byPath["fallback-skill"])
        XCTAssertEqual(skill2.name, "fallback-skill")
        XCTAssertNil(skill2.description)
        XCTAssertNil(skill2.version)

        let skill3 = try XCTUnwrap(byPath["capped-skill"])
        // Because closing `---` is past 4 KiB, frontmatter is unclosed within 4 KiB cap; version 9.9.9 must not be read.
        XCTAssertNil(skill3.version)
    }

    // MARK: - 3. Symlink Resolution: 1-Hop Mount, Dangling, 2-Hop Chain, Symlinked Ancestor

    func testSymlinkResolutionOneHopDanglingTwoHopAndSymlinkedAncestor() throws {
        // Real skill in ~/.agents/skills/shared-skill
        let realSkillURL = try sandbox.createDirectory(relativeToHome: ".agents/skills/shared-skill")
        try writeTextFile(relativeToHome: ".agents/skills/shared-skill/SKILL.md", content: "---\nname: shared-skill\n---\n")

        // Create ~/.claude/skills directory
        let claudeSkillsURL = try sandbox.createDirectory(relativeToHome: ".claude/skills")

        // 1-hop relative symlink: ~/.claude/skills/shared-skill -> ../../.agents/skills/shared-skill
        let oneHopLink = claudeSkillsURL.appendingPathComponent("shared-skill")
        try FileManager.default.createSymbolicLink(
            atPath: oneHopLink.path,
            withDestinationPath: "../../.agents/skills/shared-skill"
        )

        // Dangling symlink: ~/.claude/skills/ghost -> ../../.agents/skills/does-not-exist
        let danglingLink = claudeSkillsURL.appendingPathComponent("ghost")
        try FileManager.default.createSymbolicLink(
            atPath: danglingLink.path,
            withDestinationPath: "../../.agents/skills/does-not-exist"
        )

        // 2-hop symlink chain: ~/.claude/skills/two-hop -> ../../.claude/skills/shared-skill (which is itself a symlink)
        let twoHopLink = claudeSkillsURL.appendingPathComponent("two-hop")
        try FileManager.default.createSymbolicLink(
            atPath: twoHopLink.path,
            withDestinationPath: "shared-skill"
        )

        // Symlinked ancestor below home: ~/.link-parent -> .agents/skills, then ~/.claude/skills/via-ancestor -> ../../.link-parent/shared-skill
        let linkParent = sandbox.homeURL.appendingPathComponent(".link-parent")
        try FileManager.default.createSymbolicLink(
            atPath: linkParent.path,
            withDestinationPath: ".agents/skills"
        )
        let ancestorSymlinkMount = claudeSkillsURL.appendingPathComponent("via-ancestor")
        try FileManager.default.createSymbolicLink(
            atPath: ancestorSymlinkMount.path,
            withDestinationPath: "../../.link-parent/shared-skill"
        )

        // Put claude source BEFORE agents source to verify order-independent mount attachment
        let claudeSource = makeSource(sourceID: "src-claude", clientID: "claude-code", relativePath: ".claude/skills")
        let agentsSource = makeSource(sourceID: "src-agents", clientID: "agents", relativePath: ".agents/skills")

        let output = SkillInventoryScanner.scan(
            sources: [claudeSource, agentsSource],
            platform: platform
        )

        XCTAssertEqual(output.entities.count, 1)
        let entity = try XCTUnwrap(output.entities.first)
        XCTAssertEqual(entity.name, "shared-skill")
        XCTAssertEqual(entity.mounts.count, 1)
        XCTAssertEqual(entity.dependentMountCount, 1)

        let mount = try XCTUnwrap(entity.mounts.first)
        XCTAssertEqual(mount.clientID, "claude-code")
        XCTAssertEqual(mount.path, PlatformPath.normalize(oneHopLink))
        XCTAssertEqual(mount.targetPath, PlatformPath.normalize(realSkillURL))

        let unlinkedByName = Dictionary(uniqueKeysWithValues: output.unlinkedMounts.map { ($0.name, $0) })
        XCTAssertEqual(unlinkedByName.count, 3)
        XCTAssertEqual(unlinkedByName["ghost"]?.kind, .dangling)
        XCTAssertEqual(unlinkedByName["two-hop"]?.kind, .unresolved)
        XCTAssertEqual(unlinkedByName["via-ancestor"]?.kind, .unresolved)
    }

    // MARK: - 4. Content Hash Includes Regular Files and Child Symlink Targets

    func testContentHashIncludesChildSymlinkReadLinkTargets() throws {
        // Copy A and Copy B have identical regular files AND identical child symlink target
        // Copy C has identical regular files, but its internal child symlink points to a different target
        for dir in ["copy-a", "copy-b", "copy-c"] {
            try writeTextFile(relativeToHome: ".claude/skills/\(dir)/SKILL.md", content: "---\nname: same\n---\n")
            try writeTextFile(relativeToHome: ".claude/skills/\(dir)/scripts/run.sh", content: "echo ok\n")
        }

        let linkA = sandbox.homeURL.appendingPathComponent(".claude/skills/copy-a/ref")
        let linkB = sandbox.homeURL.appendingPathComponent(".claude/skills/copy-b/ref")
        let linkC = sandbox.homeURL.appendingPathComponent(".claude/skills/copy-c/ref")
        try FileManager.default.createSymbolicLink(atPath: linkA.path, withDestinationPath: "scripts/run.sh")
        try FileManager.default.createSymbolicLink(atPath: linkB.path, withDestinationPath: "scripts/run.sh")
        try FileManager.default.createSymbolicLink(atPath: linkC.path, withDestinationPath: "SKILL.md")

        let source = makeSource(sourceID: "src-claude", clientID: "claude-code", relativePath: ".claude/skills")
        let output = SkillInventoryScanner.scan(sources: [source], platform: platform)

        let byDir = Dictionary(uniqueKeysWithValues: output.entities.map { (URL(fileURLWithPath: $0.path).lastPathComponent, $0) })
        let a = try XCTUnwrap(byDir["copy-a"])
        let b = try XCTUnwrap(byDir["copy-b"])
        let c = try XCTUnwrap(byDir["copy-c"])

        XCTAssertEqual(a.contentHash, b.contentHash)
        XCTAssertNotEqual(a.contentHash, c.contentHash)
        XCTAssertEqual(a.fileCount, 3) // SKILL.md + scripts/run.sh + ref symlink
    }

    // MARK: - 5. Reclaimable vs Shared Bytes via Hard Link Count

    func testReclaimableVsSharedBytesViaLinkCount() throws {
        // Unique file (linkCount == 1): 120 bytes
        try sandbox.createFile(relativeToHome: ".claude/skills/linked-skill/unique.bin", byteCount: 120)

        // Hard-linked file (linkCount == 2): 500 bytes
        let original = try sandbox.createFile(relativeToHome: "shared-blob.bin", byteCount: 500)
        let hardLink = sandbox.homeURL.appendingPathComponent(".claude/skills/linked-skill/shared.bin")
        try sandbox.createHardLink(at: hardLink, to: original)

        let source = makeSource(sourceID: "src-claude", clientID: "claude-code", relativePath: ".claude/skills")
        let output = SkillInventoryScanner.scan(sources: [source], platform: platform)

        let entity = try XCTUnwrap(output.entities.first)
        XCTAssertEqual(entity.reclaimableBytes, 120)
        XCTAssertEqual(entity.sharedBytes, 500)
        XCTAssertEqual(entity.sizeBytes, 620)
        XCTAssertEqual(entity.fileCount, 2)
    }

    // MARK: - 6. ~/.agents/.skill-lock.json Marks Matching Entities Under ~/.agents/skills

    func testSkillLockJsonMarksOnlyMatchingAgentsEntitiesAsManagedByLock() throws {
        // Write ~/.agents/.skill-lock.json
        let lockJSON = """
        {
          "version": 1,
          "skills": {
            "locked-skill": {
              "source": "github:example/locked-skill",
              "hash": "abc123"
            }
          }
        }
        """
        try writeTextFile(relativeToHome: ".agents/.skill-lock.json", content: lockJSON)

        // Under ~/.agents/skills: one locked, one unlocked
        try writeTextFile(relativeToHome: ".agents/skills/locked-skill/SKILL.md", content: "---\nname: locked-skill\n---\n")
        try writeTextFile(relativeToHome: ".agents/skills/unlocked-skill/SKILL.md", content: "---\nname: unlocked-skill\n---\n")

        // Under ~/.claude/skills: same name "locked-skill", but NOT under ~/.agents/skills -> must be managedByLock = false
        try writeTextFile(relativeToHome: ".claude/skills/locked-skill/SKILL.md", content: "---\nname: locked-skill\n---\n")

        let agentsSource = makeSource(sourceID: "src-agents", clientID: "agents", relativePath: ".agents/skills")
        let claudeSource = makeSource(sourceID: "src-claude", clientID: "claude-code", relativePath: ".claude/skills")

        let output = SkillInventoryScanner.scan(sources: [agentsSource, claudeSource], platform: platform)

        let agentsLocked = output.entities.first { $0.clientID == "agents" && $0.name == "locked-skill" }
        let agentsUnlocked = output.entities.first { $0.clientID == "agents" && $0.name == "unlocked-skill" }
        let claudeSameName = output.entities.first { $0.clientID == "claude-code" && $0.name == "locked-skill" }

        XCTAssertEqual(agentsLocked?.managedByLock, true)
        XCTAssertEqual(agentsUnlocked?.managedByLock, false)
        XCTAssertEqual(claudeSameName?.managedByLock, false)
    }

    // MARK: - 7. Unreadable Source Status & External Mount Target

    func testUnreadableSourceStatusAndMultipleMountsToExternalTarget() throws {
        // External skill dir outside any declared skillsRoot
        let externalDir = try sandbox.createDirectory(relativeToHome: "dev/ext-skill")
        try writeTextFile(relativeToHome: "dev/ext-skill/SKILL.md", content: "---\nname: external-skill\n---\n")

        let claudeSkills = try sandbox.createDirectory(relativeToHome: ".claude/skills")
        let cursorSkills = try sandbox.createDirectory(relativeToHome: ".cursor/skills")
        try FileManager.default.createSymbolicLink(
            atPath: claudeSkills.appendingPathComponent("ext-skill").path,
            withDestinationPath: "../../dev/ext-skill"
        )
        try FileManager.default.createSymbolicLink(
            atPath: cursorSkills.appendingPathComponent("ext-skill").path,
            withDestinationPath: "../../dev/ext-skill"
        )

        let unreadableURL = sandbox.homeURL.appendingPathComponent(".codex/skills", isDirectory: true)
        let unreadableNorm = PlatformPath.normalize(unreadableURL)

        let customPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: sandbox.homeURL,
            userDataDirectory: sandbox.rootURL.appendingPathComponent("UserData", isDirectory: true),
            identityOverride: { url in
                if PlatformPath.normalize(url) == unreadableNorm {
                    throw PlatformFileError.accessDenied(unreadableNorm)
                }
                return nil
            }
        )

        let claudeSource = makeSource(sourceID: "src-claude", clientID: "claude-code", relativePath: ".claude/skills")
        let cursorSource = makeSource(sourceID: "src-cursor", clientID: "cursor", relativePath: ".cursor/skills")
        let unreadableSource = makeSource(sourceID: "src-codex", clientID: "codex", relativePath: ".codex/skills")

        let output = SkillInventoryScanner.scan(
            sources: [claudeSource, cursorSource, unreadableSource],
            platform: customPlatform
        )
        let reversedOutput = SkillInventoryScanner.scan(
            sources: [cursorSource, claudeSource, unreadableSource],
            platform: customPlatform
        )

        XCTAssertEqual(output.sourceStatuses["src-codex"], .unreadable)
        XCTAssertEqual(output.sourceStatuses["src-claude"], .ok)
        XCTAssertEqual(output.sourceStatuses["src-cursor"], .ok)

        XCTAssertEqual(output.entities.count, 1)
        let extEntity = try XCTUnwrap(output.entities.first)
        XCTAssertEqual(extEntity.name, "external-skill")
        XCTAssertEqual(extEntity.path, PlatformPath.normalize(externalDir))
        XCTAssertFalse(extEntity.allowsCleanup)
        XCTAssertEqual(extEntity.mounts.count, 2)
        XCTAssertEqual(extEntity.dependentMountCount, 2)

        // Order-independent external entity synthesis regardless of input sources order
        XCTAssertEqual(output.entities, reversedOutput.entities)
        XCTAssertEqual(extEntity.clientID, "claude-code")
        XCTAssertEqual(extEntity.sourceID, "src-claude")
    }

    // MARK: - 8. managedByLock Matches Canonicalized Home Directory

    func testManagedByLockMatchesCanonicalizedHomeDirectory() throws {
        // Create a symlinked home alias pointing to sandbox.homeURL so homeDirectory != resolveSymlinks(homeDirectory)
        let homeAlias = sandbox.rootURL.appendingPathComponent("HomeAlias", isDirectory: true)
        try FileManager.default.createSymbolicLink(at: homeAlias, withDestinationURL: sandbox.homeURL)

        let lockJSON = """
        {
          "skills": {
            "canon-locked": {}
          }
        }
        """
        try writeTextFile(relativeToHome: ".agents/.skill-lock.json", content: lockJSON)
        try writeTextFile(relativeToHome: ".agents/skills/canon-locked/SKILL.md", content: "---\nname: canon-locked\n---\n")

        let aliasPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: homeAlias,
            userDataDirectory: sandbox.rootURL.appendingPathComponent("UserData", isDirectory: true)
        )

        // Pass the canonicalized (resolved) path for ~/.agents/skills
        let resolvedAgentsSkills = aliasPlatform.resolveSymlinks(at: homeAlias)
            .appendingPathComponent(".agents/skills", isDirectory: true)
        let agentsSource = ResolvedInventorySource(
            sourceID: "src-agents-resolved",
            clientID: "agents",
            kind: .skillsRoot,
            url: resolvedAgentsSkills,
            trust: .builtIn,
            allowsCleanup: true
        )

        let output = SkillInventoryScanner.scan(sources: [agentsSource], platform: aliasPlatform)
        let entity = try XCTUnwrap(output.entities.first)
        XCTAssertEqual(entity.name, "canon-locked")
        XCTAssertTrue(entity.managedByLock)
    }

    // MARK: - 9. Frontmatter metadata.requires.bins

    func testParseRequiresBinsReadsInlineArrayUnderMetadataRequires() {
        let bins = SkillInventoryScanner.parseRequiresBins(frontmatterLines: [
            "name: lark-approval",
            "description: X",
            "metadata:",
            "  requires:",
            "    bins: [\"lark-cli\", 'other-cli']",
            "  cliHelp: \"lark-cli approval --help\"",
        ])
        XCTAssertEqual(bins, ["lark-cli", "other-cli"])
    }

    func testParseRequiresBinsIgnoresOtherShapes() {
        XCTAssertEqual(SkillInventoryScanner.parseRequiresBins(frontmatterLines: ["requires:", "  bins: [\"x\"]"]), [])
        XCTAssertEqual(SkillInventoryScanner.parseRequiresBins(frontmatterLines: ["metadata:", "  bins: [\"not-under-requires\"]"]), [])
        XCTAssertEqual(SkillInventoryScanner.parseRequiresBins(frontmatterLines: ["metadata:", "  requires:", "    bins:", "      - a"]), [])
        XCTAssertEqual(SkillInventoryScanner.parseRequiresBins(frontmatterLines: ["metadata:", "  requires:", "    bins: []"]), [])
        XCTAssertEqual(SkillInventoryScanner.parseRequiresBins(frontmatterLines: ["metadata:", "  requires:", "    bins: [\"/usr/bin/x\", \"a\\\\b\", \"ok\"]"]), ["ok"])
        XCTAssertEqual(SkillInventoryScanner.parseRequiresBins(frontmatterLines: ["metadata:", "  requires:", "    bins: # comment"]), [])
        XCTAssertEqual(SkillInventoryScanner.parseRequiresBins(frontmatterLines: ["metadata:", "  requires:", "    bins: [\"lark-cli\"] # optional"]), ["lark-cli"])
        XCTAssertEqual(SkillInventoryScanner.parseRequiresBins(frontmatterLines: ["metadata:", "  requires:", "    bins: lark-cli"]), [])
        XCTAssertEqual(SkillInventoryScanner.parseRequiresBins(frontmatterLines: []), [])
    }

    func testScanExposesRequiresBinsByEntryID() throws {
        let skillDir = try sandbox.createDirectory(relativeToHome: ".agents/skills/lark-thing")
        try Data("""
        ---
        name: lark-thing
        metadata:
          requires:
            bins: ["lark-cli"]
        ---
        # body
        """.utf8).write(to: skillDir.appendingPathComponent("SKILL.md"))
        let source = ResolvedInventorySource(
            sourceID: "s1", clientID: "agents", kind: .skillsRoot,
            url: sandbox.homeURL.appendingPathComponent(".agents/skills", isDirectory: true),
            trust: .builtIn, allowsCleanup: true
        )
        let output = SkillInventoryScanner.scan(sources: [source], platform: platform)
        XCTAssertEqual(output.entities.count, 1)
        XCTAssertEqual(output.requiresBinsByEntryID[output.entities[0].entryID], ["lark-cli"])
        XCTAssertEqual(output.entities[0].depsMissing, [], "scanner 本身不探测，depsMissing 保持空")
    }

    // MARK: - 10. Symlinked-Ancestor Roots Never Emit Duplicate-Inode Entities

    func testSymlinkedClientRootNeverProducesDuplicateInodeEntities() throws {
        #if os(Windows)
        throw XCTSkip("POSIX symlinked ancestor test")
        #else
        let claudeDir = try sandbox.createDirectory(relativeToHome: ".claude")
        try writeTextFile(relativeToHome: ".claude/skills/solo/SKILL.md", content: "---\nname: solo\n---\n# Solo\n")
        let cursorLink = sandbox.homeURL.appendingPathComponent(".cursor", isDirectory: false)
        try FileManager.default.createSymbolicLink(atPath: cursorLink.path, withDestinationPath: claudeDir.path)

        let claudeSource = makeSource(sourceID: "src-claude", clientID: "claude-code", relativePath: ".claude/skills")
        let cursorSource = makeSource(sourceID: "src-cursor", clientID: "cursor", relativePath: ".cursor/skills")

        let output = SkillInventoryScanner.scan(
            sources: [claudeSource, cursorSource],
            platform: platform
        )

        XCTAssertEqual(output.entities.count, 1, "Same physical directory inode must never be emitted twice")

        let snapshot = SkillDedupePlanner.plan(
            scan: output,
            sources: [claudeSource, cursorSource],
            platform: .macos,
            keepRule: .keepAgents
        )
        XCTAssertFalse(snapshot.skillGroups.contains { $0.kind == .duplicateCopies })
        XCTAssertTrue(snapshot.skillEntities.allSatisfy { !$0.removable })
        #endif
    }

    // MARK: - 11. Streaming CoreSHA256.Hasher Parity

    func testStreamingCoreSHA256HasherMatchesOneShotDigest() {
        let payload = Data((0..<200_000).map { UInt8($0 & 0xFF) })
        let expected = CoreSHA256.hexDigest(of: payload)

        var hasher = CoreSHA256.Hasher()
        var offset = 0
        let chunkSizes = [1, 7, 63, 64, 65, 4096, 65536]
        var idx = 0
        while offset < payload.count {
            let size = min(chunkSizes[idx % chunkSizes.count], payload.count - offset)
            hasher.update(payload.subdata(in: offset..<(offset + size)))
            offset += size
            idx += 1
        }
        XCTAssertEqual(hasher.finalizeHex(), expected)
    }

    // MARK: - 12. External Symlinks to Protected Directories Are Blocked

    func testExternalSymlinkToProtectedDirectoryIsBlockedAndNotScanned() throws {
        #if os(Windows)
        throw XCTSkip("POSIX symlink escape test")
        #else
        let skillsRoot = try sandbox.createDirectory(relativeToHome: ".claude/skills")
        let sshDir = try sandbox.createDirectory(relativeToHome: ".ssh")
        _ = try sandbox.createFile(relativeToHome: ".ssh/id_ed25519", byteCount: 64)

        let sshEscapeLink = skillsRoot.appendingPathComponent("escape-ssh", isDirectory: false)
        try FileManager.default.createSymbolicLink(atPath: sshEscapeLink.path, withDestinationPath: sshDir.path)

        let homeEscapeLink = skillsRoot.appendingPathComponent("escape-home", isDirectory: false)
        try FileManager.default.createSymbolicLink(atPath: homeEscapeLink.path, withDestinationPath: sandbox.homeURL.path)

        let source = makeSource(sourceID: "src-claude", clientID: "claude-code", relativePath: ".claude/skills")
        let output = SkillInventoryScanner.scan(
            sources: [source],
            platform: platform,
            safetyGuard: SafetyGuard(platform: platform, homeDirectory: sandbox.homeURL)
        )

        XCTAssertTrue(output.entities.isEmpty, "External symlinks to ~/.ssh or ~ must never be scanned as entities")
        XCTAssertEqual(Set(output.unlinkedMounts.map(\.name)), ["escape-ssh", "escape-home"])
        XCTAssertTrue(output.unlinkedMounts.allSatisfy { $0.kind == .unresolved })
        #endif
    }
}
