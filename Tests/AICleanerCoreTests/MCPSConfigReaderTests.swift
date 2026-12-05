import XCTest
@testable import AICleanerCore

final class MCPSConfigReaderTests: XCTestCase {
    private var sandbox: TestSandbox!
    private var platform: SandboxPlatformAdapter!

    override func setUpWithError() throws {
        sandbox = try TestSandbox()
        platform = SandboxPlatformAdapter(wrapping: HostPlatformAdapter.shared, platform: .macos, homeDirectory: sandbox.homeURL)
    }

    override func tearDown() {
        sandbox.cleanup()
        sandbox = nil
        platform = nil
    }

    private func makeSource(_ relativePath: String, format: MCPConfigFormat, servers: [String]) throws -> ResolvedInventorySource {
        ResolvedInventorySource(
            sourceID: "src-test",
            clientID: "claude-code",
            kind: .mcpConfig,
            url: sandbox.homeURL.appendingPathComponent(relativePath),
            format: format,
            servers: servers,
            trust: .builtIn,
            allowsCleanup: true
        )
    }

    private func write(_ relativePath: String, _ text: String) throws {
        let url = sandbox.homeURL.appendingPathComponent(relativePath)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(text.utf8).write(to: url)
    }

    func testParsesTopLevelMCPServersAndRedactsArgsAndEnv() throws {
        try write(".claude/mcp.json", """
        {"mcpServers": {
          "fetch": {"command": "uvx", "args": ["mcp-server-fetch"], "env": {"TOKEN": "should-never-leak", "HOME": "/Users/x"}},
          "api": {"command": "node", "args": ["--token=abc123", "--api-key", "xyz789", "-y", "server.js", "Bearer qqq", "--app", "desktop"]}
        }}
        """)
        let out = MCPSConfigReader.read(source: try makeSource(".claude/mcp.json", format: .json, servers: ["mcpServers"]), platform: platform)
        XCTAssertEqual(out.status, .ok)
        XCTAssertEqual(out.servers.map(\.name), ["api", "fetch"])
        let fetch = try XCTUnwrap(out.servers.first { $0.name == "fetch" })
        XCTAssertEqual(fetch.command, "uvx")
        XCTAssertEqual(fetch.args, ["mcp-server-fetch"])
        XCTAssertEqual(fetch.envKeys, ["HOME", "TOKEN"])
        XCTAssertEqual(fetch.transport, .stdio)
        let encoded = String(data: try JSONEncoder().encode(fetch), encoding: .utf8) ?? ""
        XCTAssertFalse(encoded.contains("should-never-leak"), "env 值不得出现在条目里")
        XCTAssertEqual(fetch.status, .unknown)
        XCTAssertNil(fetch.statusReason)
        XCTAssertFalse(fetch.commandOutsidePath)
        let api = try XCTUnwrap(out.servers.first { $0.name == "api" })
        XCTAssertEqual(api.args, ["--token=<redacted>", "--api-key", "<redacted>", "-y", "server.js", "Bearer <redacted>", "--app", "desktop"])
        XCTAssertEqual(api.envKeys, [])
    }

    func testProjectsWildcardYieldsProjectScopeAndPath() throws {
        try write(".claude.json", """
        {"mcpServers": {"user-srv": {"command": "npx"}},
         "projects": {"/Users/x/proj-a": {"mcpServers": {"p1": {"command": "npx"}}}, "/Users/x/proj-b": {"allowedTools": []}}}
        """)
        let out = MCPSConfigReader.read(source: try makeSource(".claude.json", format: .json, servers: ["mcpServers", "projects.*.mcpServers"]), platform: platform)
        XCTAssertEqual(out.servers.map(\.name), ["p1", "user-srv"])
        let p1 = try XCTUnwrap(out.servers.first { $0.name == "p1" })
        XCTAssertEqual(p1.scope, "project")
        XCTAssertEqual(p1.projectPath, "/Users/x/proj-a")
        XCTAssertEqual(try XCTUnwrap(out.servers.first { $0.name == "user-srv" }).scope, "user")
        XCTAssertNotEqual(p1.entryID, out.servers[1].entryID)
    }

