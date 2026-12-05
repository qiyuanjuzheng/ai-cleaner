# Skills & MCP Inventory M2 — MCP 盘点、失效检测与 Skill 依赖检查 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 「技能与 MCP」页面打开时就能看到每个 MCP server 的只读健康判定（`ok / warn / broken / unknown` + 原因）和每个 Skill 的 `requires.bins` 依赖是否缺失；全部数据由 `inventory.list` 一次返回，机密值永不出 sidecar。

**Architecture:** 新增四个纯 Swift Core 服务——`MCPSConfigReader`（解析 JSON / JSONC / TOML 子集并脱敏）、`CommandProbe`（`which` / `where.exe` + 候选目录白名单，按命令名缓存、带总预算）、`MCPHealthEvaluator` + `SkillDependencyChecker`（按 §4.1 判定）。`SidecarServer.listInventory()` 在 skill 扫描后、`plan` 前调用它们，把结果填进 `mcpServers[]` 与 `skillEntities[].depsMissing / depsUnknown`。协议只加两个字段（`depsUnknown[]`、`commandOutsidePath`），不新增 RPC。前端把 MCP Tab 从「即将上线」占位换成真实列表 + 徽标 + 详情，Skill 行加「依赖缺失」徽标。

**Tech Stack:** Swift 6（`Foundation.Process` 经现有 `ProcessLaunching`、`URLComponents`、`JSONSerialization`、`DispatchGroup`）；React 19 + TypeScript + Vitest；JSON Schema；Playwright E2E。

**Spec:** `docs/superpowers/specs/2026-12-04-skills-mcp-inventory-design.md`（v7；M2 相关：§2.2、§3.7、§4、§6、§7.2、§9.1、§9.2、§11、§12 第 14–20 条）

## Global Constraints

- 分支 `feat/skills-mcp-inventory-m2`，从 `feat/skills-mcp-inventory-m1.5`（`094f011`）分出；PR base 到 `dev`。
- **不新增 RPC、不改 `inventory.list` 参数**。协议改动仅限两个新字段：`skillEntities[].depsUnknown: string[]`（必填、可为空）与 `mcpServers[].commandOutsidePath: boolean`（必填）。四处同步：`protocol/inventory-v1.schema.json` → `RPCWire.swift` → `rpc/types.ts` → `protocol.test.ts` 内联样本。
- `statusReason` 是**机器可读稳定键**（§6 表），不是中文文案。中文文案只放 `statusReasonMessage`。
- 机密值永不出 sidecar：`env` / `headers` 只返回键名；`args` 按 §2.2 两层规则脱敏；URL 剥 userinfo 与 query 值。脱敏在 `MCPSConfigReader` 内部完成。
- 探测白名单：**只允许** spawn `/usr/bin/env which <cmd>`（macOS/Linux）或 `%SystemRoot%\System32\where.exe <cmd>`（Windows）。绝不 spawn MCP server 进程、绝不发网络请求、绝不读 shell 配置、绝不执行候选目录里的任何文件。
- 探测预算：按命令名去重；并发上限 8；单次 2 秒超时、stdout 上限 4KB；总预算 10 秒；超预算 → `unknown`，Skill 依赖进 `depsUnknown` 而非 `depsMissing`。
- `broken` 只由 `command` 决定：绝对路径 / `~` 开头用 `platform.identity(at:)`；裸命令名用 `CommandProbe`；`./`、`$VAR` 开头 → `unknown`；`args` 永不参与判定；`disabled: true` / `enabled: false` → `unknown` 且跳过探测。
- `depsMissing` **不影响** `removable`。
- 不手改生成文件；本计划不改 `clients/*/manifest.json`。
- UI 文案全部进 `zh-CN.ts` / `en.ts`；英文模式零 CJK；`broken` 文案用「可能失效」；无原始颜色；只动 `transform` / `opacity`；`1020×660` 无横向溢出。
- Swift 测试用 `TestSandbox` + `SandboxPlatformAdapter`（`Sources/AICleanerCore/Platform/PlatformAdapter.swift`，`public struct`）+ 注入 `ProcessLaunching` 替身，不依赖宿主机 PATH。
- Rust 需 `cargo +1.91.1`。

## 已核实的现有接口（执行者直接使用，勿猜）

```swift
// Tests/AICleanerCoreTests/TestSandbox.swift
final class TestSandbox { init(prefix:) throws; let homeURL: URL; func cleanup();
  func createDirectory(relativeToHome:) throws -> URL
  func createFile(relativeToHome:byteCount:modifiedAt:) throws -> URL
  func createSymlink(relativeToHome:destination:) throws -> URL }

// Sources/AICleanerCore/Platform/PlatformAdapter.swift
public struct SandboxPlatformAdapter: PlatformAdapter { init(wrapping:platform:homeDirectory:...) }
public protocol ReadOnlyFileReader { func read(upToCount:) -> Data?; func close() }
// PlatformAdapter: var platform: PlatformKind; var homeDirectory: URL; func identity(at:) throws -> FileIdentity
//                  func openReadOnlyRegularFile(at:) -> (any ReadOnlyFileReader)?
//                  func environmentVariable(_:) -> String?; var pathsAreCaseInsensitive: Bool
public enum FileKind { case regular, directory, symlink, reparsePoint(tag:), fifo, socket, device, other }

// Sources/AICleanerCore/Uninstall/PackageManagerRunner.swift
public protocol ProcessLaunching: Sendable {
  func run(executable: URL, arguments: [String], environment: [String: String],
           timeout: TimeInterval, outputLimit: Int) -> ProcessRunResult? }
public struct ProcessRunResult: Sendable, Equatable {
  public init(exitCode: Int32, standardOutput: String = "", standardError: String = "", timedOut: Bool = false)
  public var succeeded: Bool }

// Sources/AICleanerCore/Models/LocalizedMessage.swift
public struct LocalizedMessage { public init(key: String, params: [String: LocalizedParam]? = nil) }
public enum LocalizedParam { case string(String), int(Int), message(LocalizedMessage) }

// Sources/AICleanerCore/Inventory/InventoryModels.swift
public struct SkillEntityKey { public init(volumeID: UInt64, fileID: UInt64, fileIDHigh: UInt64 = 0) }
public struct ResolvedInventorySource { sourceID, clientID, kind: InventorySourceKind, url, format: MCPConfigFormat?, servers: [String], trust: InventoryTrustTier, allowsCleanup: Bool }
public enum MCPConfigFormat: String { case json, jsonc, toml }   // Plugins/ClientPackModels.swift
public enum InventorySourceStatus: String { case ok, empty, unreadable, parseError }
public enum PlatformPath { static func normalize(_ url: URL) -> String; static func fileSystemPath(for url: URL) -> String }
public final class CoreLock<State>: @unchecked Sendable { init(initialState:); func withLock<R>(_ body: (inout State) -> R) -> R }

// Sources/AICleanerCore/Inventory/SkillInventoryScanner.swift
public struct SkillScanOutput: Equatable, Sendable {
  public init(entities: [SkillEntity], unlinkedMounts: [UnlinkedSkillMount], sourceStatuses: [String: InventorySourceStatus]) }
// private static func readAllData(from reader: any ReadOnlyFileReader, maxBytes: Int?) -> Data  （private，本计划在 Reader 内复制一份）
// private static let readChunkSize = 64 * 1024
```

---

## File Structure

| 文件 | 职责 | 任务 |
|---|---|---|
| `Sources/AICleanerCore/Inventory/MCPSConfigReader.swift`（新） | 解析一个 `mcpConfig` 源 → 已脱敏 `[MCPServerEntry]` + 源状态；含 JSONC 剥离器、TOML 子集状态机、`servers` 表达式求值、`args`/URL 脱敏 | 2, 3 |
| `Sources/AICleanerCore/Inventory/CommandProbe.swift`（新） | `which` / `where.exe` + 候选目录白名单；按命令名去重、并发上限 8、总预算 | 4 |
| `Sources/AICleanerCore/Inventory/MCPHealthEvaluator.swift`（新） | 未判定 `MCPServerEntry` → 带 `status / statusReason / statusReasonMessage / commandOutsidePath`；包缓存检查、包名提取 | 5 |
| `Sources/AICleanerCore/Inventory/SkillDependencyChecker.swift`（新） | `[SkillEntity]` + 声明的 bins → 回填 `depsMissing / depsUnknown` | 6 |
| `Sources/AICleanerCore/Inventory/InventoryModels.swift` | `SkillEntity.depsUnknown`、`MCPServerEntry.commandOutsidePath` | 1 |
| `Sources/AICleanerCore/Inventory/SkillInventoryScanner.swift` | `FrontmatterMetadata.requiresBins`、`parseRequiresBins`、`SkillScanOutput.requiresBinsByEntryID` | 6 |
| `Sources/AICleanerSidecar/SidecarServer.swift` | `init(launcher:)`、`listInventory()` 接入 | 7 |
| `Sources/AICleanerSidecar/RPCWire.swift` | 两个新字段的编码 | 1 |
| `protocol/inventory-v1.schema.json` | 两个新字段 | 1 |
| `apps/desktop/src/rpc/types.ts` | `SkillEntityDTO.depsUnknown`、`MCPServerDTO.commandOutsidePath` | 1 |
| `apps/desktop/src/i18n/dtoLocalizers.ts` | `localizeMCPStatusReason` 改为按 `statusReason` 键选文案 | 8 |
| `apps/desktop/src/i18n/messages/{zh-CN,en}.ts` | 新 key | 8 |
| `apps/desktop/src/views/InventoryView.tsx` / `.css` | MCP Tab 真实列表 + 详情；Skill 行依赖徽标；摘要条 | 8 |
| `apps/desktop/e2e/desktop.e2e.spec.ts` | MCP Tab 断言 | 9 |
| `AGENTS.md` §6 | 记录 `statusReason` 键的 i18n 规则 | 9 |

---

### Task 1: 模型与协议加字段（`depsUnknown` / `commandOutsidePath`）

**Files:**
- Modify: `Sources/AICleanerCore/Inventory/InventoryModels.swift`（`SkillEntity` 约 222–290 行；`MCPServerEntry` 约 356–400 行）
- Modify: `Sources/AICleanerSidecar/RPCWire.swift:497`（`skillEntity`）、`:537`（`mcpServerEntry`）
- Modify: `protocol/inventory-v1.schema.json:126-162`（`skillEntityDTO`）、`:196-221`（`mcpServerEntryDTO`）
- Modify: `apps/desktop/src/rpc/types.ts:674-696`（`SkillEntityDTO`）、`:709-726`（`MCPServerDTO`）
- Test: `apps/desktop/src/rpc/protocol.test.ts`（内联 `sampleSnapshot`）、`apps/desktop/src/views/InventoryView.test.tsx`（`makeEntity`）、`apps/desktop/src/i18n/bilingualViews.test.tsx`（inventory 数据）

**Interfaces:**
- Produces:
  - `SkillEntity.init(..., depsMissing: [String] = [], depsUnknown: [String] = [], removable: Bool = false)`；`public let depsUnknown: [String]`
  - `MCPServerEntry.init(..., statusReasonMessage: LocalizedMessage? = nil, commandOutsidePath: Bool = false)`；`public let commandOutsidePath: Bool`
  - `SkillEntityDTO.depsUnknown: string[]`；`MCPServerDTO.commandOutsidePath: boolean`

- [ ] **Step 1: 改 Swift 模型**

`SkillEntity`：在 `public let depsMissing: [String]` 下一行加 `public let depsUnknown: [String]`；init 参数列表里 `depsMissing: [String] = [],` 后加 `depsUnknown: [String] = [],`；init body 里 `self.depsMissing = depsMissing` 后加 `self.depsUnknown = depsUnknown`。

`MCPServerEntry`：在 `public let statusReasonMessage: LocalizedMessage?` 下一行加 `public let commandOutsidePath: Bool`；init 参数末尾（`statusReasonMessage: LocalizedMessage? = nil` 之后）加 `commandOutsidePath: Bool = false`；body 里 `self.statusReasonMessage = statusReasonMessage` 后加 `self.commandOutsidePath = commandOutsidePath`。把类型上方的注释 `(placeholder populated in M2; empty array in M1)` 改为 `(populated by MCPSConfigReader + MCPHealthEvaluator)`，`MCPHealthStatus` 上方的 `(placeholder populated in M2)` 删掉。

- [ ] **Step 2: 改 wire 编码**

`RPCWire.swift:497` 后加一行：`"depsUnknown": .array(entity.depsUnknown.map(RPCValue.string)),`

`RPCWire.swift:537` 后加一行：`"commandOutsidePath": .bool(server.commandOutsidePath),`

- [ ] **Step 3: 改 JSON Schema**

`skillEntityDTO`：`required` 数组里 `"depsMissing"` 后加 `"depsUnknown"`；`properties.depsMissing` 的对象后加：

```json
        "depsUnknown": {
          "type": "array",
          "items": { "type": "string" }
        },
```

`mcpServerEntryDTO`：`required` 数组末尾 `"status"` 后加 `"commandOutsidePath"`；`properties.statusReasonMessage` 行末加逗号，后加：

```json
        "commandOutsidePath": { "type": "boolean" }
```

- [ ] **Step 4: 改 TS 类型**

`types.ts` 的 `SkillEntityDTO`：`depsMissing: string[];` 后加 `depsUnknown: string[];`。`MCPServerDTO`：`statusReasonMessage?: LocalizedMessageDTO;` 后加 `commandOutsidePath: boolean;`。

- [ ] **Step 5: 修 TS 编译错误**

```bash
cd apps/desktop && npm run typecheck 2>&1 | head -30
```

对每个报「缺少 depsUnknown」或「缺少 commandOutsidePath」的位置加字段：`protocol.test.ts` 的 `sampleSnapshot.skillEntities[]` 每项加 `depsUnknown: []`、`mcpServers[]` 每项加 `commandOutsidePath: false`；`InventoryView.test.tsx` 的 `makeEntity` 加 `depsUnknown: []`；`bilingualViews.test.tsx` 里所有 `SkillEntityDTO` 构造处加 `depsUnknown: []`、`MCPServerDTO` 构造处加 `commandOutsidePath: false`。重复运行直到 typecheck 无输出。

- [ ] **Step 6: 跑前端测试**

```bash
cd apps/desktop && npx vitest run src/rpc/protocol.test.ts src/views/InventoryView.test.tsx src/i18n/bilingualViews.test.tsx 2>&1 | tail -6
```

预期：三个文件全部 PASS。

- [ ] **Step 7: Swift 编译 + 现有 sidecar 测试不回归**

```bash
swift build --build-tests 2>&1 | tail -2 && swift test --filter SidecarFlowTests/testInventoryListAndResolvePath 2>&1 | grep -E "error:|Executed" | tail -3
```

预期：`Build complete!`，测试 PASS。

- [ ] **Step 8: Commit**

```bash
git add Sources/AICleanerCore/Inventory/InventoryModels.swift Sources/AICleanerSidecar/RPCWire.swift protocol/inventory-v1.schema.json apps/desktop/src/rpc/types.ts apps/desktop/src/rpc/protocol.test.ts apps/desktop/src/views/InventoryView.test.tsx apps/desktop/src/i18n/bilingualViews.test.tsx
git commit -m "feat(inventory): add depsUnknown and commandOutsidePath fields across model, wire, schema, and TS types"
```

### Task 2: `MCPSConfigReader` — JSON / JSONC 解析 + 脱敏 + `servers` 表达式

**Files:**
- Create: `Sources/AICleanerCore/Inventory/MCPSConfigReader.swift`
- Test: `Tests/AICleanerCoreTests/MCPSConfigReaderTests.swift`

**Interfaces:**
- Consumes: `ResolvedInventorySource`、`MCPConfigFormat`、`InventorySourceStatus`、`MCPServerEntry`（Task 1）、`LocalizedMessage(key:)`、`CoreSHA256.hexDigest(of:)`、`platform.openReadOnlyRegularFile(at:)` → `(any ReadOnlyFileReader)?`、`ReadOnlyFileReader.read(upToCount:) -> Data?`。
- Produces:

```swift
public enum MCPSConfigReader {
    public static let maxConfigBytes: Int = 2 * 1024 * 1024

    public struct Output: Sendable, Equatable {
        public let servers: [MCPServerEntry]        // 已脱敏；status 恒为 .unknown；statusReason 只可能是 nil 或 "disabled"
        public let status: InventorySourceStatus    // .ok / .empty / .unreadable / .parseError
        public init(servers: [MCPServerEntry], status: InventorySourceStatus)
    }

    public static func read(source: ResolvedInventorySource, platform: any PlatformAdapter) -> Output

    // internal（可单测）
    static func stripJSONC(_ text: String) -> String
    static func evaluateServersExpression(_ expr: String, root: [String: Any]) -> [ServerTable]
    static func redactArgs(_ args: [String]) -> [String]
    static func redactURL(_ url: String) -> String
    static func entry(fromTable: ServerTable, sourceID: String, clientID: String, configPath: String) -> MCPServerEntry?

    struct ServerTable { let name: String; let scope: String; let projectPath: String?; let table: [String: Any] }
}
```

`entryID` = `CoreSHA256.hexDigest(of: Data("\(sourceID)|\(scope)|\(projectPath ?? "")|\(name)".utf8))`。`configPath` = `PlatformPath.normalize(source.url)`。结果按 `(scope, projectPath ?? "", name)` 字典序排序。

**Transport 与禁用**（§2.2）：有 `url` 字符串 → `type == "sse"`（大小写不敏感）或 url 以 `/sse` 结尾 → `.sse`，否则 `.http`。否则 `command` 是字符串或非空数组 → `.stdio`（数组时 argv[0] 为 command、其余为 args）。否则 → `nil`（丢弃）。`disabled == true`（Bool）或 `enabled == false`（Bool）→ `statusReason = "disabled"`，其余情况 nil。

- [ ] **Step 1: 写失败测试**

```swift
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
        }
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
        let m = obj["m"] as! [String: Any]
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
```

- [ ] **Step 2: 跑测试确认失败**

```bash
swift test --filter MCPSConfigReaderTests 2>&1 | grep -E "error:" | head -3
```

预期：`cannot find 'MCPSConfigReader' in scope`。

- [ ] **Step 3: 实现 `MCPSConfigReader`（JSON / JSONC 部分；TOML 的 `readTOML` 先留一个返回 `.parseError` 的桩，Task 3 替换）**

