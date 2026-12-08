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

    // 回归：`URLComponents(string:)` 对畸形 URL 返回 nil 时，必须 fail closed（返回保守掩码），绝不能原样放行 userinfo / query。
    func testRedactURLFailsClosedOnMalformedURL() throws {
        // 审查给出的 `…#[` 在 macOS 26 / Swift 6.2.3 的 Foundation 上 *可以* 被 URLComponents 解析（走正常脱敏路径），
        // 因此不能触发 fail-open 分支；未闭合的 IPv6 方括号才能让 URLComponents(string:) 返回 nil。
        let malformed = "https://user:pw@[not-ipv6/mcp?token=abc123"
        // 前置条件：该输入确实让 URLComponents 解析失败（否则本测试不构成回归保护）。
        XCTAssertNil(URLComponents(string: malformed), "fixture 必须是 URLComponents 无法解析的 URL")
        let redacted = MCPSConfigReader.redactURL(malformed)
        XCTAssertNotEqual(redacted, malformed, "畸形 URL 绝不能原样放行")
        XCTAssertFalse(redacted.contains("pw"), "userinfo 密码不得泄漏")
        XCTAssertFalse(redacted.contains("abc123"), "query token 不得泄漏")

        // 审查者提供的原始输入也一并覆盖：无论 URLComponents 能否解析，都不得泄漏。
        let reviewerInput = "https://user:pw@host/mcp?token=abc123#["
        let reviewerOut = MCPSConfigReader.redactURL(reviewerInput)
        XCTAssertFalse(reviewerOut.contains("pw"), "userinfo 密码不得泄漏")
        XCTAssertFalse(reviewerOut.contains("abc123"), "query token 不得泄漏")

        // 端到端：同一畸形 URL 经完整 read 路径进入 MCPServerEntry.url 时同样不得等于原始输入。
        try write("malformed.json", #"{"mcpServers": {"bad": {"url": "<RAW>"}}}"#.replacingOccurrences(of: "<RAW>", with: malformed))
        let out = MCPSConfigReader.read(source: try makeSource("malformed.json", format: .json, servers: ["mcpServers"]), platform: platform)
        let bad = try XCTUnwrap(out.servers.first { $0.name == "bad" })
        XCTAssertNotEqual(bad.url, malformed, "MCPServerEntry.url 不得等于原始畸形输入")
        XCTAssertFalse(bad.url?.contains("pw") ?? false)
        XCTAssertFalse(bad.url?.contains("abc123") ?? false)
    }

    func testTOMLSubsetParsesTablesSubtablesAndMultiLineArrays() throws {
        try write(".codex/config.toml", """
        model = "gpt-5"
        [mcp_servers.chrome-devtools]
        command = "npx"
        args = ["chrome-devtools-mcp@latest"]

        [mcp_servers.pencil]
        command = "/Applications/Pen.app/Contents/Resources/bin"
        args = [
            "--app",
            "desktop",  # trailing comment
            "--agent",
        ]
        enabled = false
        cwd = "."

        [mcp_servers.node_repl]
        command = "node"
        args = []

        [mcp_servers."node_repl.env"]
        API_KEY = "must-not-leak"
        HOME = "/Users/x"

        [mcp_servers.other]
        url = "https://h.example.com/mcp"

        [mcp_servers.other.headers]
        Authorization = "Bearer x"
        """)
        let out = MCPSConfigReader.read(source: try makeSource(".codex/config.toml", format: .toml, servers: ["mcp_servers"]), platform: platform)
        XCTAssertEqual(out.status, .ok)
        XCTAssertEqual(out.servers.map(\.name), ["chrome-devtools", "node_repl", "other", "pencil"])
        let pencil = try XCTUnwrap(out.servers.first { $0.name == "pencil" })
        XCTAssertEqual(pencil.args, ["--app", "desktop", "--agent"])
        XCTAssertEqual(pencil.statusReason, "disabled")
        let nodeRepl = try XCTUnwrap(out.servers.first { $0.name == "node_repl" })
        XCTAssertEqual(nodeRepl.command, "node")
        XCTAssertEqual(nodeRepl.args, [])
        XCTAssertEqual(nodeRepl.envKeys, ["API_KEY", "HOME"])
        let other = try XCTUnwrap(out.servers.first { $0.name == "other" })
        XCTAssertEqual(other.transport, .http)
        XCTAssertEqual(other.headerKeys, ["Authorization"])
        XCTAssertNil(other.command)
        let encoded = String(data: try JSONEncoder().encode(out.servers), encoding: .utf8) ?? ""
        XCTAssertFalse(encoded.contains("must-not-leak"))
    }

    func testTOMLMalformedTableIsDroppedWithoutFailingOthers() throws {
        try write("c.toml", """
        [mcp_servers.good]
        command = "npx"
        [mcp_servers.bad]
        command = { inline = "table" }
        [mcp_servers.good2]
        command = "npx"
        [mcp_servers.dropped_array]
        args = [1, 2, "three"]
        command = "npx"
        """)
        let out = MCPSConfigReader.read(source: try makeSource("c.toml", format: .toml, servers: ["mcp_servers"]), platform: platform)
        XCTAssertEqual(out.servers.map(\.name), ["good", "good2"])
        XCTAssertEqual(out.status, .ok)
    }

    func testTOMLWithoutPrefixTableIsEmptyAndIgnoresOtherTables() throws {
        try write("c.toml", """
        model = "x"
        [tools.something]
        command = "npx"
        """)
        let out = MCPSConfigReader.read(source: try makeSource("c.toml", format: .toml, servers: ["mcp_servers"]), platform: platform)
        XCTAssertEqual(out.status, .empty)
        XCTAssertTrue(out.servers.isEmpty)
    }

    // 回归：重复的 env/headers 键（TOML 本身禁止，但用户文件可能写坏）绝不能让 `Dictionary(uniqueKeysWithValues:)` 触发运行时 trap。
    func testTOMLDuplicateSubTableKeysDoNotCrash() throws {
        try write("c.toml", """
        [mcp_servers.dup]
        command = "npx"
        [mcp_servers.dup.env]
        API_KEY = "a"
        API_KEY = "b"
        [mcp_servers.dup.headers]
        X = "1"
        X = "2"
        """)
        let out = MCPSConfigReader.read(source: try makeSource("c.toml", format: .toml, servers: ["mcp_servers"]), platform: platform)
        XCTAssertEqual(out.servers.map(\.name), ["dup"])
        XCTAssertEqual(out.servers.first?.envKeys, ["API_KEY"])
        XCTAssertEqual(out.servers.first?.headerKeys, ["X"])
    }

    // 回归：Swift 把 `\r\n` 当作单个 Character，`split(separator: "\n")` 会让整份 CRLF 文件变成"一行"而静默判为 .empty。
    func testTOMLCRLFLineEndingsParseLikeLF() throws {
        let lf = "[mcp_servers.a]\ncommand = \"npx\"\nargs = [\n  \"x\",\n]\n\n[mcp_servers.b]\ncommand = \"node\"\n"
        let crlf = lf.replacingOccurrences(of: "\n", with: "\r\n")
        try write("lf.toml", lf)
        try write("crlf.toml", crlf)
        let a = MCPSConfigReader.read(source: try makeSource("lf.toml", format: .toml, servers: ["mcp_servers"]), platform: platform)
        let b = MCPSConfigReader.read(source: try makeSource("crlf.toml", format: .toml, servers: ["mcp_servers"]), platform: platform)
        XCTAssertEqual(b.status, .ok)
        XCTAssertEqual(b.servers.map(\.name), ["a", "b"])
        XCTAssertEqual(b.servers.first?.args, ["x"])
        XCTAssertEqual(a.status, .ok, "前置条件：LF 版本本身必须解析成功，否则 CRLF 对比无意义")
        XCTAssertEqual(b.servers.map(\.entryID), a.servers.map(\.entryID), "CRLF and LF must yield identical entries")
    }

    // 回归：`#` 在 `'literal'` 字符串内是内容不是注释；双引号字符串里的撇号不得扰乱引号状态；值后的行尾注释仍要剥掉。
    func testTOMLHashInsideLiteralStringIsNotAComment() throws {
        try write("c.toml", """
        [mcp_servers.a]
        command = 'tool#notcomment'
        args = ["it's fine", 'x #y']
        """)
        let out = MCPSConfigReader.read(source: try makeSource("c.toml", format: .toml, servers: ["mcp_servers"]), platform: platform)
        XCTAssertEqual(out.servers.map(\.name), ["a"])
        XCTAssertEqual(out.servers.first?.command, "tool#notcomment")
        XCTAssertEqual(out.servers.first?.args, ["it's fine", "x #y"])

        try write("d.toml", "[mcp_servers.a]\ncommand = \"npx\" # trailing\n")
        let d = MCPSConfigReader.read(source: try makeSource("d.toml", format: .toml, servers: ["mcp_servers"]), platform: platform)
        XCTAssertEqual(d.servers.map(\.name), ["a"])
        XCTAssertEqual(d.servers.first?.command, "npx")
    }

    // 回归：含敏感词的布尔标志（如 `--use-auth`）后紧跟 `--api-key=secret` 或 `--api-key secret` 时，不得跳过后续凭据脱敏。
    func testRedactArgsDoesNotBypassRedactionAfterAdjacentBooleanSensitiveFlag() {
        XCTAssertEqual(
            MCPSConfigReader.redactArgs(["--use-auth", "--api-key=my-raw-secret", "--verbose"]),
            ["--use-auth", "--api-key=<redacted>", "--verbose"]
        )
        XCTAssertEqual(
            MCPSConfigReader.redactArgs(["--oauth", "--token", "my-raw-token", "--mode", "fast"]),
            ["--oauth", "--token", "<redacted>", "--mode", "fast"]
        )
        XCTAssertEqual(
            MCPSConfigReader.redactArgs(["--use-auth", "--verbose"]),
            ["--use-auth", "--verbose"]
        )
    }
}