    func testArrayCommandBecomesArgv() throws {
        try write("opencode.json", #"{"mcp": {"pencil": {"command": ["/Applications/Pen.app/bin", "--app", "desktop"], "enabled": true, "type": "local"}}}"#)
        let out = MCPSConfigReader.read(source: try makeSource("opencode.json", format: .jsonc, servers: ["mcp"]), platform: platform)
        let pencil = try XCTUnwrap(out.servers.first)
        XCTAssertEqual(pencil.command, "/Applications/Pen.app/bin")
        XCTAssertEqual(pencil.args, ["--app", "desktop"])
        XCTAssertEqual(pencil.transport, .stdio)
        XCTAssertNil(pencil.statusReason)
    }

    func testDisabledFlagIsCarriedAsStatusReason() throws {
        try write("wb.json", #"{"mcpServers": {"off": {"command": "npx", "disabled": true}, "off2": {"url": "https://h/mcp", "enabled": false}, "on": {"command": "npx", "enabled": true}}}"#)
        let out = MCPSConfigReader.read(source: try makeSource("wb.json", format: .json, servers: ["mcpServers"]), platform: platform)
        XCTAssertEqual(out.servers.map(\.name), ["off", "off2", "on"])
        XCTAssertEqual(out.servers[0].statusReason, "disabled")
        XCTAssertEqual(out.servers[1].statusReason, "disabled")
        XCTAssertNil(out.servers[2].statusReason)
    }

    func testURLEntryIsHTTPOrSSEAndRedacted() throws {
        try write("m.json", """
        {"mcpServers": {
          "a": {"url": "https://user:pw@host.example.com/mcp?token=abc&x=1", "headers": {"Authorization": "Bearer x", "X-Api-Key": "k"}},
          "b": {"type": "sse", "url": "https://h.example.com/sse"},
          "c": {"url": "https://plain.example.com/mcp"}
        }}
        """)
        let out = MCPSConfigReader.read(source: try makeSource("m.json", format: .json, servers: ["mcpServers"]), platform: platform)
        let a = try XCTUnwrap(out.servers.first { $0.name == "a" })
        XCTAssertEqual(a.transport, .http)
        XCTAssertEqual(a.url, "https://<redacted>@host.example.com/mcp?token=<redacted>&x=<redacted>")
        XCTAssertEqual(a.headerKeys, ["Authorization", "X-Api-Key"])
        XCTAssertEqual(a.envKeys, [])
        XCTAssertEqual(try XCTUnwrap(out.servers.first { $0.name == "b" }).transport, .sse)
        XCTAssertEqual(try XCTUnwrap(out.servers.first { $0.name == "c" }).url, "https://plain.example.com/mcp")
    }

    func testJSONCStripHandlesCommentsTrailingCommasAndStringSlashes() throws {
        let stripped = MCPSConfigReader.stripJSONC("""
        {
          // line comment
          "mcp": { /* block */ "a": {"command": "https://example.com//x", }, },
        }
        """)
        let obj = try JSONSerialization.jsonObject(with: Data(stripped.utf8)) as! [String: Any]
        let m = obj["mcp"] as! [String: Any]
        XCTAssertEqual((m["a"] as! [String: Any])["command"] as? String, "https://example.com//x")
    }

    func testRedactArgsPreservesPackageSpecsPlaceholdersAndPaths() {
        XCTAssertEqual(
            MCPSConfigReader.redactArgs(["-y", "chrome-devtools-mcp@latest", "@scope/pkg@1.2.0", "${HOME}/x", "./rel", "--flag", "value"]),
            ["-y", "chrome-devtools-mcp@latest", "@scope/pkg@1.2.0", "${HOME}/x", "./rel", "--flag", "value"]
        )
        XCTAssertEqual(MCPSConfigReader.redactArgs(["--password=hunter2"]), ["--password=<redacted>"])
        XCTAssertEqual(MCPSConfigReader.redactArgs(["--api-key=abc"]), ["--api-key=<redacted>"])
        XCTAssertEqual(MCPSConfigReader.redactArgs(["-p", "--token", "next-is-secret"]), ["-p", "--token", "<redacted>"])
        XCTAssertEqual(MCPSConfigReader.redactArgs(["--token", "--other"]), ["--token", "--other"])
        XCTAssertEqual(MCPSConfigReader.redactArgs(["github_pat_XXXXXXXXXXXXXXXXXXXXXXXX"]), ["<redacted>"])
        XCTAssertEqual(MCPSConfigReader.redactArgs(["sk-" + String(repeating: "A", count: 3) + "_" + String(repeating: "0", count: 3) + "-" + String(repeating: "x", count: 16)]), ["<redacted>"])
        XCTAssertEqual(MCPSConfigReader.redactArgs(["sk-short"]), ["sk-short"])
        XCTAssertEqual(MCPSConfigReader.redactArgs(["a-32-char-string-that-is-not-a-secret"]), ["a-32-char-string-that-is-not-a-secret"])
    }

    func testMissingFileIsUnreadableAndMalformedIsParseError() throws {
        let missing = MCPSConfigReader.read(source: try makeSource("nope.json", format: .json, servers: ["mcpServers"]), platform: platform)
        XCTAssertEqual(missing.status, .unreadable)
        XCTAssertTrue(missing.servers.isEmpty)
        try write("bad.json", "{not json")
        let bad = MCPSConfigReader.read(source: try makeSource("bad.json", format: .json, servers: ["mcpServers"]), platform: platform)
        XCTAssertEqual(bad.status, .parseError)
        XCTAssertTrue(bad.servers.isEmpty)
    }

    func testExpressionNotFoundIsEmpty() throws {
        try write("x.json", #"{"other": {}}"#)
        let out = MCPSConfigReader.read(source: try makeSource("x.json", format: .json, servers: ["mcpServers"]), platform: platform)
        XCTAssertEqual(out.status, .empty)
        XCTAssertTrue(out.servers.isEmpty)
    }

    func testEntryWithoutCommandOrURLIsDropped() throws {
        try write("d.json", #"{"mcpServers": {"ghost": {"type": "stdio"}, "ok": {"command": "npx"}}}"#)
        let out = MCPSConfigReader.read(source: try makeSource("d.json", format: .json, servers: ["mcpServers"]), platform: platform)
        XCTAssertEqual(out.servers.map(\.name), ["ok"])
    }
}