```swift
#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 只读解析一个 `mcpConfig` 源并产出已脱敏的 `MCPServerEntry`。原文（env/headers 值、密钥参数、URL query）永不出本类型。
public enum MCPSConfigReader {
    public static let maxConfigBytes: Int = 2 * 1024 * 1024
    private static let readChunkSize = 64 * 1024

    public struct Output: Sendable, Equatable {
        public let servers: [MCPServerEntry]
        public let status: InventorySourceStatus

        public init(servers: [MCPServerEntry], status: InventorySourceStatus) {
            self.servers = servers
            self.status = status
        }
    }

    struct ServerTable {
        let name: String
        let scope: String
        let projectPath: String?
        let table: [String: Any]
    }

    public static func read(source: ResolvedInventorySource, platform: any PlatformAdapter) -> Output {
        guard let format = source.format else { return Output(servers: [], status: .parseError) }
        guard let reader = platform.openReadOnlyRegularFile(at: source.url) else {
            return Output(servers: [], status: .unreadable)
        }
        let data = readAllData(from: reader, maxBytes: maxConfigBytes)
        guard !data.isEmpty else { return Output(servers: [], status: .empty) }
        let text = String(decoding: data, as: UTF8.self)

        switch format {
        case .toml:
            return readTOML(text: text, source: source)   // Task 3 实现；本任务先返回 .parseError 桩
        case .json, .jsonc:
            return readJSON(text: text, jsonc: format == .jsonc, source: source)
        }
    }

    // MARK: - JSON / JSONC

    static func readJSON(text: String, jsonc: Bool, source: ResolvedInventorySource) -> Output {
        let body = jsonc ? stripJSONC(text) : text
        guard let root = try? JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any] else {
            return Output(servers: [], status: .parseError)
        }
        var tables: [ServerTable] = []
        for expr in source.servers {
            tables.append(contentsOf: evaluateServersExpression(expr, root: root))
        }
        guard !tables.isEmpty else { return Output(servers: [], status: .empty) }

        var seen = Set<String>()
        var entries: [MCPServerEntry] = []
        let configPath = PlatformPath.normalize(source.url)
        for table in tables where seen.insert("\(table.scope)|\(table.projectPath ?? "")|\(table.name)").inserted {
            if let entry = entry(fromTable: table, sourceID: source.sourceID, clientID: source.clientID, configPath: configPath) {
                entries.append(entry)
            }
        }
        let sorted = entries.sorted(by: lexLess)
        return Output(servers: sorted, status: sorted.isEmpty ? .empty : .ok)
    }

    private static func lexLess(_ a: MCPServerEntry, _ b: MCPServerEntry) -> Bool {
        if a.scope != b.scope { return a.scope < b.scope }
        let pa = a.projectPath ?? ""
        let pb = b.projectPath ?? ""
        if pa != pb { return pa.utf8.lexicographicallyPrecedes(pb.utf8) }
        return a.name.utf8.lexicographicallyPrecedes(b.name.utf8)
    }

    /// 剥离 `//`、`/* */` 注释与尾逗号；字符串内部（含转义）原样保留。
    static func stripJSONC(_ text: String) -> String {
        var out = ""
        out.reserveCapacity(text.count)
        var chars = Array(text.unicodeScalars)
        chars.append(" ")   // 哨兵，简化边界判断
        var i = 0
        var inString = false
        while i < chars.count - 1 {
            let c = chars[i]
            if inString {
                out.unicodeScalars.append(c)
                if c == "\\" {
                    out.unicodeScalars.append(chars[i + 1])
                    i += 2
                    continue
                }
                if c == "\"" { inString = false }
                i += 1
                continue
            }
            if c == "\"" {
                inString = true
                out.unicodeScalars.append(c)
                i += 1
                continue
            }
            if c == "/", chars[i + 1] == "/" {
                while i < chars.count - 1, chars[i] != "\n" { i += 1 }
                continue
            }
            if c == "/", chars[i + 1] == "*" {
                i += 2
                while i < chars.count - 1, !(chars[i] == "*" && chars[i + 1] == "/") { i += 1 }
                i = min(i + 2, chars.count - 1)
                continue
            }
            out.unicodeScalars.append(c)
            i += 1
        }
        return removeTrailingCommas(out)
    }

    /// 去掉 `}` / `]` 前的尾逗号（跳过中间空白）。
    private static func removeTrailingCommas(_ s: String) -> String {
        var out = ""
        out.reserveCapacity(s.count)
        let chars = Array(s)
        var i = 0
        var inString = false
        while i < chars.count {
            let ch = chars[i]
            if inString {
                out.append(ch)
                if ch == "\\", i + 1 < chars.count {
                    out.append(chars[i + 1])
                    i += 2
                    continue
                }
                if ch == "\"" { inString = false }
                i += 1
                continue
            }
            if ch == "\"" {
                inString = true
                out.append(ch)
                i += 1
                continue
            }
            if ch == "," {
                var j = i + 1
                while j < chars.count, chars[j].isWhitespace { j += 1 }
                if j < chars.count, chars[j] == "}" || chars[j] == "]" {
                    i += 1
                    continue
                }
            }
            out.append(ch)
            i += 1
        }
        return out
    }

    // MARK: - servers 表达式

    /// 「点号分隔键名」+ 一个 `*`。`*` 必须是倒数第二段（表示该层每个对象都是容器，键名作为 projectPath）。
    static func evaluateServersExpression(_ expr: String, root: [String: Any]) -> [ServerTable] {
        let parts = expr.split(separator: ".").map(String.init)
        guard parts.count >= 1, !parts.contains("*") || parts.firstIndex(of: "*") == parts.count - 2 else { return [] }

        var containers: [(value: Any, scope: String, projectPath: String?)] = [(root, "user", nil)]
        for (index, part) in parts.enumerated() {
            let isWildcard = part == "*"
            let wildcardProvidesProject = isWildcard && index == parts.count - 2
            var next: [(value: Any, scope: String, projectPath: String?)] = []
            for container in containers {
                guard let dict = container.value as? [String: Any] else { continue }
                if isWildcard {
                    for (key, value) in dict {
                        next.append((value, wildcardProvidesProject ? "project" : container.scope, wildcardProvidesProject ? key : container.projectPath))
                    }
                } else if let value = dict[part] {
                    next.append((value, container.scope, container.projectPath))
                }
            }
            containers = next
            if containers.isEmpty { return [] }
        }

        var result: [ServerTable] = []
        for container in containers {
            guard let servers = container.value as? [String: Any] else { continue }
            for (name, value) in servers {
                guard let table = value as? [String: Any] else { continue }
                result.append(ServerTable(name: name, scope: container.scope, projectPath: container.projectPath, table: table))
            }
        }
        return result
    }

    // MARK: - 条目构造

    static func entry(fromTable st: ServerTable, sourceID: String, clientID: String, configPath: String) -> MCPServerEntry? {
        let table = st.table
        let url: String? = (table["url"] as? String).map(redactURL)

        var command: String?
        var args: [String] = []
        if let single = table["command"] as? String {
            command = single
        } else if let array = table["command"] as? [Any], let first = array.first as? String {
            command = first
            args = array.dropFirst().compactMap { $0 as? String }
        }

        let transport: MCPTransport
        if let url {
            let type = (table["type"] as? String)?.lowercased()
            transport = (type == "sse" || url.hasSuffix("/sse")) ? .sse : .http
        } else if command != nil {
            transport = .stdio
        } else {
            return nil
        }

        let isDisabled = (table["disabled"] as? Bool) == true || (table["enabled"] as? Bool) == false
        let entryID = CoreSHA256.hexDigest(of: Data("\(sourceID)|\(st.scope)|\(st.projectPath ?? "")|\(st.name)".utf8))

        return MCPServerEntry(
            entryID: entryID,
            sourceID: sourceID,
            clientID: clientID,
            name: st.name,
            transport: transport,
            command: command,
            args: redactArgs(args),
            url: url,
            envKeys: (table["env"] as? [String: Any])?.keys.sorted() ?? [],
            headerKeys: (table["headers"] as? [String: Any])?.keys.sorted() ?? [],
            scope: st.scope,
            projectPath: st.projectPath,
            configPath: configPath,
            status: .unknown,
            statusReason: isDisabled ? "disabled" : nil
        )
    }

    // MARK: - 脱敏

    private static let sensitiveKeyFragments = ["key", "token", "secret", "password", "passwd", "pwd", "auth", "credential", "cookie", "session", "apikey", "bearer"]

    /// 两层：① 键名命中敏感词表（`--flag=value` / `--flag value`）→ 值掩码；② 裸值仅匹配高置信度密钥模式；其余原样保留。
    static func redactArgs(_ args: [String]) -> [String] {
        var out: [String] = []
        out.reserveCapacity(args.count)
        var redactNext = false
        for arg in args {
            if redactNext {
                if arg.hasPrefix("-") {
                    out.append(arg)
                } else {
                    out.append("<redacted>")
                }
                redactNext = false
                continue
            }

            if let eq = arg.firstIndex(of: "=") {
                let keyPart = String(arg[..<eq])
                let valuePart = String(arg[arg.index(after: eq)...])
                if isSensitiveKey(keyPart), !valuePart.isEmpty {
                    out.append(keyPart + "=<redacted>")
                    continue
                }
            }

            if arg.hasPrefix("-"), isSensitiveKey(String(arg.drop(while: { $0 == "-" }))) {
                out.append(arg)
                redactNext = true
                continue
            }

            if let masked = maskBareSecret(arg) {
                out.append(masked)
                continue
            }

            out.append(arg)
        }
        return out
    }

    private static func isSensitiveKey(_ raw: String) -> Bool {
        let normalized = raw
            .drop(while: { $0 == "-" })
            .lowercased()
            .replacingOccurrences(of: "_", with: "")
            .replacingOccurrences(of: "-", with: "")
        return sensitiveKeyFragments.contains { normalized.contains($0) }
    }

    static func redactURL(_ url: String) -> String {
        guard var components = URLComponents(string: url) else { return url }
        if components.user != nil || components.password != nil {
            components.user = "<redacted>"
            components.password = nil
        }
        if let items = components.queryItems {
            components.queryItems = items.map { URLQueryItem(name: $0.name, value: "<redacted>") }
        }
        return components.string ?? url
    }

    private static func maskBareSecret(_ s: String) -> String? {
        if s.hasPrefix("Bearer "), s.count > 7 { return "Bearer <redacted>" }
        let patterns = [
            #"^sk-[A-Za-z0-9_-]{20,}$"#,
            #"^(ghp_|gho_|github_pat_)[A-Za-z0-9_]+$"#,
            #"^xox[baprs]-[A-Za-z0-9-]+$"#,
            #"^AKIA[0-9A-Z]{16}$"#,
            #"^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$"#,
        ]
        for pattern in patterns where s.range(of: pattern, options: .regularExpression) != nil {
            return "<redacted>"
        }
        return nil
    }

    // MARK: - 读取

    private static func readAllData(from reader: any ReadOnlyFileReader, maxBytes: Int) -> Data {
        defer { reader.close() }
        var result = Data()
        while result.count < maxBytes {
            let count = min(readChunkSize, maxBytes - result.count)
            guard let chunk = reader.read(upToCount: count), !chunk.isEmpty else { break }
            result.append(chunk)
        }
        return result
    }
}
```

**注意**：`readTOML` 在本任务里先放一个桩（同文件底部）：

```swift
    // MARK: - TOML 子集（Task 3 替换此桩）
    static func readTOML(text: String, source: ResolvedInventorySource) -> Output {
        Output(servers: [], status: .parseError)
    }
```

- [ ] **Step 4: 跑测试直到 PASS**

```bash
swift test --filter MCPSConfigReaderTests 2>&1 | grep -E "error:|XCTAssert|Executed" | head -20
```

预期 `Executed 10 tests, with 0 failures`。重点核对：
- `--api-key` 是敏感键（含 `key`）→ `redactNext = true` → 下一个 `xyz789` 不以 `-` 开头 → 掩码；`-y` 不是敏感键，原样保留且不触发 `redactNext`。
- `--flag value`：`flag` 不含任何敏感词 → 不掩 `value`。
- `--token --other`：`redactNext` 遇到 `-` 开头的参数 → 保留参数、取消 redact。
- `sk-abcdefghijklmnopqrstuvwx` 共 `sk-` + 24 字符 ≥ 20 → 掩码。

- [ ] **Step 5: Commit**

```bash
git add Sources/AICleanerCore/Inventory/MCPSConfigReader.swift Tests/AICleanerCoreTests/MCPSConfigReaderTests.swift
git commit -m "feat(inventory): add MCPSConfigReader for JSON/JSONC with server-expression evaluation and arg/url redaction"
```

### Task 3: `MCPSConfigReader` — TOML 子集状态机

**Files:**
- Modify: `Sources/AICleanerCore/Inventory/MCPSConfigReader.swift`（替换 Task 2 留下的 `readTOML` 桩）
- Test: `Tests/AICleanerCoreTests/MCPSConfigReaderTests.swift`（追加 3 个 TOML 用例）

**Interfaces:**
- Consumes: Task 2 的 `entry(fromTable:sourceID:clientID:configPath:)`、`ServerTable`、`Output`。
- Produces: `static func readTOML(text: String, source: ResolvedInventorySource) -> Output`

**解析范围（§9.2）**：
- 表头 `[<prefix>.<name>]` 与 `[<prefix>.<name>.env]` / `.headers`（一级子表，只收键名）。`<name>` 可含点号但必须在引号内；`[mcp_servers."node_repl.env"]` 与 `[mcp_servers.node_repl.env]` 等价——都解析为 server `node_repl` 的 `env` 子表。**规则**：切分表头后，若最后一段是 `env` / `headers`，它之前的所有段用 `.` 拼回 server 名；否则全部非前缀段拼回 server 名。
- 值：`"basic"` / `'literal'` 字符串、`true` / `false`、行内数组 `[ "a", "b" ]`、多行数组（`key = [` 单独一行开头，后续每行一个元素，可带尾逗号与行尾注释，`]` 闭合）、整数/浮点（读到后丢弃）。
- `#` 注释（行首或行尾，字符串内不算）。
- 不支持：内联表 `{ }`、多行字符串、日期时间、表数组 `[[ ]]`。命中时**只**把该 server 标为 malformed 并丢弃，其他 server 不受影响。
- `prefix` = `source.servers.first ?? "mcp_servers"`。没有任何以 `prefix.` 开头的表头 → `.empty`。

- [ ] **Step 1: 追加失败测试**

在 `MCPSConfigReaderTests` 类末尾（`testEntryWithoutCommandOrURLIsDropped` 之后）追加：

```swift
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
```

- [ ] **Step 2: 跑测试确认失败**

```bash
swift test --filter MCPSConfigReaderTests/testTOML 2>&1 | grep -E "error:|failed" | head -5
```

预期：3 个 TOML 用例失败（桩返回 `.parseError` / 空）。

- [ ] **Step 3: 实现 `readTOML`，替换桩**

```swift
    // MARK: - TOML 子集（§9.2）

    private struct TOMLServerTable {
        var values: [String: Any] = [:]
        var envKeys: [String] = []
        var headerKeys: [String] = []
        var malformed = false
    }

    static func readTOML(text: String, source: ResolvedInventorySource) -> Output {
        let prefix = source.servers.first ?? "mcp_servers"
        var tables: [String: TOMLServerTable] = [:]
        var currentName: String?
        var currentSubtable: String?      // "env" | "headers" | nil
        var pendingArray: (server: String, key: String, items: [String])?
        var sawPrefixTable = false

        func finishPendingArray() {
            guard let pending = pendingArray else { return }
            tables[pending.server]?.values[pending.key] = pending.items
            pendingArray = nil
        }

        for rawLine in text.split(separator: "\n", omittingEmptySubsequences: false) {
            let line = stripTOMLComment(String(rawLine)).trimmingCharacters(in: .whitespaces)
            if line.isEmpty { continue }

            // 表头
            if line.hasPrefix("["), line.hasSuffix("]"), !line.hasPrefix("[[") {
                finishPendingArray()
                let inner = String(line.dropFirst().dropLast())
                let header = parseTOMLTableHeader(inner, prefix: prefix)
                guard let header else { currentName = nil; currentSubtable = nil; continue }
                sawPrefixTable = true
                currentName = header.server
                currentSubtable = header.subtable
                if tables[header.server] == nil { tables[header.server] = TOMLServerTable() }
                continue
            }
            if line.hasPrefix("[[") {
                finishPendingArray()
                currentName = nil
                currentSubtable = nil
                continue
            }

            // 键值
            guard let server = currentName, let eq = line.firstIndex(of: "=") else { continue }
            let key = String(line[..<eq]).trimmingCharacters(in: .whitespaces)
            let rawValue = String(line[line.index(after: eq)...]).trimmingCharacters(in: .whitespaces)
            guard !key.isEmpty else { continue }

            if let subtable = currentSubtable {
                if subtable == "env" { tables[server]?.envKeys.append(key) } else { tables[server]?.headerKeys.append(key) }
                continue
            }

            // 多行数组：续行
            if var pending = pendingArray {
                if rawValue == "]" {
                    tables[pending.server]?.values[pending.key] = pending.items
                    pendingArray = nil
                    continue
                }
                let item = rawValue.trimmingCharacters(in: CharacterSet(charactersIn: ","))
                    .trimmingCharacters(in: .whitespaces)
                if !item.isEmpty {
                    if let parsed = parseTOMLString(item) {
                        pending.items.append(parsed)
                    } else {
                        tables[pending.server]?.malformed = true
                        pendingArray = nil
                        continue
                    }
                }
                pendingArray = pending
                continue
            }

            // 多行数组：开头
            if rawValue == "[" {
                pendingArray = (server, key, [])
                continue
            }

            if rawValue.hasPrefix("{") || rawValue.hasPrefix("\"\"\"") || rawValue.hasPrefix("'''") {
                tables[server]?.malformed = true
                continue
            }
            if rawValue.hasPrefix("[") {
                if let items = parseTOMLInlineArray(rawValue) {
                    tables[server]?.values[key] = items
                } else {
                    tables[server]?.malformed = true
                }
                continue
            }
            if let parsed = parseTOMLString(rawValue) {
                tables[server]?.values[key] = parsed
            } else if rawValue == "true" {
                tables[server]?.values[key] = true
            } else if rawValue == "false" {
                tables[server]?.values[key] = false
            } else if Double(rawValue.replacingOccurrences(of: "_", with: "")) != nil {
                // 整数/浮点：读到后忽略
            } else {
                tables[server]?.malformed = true
            }
        }
        finishPendingArray()

        guard sawPrefixTable else { return Output(servers: [], status: .empty) }

        var entries: [MCPServerEntry] = []
        let configPath = PlatformPath.normalize(source.url)
        for (name, table) in tables where !table.malformed {
            var merged = table.values
            if !table.envKeys.isEmpty {
                merged["env"] = Dictionary(uniqueKeysWithValues: table.envKeys.map { ($0, "") })
            }
            if !table.headerKeys.isEmpty {
                merged["headers"] = Dictionary(uniqueKeysWithValues: table.headerKeys.map { ($0, "") })
            }
            let st = ServerTable(name: name, scope: "user", projectPath: nil, table: merged)
            if let entry = entry(fromTable: st, sourceID: source.sourceID, clientID: source.clientID, configPath: configPath) {
                entries.append(entry)
            }
        }
        let sorted = entries.sorted { $0.name.utf8.lexicographicallyPrecedes($1.name.utf8) }
        return Output(servers: sorted, status: sorted.isEmpty ? .empty : .ok)
    }

    struct TOMLTableHeader {
        let server: String
        let subtable: String?     // "env" | "headers" | nil
    }

    /// 解析 `[a.b."c.d"]` 这类表头。只在引号内允许点号；引号外的点号是分段符。
    /// 若最后一段是 `env` / `headers`，它是子表名；其余段用 `.` 拼回 server 名。
    static func parseTOMLTableHeader(_ inner: String, prefix: String) -> TOMLTableHeader? {
        var segments: [String] = []
        var current = ""
        var inQuotes = false
        for ch in inner {
            if ch == "\"" {
                inQuotes.toggle()
                continue
            }
            if ch == "." && !inQuotes {
                segments.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
                continue
            }
            current.append(ch)
        }
        segments.append(current.trimmingCharacters(in: .whitespaces))
        guard segments.first == prefix, segments.count >= 2 else { return nil }

        let rest = segments.dropFirst().map { $0.replacingOccurrences(of: "\"", with: "") }
        let subtableNames: Set<String> = ["env", "headers"]
        if rest.count >= 2, let last = rest.last, subtableNames.contains(last) {
            return TOMLTableHeader(server: rest.dropLast().joined(separator: "."), subtable: last)
        }
        // 引号内带点号且以 .env / .headers 结尾：[mcp_servers."node_repl.env"]
        if rest.count == 1, let only = rest.first, let dot = only.lastIndex(of: "."), subtableNames.contains(String(only[only.index(after: dot)...])) {
            return TOMLTableHeader(server: String(only[..<dot]), subtable: String(only[only.index(after: dot)...]))
        }
        return TOMLTableHeader(server: rest.joined(separator: "."), subtable: nil)
    }

    private static func stripTOMLComment(_ line: String) -> String {
        var inString = false
        var out = ""
        var previous: Character = " "
        for ch in line {
            if ch == "\"" && previous != "\\" { inString.toggle() }
            if ch == "#" && !inString { return out }
            out.append(ch)
            previous = ch
        }
        return out
    }

    private static func parseTOMLString(_ raw: String) -> String? {
        let t = raw.trimmingCharacters(in: .whitespaces)
        if t.hasPrefix("\""), t.hasSuffix("\""), t.count >= 2 {
            let inner = String(t.dropFirst().dropLast())
            return inner.replacingOccurrences(of: "\\\"", with: "\"").replacingOccurrences(of: "\\\\", with: "\\")
        }
        if t.hasPrefix("'"), t.hasSuffix("'"), t.count >= 2 {
            return String(t.dropFirst().dropLast())
        }
        return nil
    }

    /// 行内数组只接受字符串元素；遇到非字符串元素返回 nil（调用方标 malformed）。
    private static func parseTOMLInlineArray(_ raw: String) -> [String]? {
        var t = raw.trimmingCharacters(in: .whitespaces)
        guard t.hasPrefix("["), t.hasSuffix("]") else { return nil }
        t = String(t.dropFirst().dropLast())
        if t.trimmingCharacters(in: .whitespaces).isEmpty { return [] }
        var items: [String] = []
        var current = ""
        var inString = false
        for ch in t {
            if ch == "\"" {
                inString.toggle()
                current.append(ch)
                continue
            }
            if ch == "," && !inString {
                let piece = current.trimmingCharacters(in: .whitespaces)
                if !piece.isEmpty {
                    guard let parsed = parseTOMLString(piece) else { return nil }
                    items.append(parsed)
                }
                current = ""
                continue
            }
            current.append(ch)
        }
        let piece = current.trimmingCharacters(in: .whitespaces)
        if !piece.isEmpty {
            guard let parsed = parseTOMLString(piece) else { return nil }
            items.append(parsed)
        }
        return items
    }
```

> [!IMPORTANT]
> **实施后修订（Task 3 执行中发现 4 个本节代码缺陷，已在 `d0260ab` 修正）**：① `pendingArray` 续行块原位于 `firstIndex(of: "=")` 守卫之后，对无 `=` 的续行不可达——须移到键值切分之前；② `Dictionary(uniqueKeysWithValues:)` 在 env/headers 子表出现重复键时**崩溃**——须用 `uniquingKeysWith: { first, _ in first }`；③ CRLF 文件被 `split(separator: "\n")` 当成**一整行**（Swift 把 `\r\n` 视为一个字素）——须用 `whereSeparator: \.isNewline`；④ `stripTOMLComment` 只跟踪 `"`，`'literal'` 里的 `#` 被当注释——须用单一 `quote: Character?` 状态。以上文代码为准时请对照 `Sources/AICleanerCore/Inventory/MCPSConfigReader.swift` 的实际实现。

**注意 `parseTOMLTableHeader` 的一个细节**：切分时引号已被吃掉（`inQuotes.toggle(); continue` 不把 `"` 放进 `current`），所以 `[mcp_servers."node_repl.env"]` 切出来是 `["mcp_servers", "node_repl.env"]`（引号内的点不分段）。但 `[mcp_servers.node_repl.env]`（无引号）切出来是 `["mcp_servers", "node_repl", "env"]`。两条路径分别由 `rest.count == 1` 分支和 `rest.count >= 2` 分支处理，结果一致。`rest` 上的 `.replacingOccurrences(of: "\"", with: "")` 是多余保险（单引号字面量 `'a.b'` 作为表名时引号会留在 `current` 里），保留。

- [ ] **Step 4: 跑全部 Reader 测试直到 PASS**

```bash
swift test --filter MCPSConfigReaderTests 2>&1 | grep -E "error:|XCTAssert|Executed" | head -20
```

预期 `Executed 13 tests, with 0 failures`。重点核对：
- `testTOMLMalformedTableIsDroppedWithoutFailingOthers`：`bad` 的 `command = { ... }` 命中 `hasPrefix("{")` → malformed；`dropped_array` 的 `args = [1, 2, "three"]` → `parseTOMLInlineArray` 遇到 `1` 不是字符串 → 返回 nil → malformed。两者都被丢弃，`status` 仍为 `.ok`。
- `cwd = "."`、`model = "gpt-5"`（表头前的顶层键，`currentName == nil`）都被忽略。

- [ ] **Step 5: Commit**

```bash
git add Sources/AICleanerCore/Inventory/MCPSConfigReader.swift Tests/AICleanerCoreTests/MCPSConfigReaderTests.swift
git commit -m "feat(inventory): parse Codex-style TOML subset (quoted dotted headers, one-level sub-tables, multi-line arrays)"
```

### Task 4: `CommandProbe` — `which` / `where.exe` + 候选目录白名单 + 预算并发

**Files:**
- Create: `Sources/AICleanerCore/Inventory/CommandProbe.swift`
- Test: `Tests/AICleanerCoreTests/CommandProbeTests.swift`

**Interfaces:**
- Consumes: `ProcessLaunching.run(executable:arguments:environment:timeout:outputLimit:) -> ProcessRunResult?`、`ProcessRunResult.succeeded / .timedOut / .standardOutput`、`platform.platform`、`platform.homeDirectory`、`platform.environmentVariable(_:)`、`platform.identity(at:)`、`FileKind == .regular`。
- Produces:

```swift
public enum CommandProbeOutcome: Sendable, Equatable {
    case found              // which 找到
    case foundOutsidePath   // which 没找到，候选目录命中
    case notFound           // 都没找到
    case unavailable        // which 进程启动失败 / 超时
}

public enum CommandProbe {
    public static let probeTimeout: TimeInterval = 2
    public static let outputLimit = 4 * 1024
    public static let maxConcurrency = 8
    public static let defaultBudget: TimeInterval = 10

    public static func probe(command: String, platform: any PlatformAdapter, launcher: any ProcessLaunching) -> CommandProbeOutcome
    public static func probeAll(commands: Set<String>, platform: any PlatformAdapter, launcher: any ProcessLaunching, budget: TimeInterval = defaultBudget) -> [String: CommandProbeOutcome]
    public static func candidateDirectories(for platform: any PlatformAdapter) -> [URL]
    static func existsInCandidateDirectories(_ command: String, platform: any PlatformAdapter) -> Bool
}
```

**`probeAll` 语义**：按命令名去重；并发上限 `maxConcurrency`（`DispatchSemaphore`）；总预算 `budget`（从调用时刻起算，`DispatchGroup.wait(timeout:)`）；超预算时未完成的命令**不出现在返回字典里**（调用方据此判 `probeTimeout`）。已完成的照常返回。输入为空 → `[:]`。

- [ ] **Step 1: 写失败测试**

```swift
import XCTest
@testable import AICleanerCore

private final class RecordingLauncher: ProcessLaunching, @unchecked Sendable {
    struct Call: Equatable {
        let executable: String
        let arguments: [String]
        let environment: [String: String]
    }

    private let lock = NSLock()
    private(set) var calls: [Call] = []
    var results: [String: ProcessRunResult] = [:]      // key = arguments.last
    var nilCommands: Set<String> = []                   // 模拟 process.run() 抛错 → 返回 nil
    var delay: TimeInterval = 0                         // 模拟慢命令

    func run(executable: URL, arguments: [String], environment: [String: String], timeout: TimeInterval, outputLimit: Int) -> ProcessRunResult? {
        lock.lock()
        calls.append(Call(executable: executable.path, arguments: arguments, environment: environment))
        lock.unlock()
        let command = arguments.last ?? ""
        if delay > 0 { Thread.sleep(forTimeInterval: delay) }
        if nilCommands.contains(command) { return nil }
        return results[command] ?? ProcessRunResult(exitCode: 1)
    }
}

final class CommandProbeTests: XCTestCase {
    private var sandbox: TestSandbox!
    private var platform: SandboxPlatformAdapter!

    override func setUpWithError() throws {
        sandbox = try TestSandbox()
        platform = SandboxPlatformAdapter(wrapping: HostPlatformAdapter.shared, platform: .macos, homeDirectory: sandbox.homeURL)
    }

    override func tearDown() {
        // testProbeAllDropsCommandsExceedingBudget 的 worker 可能仍在 Thread.sleep，等它们结束再清理沙箱。
        Thread.sleep(forTimeInterval: 1.6)
        sandbox.cleanup()
        sandbox = nil
        platform = nil
    }

    func testUsesEnvWhichWithFixedArgvAndNoShell() {
        let launcher = RecordingLauncher()
        launcher.results["npx"] = ProcessRunResult(exitCode: 0, standardOutput: "/usr/local/bin/npx\n")
        XCTAssertEqual(CommandProbe.probe(command: "npx", platform: platform, launcher: launcher), .found)
        XCTAssertEqual(
            launcher.calls,
            [RecordingLauncher.Call(executable: "/usr/bin/env", arguments: ["which", "npx"], environment: ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8"])]
        )
    }

    func testNeverSpawnsAnythingOtherThanEnvWhich() {
        let launcher = RecordingLauncher()
        launcher.results["evil;rm -rf /"] = ProcessRunResult(exitCode: 0, standardOutput: "/x")
        _ = CommandProbe.probe(command: "evil;rm -rf /", platform: platform, launcher: launcher)
        XCTAssertEqual(launcher.calls.count, 1)
        XCTAssertEqual(launcher.calls[0].executable, "/usr/bin/env")
        XCTAssertEqual(launcher.calls[0].arguments, ["which", "evil;rm -rf /"])
    }

    func testWhichFailureFallsBackToCandidateDirectories() throws {
        let launcher = RecordingLauncher()
        launcher.results["mytool"] = ProcessRunResult(exitCode: 1)
        XCTAssertEqual(CommandProbe.probe(command: "mytool", platform: platform, launcher: launcher), .notFound)
        _ = try sandbox.createFile(relativeToHome: ".local/bin/mytool", byteCount: 10)
        XCTAssertEqual(CommandProbe.probe(command: "mytool", platform: platform, launcher: launcher), .foundOutsidePath)
    }

    func testLauncherNilOrTimeoutIsUnavailable() {
        let launcher = RecordingLauncher()
        launcher.nilCommands = ["nilcmd"]
        launcher.results["slowcmd"] = ProcessRunResult(exitCode: -1, timedOut: true)
        XCTAssertEqual(CommandProbe.probe(command: "nilcmd", platform: platform, launcher: launcher), .unavailable)
        XCTAssertEqual(CommandProbe.probe(command: "slowcmd", platform: platform, launcher: launcher), .unavailable)
    }

    func testEmptyWhichOutputIsNotFoundEvenOnExitZero() {
        let launcher = RecordingLauncher()
        launcher.results["blank-output-cmd-zz"] = ProcessRunResult(exitCode: 0, standardOutput: "  \n")
        XCTAssertEqual(CommandProbe.probe(command: "blank-output-cmd-zz", platform: platform, launcher: launcher), .notFound)
    }

    func testProbeAllDedupesByCommandAndReturnsCompletedOnly() {
        let launcher = RecordingLauncher()
        launcher.results["a"] = ProcessRunResult(exitCode: 0, standardOutput: "/bin/a")
        launcher.results["b"] = ProcessRunResult(exitCode: 0, standardOutput: "/bin/b")
        let out = CommandProbe.probeAll(commands: ["a", "b", "a"], platform: platform, launcher: launcher)
        XCTAssertEqual(out, ["a": .found, "b": .found])
        XCTAssertEqual(launcher.calls.count, 2)
    }

    func testProbeAllDropsCommandsExceedingBudget() {
        let launcher = RecordingLauncher()
        launcher.delay = 1.5
        launcher.results["s1"] = ProcessRunResult(exitCode: 0, standardOutput: "/bin/s1")
        launcher.results["s2"] = ProcessRunResult(exitCode: 0, standardOutput: "/bin/s2")
        let out = CommandProbe.probeAll(commands: ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"], platform: platform, launcher: launcher, budget: 0.5)
        XCTAssertTrue(out.isEmpty, "预算 0.5 秒内所有 1.5 秒的探测都应超时")
    }

    func testCandidateDirectoriesAreHardcodedAndHomeExpanded() {
        let dirs = CommandProbe.candidateDirectories(for: platform).map(\.path)
        XCTAssertEqual(dirs.first, "/opt/homebrew/bin")
        XCTAssertTrue(dirs.contains(sandbox.homeURL.appendingPathComponent(".cargo/bin").path))
        XCTAssertTrue(dirs.contains("/usr/local/bin"))
        XCTAssertFalse(dirs.contains("/etc"))
    }

    func testWindowsUsesWhereDotExeWithSystemRoot() {
        let windowsPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .windows,
            homeDirectory: sandbox.homeURL,
            environmentOverrides: ["SystemRoot": "C:\\Windows"]
        )
        let launcher = RecordingLauncher()
        launcher.results["npx"] = ProcessRunResult(exitCode: 0, standardOutput: "C:\\Program Files\\nodejs\\npx.cmd\n")
        XCTAssertEqual(CommandProbe.probe(command: "npx", platform: windowsPlatform, launcher: launcher), .found)
        XCTAssertEqual(launcher.calls[0].executable, "C:\\Windows\\System32\\where.exe")
        XCTAssertEqual(launcher.calls[0].arguments, ["npx"])
    }

    func testCommandWithPathSeparatorsIsNeverProbed() {
        let launcher = RecordingLauncher()
        XCTAssertEqual(CommandProbe.probe(command: "/bin/sh", platform: platform, launcher: launcher), .notFound)
        XCTAssertEqual(CommandProbe.probe(command: "a\\b", platform: platform, launcher: launcher), .notFound)
        XCTAssertEqual(CommandProbe.probe(command: "", platform: platform, launcher: launcher), .notFound)
        XCTAssertTrue(launcher.calls.isEmpty)
    }
}
```

- [ ] **Step 2: 跑测试确认失败**

```bash
swift test --filter CommandProbeTests 2>&1 | grep -E "error:" | head -3
```

预期：`cannot find 'CommandProbe' in scope`。

- [ ] **Step 3: 实现 `CommandProbe`**

```swift
import Foundation

public enum CommandProbeOutcome: Sendable, Equatable {
    case found
    case foundOutsidePath
    case notFound
    case unavailable
}

/// 只读命令存在性探测。唯一允许 spawn 的是 `/usr/bin/env which <cmd>`（POSIX）或 `%SystemRoot%\System32\where.exe <cmd>`（Windows），
/// 固定 argv、绝不经 shell。`which` 没找到时查硬编码候选目录白名单（只做 `identity(at:)`，不执行任何文件）。
public enum CommandProbe {
    public static let probeTimeout: TimeInterval = 2
    public static let outputLimit = 4 * 1024
    public static let maxConcurrency = 8
    public static let defaultBudget: TimeInterval = 10

    private static let probeEnvironment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8"]
    private static let windowsPathtext = [".COM", ".EXE", ".BAT", ".CMD"]

    public static func probe(command: String, platform: any PlatformAdapter, launcher: any ProcessLaunching) -> CommandProbeOutcome {
        guard !command.isEmpty, !command.contains("/"), !command.contains("\\"), !command.contains("\0") else {
            return .notFound
        }

        let executable: URL
        let arguments: [String]
        switch platform.platform {
        case .windows:
            let systemRoot = platform.environmentVariable("SystemRoot") ?? "C:\\Windows"
            executable = URL(fileURLWithPath: systemRoot + "\\System32\\where.exe")
            arguments = [command]
        case .macos, .linux:
            executable = URL(fileURLWithPath: "/usr/bin/env")
            arguments = ["which", command]
        }

        guard let result = launcher.run(executable: executable, arguments: arguments, environment: probeEnvironment, timeout: probeTimeout, outputLimit: outputLimit) else {
            return .unavailable
        }
        if result.timedOut { return .unavailable }
        if result.succeeded, !result.standardOutput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return .found
        }
        return existsInCandidateDirectories(command, platform: platform) ? .foundOutsidePath : .notFound
    }

    /// 按命令名去重、并发上限 `maxConcurrency`、总预算 `budget`。超预算的命令不出现在结果里。
    public static func probeAll(commands: Set<String>, platform: any PlatformAdapter, launcher: any ProcessLaunching, budget: TimeInterval = defaultBudget) -> [String: CommandProbeOutcome] {
        let sorted = commands.sorted()
        guard !sorted.isEmpty else { return [:] }

        let results = CoreLock<[String: CommandProbeOutcome]>(initialState: [:])
        let iterator = CoreLock(sorted.makeIterator())
        let semaphore = DispatchSemaphore(value: maxConcurrency)
        let group = DispatchGroup()
        let deadline = Date().addingTimeInterval(budget)

        let workerCount = min(maxConcurrency, sorted.count)
        for _ in 0..<workerCount {
            group.enter()
            DispatchQueue.global(qos: .utility).async {
                defer { group.leave() }
                while Date() < deadline {
                    semaphore.wait()
                    defer { semaphore.signal() }
                    guard let command = iterator.withLock({ $0.next() }) else { return }
                    let outcome = probe(command: command, platform: platform, launcher: launcher)
                    results.withLock { $0[command] = outcome }
                }
            }
        }
        _ = group.wait(timeout: .now() + budget)
        return results.withLock { $0 }
    }

    /// 硬编码候选目录（§4.2）。`~` 用 `platform.homeDirectory` 展开。
    public static func candidateDirectories(for platform: any PlatformAdapter) -> [URL] {
        let home = platform.homeDirectory
        func expand(_ raw: String) -> URL {
            if raw.hasPrefix("~/") {
                return home.appendingPathComponent(String(raw.dropFirst(2)), isDirectory: true)
            }
            return URL(fileURLWithPath: raw, isDirectory: true)
        }
        switch platform.platform {
        case .macos:
            return ["/opt/homebrew/bin", "/usr/local/bin", "~/.cargo/bin", "~/.local/bin", "~/.npm-global/bin", "~/.bun/bin", "~/go/bin", "/opt/local/bin"].map(expand)
        case .linux:
            return ["/usr/local/bin", "/usr/bin", "~/.local/bin", "~/.cargo/bin", "~/.npm-global/bin", "~/.bun/bin", "~/go/bin", "/snap/bin"].map(expand)
        case .windows:
            var dirs: [URL] = []
            if let appData = platform.environmentVariable("APPDATA") {
                dirs.append(URL(fileURLWithPath: appData + "\\npm", isDirectory: true))
            }
            if let localAppData = platform.environmentVariable("LOCALAPPDATA") {
                dirs.append(URL(fileURLWithPath: localAppData + "\\Programs", isDirectory: true))
                dirs.append(URL(fileURLWithPath: localAppData + "\\Microsoft\\WindowsApps", isDirectory: true))
            }
            dirs.append(home.appendingPathComponent(".cargo/bin", isDirectory: true))
            dirs.append(home.appendingPathComponent(".bun/bin", isDirectory: true))
            return dirs
        }
    }

    static func existsInCandidateDirectories(_ command: String, platform: any PlatformAdapter) -> Bool {
        let names: [String]
        if platform.platform == .windows {
            names = windowsPathtext.map { command + $0.lowercased() }
        } else {
            names = [command]
        }
        for directory in candidateDirectories(for: platform) {
            for name in names {
                let candidate = directory.appendingPathComponent(name, isDirectory: false)
                if let identity = try? platform.identity(at: candidate), identity.kind == .regular {
                    return true
                }
            }
        }
        return false
    }
}
```

**关于 `testProbeAllDropsCommandsExceedingBudget`**：`RecordingLauncher.delay = 1.5` 让每次 `run` 阻塞 1.5 秒，9 个命令、8 并发、预算 0.5 秒。`group.wait(timeout: .now() + 0.5)` 在 0.5 秒后返回 `.timedOut`，此时没有任何 `probe` 完成，结果字典为空。但 `DispatchQueue.global` 上的 8 个 worker 仍在 `Thread.sleep`，`sandbox.cleanup()` 可能在它们返回后还会访问 `results.withLock`——这不影响正确性（`results` 是独立对象），但为了测试干净，在 `tearDown` 里 `Thread.sleep(forTimeInterval: 1.6)` 等 worker 结束再 `cleanup()`。**在 `tearDown` 开头加这一行。**

- [ ] **Step 4: 跑测试直到 PASS**

```bash
swift test --filter CommandProbeTests 2>&1 | grep -E "error:|XCTAssert|Executed" | head -20
```

预期 `Executed 10 tests, with 0 failures`。

- [ ] **Step 5: Commit**

```bash
git add Sources/AICleanerCore/Inventory/CommandProbe.swift Tests/AICleanerCoreTests/CommandProbeTests.swift
git commit -m "feat(inventory): add CommandProbe with fixed-argv which/where, candidate directory fallback, and budgeted concurrency"
```

### Task 5: `MCPHealthEvaluator` — 判定 + 包缓存 + `statusReason` 键

**Files:**
- Create: `Sources/AICleanerCore/Inventory/MCPHealthEvaluator.swift`
- Test: `Tests/AICleanerCoreTests/MCPHealthEvaluatorTests.swift`

**Interfaces:**
- Consumes: `MCPServerEntry`（Task 1，含 `commandOutsidePath`）、`CommandProbe.probeAll(commands:platform:launcher:budget:)`（Task 4）、`CommandProbeOutcome`、`LocalizedMessage(key:)`、`platform.identity(at:)`、`platform.homeDirectory`。
- Produces:

```swift
public enum MCPHealthEvaluator {
    public static let totalBudget: TimeInterval = 10

    /// 给 Reader 产出的未判定条目填 status / statusReason / statusReasonMessage / commandOutsidePath。输入顺序 = 输出顺序。
    public static func evaluate(entries: [MCPServerEntry], platform: any PlatformAdapter, launcher: any ProcessLaunching) -> [MCPServerEntry]

    enum LauncherKind: Equatable { case npx, uvx, bunx, runtime, other }
    static func launcherKind(for command: String?) -> LauncherKind
    static func packageName(fromArgs args: [String]) -> String?
    static func npxCacheContains(_ packageName: String, home: URL, platform: any PlatformAdapter) -> Bool
    static func weakCacheNonEmpty(_ kind: LauncherKind, home: URL) -> Bool
    static func resolveTilde(_ command: String, home: URL) -> String?
    static func isWindowsAbsolute(_ s: String) -> Bool
}
```

**`statusReason` 键与 `statusReasonMessage.key`**：`statusReasonMessage` 的 key 固定为 `inventory.mcp.reason.<statusReason>`，params 为 nil；`statusReason == nil` 时 `statusReasonMessage == nil`。键全集：`commandNotFound`、`commandPathMissing`、`commandFoundOutsidePath`、`packageNotCached`、`launcherCacheOnly`、`launcherCacheReady`、`packageCached`、`disabled`、`relativeCommand`、`remoteTransport`、`probeTimeout`、`probeUnavailable`。

**判定顺序**（每条 entry 独立）：

| 步 | 条件 | 结果 |
|---|---|---|
| 1 | `statusReason == "disabled"`（Reader 已标） | 原样返回，不探测 |
| 2 | transport `.http` / `.sse` | `unknown` + `remoteTransport` |
| 3 | transport `.unknown` | 原样返回 |
| 4 | `command == nil` | `unknown` + `probeUnavailable` |
| 5 | `command` 以 `~` 开头 → 用 `home` 展开；展开失败（`~user/...`） | `unknown` + `relativeCommand` |
| 6 | 展开后是绝对路径（`/` 开头或 Windows 盘符）→ `identity(at:)` 存在且 `.regular` → `ok`、reason nil；否则 | `broken` + `commandPathMissing` |
| 7 | 以 `./`、`../` 开头，或含 `$` | `unknown` + `relativeCommand` |
| 8 | 裸命令名 → 查 `probeAll` 结果：`.notFound` → `broken` + `commandNotFound`；`.unavailable` → `unknown` + `probeUnavailable`；`nil`（超预算）→ `unknown` + `probeTimeout`；`.found` → `outsidePath = false`；`.foundOutsidePath` → `outsidePath = true` | 继续 9 |
| 9 | `launcherKind`：`.runtime` / `.other` → `ok`，reason = `outsidePath ? "commandFoundOutsidePath" : nil`；`.npx` 且 `packageName != nil` → 缓存命中 `ok` + `packageCached`，未命中 `warn` + `packageNotCached`；`.npx` 且 `packageName == nil` → `ok`，reason 同 `.other` 规则；`.uvx` / `.bunx` → 缓存目录非空 `ok` + `launcherCacheReady`，否则 `warn` + `launcherCacheOnly` | `commandOutsidePath = outsidePath` |

**步骤 1 收集探测命令**：对所有「需要探测」的 entry 的 `command`（裸命令名，即不以 `/`、`~`、`./`、`../` 开头、不含 `$`、不是 Windows 绝对路径）取并集，**一次** `probeAll(budget: totalBudget)`。

- [ ] **Step 1: 写失败测试**

```swift
import XCTest
@testable import AICleanerCore

private final class EvaluatorStubLauncher: ProcessLaunching, @unchecked Sendable {
    private let lock = NSLock()
    private(set) var spawned: [String] = []
    let outcomes: [String: ProcessRunResult]

    init(_ outcomes: [String: ProcessRunResult]) {
        self.outcomes = outcomes
    }

    func run(executable: URL, arguments: [String], environment: [String: String], timeout: TimeInterval, outputLimit: Int) -> ProcessRunResult? {
        let command = arguments.last ?? ""
        lock.lock()
        spawned.append(command)
        lock.unlock()
        return outcomes[command] ?? ProcessRunResult(exitCode: 1)
    }
}

final class MCPHealthEvaluatorTests: XCTestCase {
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

    private let found = ProcessRunResult(exitCode: 0, standardOutput: "/usr/local/bin/x")

    private func entry(
        _ name: String,
        command: String? = nil,
        args: [String] = [],
        url: String? = nil,
        transport: MCPTransport = .stdio,
        reason: String? = nil
    ) -> MCPServerEntry {
        MCPServerEntry(
            entryID: name, sourceID: "s", clientID: "c", name: name, transport: transport,
            command: command, args: args, url: url, scope: "user", configPath: "/tmp/x",
            status: .unknown, statusReason: reason
        )
    }

    func testAbsoluteCommandExistsAndMissing() throws {
        let bin = try sandbox.createFile(relativeToHome: "bin/tool", byteCount: 4)
        let launcher = EvaluatorStubLauncher([:])
        let out = MCPHealthEvaluator.evaluate(
            entries: [entry("a", command: bin.path), entry("b", command: sandbox.homeURL.appendingPathComponent("nope").path)],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(out[0].status, .ok)
        XCTAssertNil(out[0].statusReason)
        XCTAssertNil(out[0].statusReasonMessage)
        XCTAssertEqual(out[1].status, .broken)
        XCTAssertEqual(out[1].statusReason, "commandPathMissing")
        XCTAssertEqual(out[1].statusReasonMessage?.key, "inventory.mcp.reason.commandPathMissing")
        XCTAssertTrue(launcher.spawned.isEmpty, "绝对路径不 spawn")
    }

    func testTildeExpandsAndRelativeIsUnknown() {
        let out = MCPHealthEvaluator.evaluate(
            entries: [
                entry("a", command: "~/definitely-missing-bin"),
                entry("b", command: "./rel/tool"),
                entry("c", command: "$HOME/bin/x"),
                entry("d", command: "~otheruser/bin/x"),
            ],
            platform: platform, launcher: EvaluatorStubLauncher([:])
        )
        XCTAssertEqual(out[0].status, .broken)
        XCTAssertEqual(out[0].statusReason, "commandPathMissing")
        XCTAssertEqual(out[1].statusReason, "relativeCommand")
        XCTAssertEqual(out[2].statusReason, "relativeCommand")
        XCTAssertEqual(out[3].statusReason, "relativeCommand")
        XCTAssertTrue(out.allSatisfy { $0.status == .unknown || $0 === out[0] })
    }

    func testDisabledAndRemoteAreUnknownWithoutProbing() {
        let launcher = EvaluatorStubLauncher([:])
        let out = MCPHealthEvaluator.evaluate(
            entries: [entry("d", command: "npx", reason: "disabled"), entry("r", url: "https://h/mcp", transport: .http), entry("s", url: "https://h/sse", transport: .sse), entry("u", transport: .unknown)],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(out[0].status, .unknown)
        XCTAssertEqual(out[0].statusReason, "disabled")
        XCTAssertNil(out[0].statusReasonMessage, "disabled 由 Reader 标记，Evaluator 不改写")
        XCTAssertEqual(out[1].statusReason, "remoteTransport")
        XCTAssertEqual(out[2].statusReason, "remoteTransport")
        XCTAssertEqual(out[3].status, .unknown)
        XCTAssertNil(out[3].statusReason)
        XCTAssertTrue(launcher.spawned.isEmpty)
    }

    func testBareCommandNotFoundUnavailableTimeout() {
        let launcher = EvaluatorStubLauncher([
            "definitely-missing-cmd-zz": ProcessRunResult(exitCode: 1),
            "definitely-timeout-cmd-zz": ProcessRunResult(exitCode: -1, timedOut: true),
        ])
        let out = MCPHealthEvaluator.evaluate(
            entries: [entry("a", command: "definitely-missing-cmd-zz"), entry("b", command: "definitely-timeout-cmd-zz"), entry("c", command: "definitely-unlisted-cmd-zz")],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(out[0].status, .broken)
        XCTAssertEqual(out[0].statusReason, "commandNotFound")
        XCTAssertEqual(out[1].status, .unknown)
        XCTAssertEqual(out[1].statusReason, "probeUnavailable")
        XCTAssertEqual(out[2].status, .unknown)
        XCTAssertEqual(out[2].statusReason, "notFound")
    }

    func testNpxCacheHitAndMiss() throws {
        _ = try sandbox.createDirectory(relativeToHome: ".npm/_npx/h1/node_modules/chrome-devtools-mcp")
        _ = try sandbox.createDirectory(relativeToHome: ".npm/_npx/h2/node_modules/@scope/pkg")
        let launcher = EvaluatorStubLauncher(["npx": found])
        let out = MCPHealthEvaluator.evaluate(
            entries: [
                entry("hit", command: "npx", args: ["chrome-devtools-mcp@latest"]),
                entry("scoped", command: "npx", args: ["-y", "@scope/pkg@1.0.0"]),
                entry("miss", command: "npx", args: ["never-installed-pkg"]),
            ],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(out[0].status, .ok)
        XCTAssertEqual(out[0].statusReason, "packageCached")
        XCTAssertEqual(out[1].status, .ok)
        XCTAssertEqual(out[1].statusReason, "packageCached")
        XCTAssertEqual(out[2].status, .warn)
        XCTAssertEqual(out[2].statusReason, "packageNotCached")
        XCTAssertEqual(launcher.spawned, ["npx"], "三个 server 共用一次 which")
    }

    func testUvxBunxWeakSignal() throws {
        let launcher = EvaluatorStubLauncher(["uvx": found, "bunx": found])
        let entries = [entry("u", command: "uvx", args: ["pkg"]), entry("bx", command: "bunx", args: ["pkg"])]
        let empty = MCPHealthEvaluator.evaluate(entries: entries, platform: platform, launcher: launcher)
        XCTAssertEqual(empty[0].status, .warn)
        XCTAssertEqual(empty[0].statusReason, "launcherCacheOnly")
        XCTAssertEqual(empty[1].statusReason, "launcherCacheOnly")
        _ = try sandbox.createFile(relativeToHome: ".cache/uv/archive-v0/abc", byteCount: 1)
        _ = try sandbox.createFile(relativeToHome: ".bun/install/cache/xyz.npm", byteCount: 1)
        let ready = MCPHealthEvaluator.evaluate(entries: entries, platform: platform, launcher: launcher)
        XCTAssertEqual(ready[0].status, .ok)
        XCTAssertEqual(ready[0].statusReason, "launcherCacheReady")
        XCTAssertEqual(ready[1].statusReason, "launcherCacheReady")
    }

    func testRuntimeAndNoPackageArgsAreOk() {
        let out = MCPHealthEvaluator.evaluate(
            entries: [entry("n", command: "node", args: ["/x.js"]), entry("np", command: "npx", args: ["-y"])],
            platform: platform, launcher: EvaluatorStubLauncher(["node": found, "npx": found])
        )
        XCTAssertEqual(out[0].status, .ok)
        XCTAssertNil(out[0].statusReason)
        XCTAssertEqual(out[1].status, .ok)
        XCTAssertNil(out[1].statusReason)
    }

    func testFoundOutsidePathFlagAndReason() throws {
        // 在沙箱 home 的候选目录里造 npx 与 outside-tool，保证不依赖宿主机是否安装了这些命令。
        _ = try sandbox.createFile(relativeToHome: ".local/bin/npx", byteCount: 1)
        _ = try sandbox.createFile(relativeToHome: ".local/bin/outside-tool", byteCount: 1)
        _ = try sandbox.createDirectory(relativeToHome: ".npm/_npx/h9/node_modules/some-pkg")
        let launcher = EvaluatorStubLauncher(["outside-tool": ProcessRunResult(exitCode: 1), "npx": ProcessRunResult(exitCode: 1)])
        let out = MCPHealthEvaluator.evaluate(
            entries: [entry("o", command: "outside-tool", args: ["/x.js"]), entry("n", command: "npx", args: ["some-pkg"])],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(out[0].status, .ok)
        XCTAssertEqual(out[0].statusReason, "commandFoundOutsidePath")
        XCTAssertTrue(out[0].commandOutsidePath)
        XCTAssertEqual(out[1].status, .ok)
        XCTAssertEqual(out[1].statusReason, "packageCached", "缓存结论优先于 outsidePath")
        XCTAssertTrue(out[1].commandOutsidePath)
    }

    func testPackageNameExtraction() {
        XCTAssertEqual(MCPHealthEvaluator.packageName(fromArgs: ["-y", "chrome-devtools-mcp@latest"]), "chrome-devtools-mcp")
        XCTAssertEqual(MCPHealthEvaluator.packageName(fromArgs: ["-p", "ignored", "@scope/pkg@1.2.3"]), "@scope/pkg")
        XCTAssertEqual(MCPHealthEvaluator.packageName(fromArgs: ["--package", "x", "target@2.0.0"]), "target")
        XCTAssertEqual(MCPHealthEvaluator.packageName(fromArgs: ["-y"]), nil)
        XCTAssertEqual(MCPHealthEvaluator.packageName(fromArgs: ["--quiet", "pkg"]), "pkg")
        XCTAssertEqual(MCPHealthEvaluator.packageName(fromArgs: ["@scope/pkg"]), "@scope/pkg")
        XCTAssertEqual(MCPHealthEvaluator.packageName(fromArgs: []), nil)
    }

    func testLauncherKind() {
        XCTAssertEqual(MCPHealthEvaluator.launcherKind(for: "npx"), .npx)
        XCTAssertEqual(MCPHealthEvaluator.launcherKind(for: "uvx"), .uvx)
        XCTAssertEqual(MCPHealthEvaluator.launcherKind(for: "bunx"), .bunx)
        XCTAssertEqual(MCPHealthEvaluator.launcherKind(for: "python3"), .runtime)
        XCTAssertEqual(MCPHealthEvaluator.launcherKind(for: "node"), .runtime)
        XCTAssertEqual(MCPHealthEvaluator.launcherKind(for: "some-binary"), .other)
        XCTAssertEqual(MCPHealthEvaluator.launcherKind(for: nil), .other)
    }

    func testWindowsAbsolutePaths() {
        XCTAssertTrue(MCPHealthEvaluator.isWindowsAbsolute("C:\\Users\\x\\tool.exe"))
        XCTAssertTrue(MCPHealthEvaluator.isWindowsAbsolute("D:/bin/tool"))
        XCTAssertFalse(MCPHealthEvaluator.isWindowsAbsolute("npx"))
        XCTAssertFalse(MCPHealthEvaluator.isWindowsAbsolute("./rel"))
        XCTAssertFalse(MCPHealthEvaluator.isWindowsAbsolute("C:tool"))
    }
}
```

**`testBareCommandNotFoundUnavailableTimeout` 的说明**：第三个 entry `never-probed-cmd` 不在 stub 的 `outcomes` 里，stub 对它返回 `exitCode: 1`，所以结果是 `broken / commandNotFound`——**不是** `probeTimeout`。把那条断言改为：

```swift
        XCTAssertEqual(out[2].status, .broken)
        XCTAssertEqual(out[2].statusReason, "commandNotFound")
```

要测真正的「超预算 → `probeTimeout`」，需要让 stub 阻塞，见下面的独立用例（追加到类里）：

```swift
    func testOverBudgetCommandsBecomeProbeTimeout() {
        final class SlowLauncher: ProcessLaunching, @unchecked Sendable {
            func run(executable: URL, arguments: [String], environment: [String: String], timeout: TimeInterval, outputLimit: Int) -> ProcessRunResult? {
                Thread.sleep(forTimeInterval: 1.5)
                return ProcessRunResult(exitCode: 0, standardOutput: "/x")
            }
        }
        let entries = (1...9).map { entry("s\($0)", command: "slow-cmd-\($0)") }
        let out = MCPHealthEvaluator.evaluate(entries: entries, platform: platform, launcher: SlowLauncher())
        XCTAssertTrue(out.allSatisfy { $0.status == .unknown && $0.statusReason == "probeTimeout" })
        Thread.sleep(forTimeInterval: 1.6)   // 等 worker 结束再清理沙箱
    }
```

- [ ] **Step 2: 跑测试确认失败**

```bash
swift test --filter MCPHealthEvaluatorTests 2>&1 | grep -E "error:" | head -3
```

- [ ] **Step 3: 实现 `MCPHealthEvaluator`**

```swift
import Foundation

/// 按 §4.1 给 MCP server 条目填只读健康判定。绝不 spawn MCP server 进程；唯一的子进程由 `CommandProbe` 负责。
public enum MCPHealthEvaluator {
    public static let totalBudget: TimeInterval = 10

    enum LauncherKind: Equatable {
        case npx, uvx, bunx, runtime, other
    }

    public static func evaluate(entries: [MCPServerEntry], platform: any PlatformAdapter, launcher: any ProcessLaunching) -> [MCPServerEntry] {
        var commandsToProbe: Set<String> = []
        for entry in entries where needsProbe(entry) {
            if let command = entry.command { commandsToProbe.insert(command) }
        }
        let probeResults = CommandProbe.probeAll(commands: commandsToProbe, platform: platform, launcher: launcher, budget: totalBudget)
        let home = platform.homeDirectory
        return entries.map { reify($0, probeResults: probeResults, home: home, platform: platform) }
    }

    private static func needsProbe(_ entry: MCPServerEntry) -> Bool {
        guard entry.statusReason != "disabled", entry.transport == .stdio, let command = entry.command else { return false }
        if command.hasPrefix("/") || command.hasPrefix("~") || command.hasPrefix("./") || command.hasPrefix("../") { return false }
        if command.contains("$") || isWindowsAbsolute(command) { return false }
        return true
    }

    private static func reify(_ e: MCPServerEntry, probeResults: [String: CommandProbeOutcome], home: URL, platform: any PlatformAdapter) -> MCPServerEntry {
        if e.statusReason == "disabled" { return e }

        switch e.transport {
        case .http, .sse:
            return replacing(e, status: .unknown, reason: "remoteTransport")
        case .unknown:
            return e
        case .stdio:
            break
        }

        guard let command = e.command else {
            return replacing(e, status: .unknown, reason: "probeUnavailable")
        }

        var effectiveCommand = command
        if command.hasPrefix("~") {
            guard let expanded = resolveTilde(command, home: home) else {
                return replacing(e, status: .unknown, reason: "relativeCommand")
            }
            effectiveCommand = expanded
        }

        if effectiveCommand.hasPrefix("/") || isWindowsAbsolute(effectiveCommand) {
            if isRegularFile(effectiveCommand, platform: platform) {
                return replacing(e, status: .ok, reason: nil)
            }
            return replacing(e, status: .broken, reason: "commandPathMissing")
        }

        if effectiveCommand.hasPrefix("./") || effectiveCommand.hasPrefix("../") || effectiveCommand.contains("$") {
            return replacing(e, status: .unknown, reason: "relativeCommand")
        }

        var outsidePath = false
        switch probeResults[command] {
        case .found:
            break
        case .foundOutsidePath:
            outsidePath = true
        case .notFound:
            return replacing(e, status: .broken, reason: "commandNotFound")
        case .unavailable:
            return replacing(e, status: .unknown, reason: "probeUnavailable")
        case nil:
            return replacing(e, status: .unknown, reason: "probeTimeout")
        }

        let kind = launcherKind(for: effectiveCommand)
        let status: MCPHealthStatus
        let reason: String?
        switch kind {
        case .runtime, .other:
            status = .ok
            reason = outsidePath ? "commandFoundOutsidePath" : nil
        case .npx:
            if let package = packageName(fromArgs: e.args) {
                if npxCacheContains(package, home: home, platform: platform) {
                    status = .ok
                    reason = "packageCached"
                } else {
                    status = .warn
                    reason = "packageNotCached"
                }
            } else {
                status = .ok
                reason = outsidePath ? "commandFoundOutsidePath" : nil
            }
        case .uvx, .bunx:
            if weakCacheNonEmpty(kind, home: home) {
                status = .ok
                reason = "launcherCacheReady"
            } else {
                status = .warn
                reason = "launcherCacheOnly"
            }
        }
        return replacing(e, status: status, reason: reason, outsidePath: outsidePath)
    }

    private static func replacing(_ e: MCPServerEntry, status: MCPHealthStatus, reason: String?, outsidePath: Bool = false) -> MCPServerEntry {
        MCPServerEntry(
            entryID: e.entryID,
            sourceID: e.sourceID,
            clientID: e.clientID,
            name: e.name,
            transport: e.transport,
            command: e.command,
            args: e.args,
            url: e.url,
            envKeys: e.envKeys,
            headerKeys: e.headerKeys,
            scope: e.scope,
            projectPath: e.projectPath,
            configPath: e.configPath,
            status: status,
            statusReason: reason,
            statusReasonMessage: reason.map { LocalizedMessage(key: "inventory.mcp.reason.\($0)") },
            commandOutsidePath: outsidePath
        )
    }

    private static func isRegularFile(_ path: String, platform: any PlatformAdapter) -> Bool {
        guard let identity = try? platform.identity(at: URL(fileURLWithPath: path)) else { return false }
        return identity.kind == .regular
    }

    static func resolveTilde(_ command: String, home: URL) -> String? {
        if command == "~" { return PlatformPath.fileSystemPath(for: home) }
        guard command.hasPrefix("~/") else { return nil }
        return PlatformPath.fileSystemPath(for: home.appendingPathComponent(String(command.dropFirst(2))))
    }

    /// `C:\...` 或 `D:/...`；`C:tool`（驱动器相对路径）不算。
    static func isWindowsAbsolute(_ s: String) -> Bool {
        guard s.count >= 3, let first = s.first, first.isLetter else { return false }
        let index = s.index(after: s.startIndex)
        guard s[index] == ":" else { return false }
        let separator = s[s.index(after: index)]
        return separator == "\\" || separator == "/"
    }

    static func launcherKind(for command: String?) -> LauncherKind {
        guard let command else { return .other }
        let name = (command as NSString).lastPathComponent.lowercased()
        switch name {
        case "npx": return .npx
        case "uvx": return .uvx
        case "bunx": return .bunx
        case "node", "python", "python3", "uv", "deno", "bun": return .runtime
        default: return .other
        }
    }

    /// 跳过无值开关与带值开关（及其值），取首个非开关参数；剥 `@version`，保留 `@scope/`。
    static func packageName(fromArgs args: [String]) -> String? {
        let flagsWithValue: Set<String> = ["-p", "--package", "--packages", "-c", "--call", "--from"]
        var skipNext = false
        for arg in args {
            if skipNext {
                skipNext = false
                continue
            }
            if arg == "--" { continue }
            if arg.hasPrefix("-") {
                if flagsWithValue.contains(arg) { skipNext = true }
                continue
            }
            return stripVersion(arg)
        }
        return nil
    }

    private static func stripVersion(_ spec: String) -> String {
        if let slash = spec.lastIndex(of: "/") {
            // scoped：只剥离 `/` 之后、非起始位置的 `@`
            if let at = spec[slash...].dropFirst().firstIndex(of: "@") {
                return String(spec[..<at])
            }
            return spec
        }
        if let at = spec.firstIndex(of: "@"), at != spec.startIndex {
            return String(spec[..<at])
        }
        return spec
    }

    static func npxCacheContains(_ packageName: String, home: URL, platform: any PlatformAdapter) -> Bool {
        let npxRoot = home.appendingPathComponent(".npm/_npx", isDirectory: true)
        guard let hashes = try? FileManager.default.contentsOfDirectory(at: npxRoot, includingPropertiesForKeys: nil) else { return false }
        for hash in hashes {
            let candidate = hash
                .appendingPathComponent("node_modules", isDirectory: true)
                .appendingPathComponent(packageName, isDirectory: true)
            if let identity = try? platform.identity(at: candidate), identity.kind == .directory {
                return true
            }
        }
        return false
    }

    static func weakCacheNonEmpty(_ kind: LauncherKind, home: URL) -> Bool {
        let directory: URL
        switch kind {
        case .uvx: directory = home.appendingPathComponent(".cache/uv/archive-v0", isDirectory: true)
        case .bunx: directory = home.appendingPathComponent(".bun/install/cache", isDirectory: true)
        case .npx, .runtime, .other: return false
        }
        guard let entries = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) else { return false }
        return !entries.isEmpty
    }
}
```

- [ ] **Step 4: 跑测试直到 PASS**

```bash
swift test --filter MCPHealthEvaluatorTests 2>&1 | grep -E "error:|XCTAssert|Executed" | head -20
```

预期 `Executed 12 tests, with 0 failures`。重点核对：
- `testTildeExpandsAndRelativeIsUnknown` 最后一条 `XCTAssertTrue(out.allSatisfy { ... })` 是弱断言，仅用于确认没有 `.ok`；若想更强可改为逐条断言。
- **测试隔离**：`SandboxPlatformAdapter` 包装了 `HostPlatformAdapter`，`identity(at:)` 对候选目录白名单里的宿主机绝对路径（如 `/opt/homebrew/bin`）照常生效。因此所有「期望 `notFound`」的用例都使用宿主机不可能存在的命令名（`*-zz` 后缀）；所有「期望 `foundOutsidePath`」的用例都在沙箱 home 的 `~/.local/bin`（白名单成员）里先造出文件。`testNpxCacheHitAndMiss` / `testRuntimeAndNoPackageArgsAreOk` / `testUvxBunxWeakSignal` 里 stub 对 `npx` / `node` / `uvx` / `bunx` 直接返回 `found`，不依赖候选目录。
- `testFoundOutsidePathFlagAndReason`：stub 对 `npx` 与 `outside-tool` 返回 `exitCode: 1`，`which` 失败 → 候选目录命中沙箱里的 `~/.local/bin/npx` → `.foundOutsidePath`。`outside-tool` 是 `.other` → `ok` + `commandFoundOutsidePath`；`npx` 缓存命中 → `ok` + `packageCached`（缓存结论优先），两者 `commandOutsidePath == true`。

- [ ] **Step 5: Commit**

```bash
git add Sources/AICleanerCore/Inventory/MCPHealthEvaluator.swift Tests/AICleanerCoreTests/MCPHealthEvaluatorTests.swift
git commit -m "feat(inventory): add MCPHealthEvaluator with section 4.1 verdicts, package-cache checks, and stable statusReason keys"
```

### Task 6: frontmatter 缩进解析（`metadata.requires.bins`）+ `SkillDependencyChecker`

**Files:**
- Modify: `Sources/AICleanerCore/Inventory/SkillInventoryScanner.swift`
  - 第 8–24 行 `SkillScanOutput`（加 `requiresBinsByEntryID`）
  - 第 50–55 行 `FrontmatterMetadata`（加 `requiresBins`）
  - 第 326–328 行与 350 行附近两处 `buildSkillEntity` 调用（改为接收元组返回）
  - `buildSkillEntity` 定义（返回类型改为 `(entity: SkillEntity, requiresBins: [String])`）
  - 第 604–676 行 `parseFrontmatter`（把 `frontmatterLines` 传给新的 `parseRequiresBins`）
- Create: `Sources/AICleanerCore/Inventory/SkillDependencyChecker.swift`
- Test: `Tests/AICleanerCoreTests/SkillInventoryScannerTests.swift`（追加 3 个 frontmatter 用例）
- Test: `Tests/AICleanerCoreTests/SkillDependencyCheckerTests.swift`

**Interfaces:**
- Consumes: `SkillEntity`（Task 1 含 `depsUnknown`）、`CommandProbe.probeAll`。
- Produces:
  - `SkillScanOutput.init(entities:unlinkedMounts:sourceStatuses:requiresBinsByEntryID: [String: [String]] = [:])`；`public let requiresBinsByEntryID: [String: [String]]`
  - `SkillInventoryScanner.parseRequiresBins(frontmatterLines: [Substring]) -> [String]`（`static`，internal）
  - `public enum SkillDependencyChecker { public static func check(entities: [SkillEntity], requiresBinsByEntryID: [String: [String]], platform: any PlatformAdapter, launcher: any ProcessLaunching, budget: TimeInterval = CommandProbe.defaultBudget) -> [SkillEntity] }`

**`parseRequiresBins` 规则（§3.7）**：追踪缩进层级——`metadata:` 的缩进为 `m`；在其后缩进 `> m` 的行里找 `requires:`（缩进 `r`）；在 `requires:` 之后缩进 `> r` 的行里找 `bins:`；遇到缩进 `<= m` 的非空非注释行即离开 `metadata` 块。`bins` 只支持**行内数组** `[ "a", 'b' ]`，块式列表（`- a`）返回空。元素去引号、去空白、丢弃空串与含 `/` 或 `\` 的值。没找到 → `[]`。

- [ ] **Step 1: 追加 frontmatter 失败测试**

先找到 `SkillInventoryScannerTests` 类的末尾（最后一个 `}` 之前），追加：

```swift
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
        XCTAssertEqual(SkillInventoryScanner.parseRequiresBins(frontmatterLines: []), [])
    }

    func testScanExposesRequiresBinsByEntryID() throws {
        let sandbox = try TestSandbox()
        defer { sandbox.cleanup() }
        let platform = SandboxPlatformAdapter(wrapping: HostPlatformAdapter.shared, platform: .macos, homeDirectory: sandbox.homeURL)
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
```

如果该文件已有 `setUp` 持有 `sandbox` / `platform`，`testScanExposesRequiresBinsByEntryID` 可以改用它们；关键是**不要**在 `defer { sandbox.cleanup() }` 之后继续使用沙箱。

- [ ] **Step 2: 跑测试确认失败**

```bash
swift test --filter SkillInventoryScannerTests/testParseRequiresBins SkillInventoryScannerTests/testScanExposesRequiresBinsByEntryID 2>&1 | grep -E "error:" | head -3
```

预期：`type 'SkillInventoryScanner' has no member 'parseRequiresBins'`、`extra argument 'requiresBinsByEntryID'` 等。

- [ ] **Step 3: 改 `SkillScanOutput` 与 `FrontmatterMetadata`**

`SkillScanOutput`：

```swift
public struct SkillScanOutput: Equatable, Sendable {
    public let entities: [SkillEntity]
    public let unlinkedMounts: [UnlinkedSkillMount]
    public let sourceStatuses: [String: InventorySourceStatus]
    /// entryID → frontmatter `metadata.requires.bins`（已清洗）。scanner 不探测，只负责解析。
    public let requiresBinsByEntryID: [String: [String]]

    public init(
        entities: [SkillEntity],
        unlinkedMounts: [UnlinkedSkillMount],
        sourceStatuses: [String: InventorySourceStatus],
        requiresBinsByEntryID: [String: [String]] = [:]
    ) {
        self.entities = entities
        self.unlinkedMounts = unlinkedMounts
        self.sourceStatuses = sourceStatuses
        self.requiresBinsByEntryID = requiresBinsByEntryID
    }
}
```

`FrontmatterMetadata`：加 `let requiresBins: [String]`。文件里所有 `FrontmatterMetadata(name: nil, description: nil, version: nil)` 共 6 处（第 609、614、627、642 行附近）改为 `FrontmatterMetadata(name: nil, description: nil, version: nil, requiresBins: [])`；最后一处 `return FrontmatterMetadata(name: name, description: description, version: version)` 改为：

```swift
        return FrontmatterMetadata(
            name: name,
            description: description,
            version: version,
            requiresBins: parseRequiresBins(frontmatterLines: frontmatterLines)
        )
```

- [ ] **Step 4: 实现 `parseRequiresBins`**

在 `parseFrontmatter` 之后、`stripMatchingQuotes` 之前加：

```swift
    /// 读取 `metadata.requires.bins` 行内数组。只追踪一层缩进关系：`requires:` 必须比 `metadata:` 深，`bins:` 必须比 `requires:` 深。
    /// 块式列表不支持（返回空）。含路径分隔符的元素被丢弃——`bins` 的语义是命令名。
    static func parseRequiresBins(frontmatterLines: [Substring]) -> [String] {
        var metadataIndent: Int?
        var requiresIndent: Int?

        for line in frontmatterLines {
            let indent = line.prefix(while: { $0 == " " || $0 == "\t" }).count
            let content = line.drop(while: { $0 == " " || $0 == "\t" }).trimmingCharacters(in: .whitespaces)
            guard !content.isEmpty, !content.hasPrefix("#") else { continue }

            if let metadata = metadataIndent, indent <= metadata {
                metadataIndent = nil
                requiresIndent = nil
            }

            if metadataIndent == nil {
                if content == "metadata:" || content.hasPrefix("metadata:") {
                    metadataIndent = indent
                }
                continue
            }
            guard let metadata = metadataIndent, indent > metadata else { continue }

            if requiresIndent == nil {
                if content.hasPrefix("requires:") {
                    requiresIndent = indent
                }
                continue
            }
            guard let requires = requiresIndent, indent > requires else { continue }

            if content.hasPrefix("bins:") {
                let raw = content.dropFirst("bins:".count).trimmingCharacters(in: .whitespaces)
                return parseInlineStringArray(raw).filter { !$0.isEmpty && !$0.contains("/") && !$0.contains("\\") }
            }
        }
        return []
    }

    private static func parseInlineStringArray(_ raw: String) -> [String] {
        var body = raw
        if body.hasPrefix("["), body.hasSuffix("]") {
            body = String(body.dropFirst().dropLast())
        }
        return body
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "\"'")) }
    }
```

- [ ] **Step 5: 改 `buildSkillEntity` 与调用处**

`buildSkillEntity` 的返回类型改为 `(entity: SkillEntity, requiresBins: [String])`。找到它的 `return SkillEntity(...)`，改为 `return (SkillEntity(...), frontmatter.requiresBins)`。`scan()` 里两处调用：

```swift
                let built = buildSkillEntity(...)
                records.append(EntityRecord(entity: built.entity, mounts: [pending.mount]))
                requiresBinsByEntryID[built.entity.entryID] = built.requiresBins
```

```swift
            let built = buildSkillEntity(...)
            let newIndex = records.count
            recordIndexByKey[pending.targetKey] = newIndex
            records.append(EntityRecord(entity: built.entity))
            requiresBinsByEntryID[built.entity.entryID] = built.requiresBins
```

在 `scan()` 开头声明 `var requiresBinsByEntryID: [String: [String]] = [:]`，并把最终 `return SkillScanOutput(entities:..., unlinkedMounts:..., sourceStatuses:...)` 加上 `requiresBinsByEntryID: requiresBinsByEntryID`。`finalEntities` 重建 `SkillEntity` 时保持 `depsMissing: e.depsMissing`（恒为空）并加 `depsUnknown: e.depsUnknown`。

- [ ] **Step 6: 跑 scanner 全部测试**

```bash
swift test --filter SkillInventoryScannerTests 2>&1 | grep -E "error:|XCTAssert|Executed" | head -20
```

预期全部 PASS（原有用例 + 新增 3 个）。

- [ ] **Step 7: 写 `SkillDependencyChecker` 失败测试**

```swift
import XCTest
@testable import AICleanerCore

private final class DepsStubLauncher: ProcessLaunching, @unchecked Sendable {
    private let lock = NSLock()
    private(set) var spawned: [String] = []
    let outcomes: [String: ProcessRunResult]
    init(_ outcomes: [String: ProcessRunResult]) { self.outcomes = outcomes }
    func run(executable: URL, arguments: [String], environment: [String: String], timeout: TimeInterval, outputLimit: Int) -> ProcessRunResult? {
        let command = arguments.last ?? ""
        lock.lock(); spawned.append(command); lock.unlock()
        return outcomes[command] ?? ProcessRunResult(exitCode: 1)
    }
}

final class SkillDependencyCheckerTests: XCTestCase {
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

    private func entity(_ id: String) -> SkillEntity {
        SkillEntity(
            entryID: id, sourceID: "s", clientID: "c",
            entityKey: SkillEntityKey(volumeID: 1, fileID: UInt64(id.hashValue % 1000), fileIDHigh: 0),
            name: id, path: "/tmp/\(id)", sizeBytes: 0, reclaimableBytes: 0, sharedBytes: 0, fileCount: 0,
            modifiedAt: Date(), contentHash: "h", trust: .builtIn, allowsCleanup: true, removable: true
        )
    }

    func testMissingUnknownAndUndeclared() {
        let launcher = DepsStubLauncher([
            "definitely-missing-zz": ProcessRunResult(exitCode: 1),
            "definitely-timeout-zz": ProcessRunResult(exitCode: -1, timedOut: true),
        ])
        let out = SkillDependencyChecker.check(
            entities: [entity("a"), entity("b"), entity("c"), entity("d")],
            requiresBinsByEntryID: ["a": ["definitely-missing-zz"], "b": ["definitely-timeout-zz"], "c": []],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(out[0].depsMissing, ["definitely-missing-zz"])
        XCTAssertEqual(out[0].depsUnknown, [])
        XCTAssertEqual(out[1].depsMissing, [])
        XCTAssertEqual(out[1].depsUnknown, ["definitely-timeout-zz"])
        XCTAssertEqual(out[2].depsMissing, [])
        XCTAssertEqual(out[2].depsUnknown, [])
        XCTAssertEqual(out[3].depsMissing, [])
        XCTAssertEqual(out[3].depsUnknown, [])
        XCTAssertTrue(out[0].removable, "依赖缺失不影响 removable")
        XCTAssertEqual(launcher.spawned.sorted(), ["definitely-missing-zz", "definitely-timeout-zz"])
    }

    func testSharedBinProbedOnce() {
        let launcher = DepsStubLauncher(["lark-cli": ProcessRunResult(exitCode: 0, standardOutput: "/x")])
        _ = SkillDependencyChecker.check(
            entities: [entity("a"), entity("b")],
            requiresBinsByEntryID: ["a": ["lark-cli"], "b": ["lark-cli"]],
            platform: platform, launcher: launcher
        )
        XCTAssertEqual(launcher.spawned, ["lark-cli"])
    }

    func testNoBinsShortCircuitsWithoutSpawning() {
        let launcher = DepsStubLauncher([:])
        let out = SkillDependencyChecker.check(entities: [entity("a")], requiresBinsByEntryID: [:], platform: platform, launcher: launcher)
        XCTAssertEqual(out.count, 1)
        XCTAssertTrue(launcher.spawned.isEmpty)
    }
}
```

- [ ] **Step 8: 跑测试确认失败，然后实现**

```bash
swift test --filter SkillDependencyCheckerTests 2>&1 | grep -E "error:" | head -3
```

```swift
import Foundation

/// 只读检查 Skill frontmatter 声明的 `metadata.requires.bins` 是否可用。只回填 `depsMissing / depsUnknown`，不改 `removable`。
public enum SkillDependencyChecker {
    public static func check(
        entities: [SkillEntity],
        requiresBinsByEntryID: [String: [String]],
        platform: any PlatformAdapter,
        launcher: any ProcessLaunching,
        budget: TimeInterval = CommandProbe.defaultBudget
    ) -> [SkillEntity] {
        let allBins = Set(requiresBinsByEntryID.values.flatMap { $0 })
        guard !allBins.isEmpty else { return entities }
        let outcomes = CommandProbe.probeAll(commands: allBins, platform: platform, launcher: launcher, budget: budget)

        return entities.map { entity in
            let bins = requiresBinsByEntryID[entity.entryID] ?? []
            guard !bins.isEmpty else { return entity }
            var missing: [String] = []
            var unknown: [String] = []
            for bin in bins {
                switch outcomes[bin] {
                case .notFound:
                    missing.append(bin)
                case .found, .foundOutsidePath:
                    break
                case .unavailable, nil:
                    unknown.append(bin)
                }
            }
            return SkillEntity(
                entryID: entity.entryID,
                sourceID: entity.sourceID,
                clientID: entity.clientID,
                entityKey: entity.entityKey,
                name: entity.name,
                description: entity.description,
                version: entity.version,
                path: entity.path,
                sizeBytes: entity.sizeBytes,
                reclaimableBytes: entity.reclaimableBytes,
                sharedBytes: entity.sharedBytes,
                fileCount: entity.fileCount,
                modifiedAt: entity.modifiedAt,
                contentHash: entity.contentHash,
                trust: entity.trust,
                allowsCleanup: entity.allowsCleanup,
                managedByLock: entity.managedByLock,
                mounts: entity.mounts,
                dependentMountCount: entity.dependentMountCount,
                depsMissing: missing,
                depsUnknown: unknown,
                removable: entity.removable
            )
        }
    }
}
```

- [ ] **Step 9: 跑全部 Swift 测试**

```bash
swift test 2>&1 | grep -E "Executed .* tests|error:" | tail -3
```

预期全部 PASS。

- [ ] **Step 10: Commit**

```bash
git add Sources/AICleanerCore/Inventory/SkillInventoryScanner.swift Sources/AICleanerCore/Inventory/SkillDependencyChecker.swift Tests/AICleanerCoreTests/SkillInventoryScannerTests.swift Tests/AICleanerCoreTests/SkillDependencyCheckerTests.swift
git commit -m "feat(inventory): parse metadata.requires.bins from frontmatter and add SkillDependencyChecker"
```

### Task 7: Sidecar 接入 — `listInventory()` 返回真实 `mcpServers[]` 与 `depsMissing`

**Files:**
- Modify: `Sources/AICleanerSidecar/SidecarServer.swift`
  - 第 156–160 行 `init` 签名：加 `launcher: (any ProcessLaunching)? = nil`
  - 第 109 行附近：新增 `private let commandLauncher: any ProcessLaunching`
  - `init` body 的 `self.scanner = resolvedScanner` 附近：`self.commandLauncher = launcher ?? SystemProcessLauncher()`
  - 第 1292–1345 行 `listInventory()`：在 `SkillInventoryScanner.scan` 之后、`SkillDedupePlanner.plan` 之前插入 M2 流程
- Modify: `Tests/AICleanerSidecarTests/SidecarFlowTests.swift`
  - 第 1496–1510 行 `TestClient.init`：加 `launcher: (any ProcessLaunching)? = nil` 并透传
  - 文件末尾（`TestClient` 之后）加 `private final class InventoryStubLauncher`
  - `SidecarFlowTests` 类里追加 `testInventoryListIncludesMCPServersAndSkillDeps`

**Interfaces:**
- Consumes: `MCPSConfigReader.read(source:platform:)`、`MCPHealthEvaluator.evaluate(entries:platform:launcher:)`、`SkillDependencyChecker.check(entities:requiresBinsByEntryID:platform:launcher:budget:)`、`SkillScanOutput(entities:unlinkedMounts:sourceStatuses:requiresBinsByEntryID:)`（Task 6）。
- Produces: `inventory.list` 响应的 `mcpServers[]` 为真实数据；`skillEntities[].depsMissing / depsUnknown` 已填；`sources[].status` 对 `mcpConfig` 源反映解析状态（`ok / empty / unreadable / parseError`）；`SidecarServer.init(... launcher:)`。

- [ ] **Step 1: 写失败测试**

在 `SidecarFlowTests` 类的 `testInventoryPreviewTokenInvalidatedByRelist` 之后追加：

```swift
    func testInventoryListIncludesMCPServersAndSkillDeps() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let fm = FileManager.default

        // 1. 带 requires.bins 的 Skill（~/.agents/skills 是内置声明的共享技能库）
        let skillDir = fixture.root.appendingPathComponent(".agents/skills/lark-thing", isDirectory: true)
        try fm.createDirectory(at: skillDir, withIntermediateDirectories: true)
        try Data("""
        ---
        name: lark-thing
        metadata:
          requires:
            bins: ["definitely-missing-lark-zz"]
        ---
        """.utf8).write(to: skillDir.appendingPathComponent("SKILL.md"))

        // 2. MCP 配置（~/.claude.json 是内置声明的 mcpConfig 源）：一个 npx stdio + 一个 http
        let claudeJSON = fixture.root.appendingPathComponent(".claude.json")
        try Data(#"{"mcpServers": {"chrome": {"command": "npx", "args": ["chrome-devtools-mcp@latest"], "env": {"TOKEN": "must-not-leak"}}, "remote": {"url": "https://h.example.com/mcp?k=v"}}}"#.utf8).write(to: claudeJSON)

        // 3. 另一个 mcpConfig 源写成坏 JSON，验证 sources[].status = parseError
        let cursorDir = fixture.root.appendingPathComponent(".cursor", isDirectory: true)
        try fm.createDirectory(at: cursorDir, withIntermediateDirectories: true)
        try Data("{not json".utf8).write(to: cursorDir.appendingPathComponent("mcp.json"))

        let launcher = InventoryStubLauncher(outcomes: ["npx": ProcessRunResult(exitCode: 0, standardOutput: "/usr/local/bin/npx")])
        let client = TestClient(platform: fixture.platform, launcher: launcher)

        let list = try await client.call("inventory.list")

        let servers = try XCTUnwrap(list["mcpServers"]?.array)
        XCTAssertEqual(servers.count, 2)
        let chrome = try XCTUnwrap(servers.first { $0["name"]?.string == "chrome" })
        XCTAssertEqual(chrome["clientId"]?.string, "claude-code")
        XCTAssertEqual(chrome["status"]?.string, "warn")
        XCTAssertEqual(chrome["statusReason"]?.string, "packageNotCached")
        XCTAssertEqual(chrome["envKeys"]?.array?.compactMap(\.string), ["TOKEN"])
        XCTAssertFalse(String(describing: chrome).contains("must-not-leak"))
        let remote = try XCTUnwrap(servers.first { $0["name"]?.string == "remote" })
        XCTAssertEqual(remote["transport"]?.string, "http")
        XCTAssertEqual(remote["url"]?.string, "https://h.example.com/mcp?k=<redacted>")
        XCTAssertEqual(remote["statusReason"]?.string, "remoteTransport")

        let sources = try XCTUnwrap(list["sources"]?.array)
        let cursorSource = try XCTUnwrap(sources.first { $0["clientId"]?.string == "cursor" && $0["kind"]?.string == "mcpConfig" })
        XCTAssertEqual(cursorSource["status"]?.string, "parseError")

        let entities = try XCTUnwrap(list["skillEntities"]?.array)
        let lark = try XCTUnwrap(entities.first { $0["name"]?.string == "lark-thing" })
        XCTAssertEqual(lark["depsMissing"]?.array?.compactMap(\.string), ["definitely-missing-lark-zz"])
        XCTAssertEqual(lark["depsUnknown"]?.array?.compactMap(\.string), [])

        XCTAssertEqual(
            Set(launcher.spawnedArguments.map { $0.joined(separator: " ") }),
            ["which definitely-missing-lark-zz", "which npx"]
        )
    }
```

在文件末尾（`TestClient` 的 `}` 之后）追加替身：

```swift
private final class InventoryStubLauncher: ProcessLaunching, @unchecked Sendable {
    private let lock = NSLock()
    private(set) var spawnedArguments: [[String]] = []
    let outcomes: [String: ProcessRunResult]

    init(outcomes: [String: ProcessRunResult]) {
        self.outcomes = outcomes
    }

    func run(executable: URL, arguments: [String], environment: [String: String], timeout: TimeInterval, outputLimit: Int) -> ProcessRunResult? {
        lock.lock()
        spawnedArguments.append(arguments)
        lock.unlock()
        let command = arguments.last ?? ""
        return outcomes[command] ?? ProcessRunResult(exitCode: 1)
    }
}
```

**关于 `spawnedArguments`**：MCP 与 Skill 依赖各调用一次 `probeAll`，两次调用之间的顺序由 `listInventory()` 实现决定；断言用 `Set` 比较，不依赖顺序。每个调用的 argv 必须是 `["which", <cmd>]`——这正是「绝不经 shell、绝不 spawn 非白名单进程」在 sidecar 层的验证。

- [ ] **Step 2: 跑测试确认失败**

```bash
swift build --build-tests 2>&1 | grep -E "error:" | head -3
```

预期：`extra argument 'launcher' in call`（`TestClient.init` 还没有这个参数）。

- [ ] **Step 3: 改 `TestClient.init` 与 `SidecarServer.init`**

`TestClient.init`：

```swift
    init(platform: any PlatformAdapter, scanner: (any ScanPerforming)? = nil,
         extensionMethods: [String: SidecarExtensionHandler] = [:],
         legacyAppearance: @escaping @Sendable () -> AppearanceMode? = { nil },
         launcher: (any ProcessLaunching)? = nil) {
        let messages = self.messages
        server = SidecarServer(platform: platform, scanner: scanner, legacyAppearance: legacyAppearance,
                               extensionMethods: extensionMethods, launcher: launcher) { message in
            messages.withLock { $0.append(message) }
        }
    }
```

`SidecarServer.init` 签名在 `extensionMethods: [String: SidecarExtensionHandler] = [:],` 后加一行 `launcher: (any ProcessLaunching)? = nil,`。在 `private let uninstallExecutor: UninstallExecutor`（第 113 行附近）后加 `private let commandLauncher: any ProcessLaunching`。`init` body 里 `self.scanner = resolvedScanner` 后加 `self.commandLauncher = launcher ?? SystemProcessLauncher()`。

- [ ] **Step 4: 改 `listInventory()`**

现有代码：

```swift
        let scan = SkillInventoryScanner.scan(
            sources: resolved.accepted,
            platform: platform
        )
        inventoryRevision += 1
        let snapshot = SkillDedupePlanner.plan(
            scan: scan,
```

改为：

```swift
        let scan = SkillInventoryScanner.scan(
            sources: resolved.accepted,
            platform: platform
        )

        // M2: MCP 配置解析 → 健康判定；Skill 依赖检查。两者共用同一个 launcher，各自有 10 秒总预算。
        var mcpSourceStatuses: [String: InventorySourceStatus] = [:]
        var pendingMCPServers: [MCPServerEntry] = []
        for source in resolved.accepted where source.kind == .mcpConfig {
            let output = MCPSConfigReader.read(source: source, platform: platform)
            mcpSourceStatuses[source.sourceID] = output.status
            pendingMCPServers.append(contentsOf: output.servers)
        }
        let mcpServers = MCPHealthEvaluator.evaluate(entries: pendingMCPServers, platform: platform, launcher: commandLauncher)
        let entitiesWithDeps = SkillDependencyChecker.check(
            entities: scan.entities,
            requiresBinsByEntryID: scan.requiresBinsByEntryID,
            platform: platform,
            launcher: commandLauncher
        )
        var mergedSourceStatuses = scan.sourceStatuses
        for (sourceID, status) in mcpSourceStatuses {
            mergedSourceStatuses[sourceID] = status
        }
        let enrichedScan = SkillScanOutput(
            entities: entitiesWithDeps,
            unlinkedMounts: scan.unlinkedMounts,
            sourceStatuses: mergedSourceStatuses,
            requiresBinsByEntryID: scan.requiresBinsByEntryID
        )

        inventoryRevision += 1
        let snapshot = SkillDedupePlanner.plan(
            scan: enrichedScan,
```

并把 `plan(...)` 调用里的 `mcpServers: []` 改为 `mcpServers: mcpServers`。

- [ ] **Step 5: 跑 sidecar 测试**

```bash
swift build --build-tests 2>&1 | tail -2 && swift test --filter SidecarFlowTests/testInventoryListIncludesMCPServersAndSkillDeps 2>&1 | grep -E "error:|XCTAssert|Executed" | head -12
```

预期 PASS。如果 `cursorSource` 为 nil：确认 `~/.cursor/mcp.json` 在 `InventorySourceCatalog` 里是通过三道闸的内置声明（macOS 列有 `{home}/.cursor/mcp.json`），且沙箱 home = `fixture.root`。如果 `chrome` 的 `status` 是 `broken` 而不是 `warn`：`probeAll` 对 `npx` 走的是 stub → `found`，不应触发候选目录；检查 stub 的 key 是否是 `arguments.last`（即 `"npx"`）。

- [ ] **Step 6: 跑全部 Sidecar 测试，确认不回归**

```bash
swift test --filter SidecarFlowTests 2>&1 | grep -E "error:|Executed .* tests" | tail -3
```

预期 PASS。`testInventoryListAndResolvePath` 里原有断言 `XCTAssertEqual(list1["mcpServers"]?.array?.count, 0)`——该测试的沙箱没有任何 `mcpConfig` 文件，所以仍是 0，无需改。

- [ ] **Step 7: Commit**

```bash
git add Sources/AICleanerSidecar/SidecarServer.swift Tests/AICleanerSidecarTests/SidecarFlowTests.swift
git commit -m "feat(sidecar): wire MCPSConfigReader, MCPHealthEvaluator, and SkillDependencyChecker into inventory.list"
```

### Task 8: 前端 — MCP Tab 真实列表 + 详情 + 依赖徽标 + 摘要条

**Files:**
- Modify: `apps/desktop/src/i18n/dtoLocalizers.ts`（`localizeMCPStatusReason` 约 375–384 行）
- Modify: `apps/desktop/src/i18n/messages/zh-CN.ts`（`inventory.mcp.*` 区块约 785–827 行）
- Modify: `apps/desktop/src/i18n/messages/en.ts`（`inventory.mcp.*` 区块约 834–875 行）
- Modify: `apps/desktop/src/views/InventoryView.tsx`
  - 第 40–41 行类型（加 `McpStatusFilter`、`MCPServerDTO` 引用）
  - 第 93 行 `mcpServers`
  - 第 218–230 行 `summaryStats`（加 `depsMissingCount` / `mcpSuspectCount`）
  - 第 556–570 行详情面板的 `depsMissing` 区块（加 `depsUnknown`）
  - 第 1048–1050 行 Skill 行（加依赖徽标）
  - 第 765–795 行摘要条（加两个 stat）
  - 第 897–902 行 MCP 占位块（替换为真实列表 + 详情）
- Modify: `apps/desktop/src/views/InventoryView.css`（新增 `.inventory-mcp-*` 与 `.inventory-badge.is-muted`）
- Test: `apps/desktop/src/views/InventoryView.test.tsx`（追加 4 个用例 + `makeMCPServer` helper）
- Test: `apps/desktop/src/i18n/dtoLocalizers.test.ts`（若存在则追加；不存在则在 `InventoryView.test.tsx` 里覆盖）

**Interfaces:**
- Consumes: `MCPServerDTO`（Task 1 含 `commandOutsidePath`）、`SkillEntityDTO.depsUnknown`、`localizeClientName`、`useI18n().t`、`formatBytes`、`MiddleEllipsisPath`、`ClientLogo`、lucide 图标（`Server`、`Search`、`AlertTriangle`、`CheckCircle2`、`HelpCircle`、`XCircle`——先 `grep -n "from 'lucide-react'" -B 14 apps/desktop/src/views/InventoryView.tsx` 看现有导入列表，把缺的加进去）。
- Produces:
  - `localizeMCPStatusReason(server, translator): string | undefined`——**改为按 `statusReason` 键查 i18n**：`statusReason` 存在 → `t(\`inventory.mcp.reason.${statusReason}\`)`（用 `hasKey` 守卫，缺键时回退 `statusReasonMessage` 再回退原始 key）；`statusReason` 不存在 → `undefined`。**不再**把 `statusReason` 当中文文案显示。
  - `localizeMCPStatus(status: MCPHealthStatus, translator): string`（新）→ `t(\`inventory.mcp.status.${status}\`)`。

- [ ] **Step 1: 写 i18n 键**

`zh-CN.ts`——删除 `inventory.mcp.comingSoonTitle` / `inventory.mcp.comingSoonHint` 两行；把 `inventory.mcp.status.broken` 的值从 `'异常'` 改为 `'可能失效'`；在 `inventory.mcp.scope` 后追加：

```ts
  'inventory.mcp.filter.suspect': '仅可能失效',
  'inventory.mcp.filter.unknown': '仅未检测',
  'inventory.mcp.scope.project': '项目',
  'inventory.mcp.scope.user': '用户',
  'inventory.mcp.args': '参数',
  'inventory.mcp.disabledHint': '已在客户端配置中禁用，未检测',
  'inventory.mcp.outsidePathHint': '在非 PATH 目录找到，应用内可能无法直接启动',
  'inventory.mcp.weakCacheHint': '（缓存信号，无法精确到包）',
  'inventory.mcp.emptyTitle': '未发现 MCP 配置',
  'inventory.mcp.emptyHint': '没有在任何客户端配置中找到 MCP 服务器条目。',
  'inventory.mcp.emptyFilteredTitle': '没有符合条件的 MCP 服务器',
  'inventory.detail.depsUnknownTitle': '未能检测的依赖',
  'inventory.detail.depsUnknownHint': '检测超时或无法执行，不代表缺失。',
  'inventory.row.depsMissing': '依赖缺失',
  'inventory.reason.commandNotFound': '未在 PATH 或常见目录中找到启动命令',
  'inventory.reason.commandPathMissing': '启动命令指向的文件不存在',
  'inventory.reason.commandFoundOutsidePath': '在非 PATH 目录找到启动命令',
  'inventory.reason.packageNotCached': 'npx 缓存中没有此包，首次运行可能需要下载',
  'inventory.reason.launcherCacheOnly': '启动器存在，但 {launcher} 缓存为空',
  'inventory.reason.launcherCacheReady': '{launcher} 缓存已就绪',
  'inventory.reason.packageCached': 'npx 缓存中已找到此包',
  'inventory.reason.disabled': '已在客户端配置中禁用',
  'inventory.reason.relativeCommand': '启动命令是相对路径，无法在不运行客户端的情况下解析',
  'inventory.reason.remoteTransport': '远程服务器，不做本地检测',
  'inventory.reason.probeTimeout': '检测超时',
  'inventory.reason.probeUnavailable': '无法执行检测',
```

`en.ts`——同样删除两个 `comingSoon` 键；`inventory.mcp.status.broken` 改为 `'Possibly Broken'`；追加对应英文：

```ts
  'inventory.mcp.filter.suspect': 'Possibly broken only',
  'inventory.mcp.filter.unknown': 'Unchecked only',
  'inventory.mcp.scope.project': 'Project',
  'inventory.mcp.scope.user': 'User',
  'inventory.mcp.args': 'Arguments',
  'inventory.mcp.disabledHint': 'Disabled in the client config; not checked',
  'inventory.mcp.outsidePathHint': 'Found outside PATH; the app may not be able to launch it directly',
  'inventory.mcp.weakCacheHint': '(cache-level signal; cannot resolve to the exact package)',
  'inventory.mcp.emptyTitle': 'No MCP configuration found',
  'inventory.mcp.emptyHint': 'No MCP server entries were found in any client configuration.',
  'inventory.mcp.emptyFilteredTitle': 'No MCP servers match the current filters',
  'inventory.detail.depsUnknownTitle': 'Unchecked dependencies',
  'inventory.detail.depsUnknownHint': 'The check timed out or could not run; this does not mean they are missing.',
  'inventory.row.depsMissing': 'Missing deps',
  'inventory.reason.commandNotFound': 'Launch command not found in PATH or common directories',
  'inventory.reason.commandPathMissing': 'The file the launch command points to does not exist',
  'inventory.reason.commandFoundOutsidePath': 'Launch command found outside PATH',
  'inventory.reason.packageNotCached': 'Package not in the npx cache; first run may need to download it',
  'inventory.reason.launcherCacheOnly': 'Launcher exists but the {launcher} cache is empty',
  'inventory.reason.launcherCacheReady': '{launcher} cache is ready',
  'inventory.reason.packageCached': 'Package found in the npx cache',
  'inventory.reason.disabled': 'Disabled in the client configuration',
  'inventory.reason.relativeCommand': 'Launch command is a relative path that cannot be resolved without running the client',
  'inventory.reason.remoteTransport': 'Remote server; no local check performed',
  'inventory.reason.probeTimeout': 'Check timed out',
  'inventory.reason.probeUnavailable': 'Check could not run',
```

**`{launcher}` 参数**：`launcherCacheOnly` / `launcherCacheReady` 需要启动器名。`statusReason` 本身不带，但 `server.command` 就是（`uvx` / `bunx`）。在 `localizeMCPStatusReason` 里对这两个键传 `{ launcher: server.command ?? '' }`。

- [ ] **Step 2: 改 `dtoLocalizers.ts`**

把现有 `localizeMCPStatusReason` 整个替换为：

```ts
export function localizeMCPStatusReason(
  server: Pick<MCPServerDTO, 'statusReason' | 'statusReasonMessage' | 'command'>,
  translator: Translator<MessageKey>
): string | undefined {
  const { t, hasKey, resolveLocalizedMessage } = translator;
  const reason = server.statusReason;
  if (!reason) return undefined;
  const key = `inventory.reason.${reason}` as MessageKey;
  if (hasKey(key)) {
    return t(key, { launcher: server.command ?? '' });
  }
  if (server.statusReasonMessage) {
    return resolveLocalizedMessage(server.statusReasonMessage, reason);
  }
  return reason;
}

export function localizeMCPStatus(
  status: MCPServerDTO['status'],
  translator: Translator<MessageKey>
): string {
  return translator.t(`inventory.mcp.status.${status}` as MessageKey);
}
```

如果 `MessageKey` 是由 `zh-CN.ts` 的键推导的联合类型，`as MessageKey` 对动态字符串是必要的；`hasKey` 守卫保证缺键时不会显示 `undefined`。

- [ ] **Step 3: 写前端失败测试**

在 `InventoryView.test.tsx` 里加 helper（放在 `makeUnlinked` 之后）：

```ts
function makeMCPServer(overrides: Partial<MCPServerDTO> = {}): MCPServerDTO {
  return {
    entryId: 'mcp-1',
    sourceId: 'src-1',
    clientId: 'claude-code',
    name: 'chrome',
    transport: 'stdio',
    command: 'npx',
    args: ['chrome-devtools-mcp@latest'],
    envKeys: ['TOKEN'],
    headerKeys: [],
    scope: 'user',
    configPath: '/Users/demo/.claude.json',
    status: 'warn',
    statusReason: 'packageNotCached',
    statusReasonMessage: { key: 'inventory.mcp.reason.packageNotCached', params: null },
    commandOutsidePath: false,
    ...overrides,
  };
}
```

把 `import type { ... }` 里加上 `MCPServerDTO`（如尚未导入）。追加用例：

```ts
  it('renders the MCP tab with status badges, reasons, and transport', () => {
    const servers = [
      makeMCPServer(),
      makeMCPServer({
        entryId: 'mcp-2', name: 'remote', transport: 'http', command: undefined, args: [],
        url: 'https://h.example.com/mcp', status: 'unknown', statusReason: 'remoteTransport', envKeys: [],
      }),
      makeMCPServer({
        entryId: 'mcp-3', name: 'gone', command: 'definitely-missing-zz', args: [], status: 'broken',
        statusReason: 'commandNotFound', envKeys: [],
      }),
      makeMCPServer({
        entryId: 'mcp-4', name: 'uv', command: 'uvx', args: ['pkg'], status: 'ok',
        statusReason: 'launcherCacheReady', envKeys: [], commandOutsidePath: true,
      }),
    ];
    renderView({ data: { ...makeInventoryData(), mcpServers: servers } });
    fireEvent.click(screen.getByTestId('inventory-tab-mcp'));
    expect(screen.queryByTestId('inventory-mcp-placeholder')).not.toBeInTheDocument();
    expect(screen.getByTestId('inventory-mcp-row-mcp-1')).toHaveTextContent('可能失效');
    expect(screen.getByTestId('inventory-mcp-row-mcp-1')).toHaveTextContent('npx 缓存中没有此包');
    expect(screen.getByTestId('inventory-mcp-row-mcp-2')).toHaveTextContent('未检测');
    expect(screen.getByTestId('inventory-mcp-row-mcp-2')).toHaveTextContent('HTTP');
    expect(screen.getByTestId('inventory-mcp-row-mcp-3')).toHaveTextContent('可能失效');
    expect(screen.getByTestId('inventory-mcp-row-mcp-3')).toHaveTextContent('未在 PATH 或常见目录中找到');
    expect(screen.getByTestId('inventory-mcp-row-mcp-4')).toHaveTextContent('正常');
    expect(screen.getByTestId('inventory-mcp-row-mcp-4')).toHaveTextContent('（缓存信号，无法精确到包）');
    expect(screen.getByTestId('inventory-mcp-row-mcp-4')).toHaveTextContent('在非 PATH 目录找到');
    expect(screen.queryByTestId('inventory-cleanup-bar')).not.toBeInTheDocument();
  });

  it('expands an MCP row to show redacted command, args, keys, and config path', () => {
    const servers = [
      makeMCPServer({
        args: ['--token=<redacted>', '--app', 'desktop'],
        headerKeys: ['Authorization'],
        scope: 'project',
        projectPath: '/Users/demo/proj',
      }),
    ];
    renderView({ data: { ...makeInventoryData(), mcpServers: servers } });
    fireEvent.click(screen.getByTestId('inventory-tab-mcp'));
    fireEvent.click(screen.getByTestId('inventory-mcp-row-mcp-1'));
    const detail = screen.getByTestId('inventory-mcp-detail');
    expect(detail).toHaveTextContent('npx');
    expect(detail).toHaveTextContent('--token=<redacted>');
    expect(detail).toHaveTextContent('--app');
    expect(detail).toHaveTextContent('TOKEN');
    expect(detail).toHaveTextContent('Authorization');
    expect(detail).toHaveTextContent('/Users/demo/.claude.json');
    expect(detail).toHaveTextContent('/Users/demo/proj');
    expect(detail).toHaveTextContent('项目');
  });

  it('filters MCP rows by suspect and unknown status', () => {
    const servers = [
      makeMCPServer(),
      makeMCPServer({ entryId: 'mcp-2', name: 'remote', transport: 'http', command: undefined, args: [], url: 'https://h/mcp', status: 'unknown', statusReason: 'remoteTransport', envKeys: [] }),
      makeMCPServer({ entryId: 'mcp-3', name: 'fine', args: ['-y'], status: 'ok', statusReason: undefined, statusReasonMessage: undefined, envKeys: [] }),
    ];
    renderView({ data: { ...makeInventoryData(), mcpServers: servers } });
    fireEvent.click(screen.getByTestId('inventory-tab-mcp'));
    fireEvent.click(screen.getByTestId('inventory-filter-mcp-suspect'));
    expect(screen.getByTestId('inventory-mcp-row-mcp-1')).toBeInTheDocument();
    expect(screen.queryByTestId('inventory-mcp-row-mcp-2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('inventory-mcp-row-mcp-3')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('inventory-filter-mcp-unknown'));
    expect(screen.queryByTestId('inventory-mcp-row-mcp-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('inventory-mcp-row-mcp-2')).toBeInTheDocument();
  });

  it('shows a deps-missing badge on skill rows but not for depsUnknown-only rows', () => {
    const base = makeInventoryData();
    const entities = [
      makeEntity({ entryId: 'ent-missing', name: 'lark-a', depsMissing: ['lark-cli'] }),
      makeEntity({ entryId: 'ent-unknown', name: 'lark-b', depsUnknown: ['slow-cli'] }),
    ];
    renderView({ data: { ...base, skillEntities: entities, groups: [], unlinkedMounts: [] } });
    const missingRow = screen.getByTestId('inventory-row-ent-missing');
    expect(missingRow).toHaveTextContent('依赖缺失');
    expect(missingRow).toHaveTextContent('lark-cli');
    const unknownRow = screen.getByTestId('inventory-row-ent-unknown');
    expect(unknownRow).not.toHaveTextContent('依赖缺失');
    fireEvent.click(unknownRow);
    expect(screen.getByTestId('inventory-detail-panel')).toHaveTextContent('未能检测的依赖');
    expect(screen.getByTestId('inventory-detail-panel')).toHaveTextContent('slow-cli');
    expect(screen.getByTestId('inventory-summary-bar')).toHaveTextContent('1 个依赖缺失');
  });
```

在 `bilingualViews.test.tsx` 的 InventoryView 用例里，把现有 `mcpServers: []` 或空 MCP 数据改为至少一个 `makeMCPServer` 风格的条目（带 `statusReason: 'packageNotCached'`、`commandOutsidePath: false`），并点击 `inventory-tab-mcp` 后再跑零 CJK 断言——这样英文模式下 MCP Tab 的所有新文案都被覆盖。

- [ ] **Step 4: 跑测试确认失败**

```bash
cd apps/desktop && npx vitest run src/views/InventoryView.test.tsx 2>&1 | grep -E "✓|✗|×|FAIL|Tests" | tail -8
```

预期：4 个新用例失败（`inventory-mcp-row-*` 不存在、`依赖缺失` 不在行上）。

- [ ] **Step 5: 实现 `InventoryView.tsx`**

5a. 类型与状态（第 40–41 行、77–80 行附近）：

```ts
type McpStatusFilter = 'all' | 'suspect' | 'unknown';
// ...
const [mcpStatusFilter, setMcpStatusFilter] = useState<McpStatusFilter>('all');
const [selectedMcpId, setSelectedMcpId] = useState<string | null>(null);
```

5b. `summaryStats` 加两项：

```ts
    const depsMissingCount = entities.filter((e) => e.depsMissing.length > 0).length;
    const mcpSuspectCount = mcpServers.filter((s) => s.status === 'broken' || s.status === 'warn').length;
    return { /* 原有四项 */, depsMissingCount, mcpSuspectCount };
```

依赖数组加 `mcpServers`。

5c. 筛选后的 MCP 列表：

```ts
  const filteredMcpServers = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return mcpServers.filter((server) => {
      if (mcpStatusFilter === 'suspect' && server.status !== 'broken' && server.status !== 'warn') return false;
      if (mcpStatusFilter === 'unknown' && server.status !== 'unknown') return false;
      if (clientFilter && server.clientId !== clientFilter) return false;
      if (query) {
        const haystack = `${server.name} ${server.command ?? ''} ${server.url ?? ''} ${server.args.join(' ')}`.toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    });
  }, [mcpServers, mcpStatusFilter, clientFilter, searchQuery]);
```

5d. 状态徽标：

```tsx
  const renderMcpStatusBadge = (server: MCPServerDTO) => {
    const tone =
      server.status === 'ok' ? 'is-good' : server.status === 'warn' ? 'is-warn' : server.status === 'broken' ? 'is-risk' : 'is-muted';
    return <span className={`inventory-badge ${tone}`}>{localizeMCPStatus(server.status, translator)}</span>;
  };
```

`translator` 已在 `InventoryView.tsx:76` 从 `useI18n()` 解构（`const { locale, t, translator, localizeClientName } = useI18n()`），直接用。`translator.hasKey(key)` 的签名在 `i18n/translator.ts:45`。

5e. MCP 行：

```tsx
  const renderMcpRow = (server: MCPServerDTO) => {
    const reason = localizeMCPStatusReason(server, translator);
    const weakCache = server.statusReason === 'launcherCacheReady' || server.statusReason === 'launcherCacheOnly';
    return (
      <button
        type="button"
        key={server.entryId}
        className={`inventory-row-btn ${selectedMcpId === server.entryId ? 'is-selected' : ''}`}
        onClick={() => setSelectedMcpId(server.entryId)}
        data-testid={`inventory-mcp-row-${server.entryId}`}
      >
        <span className="inventory-row-main">
          <span className="inventory-row-name">{server.name}</span>
          <span className="inventory-row-chips">
            {renderMcpStatusBadge(server)}
            <span className="inventory-badge is-accent">{t(`inventory.mcp.transport.${server.transport}`)}</span>
            {server.scope === 'project' ? <span className="inventory-badge">{t('inventory.mcp.scope.project')}</span> : null}
            {renderClientChip(server.clientId)}
          </span>
          {reason ? (
            <span className="inventory-row-desc" data-testid={`inventory-mcp-reason-${server.entryId}`}>
              {reason}
              {weakCache ? t('inventory.mcp.weakCacheHint') : ''}
              {server.commandOutsidePath ? ` ${t('inventory.mcp.outsidePathHint')}` : ''}
            </span>
          ) : null}
        </span>
      </button>
    );
  };
```

5f. MCP 详情面板（替换 `renderDetailPanel` 的 MCP 分支，或在 `activeTab === 'mcp'` 时渲染独立面板）：

```tsx
  const renderMcpDetail = () => {
    const server = mcpServers.find((s) => s.entryId === selectedMcpId);
    if (!server) return null;
    const row = (label: string, value: React.ReactNode, testId?: string) => (
      <div className="inventory-kv-row" key={label}>
        <span className="inventory-kv-label">{label}</span>
        <span className="inventory-kv-value" data-testid={testId}>{value}</span>
      </div>
    );
    return (
      <aside className="inventory-detail-panel" data-testid="inventory-mcp-detail">
        <h3 className="inventory-detail-title">{server.name}</h3>
        <div className="inventory-row-chips">{renderMcpStatusBadge(server)}{renderClientChip(server.clientId)}</div>
        {localizeMCPStatusReason(server, translator) ? (
          <p className="inventory-detail-reason">{localizeMCPStatusReason(server, translator)}</p>
        ) : null}
        {server.command ? row(t('inventory.mcp.command'), <code>{server.command}</code>) : null}
        {server.args.length > 0 ? row(t('inventory.mcp.args'), <code>{server.args.join(' ')}</code>) : null}
        {server.url ? row(t('inventory.mcp.url'), <code>{server.url}</code>) : null}
        {server.envKeys.length > 0 ? row(t('inventory.mcp.envKeys'), server.envKeys.join(', ')) : null}
        {server.headerKeys.length > 0 ? row(t('inventory.mcp.headerKeys'), server.headerKeys.join(', ')) : null}
        {row(t('inventory.mcp.configFile'), <MiddleEllipsisPath path={server.configPath} />)}
        {server.scope === 'project' && server.projectPath ? row(t('inventory.mcp.scope'), server.projectPath) : null}
        <p className="inventory-detail-footnote">{t('inventory.mcp.redactedHint')}</p>
      </aside>
    );
  };
```

5g. 替换第 897–902 行的占位块：

```tsx
      {activeTab === 'mcp' ? (
        mcpServers.length === 0 ? (
          <div className="inventory-empty-stage" data-testid="inventory-mcp-empty">
            <Server size={30} style={{ color: 'var(--chart-4)' }} />
            <h2 className="inventory-empty-title">{t('inventory.mcp.emptyTitle')}</h2>
            <p className="inventory-empty-hint">{t('inventory.mcp.emptyHint')}</p>
          </div>
        ) : (
          <div className="inventory-mcp-layout">
            <div className="inventory-list-viewport" data-testid="inventory-list-viewport">
              {filteredMcpServers.length === 0 ? (
                <p className="inventory-empty-hint">{t('inventory.mcp.emptyFilteredTitle')}</p>
              ) : filteredMcpServers.map(renderMcpRow)}
            </div>
            {renderMcpDetail()}
          </div>
        )
      ) : loading && !data ? (
```

MCP 条目数量级是几十个（本机约 15），**不用**虚拟列表，直接 `map`。

5h. MCP Tab 的筛选按钮（放在 Skill Tab 筛选按钮同一位置，`activeTab === 'mcp'` 时渲染另一组）：

```tsx
            <button type="button" className={`segmented-btn ${mcpStatusFilter === 'all' ? 'active' : ''}`} onClick={() => setMcpStatusFilter('all')} data-testid="inventory-filter-mcp-all">{t('inventory.filter.all')}</button>
            <button type="button" className={`segmented-btn ${mcpStatusFilter === 'suspect' ? 'active' : ''}`} onClick={() => setMcpStatusFilter('suspect')} data-testid="inventory-filter-mcp-suspect">{t('inventory.mcp.filter.suspect')}</button>
            <button type="button" className={`segmented-btn ${mcpStatusFilter === 'unknown' ? 'active' : ''}`} onClick={() => setMcpStatusFilter('unknown')} data-testid="inventory-filter-mcp-unknown">{t('inventory.mcp.filter.unknown')}</button>
```

`resetFilters` 里加 `setMcpStatusFilter('all')`。切 Tab 时清空 `selectedMcpId`（在两个 tab 按钮的 `onClick` 里）。

5i. 摘要条：在「悬空」stat 之后、「重复占用」之前插入：

```tsx
              <div className="inventory-stat">
                <span className="inventory-stat-label">{t('inventory.summary.depsMissing')}</span>
                <span className={`inventory-stat-value mono-num ${summaryStats.depsMissingCount > 0 ? 'is-warn' : ''}`}>
                  {summaryStats.depsMissingCount}
                </span>
              </div>
              <div className="inventory-stat">
                <span className="inventory-stat-label">{t('inventory.summary.mcpSuspect')}</span>
                <span className={`inventory-stat-value mono-num ${summaryStats.mcpSuspectCount > 0 ? 'is-warn' : ''}`}>
                  {summaryStats.mcpSuspectCount}
                </span>
              </div>
```

对应 i18n：`'inventory.summary.depsMissing': '依赖缺失'` / `'Missing deps'`，`'inventory.summary.mcpSuspect': '可能失效的 MCP'` / `'Possibly broken MCP'`（加进 Step 1 的两个文件）。

5j. Skill 行依赖徽标（第 1049 行 `{renderGroupBadge(group)}` 之后）：

```tsx
                            {entity.depsMissing.length > 0 ? (
                              <span className="inventory-badge is-warn" data-testid={`inventory-deps-badge-${entity.entryId}`}>
                                {t('inventory.row.depsMissing')}: {entity.depsMissing.join(', ')}
                              </span>
                            ) : null}
```

5k. 详情面板 `depsMissing` 区块之后加 `depsUnknown` 区块：

```tsx
        {entity.depsUnknown.length > 0 ? (
          <section className="inventory-section" data-testid="inventory-deps-unknown">
            <h4 className="inventory-section-title">{t('inventory.detail.depsUnknownTitle')}</h4>
            <p className="inventory-empty-hint">{t('inventory.detail.depsUnknownHint')}</p>
            <div className="inventory-row-chips">
              {entity.depsUnknown.map((dep) => (
                <span key={dep} className="inventory-badge">{dep}</span>
              ))}
            </div>
          </section>
        ) : null}
```

- [ ] **Step 6: 加 CSS**

```css
.inventory-badge.is-muted {
  background: color-mix(in srgb, var(--text-tertiary) 14%, transparent);
  color: var(--text-tertiary);
}

.inventory-mcp-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(260px, 34%);
  gap: 12px;
  min-height: 0;
  flex: 1;
}

.inventory-detail-reason {
  margin: 8px 0 12px;
  font-size: 12px;
  color: var(--text-secondary);
}

.inventory-kv-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 0;
  border-bottom: 1px solid var(--border-subtle);
}

.inventory-kv-label {
  font-size: 11px;
  color: var(--text-tertiary);
}

.inventory-kv-value code {
  font-size: 12px;
  word-break: break-all;
  white-space: pre-wrap;
}

.inventory-detail-footnote {
  margin-top: 12px;
  font-size: 11px;
  color: var(--text-tertiary);
}

@media (max-width: 1100px) {
  .inventory-mcp-layout {
    grid-template-columns: minmax(0, 1fr);
  }
}
```

已核实：边框 token 是 `--border-subtle` / `--border-rim`（`tokens.css:138-139`），**没有** mono 字体 token——`<code>` 的字体由全局样式决定，不要在本文件声明 `font-family`。**不要**引入任何原始颜色值。

- [ ] **Step 7: 跑测试直到 PASS**

```bash
cd apps/desktop && npm run typecheck 2>&1 | head -20 && npx vitest run src/views/InventoryView.test.tsx src/i18n/bilingualViews.test.tsx 2>&1 | grep -E "FAIL|Tests|Test Files" | tail -5
```

- [ ] **Step 8: 跑布局与无原始颜色守卫**

```bash
cd apps/desktop && npx vitest run src/styles/layout.test.ts src/styles/no-raw-colors.test.ts 2>&1 | grep -E "FAIL|Tests|Test Files" | tail -4 && npm run build 2>&1 | tail -3
```

预期全部 PASS，build 成功。

- [ ] **Step 9: Commit**

```bash
git add apps/desktop/src/i18n/dtoLocalizers.ts apps/desktop/src/i18n/messages/zh-CN.ts apps/desktop/src/i18n/messages/en.ts apps/desktop/src/views/InventoryView.tsx apps/desktop/src/views/InventoryView.css apps/desktop/src/views/InventoryView.test.tsx apps/desktop/src/i18n/bilingualViews.test.tsx
git commit -m "feat(ui): render MCP tab with health badges, reasons, redacted details, and skill dependency badges"
```

### Task 9: E2E 断言 + AGENTS.md + 全量验证

**Files:**
- Modify: `apps/desktop/e2e/sidecar-bridge.mjs:141-165`（沙箱种入：给 `demo-skill` 加 `metadata.requires.bins`；新增 `~/.claude.json` MCP 配置）
- Modify: `apps/desktop/e2e/desktop.e2e.spec.ts:986-1055`（inventory E2E：加 MCP Tab 断言与依赖徽标断言）
- Modify: `AGENTS.md` §6（加一条 MCP `statusReason` 的 i18n 规则）

**Interfaces:**
- Consumes: Task 7（sidecar 真实数据）、Task 8（testid：`inventory-mcp-row-<entryId>`、`inventory-mcp-detail`、`inventory-deps-badge-<entryId>`、`inventory-filter-mcp-suspect`、`inventory-mcp-reason-<entryId>`）。

- [ ] **Step 1: 沙箱种入**

`sidecar-bridge.mjs` 第 141–147 行 `demoSkillContent` 改为：

```js
  const demoSkillContent = [
    '---',
    'name: demo-skill',
    'description: Demo skill for E2E inventory tests',
    'metadata:',
    '  requires:',
    '    bins: ["definitely-missing-e2e-tool-zz"]',
    '---',
    '# Demo Skill',
    'Reusable instructions for E2E verification.',
    '',
  ].join('\n');
```

在第 164 行 `fs.symlinkSync('../../.agents/skills/missing', brokenLinkPath, 'dir');` 之后加：

```js
  // 6. MCP inventory fixtures: one npx stdio server (cache miss → warn) + one remote http server (unknown)
  const claudeJSONPath = path.join(sandboxHome, '.claude.json');
  fs.writeFileSync(
    claudeJSONPath,
    JSON.stringify({
      mcpServers: {
        'e2e-remote': { url: 'https://e2e.example.com/mcp?token=secret-value' },
      },
    }),
    'utf8',
  );
```

**为什么 E2E 只种 remote 不种 npx**：E2E 跑的是真实 sidecar，`npx` 会真的 `which npx` 并查宿主机 `~/.npm/_npx`——CI 机器上结果不可控。`http` server 不探测，`unknown / remoteTransport` 在三端 CI 上确定。

- [ ] **Step 2: E2E 断言**

在 `desktop.e2e.spec.ts` 的 inventory 用例里，找到切换英文前的位置（`const enBrokenLinkRow = ...` 之前），插入：

```ts
      // M2: dependency-missing badge on demo-skill rows (requires.bins declares a command that does not exist)
      const demoSkillRow = listViewport.locator('.inventory-row-btn', { hasText: 'demo-skill' }).first();
      await expect(demoSkillRow).toContainText('依赖缺失');
      await expect(demoSkillRow).toContainText('definitely-missing-e2e-tool-zz');
      await expect(page.getByTestId('inventory-summary-bar')).toContainText('1 个依赖缺失');

      // M2: MCP tab renders the remote server with unknown status, redacted URL, and no cleanup bar
      await page.getByTestId('inventory-tab-mcp').click();
      const mcpListViewport = page.getByTestId('inventory-list-viewport');
      await expect(mcpListViewport).toContainText('e2e-remote');
      await expect(mcpListViewport).toContainText('未检测');
      await expect(mcpListViewport).toContainText('远程服务器');
      await expect(mcpListViewport).not.toContainText('secret-value');
      await expect(mcpListViewport).toContainText('token=<redacted>');
      await expect(page.getByTestId('inventory-cleanup-bar')).not.toBeInTheDocument();
      const mcpRow = mcpListViewport.locator('.inventory-row-btn', { hasText: 'e2e-remote' });
      await mcpRow.click();
      const mcpDetail = page.getByTestId('inventory-mcp-detail');
      await expect(mcpDetail).toContainText('https://e2e.example.com/mcp?token=<redacted>');
      await expect(mcpDetail).toContainText('.claude.json');
      await expect(mcpDetail).not.toContainText('secret-value');
      await expect(page.getByTestId('inventory-filter-mcp-suspect')).toHaveCount(1);
      await page.getByTestId('inventory-filter-mcp-unknown').click();
      await expect(mcpListViewport).toContainText('e2e-remote');
      await page.getByTestId('inventory-filter-mcp-suspect').click();
      await expect(mcpListViewport).not.toContainText('e2e-remote');
      // back to skills tab for the English zero-CJK assertions below
      await page.getByTestId('inventory-tab-skills').click();
```

在英文切换后的零 CJK 断言里，加一段 MCP Tab 的覆盖：找到 `await expect.poll(async () => inventoryView.innerText()).not.toMatch(/[\\u4e00-\\u9fff]/);`，把它替换为：

```ts
      await page.getByTestId('inventory-tab-mcp').click();
      await expect(page.getByTestId('inventory-list-viewport')).toContainText('Remote server');
      await expect.poll(async () => inventoryView.innerText()).not.toMatch(/[\\u4e00-\\u9fff]/);
      await page.getByTestId('inventory-tab-skills').click();
```

再紧跟一个 MCP Tab 的 `1020×660` 无横向溢出断言（与现有 skills tab 的写法一致，找到现有的 `scrollWidth` / `clientWidth` 断言复制一份，放在 MCP Tab 激活期间）。

- [ ] **Step 3: AGENTS.md §6 加一条**

在 `3. **Structured backend messages & live native menus**` 的三个子项之后加第四个子项：

```markdown
   - Inventory MCP `statusReason` is a **machine-readable stable key** (`commandNotFound`, `packageNotCached`, `remoteTransport`, …; full list in `docs/superpowers/specs/2026-12-04-skills-mcp-inventory-design.md` §6), never display copy. The frontend maps it to `inventory.reason.<key>` via `localizeMCPStatusReason`; `statusReasonMessage` is only the fallback. Adding a new key requires both `zh-CN.ts` and `en.ts` entries plus a `MCPHealthEvaluator` reason string.
```

- [ ] **Step 4: 全量 6 项验证**

```bash
python3 scripts/generate-built-in-rules.py --check 2>&1 | tail -3
swift test 2>&1 | grep -E "Executed .* tests|error:" | tail -2
cd apps/desktop && npm run typecheck 2>&1 | tail -2 && npm test 2>&1 | grep -E "Test Files|Tests " | tail -2 && npm run build 2>&1 | tail -2
cd apps/desktop/src-tauri && cargo +1.91.1 test 2>&1 | grep -E "test result|error" | tail -3
swift build --product aicleaner-core 2>&1 | tail -1 && cd apps/desktop && npm run test:e2e 2>&1 | grep -E "passed|failed|✘|✓" | tail -6
```

预期：rules PASS；Swift 全部 PASS（原 321 + 新增约 50）；TS typecheck/test/build 全过；cargo 47/47；E2E 全过（原 13 个用例，inventory 用例扩展了断言）。

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/e2e/sidecar-bridge.mjs apps/desktop/e2e/desktop.e2e.spec.ts AGENTS.md
git commit -m "test(e2e): assert MCP tab and skill dependency badges against real sidecar; document statusReason i18n rule"
```

---

## Self-Review 记录

**Spec 覆盖**：§2.2 形态兼容与脱敏 → Task 2/3；§3.7 frontmatter 与依赖检查 → Task 6；§4.1 判定 → Task 5；§4.2 探测白名单 + 候选目录 + 包缓存 → Task 4/5；§4.4 预算 → Task 4（`probeAll(budget:)`）+ Task 5/6 透传；§6 两处协议新增 → Task 1；§7.2 MCP Tab → Task 8；§9.1 代码落点 → File Structure；§9.2 TOML → Task 3；§11 测试清单 → 各任务 Step 1 + Task 9 Step 4。

**本计划刻意不做的**：不新增 RPC、不改 Rust `ALLOWED_METHODS`（`inventory.list` 走默认 45 秒，探测预算 10 秒在其内）、不改 `clients/*/manifest.json`、不动 `SafetyGuard`。

**任务间依赖**：1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9，严格线性。Task 2 与 Task 4 可以并行实现（都只依赖 Task 1），但 Task 3 依赖 2、Task 5 依赖 4，所以建议顺序执行。

