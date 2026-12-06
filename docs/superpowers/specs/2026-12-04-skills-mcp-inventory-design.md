# Skills 与 MCP 盘点、去重、失效检测与统一清理 — 设计方案

> 状态：M1 已合并（PR #129）；M1.5 已评审（v6）。日期：2026-12-04，M1.5 评审 2026-12-05。目标分支：`dev`。
>
> v5 变更：修正 `mcpConfig` 命名约束（不再要求文件名含 `mcp`）与位置约束（不调 `validateEntry`，显式用 `platform.identity(at:)` 校验节点类型）；「在 Finder 中显示」改用 `inventory.resolvePath` 查内存快照避免重扫；`inventory.list` 返回值新增 `unlinkedMounts[]` 承载悬空链接与 `unresolved` 链接。
>
> v6 变更（M1.5 评审，详见 §12 第 10–13 条）：`inventory.preview` 改为只接受快照内 `removable == true` 的 `entryIds`，不再接收 `candidateIds` + `keepRule`，保留策略单一事实来源（§5.2）；`.skillMount` 的合法根集合由 `SafetyGuard` 持有并与盘点快照同生命周期，不接受调用方传入（§5.5 / §9.4）；软保护规则一条不放宽，`preview` 做顶层预检并单列 `plan.skipped[]`（§5.5）；执行前复核按「方案前提失效 → 整批中止」与「单条漂移 → 跳过继续」两类处理（§5.4）。

## 0. 结论先行

- 新增独立子系统「技能与 MCP」：一组 `inventory.*` 只读 RPC + 一个新 Core 服务 + 侧栏新入口。**不替换、不修改现有扫描会话**，盘点数据不混入普通扫描结果。
- **盘点源是配置，不是代码**：每个客户端在清单里声明自己的 skills 根目录和 MCP 配置文件（按操作系统分开），内置客户端和第三方 Client Pack 用同一个字段、同一套校验。新增客户端或修正路径只需改清单、发一个包，不用等主应用发版（§2.1）。
- 四个能力共用一次读取、一套数据模型，拆为 4 个里程碑渐进落地：
  - **M1（只读盘点）**：盘点查看 + Skill 重复/悬空识别 + `inventory` 清单配置（零删除风险，不碰 `SafetyGuard`）
  - **M1.5（统一清理，单独评审）**：重复副本与悬空链接的预览/确认/移入废纸篓（悬空链接清理仅 macOS/Linux）
  - **M2（MCP 盘点与失效检测 + Skill 依赖检查）**：MCP 配置读取、脱敏与只读健康判定；Skill `requires.bins` 检查
  - **M3（可选增强）**：插件缓存目录 Skill 盘点、`inventory.snapshot` 推送
- 清理动作走现有第 3 层防线：`TrashCleaner` → 系统废纸篓/回收站，带快照复核与确认令牌。
- 配置文件（`mcp.json`、`config.toml`、`~/.claude.json` 等）**只读**，永远不编辑、不提供清理；机密值（env/headers 值、疑似密钥的 `args`、URL 的 query/userinfo）**永不离开 sidecar**。

## 1. 目标与非目标

### 目标

1. **盘点查看**：一页看到本机所有 AI 客户端的已装 Skill 与 MCP 配置——名称、来源客户端（含图标与强调色）、路径、大小/文件数、修改时间。
2. **重复检测（Skill）**：
   - 冗余挂载：同一真实目录被多个客户端通过符号链接/联接挂载。**仅展示，不清理**（见 §3.5 末尾的说明）。
   - 重复副本：名称相同、内容哈希相同，但位于不同的真实目录（各自独立的拷贝）。
   - 悬空链接：符号链接目标已不存在。
   - 同名不同内容：仅提示，不进入自动清理候选。
3. **失效 MCP 检测（M2）**：每个 server 给出 `ok / warn / broken / unknown` 判定 + 一行原因。
4. **Skill 依赖检查（M2）**：Skill 的 `metadata.requires.bins`（如 `lark-cli`）所列命令在 PATH 中是否存在；缺失时标为「依赖缺失」（属特定生态约定，降到 M2 与 MCP 命令探测共用同一套 `which`/`where` 能力）。
5. **统一清理（M1.5）**：针对去重候选给出保留/移除方案，用户确认后移入废纸篓并写入清理记录。

### 关于"软链接 / 硬链接"的说明

- **软链接（符号链接）**：目录层面存在，可直接识别（`FileKind.symlink`；Windows 的目录联接归为 `reparsePoint`，同样属于 `isLinkOrReparsePoint`）。本机 14 个 skills 根下有 499 个软链接挂载，其中 427 个是相对路径。
- **硬链接**：POSIX 不允许目录硬链接，所以**目录层面不存在硬链接**。"看起来像硬链接的两份技能"实际是两种情况之一：软链接挂载，或各自独立的真实目录副本。本机实测：`~/.claude/skills` 与 `~/.agents/skills` 下 16 对同名真实目录全部是独立副本，`~/.agents/skills` 的 1987 个文件链接数全为 1。
- **文件级硬链接**（副本目录内部的文件与别处共享 inode）在别的机器上可能存在（如 `cp -al` 做的快照）。它不影响去重分组，但影响「预计释放空间」——移除一份目录，被硬链接共享的文件不会释放。本设计通过链接数（§2.4）处理这一点。

### 非目标

- 不编辑、启用、禁用 MCP 配置；不提供"安装 Skill"。
- 不做在线健康探测（HTTP ping / 握手），失效检测绝不 spawn MCP 进程、绝不发网络请求。
- 不做自动修复。
- 不盘点客户端自管目录（`builtin`、`vendor_imports`）与插件缓存目录中的 Skill（见 §2.1）。

## 2. 数据源与读取

### 2.1 盘点源：清单声明的跨平台配置

盘点源是**清单里声明的跨平台配置**，不是代码里的固定列表。AI Cleaner 的客户端分两类——内置（`clients/<id>/manifest.json`，41 个）和第三方 Client Pack（官方 Registry 安装或本地导入），两者共用 `protocol/client-pack-v1.schema.json` 和同一个 `ClientPackLoader`。盘点源沿用这条现成的通道：**新增一个清单字段 `inventory`，按操作系统声明该客户端的 skills 根目录和 MCP 配置文件**。这样新客户端、新路径、社区贡献的客户端都走配置，不需要改代码，也不需要等主应用发版。

#### 声明格式

```json
{
  "inventory": {
    "macos": [
      { "kind": "skillsRoot", "path": "{home}/.claude/skills" },
      { "kind": "mcpConfig", "path": "{home}/.claude.json", "format": "json", "servers": ["mcpServers", "projects.*.mcpServers"] }
    ],
    "windows": [
      { "kind": "skillsRoot", "path": "{home}/.claude/skills" },
      { "kind": "mcpConfig", "path": "{home}/.claude.json", "format": "json", "servers": ["mcpServers", "projects.*.mcpServers"] }
    ],
    "linux": [
      { "kind": "skillsRoot", "path": "{home}/.claude/skills" },
      { "kind": "mcpConfig", "path": "{home}/.claude.json", "format": "json", "servers": ["mcpServers", "projects.*.mcpServers"] }
    ]
  }
}
```

- **结构与位置**：和现有的 `platforms.<os>` 一样按 `macos` / `windows` / `linux` 分开声明，放在清单根级（与 `tempSignatures`、`projectSpaceHints` 同级）。只读取当前操作系统的数组，其他平台的不读。
- **`kind`**：只有两种。`skillsRoot` 是一个目录，盘点它的直接子项；`mcpConfig` 是一个文件，解析出其中的 MCP server 列表。
- **`path`**：开头必须是路径占位符，占位符后面是安全相对路径。**直接复用扫描规则的校验**：构建期用 `scripts/generate-built-in-rules.py` 里现有的 `ROOTS` 表和 `split_path()`，运行期用 `ClientPackLoader` 对扫描规则路径做的同一套检查。不新造一套路径语法。
- **占位符按平台限定**（与 `ROOTS` 一致）：`{home}`、`{tmp}` 三端可用；macOS 另有 `{appSupport}`、`{caches}`、`{logs}`；Windows 另有 `{appData}`、`{localAppData}`；Linux 另有 `{xdgConfig}`、`{xdgCache}`、`{xdgData}`。例如 Windows 的 `%APPDATA%\Claude\claude_desktop_config.json` 写成 `{appData}/Claude/claude_desktop_config.json`，Linux 的 OpenCode 写成 `{xdgConfig}/opencode/opencode.json`。
- **相对路径的约束**与扫描规则相同：每一段不能是空、`.`、`..`，不能含 `~`、`\`、`{`、`}`、`:`、控制字符；**不允许通配符**（扫描规则允许一个尾部 `*`，盘点源不允许——一个盘点源必须指向一个确定的目录或文件）。
- **`format` 与 `servers`**（仅 `mcpConfig`）：`format` 取 `json` / `jsonc` / `toml`；`servers` 是一个或多个定位表达式，告诉解析器 server 表在文件的哪一层（见 §2.2）。一个文件里有多个位置的可以写多条（Claude Code 的用户级与项目级）。
- **校验时机**：内置包在构建时由 `scripts/generate-built-in-rules.py --check` 校验；第三方包在安装时由 Core 复核、在加载时再校验，并可用 `scripts/validate-client-pack.py <目录>` 提前检查。三条路径用同一套校验规则。

#### 谁可以声明什么

盘点源声明的是「AI Cleaner 会去读哪些路径」，所以它的信任要求与扫描规则对齐，而不是比扫描规则更松：

| 包类型 | 可声明的源 | 原因 |
|---|---|---|
| 内置客户端（`clients/<id>`） | 全部，含「共享技能库」`{home}/.agents/skills` | 随版本发布、经过评审 |
| 第三方 `client` 包（官方 Registry） | 全部，按其 `platforms` 声明的平台 | 官方 Registry 包经过 SHA-256 校验和 CI 校验，可声明新客户端及其路径 |
| 第三方 `client` 包（本地导入，未验证） | 全部，但仅**只读展示**，不产生清理候选 | 本地包未经校验，可以看，不可以删 |
| 第三方 `extension` 包（给已有客户端补路径） | 全部，按其 `extendsClientId` 归到被扩展的客户端名下 | 扩展包本来就是给已有客户端补扫描路径的，补盘点源是同一性质 |

「只读展示」的具体含义：来自未验证包的源，其 skills 和 MCP 条目照常列出，但 `removable` 恒为 false，不进入任何清理预览；UI 上在这些条目上显示「来自未验证插件，仅展示」。这不影响它参与依赖计算——如果已验证包的某个副本被未验证包的挂载指向，它同样不会被移除。

「共享技能库」`{home}/.agents/skills` 不属于任何单个客户端，由内置表单独声明为一个无客户端图标的来源（§3.3）。

#### 恶意或写错的包能把盘点源指向哪里

`inventory` 对第三方包开放后，必须假设一个包可能把 `skillsRoot` 写成 `{home}/.ssh`、`{home}/workspace`，或把 `mcpConfig` 写成一个无关的 JSON 文件。而 §3.6 的候选规则和 §5.5 的 `.skillMount` 档位都建立在「位于声明 skills 根的直接子项」之上——如果根本身是恶意的，这两道防线就失去了意义。所以声明出的路径在参与盘点之前要过三道闸，**任何一道不过，该源整体丢弃并上报，而不是降级使用**：

1. **结构约束**（上面的 `path` 规则）：占位符必须是该平台允许的、相对路径安全、无通配符。
2. **命名约束**：
   - `skillsRoot`：最后一级目录名必须是 `skills`（不区分大小写）。这一条直接排除了 `~/.ssh`、`~/workspace` 这类目录。
   - `mcpConfig`：扩展名必须是 `.json` / `.jsonc` / `.toml` 且与 `format` 一致，且文件名不得命中凭据文件名（`auth.json`、`credentials.json`、`.env` 等）或数据库扩展名（`.db` / `.sqlite`）。**不要求文件名包含 `mcp`**（否则 `~/.claude.json`、`config.toml`、`opencode.json`、`claude_desktop_config.json` 都会被误杀）。
3. **位置与节点类型约束**：解析后的绝对路径必须通过 `SafetyGuard.validateBuiltInContainer`（拒绝系统目录、隐私敏感目录如 `.ssh` / `.gnupg` / `.aws` / `.kube`、用户主目录本身）。**注意：不调用 `SafetyGuard.validateEntry`**（它是为清理目标设计的，会把 `mcp.json`、`config.toml`、`.claude.json` 等配置文件全部拦截）。此外 `validateBuiltInContainer` 不检查符号链接，盘点时必须显式通过 `platform.identity(at:)` 确认：`skillsRoot` 是真实目录、`mcpConfig` 是常规文件，拒绝符号链接、重解析点与特殊节点。

三道闸在**三个时机**各跑一遍，和扫描规则的现有做法一致：构建期 `generate-built-in-rules.py --check`（内置包）、安装期 `ClientPackLoader`（第三方包，不通过则整个包不加载）、盘点时 `InventorySourceCatalog` 合并后（防止安装后环境变化，例如目录被替换成符号链接）。

**位置约束的一个已知取舍**：命名约束只能保证「叫 skills 的目录」，不能保证它真的是某个 AI 客户端的 skills 库。一个第三方包仍然可以声明 `{home}/.evil-agent/skills`。这是可接受的：该目录名以客户端自己的点目录开头，移除它的子项只会影响声明它的那个客户端；加上 §3.6 要求「不是唯一副本、依赖数为 0」和执行前快照复核，最坏情况是用户丢失一个恶意包自己声明出来的目录里的东西。

#### 内置表首版覆盖范围

首版只填**有依据**的路径，依据分两级：

- **已登记**：仓库里已经作为扫描规则或受保护项存在（`clients/<id>/manifest.json`），即已经核对过官方文档、安装包或源码，并且标明了适用平台。
- **本机实测**：仅在本机 macOS 上确认存在，尚未在仓库里登记、也没有 Windows / Linux 的依据。这类路径**可以填进 macOS 那一列**，但 Windows / Linux 列留空，由后续 rules-bot 或人工按证据补。

没有任何依据的不填——不凭猜测写路径。

| 客户端 | skills 根 | MCP 配置 | 依据 |
|---|---|---|---|
| Claude Code | `{home}/.claude/skills` | `{home}/.claude.json`、`{home}/.claude/.mcp.json` | skills **已登记三端**；两个 MCP 文件本机实测，三端同主目录布局，Windows / Linux 待核实 |
| Cursor | `{home}/.cursor/skills` | `{home}/.cursor/mcp.json` | **均已登记三端** |
| Copilot | `{home}/.copilot/skills` | `{home}/.copilot/mcp-config.json` | MCP **已登记三端**；skills 本机实测 |
| Codex | `{home}/.codex/skills` | `{home}/.codex/config.toml`（TOML） | 本机实测；Windows / Linux 待核实 |
| Gemini Antigravity | `{home}/.gemini/skills`、`{home}/.gemini/antigravity/skills` | `{home}/.gemini/config/mcp_config.json` | 本机实测；Windows / Linux 待核实 |
| OpenCode | `{home}/.config/opencode/skills` | `{home}/.config/opencode/opencode.json`（JSONC） | 本机实测。macOS 用户目录下就是这个位置；Linux 的 `{xdgConfig}/opencode/...` 待核实 |
| Lingma | `{home}/.lingma/skills` | `{home}/.lingma/lingma_mcp.json` | MCP **已登记三端**；skills 本机实测 |
| Pi | `{home}/.pi/agent/skills` | `{home}/.pi/agent/mcp.json` | skills **已登记三端**；MCP 本机实测 |
| Qoder | `{home}/.qoder/skills` | — | skills **已登记 macOS / Windows**；MCP 配置位置待核实 |
| Trae / Trae CN | `{home}/.trae/skills`、`{home}/.trae-cn/skills` | — | 本机实测。**仓库里没有 Trae 的 skills 规则**（只在 `protectedSummary` 文案里提到），需要先补证据再登记 |
| WorkBuddy | `{home}/.workbuddy/skills` | `{home}/.workbuddy/mcp.json` | skills **已登记三端**；MCP 本机实测 |
| Doubao / DoubaoWork | `{home}/Doubao/skills`、`{home}/DoubaoWork/skills` | — | **已登记 macOS / Windows** |
| Kiro | — | — | **仓库里没有 Kiro 的 skills 规则**；本机也不存在。待核实 |
| Claude Desktop | — | `{appSupport}/Claude/claude_desktop_config.json`（macOS）、`{appData}/Claude/claude_desktop_config.json`（Windows） | 配置文件名**已登记三端**（含 Windows 的 AppData 路径） |
| Cherry Studio | — | — | 待核实 |
| 共享技能库 | `{home}/.agents/skills` | — | 本机实测（331 个软链接指向它）；由内置表单独声明，无客户端图标 |

未列出的内置客户端（aider、amp 等 26 个）表示**目前没有证据**表明它们有用户级 skills 目录或 MCP 配置文件，首版不声明。

**这张表之外的扩展方式**：上表是内置客户端。用户另外安装的第三方客户端包只要在清单里声明了 `inventory`，它的 skills 和 MCP 就自动进入盘点，与内置客户端一视同仁（清理能力按信任级别裁剪，见下）。修正上表的错误、补充 Windows / Linux 路径，都只需要改清单并发一个客户端包，不需要等主应用发版。

- 只盘点每个 skills 根的**直接子项**（一层），不递归。
- 每个子项分类：
  - 真实目录 → 实体，实体键 = 目录的 `(volumeID, fileID)`。
  - 符号链接/联接 → 解析**一层** readlink：目标存在且是目录 → **挂载**（记下它的直接目标路径）；目标缺失 → 悬空；链接链 ≥2 层或目标祖先含链接 → `unresolved`（只展示，不参与去重与清理）。
  - 非目录文件（如 `.DS_Store`、散落的 `.md`）→ 跳过。
- 挂载的**直接目标**不一定是实体本身：`~/.gemini/skills/hyperframes -> ../../../.claude/skills/hyperframes` 的直接目标是 `~/.claude/skills/hyperframes`（一个实体），而不是 `~/.agents/skills/hyperframes`。这个区别对「谁依赖谁」至关重要（§3.5）。
- 客户端自管目录内的 Skill 不盘点，因为客户端更新会重新写入，移除无意义。

### 2.2 MCP 配置源

MCP 配置文件不再由代码里的一张固定表决定，而是清单里 `kind: "mcpConfig"` 的声明（§2.1）。代码只负责**解析**，不负责**决定读哪些文件**。

#### `servers` 定位表达式

不同客户端把 server 表放在文件的不同位置，用一个小型定位语法描述，解析器按它取值：

| 表达式 | 含义 | 用在 |
|---|---|---|
| `mcpServers` | 顶层 `mcpServers` 对象 | Cursor、Copilot、Claude Desktop、Gemini、Lingma、WorkBuddy、Pi、`~/.claude/.mcp.json` |
| `mcp` | 顶层 `mcp` 对象 | OpenCode |
| `projects.*.mcpServers` | `projects` 下每个项目对象里的 `mcpServers`；产出的条目标记 scope = project，并带上项目路径 | `~/.claude.json` |
| `mcp_servers` | TOML 的 `[mcp_servers.<name>]` 表 | Codex `config.toml` |

表达式只支持「点号分隔的键名」和一个 `*` 通配（表示该层的每个对象）。不支持过滤器、脚本或任意表达式。取不到值时该源返回空列表并在 `sources[]` 里标 `empty`，不算错误。

#### `format` 支持的解析器

- `json`：标准 JSON。
- `jsonc`：允许 `//` 与 `/* */` 注释和尾逗号。用小型状态机先剥离注释和尾逗号再按 JSON 解析，不引入第三方库。
- `toml`：TOML 子集（§9.2），只取 `[mcp_servers.<name>]` 表。

#### 每个 server 条目提取的字段与脱敏

（**机密值永不离开 sidecar**）提取：名称、transport（stdio / http / sse）、`command`、脱敏后的 `args`、脱敏后的 URL、header **名称**列表、env **键**列表、scope（user / project）、配置文件路径、来源客户端 ID。

脱敏规则（在 sidecar 端完成，前端永远拿不到原文）：
- `env` 与 `headers`：只返回键名列表，值全部丢弃。
- `args`：保留 `${VAR}` 等环境变量占位符原样展示；对疑似明文密钥的参数值做掩码替换（如 `--api-key=<val>`、`--token=<val>`、`key=<val>`、`secret=<val>`、`password=<val>`、`Bearer <val>`，以及紧跟 `--api-key` / `--token` / `-k` 后的下一个参数），替换为 `<redacted>`。
- `url`：剥离 userinfo（`user:pass@host` → `<redacted>@host`）与 query string 中所有参数值（`?token=abc` → `?token=<redacted>`）。

#### 第三方包带来的新格式

如果某个第三方客户端的 MCP 配置既不是 JSON / JSONC / TOML，定位语法也描述不了，它**不能**靠插件解决——解析器是代码，插件不能带代码。这类客户端在首版只能盘点 skills，MCP 部分留空；等有足够多的用户需要时，再在 Core 里增加一种 `format` 或一种定位语法。这是「纯声明式、零代码执行」原则的直接后果，和现有的会话索引适配器只能内置是同一个道理。

### 2.3 读取约束

- 只读。不写任何用户文件，不改变 mtime。
- 不跟随符号链接深入（仅 §2.1 的一层 readlink 用于解析挂载）。
- 跳过 socket / FIFO / 设备节点。
- SKILL.md 只读前 4KB 解析 frontmatter（`name` / `description` / `version` / `metadata.requires.bins`），目录名作为名称回退。
- 大小/文件数用 `DirectorySizer`（`safetyGuard: nil`，不跟随链接）。
- 内容哈希：对实体目录内全部**常规文件**和**子符号链接**按相对路径排序后再 SHA-256——常规文件计 `(相对路径, "file", SHA-256(内容))`，子符号链接计 `(相对路径, "symlink", readlink 目标字符串)`（仍不跟随链接读取目标内容）。这样两份仅在目录内子链接上不同的副本不会被误判为完全相同。复用现有 `CoreSHA256` + `openReadOnlyRegularFile` + `aicl_read_link`。
- 大小与哈希在**单次运行内**按 `(volumeID, fileID, mtime)` 缓存，多挂载只算一次；不持久化，刷新即重算。

### 2.4 链接数与可回收字节（平台层新增）

现有 `aicl_file_identity_t` 没有链接数字段，`FileIdentity` 也读不到。需要新增：

- C 层 `aicl_file_identity_t` 增加 `uint32_t link_count`：POSIX 用 `statx.stx_nlink`（`SYS_statx` 掩码加 `STATX_NLINK`）或 `st.st_nlink`；Windows 用 `bhfi.nNumberOfLinks`。
- Swift `FileIdentity` 增加 `linkCount: UInt32?`（平台读不到时为 nil）。
- 盘点哈希阶段顺便累计：`reclaimableBytes = Σ size`，只计 `linkCount == 1` 的常规文件；`sharedBytes = Σ size`，计 `linkCount > 1` 的文件。
- UI 上每个副本显示：`预计释放 X`；`sharedBytes > 0` 时追加「其中 Y 与其他路径共享，移除后不会释放」。

### 2.5 一层 readlink（平台层新增）

现有平台层只有 `aicl_resolve_real_path`（`realpath`，一路解析到底）和 `/proc/self/exe` 的特例，**没有通用的单层 readlink**。本机 427 个相对路径软链接需要正确的单层解析，因此新增 `aicl_read_link(path, buf, cap)`：POSIX 用 `readlink()`；Windows 读取重解析点数据（`FSCTL_GET_REPARSE_POINT`）。相对目标由调用方相对于链接所在目录解析。

## 3. 去重模型

### 3.1 实体与挂载

- **实体** = skills 根下的一个真实目录，实体键 = `(volumeID, fileID)`。
- **挂载** = 某客户端 skills 根下、一层 readlink 后目标为**某个实体**的符号链接/联接。
- **依赖** = 挂载 → 它直接指向的实体。一个实体可以有多个依赖它的挂载。
- 去重分组键：同一实体下的挂载用实体键归并；跨实体的副本用内容哈希归并。

### 3.2 分组类型

| 类型 | 判定 | 处理 |
|---|---|---|
| 冗余挂载 | 同一实体被 ≥2 个路径提供（实体本身 + 至少一个挂载） | **仅展示**。数据只有一份，移除链接无收益且有风险，不进清理候选 |
| 重复副本 | 名称相同 + 内容哈希相同 + 至少两个**不同实体** | 按 §3.5 选一个实体保留，其余实体可移除 |
| 悬空链接 | 链接目标不存在 | 可移除（移除的是链接本身） |
| 同名不同内容 | 名称相同 + 哈希不同 | 仅提示，不进候选 |
| 内置 | 位于客户端自管目录 | 标记 `builtIn`，不进候选 |

「冗余挂载」和「重复副本」的本质区别：前者重复的是**链接**（磁盘上只有一份数据），后者重复的是**数据**。只有后者才值得清理。

### 3.3 共享技能库 `~/.agents/skills`

`~/.agents/skills` 不是某个客户端的私有目录，而是跨客户端的共享源（本机 331 个软链接指向它）。处理方式：

- 作为一个独立来源进盘点，显示名为「共享技能库」，不挂任何客户端图标。
- 它是**默认保留优先项**（§3.4 的 `keepAgents`）：一组重复里如果有一份在 `~/.agents/skills` 下，默认保留它。
- 但"默认"不等于"必须"——如果保留它会破坏其他挂载（§3.5），以依赖关系优先。

### 3.4 保留策略（keep rule）

- `keepAgents`（**默认**）：优先保留 `~/.agents/skills` 下的实体；该组没有 `.agents` 份时回退到 `keepLatest`。
- `keepLatest`：保留修改时间最新的实体。
- `keepOldest`：保留最老的实体。
- `keepManual`：用户手动指定保留哪个实体。（M1 未实现，M1.5 也不做；需与「切换保留策略」一起作为独立 UI 功能后续评估。）

保留策略只决定**在一组重复实体里选哪一个**。它选出来的结果还要过 §3.5 的依赖检查。

平局规则：真实目录 > 符号链接挂载 → `~/.agents/skills` → 路径最短 → 字典序最小。mtime 差 ≤1 秒视为平局。

### 3.5 依赖检查：保留项不能让其他挂载悬空

**问题**：本机 `hyperframes` 在 `~/.claude/skills` 和 `~/.agents/skills` 各有一份内容相同的真实目录，但 9 个客户端的软链接（`.gemini`、`.trae`、`.qoder`、`.lingma`、`.copilot`、`.codebuddy`、`.config/opencode` 等）指向的是 **`~/.claude` 那份**。如果按"优先保留 `.agents`"把 `~/.claude` 那份移除，这 9 个挂载全部变成悬空链接，对应客户端的技能就丢了。本机 16 对重复副本里有 12 对是这种情况。

**规则**：

1. 先按保留策略选出**期望保留项**。
2. 计算组内每个实体的**依赖数** = 直接指向它的挂载数量。
3. 期望保留项若依赖数为 0，且组内存在依赖数 > 0 的其他实体 → **保留项自动切换到依赖数最多的那个**，UI 上标明「因 N 个挂载依赖而改选此项」。
4. 依赖数相同时，回到保留策略的平局规则。
5. 其余实体只有在**依赖数为 0** 且**未被外部 lock 文件托管**时才进入移除候选；依赖数 > 0 的实体不进候选，除非用户先处理掉指向它的挂载。

**Lock 文件托管保护**：`~/.agents/.skill-lock.json` 等技能管理工具的锁文件记录了外部 CLI 托管安装的技能（本机 16 对重复里，`.agents` 侧有 12 个登记在 `.skill-lock.json` 中）。如果把它删掉，下次运行 `skills update` 之类命令时会报错或重新拉回副本。因此被 `.skill-lock.json` 登记的实体标记为 `managedByLock: true`，**不进入移除候选**（UI 上标明「由 `.skill-lock.json` 托管，不建议直接移除」）。

**已知限制（依赖检查盲区）**：依赖检查只看得见「已声明且通过三道闸的 skills 根」内的软链接。如果某个代码仓库里的项目级 `.claude/skills` 存在指向用户级 skills 根的软链接，盘点无法察觉，移除用户级副本后项目级链接会悬空。确认弹窗需显式提示此限制。

注意第 5 条对**完全由软链接挂载构成的组**的含义：这类组里没有任何真实目录副本，数据只有实体那一份，可移除的只是多余的链接。它们不是"重复副本"，不占磁盘空间，移除与否只影响某个客户端能否看到该技能。因此**不把冗余挂载列为清理候选**——本机 499 个挂载里绝大多数属于这种，把它们当成"重复"会制造大量没有任何收益的危险操作。清理候选只来自重复副本和悬空链接。

效果：本机 `hyperframes` 这类组，`.claude` 侧有 9 个依赖、`.agents` 侧被 `.skill-lock.json` 托管，两边都不会进入自动清理候选，UI 展示两者的关系与托管状态，由用户决定是否用外部 CLI 卸载或手动整理；无依赖且未托管的独立副本才进入清理候选。

### 3.6 移除候选

只有同时满足以下条件的条目才可成为移除候选：

1. 位于声明的 skills 根的直接子项；
2. 不是内置；
3. 类型是**重复副本里的真实目录**或**悬空链接**（悬空链接清理仅 macOS/Linux，见 §5.5）。冗余挂载（指向存活实体的链接）不进候选；
4. 依赖数为 0；
5. 未被 `.skill-lock.json` 托管（`managedByLock == false`）；
6. 不是用户选定的保留项。

### 3.7 Skill 依赖检查（M2）

部分 Skill 在 frontmatter 里声明运行所需的命令：

```yaml
metadata:
  requires:
    bins: ["lark-cli"]
```

检查方式与 §4.2 相同：固定 argv 的 `which` / `where.exe` 查找，不经 shell。每个 Skill 给出 `depsOk` / `depsMissing: [bin, ...]`，UI 上标「依赖缺失：lark-cli」。仅提示，不进入清理候选。没有声明 `requires.bins` 的 Skill 不检查。

## 4. 失效 MCP 检测（M2）

### 4.1 判定

| 状态 | 条件 |
|---|---|
| `broken` | 启动命令不存在；或展开后的绝对路径参数不存在 |
| `warn` | 启动命令存在，但包管理器本地缓存中找不到包（可能尚未下载，运行时会自动拉取） |
| `unknown` | 探测被跳过或无法完成（如 `which` 查找失败、相对路径无法解析） |
| `ok` | 以上检查全部通过 |

### 4.2 允许的探测手段（白名单）

- 命令存在性：固定 argv 的 `/usr/bin/env which <cmd>`（Windows 用 `where.exe`），不经 shell，超时 2 秒，stdout 上限 4KB。
- 包缓存存在性（只读、不跟随链接、不读包内部）：
  - `npx` → `~/.npm/_npx/<hash>/node_modules/<pkg>`
  - `uvx` → `~/.cache/uv/archive-v0/`
  - `bunx` → `~/.bun/install/cache/<pkg>@<ver>`
- 绝对路径参数存在性：`platform.identity(at:)`。
- Windows 上对 `npx` 等做 PATHEXT 解析（`npx` → `npx.cmd`）。

**禁止**：spawn MCP server 进程、发网络请求、读取 env/headers 的值参与判定。

### 4.3 PATH 注意事项

GUI 启动的应用不继承登录 shell 的 PATH。sidecar 使用 Tauri host 传入的进程 env，可能漏掉 `~/.cargo/bin`、`~/.local/bin` 等。因此 UI 措辞必须是"可能失效"，不能断言"已损坏"。

## 5. 统一清理（M1.5）

### 5.1 流程

```
选择候选 → inventory.preview（core 复核候选资格 + 捕获快照 + 生成令牌）
        → 确认弹窗（列出全部将移入废纸篓的完整路径 + 被安全策略预检拦截的条目）
        → inventory.execute（重新复核 → TrashCleaner → 废纸篓 → 写清理记录）
```

### 5.2 方案计算（core 内部）

**保留策略在 `inventory.list` 时一次性算定，`preview` 不重算。** `inventory.list` 对每个去重组应用保留策略（§3.4）→ 依赖检查（§3.5）→ 得到保留项 + 移除项集合，并把结果写进快照的 `skillGroups[]`（`keptEntityID` / `removableEntityIDs` / `switchedForDependents`）和每个条目的 `removable` 标志。M1.5 固定使用 `keepAgents`（与 M1 一致）；切换保留策略是独立的 UI 功能，留到以后加到 `inventory.list` 的参数里重算快照，不与清理流程耦合。

`inventory.preview` 只接收 `{ entryIds: string[] }`。core 从**当前快照**里按 ID 取条目，并要求每个 ID 都满足：

1. 存在于当前快照；
2. `removable == true`（真实目录副本来自某个 `duplicateCopies` 组的 `removableEntityIDs`，悬空链接来自 `unlinkedMounts[]` 中 `kind == "dangling"` 且 `removable == true`）。

任一 ID 不满足 → 整个请求 `invalidParams`，前端无法扩大范围，也无法把保留项塞进来。方案包含 `plan.removals[]`（扁平列表，每项带 `groupID`）、`plan.groups[]`（按组聚合元信息：`groupID`、`name`、`keptEntryId`、`keptPath`）、`plan.skipped[]`（顶层预检命中软保护的条目，见 §5.5）、`inventoryRevision`。

这样「用户在列表上看到的保留/可移除」和「确认弹窗里将移除的」永远是同一份计算结果。

### 5.3 令牌绑定

确认令牌（UUID，单次使用）绑定：`inventoryRevision` + 精确的 `entryIds` 集合（按字典序排序后比对）。任一不匹配 → `invalidConfirmation`（与 `trash.execute` 同错误形态）。执行后（无论成败）令牌清空；每次新的 `inventory.list` 成功都会递增 `inventoryRevision`，从而使旧令牌自动失效。

### 5.4 执行前复核

`InventoryCleaner` 在**移动任何文件之前**先对全部条目完成复核，复核结果分两类处理：

**A 类：方案前提失效 → 整批中止（`invalidConfirmation`，令牌清空，提示重新盘点）**

| # | 检查 | 为什么是整批中止 |
|---|---|---|
| A1 | `inventoryRevision` 与令牌绑定值不一致 | 用户中途刷新了盘点，方案基于旧快照 |
| A2 | 保留项在移除后将不存在 / 不属于该组（按实体键或哈希核对） | 移除决策的前提是「还有一份留着」，前提不成立就不能删 |
| A3 | 依赖未变：重新枚举所有 skills 根，每个待移除实体的依赖数仍为 0；每个待移除悬空链接所在位置仍是声明 skills 根的直接子项 | 预览后用户新建了指向某候选实体的软链接，移除会让它悬空 |

A 类任一命中 → 不移动任何文件，抛 `invalidConfirmation`。

**B 类：单条漂移 → 跳过该项（进 `result.failed`，其余继续）**

| # | 检查 |
|---|---|
| B1 | 条目类型未变（悬空链接仍是链接，真实目录仍是目录） |
| B2 | 悬空链接：readlink 目标字符串未变，且目标仍然不存在 |
| B3 | 真实目录：内容哈希未变（预览时新捕获，不复用扫描会话快照） |
| B4 | 条目仍在声明 skills 根的直接子项位置 |

B 类只影响该条目自身的移除决策，不影响其他条目，因此与 `TrashCleaner` 现有的逐条 `failed[]` / `skippedProtected[]` 语义一致。A 类全部通过后，`InventoryCleaner` 才把 B 类通过的条目交给 `TrashCleaner.trash()`；`TrashCleaner` 内部的 `validateTarget` + `validateTargetRecursively` + 快照复核作为纵深防线再跑一遍，那一步的单条失败同样走「跳过继续」。

### 5.5 清理项构造

core 从自身盘点条目按 **ID** 派生 `CleanableItem`（不接受前端传路径）：

- `clientID = "inventory"`，`ruleID = "inventory.skill-dedupe"`
- `category = .custom`，`recommendation = .reviewSuggested`
- 按条目类型选档位：**挂载（链接）用 `.skillMount`**（新增档位，见下）；**真实目录副本用 `.standard`**。无硬保护原因。
- 预览时新捕获 `FileCleanupSnapshot`（链接条目的快照只含根身份，不含 mtime）
- 不传 `scannedSnapshots` / `verifyProjectSelection`：§5.4 的复核由 `InventoryCleaner` 自己完成，`TrashCleaner` 内部的 `validateTarget` + `validateTargetRecursively` 仍作为纵深防线再跑一遍

**软保护预检（不放宽规则，只提前告知）**：`TrashCleaner` 对真实目录会递归检查每个后代，命中软保护名单（`memory/`、`commands/`、`hooks/`、`plugins/`、`skills/` 子目录或 `config.json`、`mcp.json`、`memory.md`、`CLAUDE.md` 等文件）就整条拦截。Skill 目录恰恰容易命中这些名字。M1.5 **不放宽任何软保护规则**；`inventory.preview` 对每个候选做一次**顶层预检**（目录自身 + 直接子项，不递归），命中者不进 `removals[]` 而是列在 `plan.skipped[]` 里并带原因，让用户在确认前就看到「这些会被安全策略拦截」。预检不是防线：执行时 `TrashCleaner` 的递归检查仍会跑，预检通过但执行时被拦的条目走 §5.4 B 类「跳过继续」。

**为什么需要新档位（以及 Windows 平台限制）**：

`SafetyGuard` 是 AI Cleaner 的路径安全检查器，**每一次移入废纸篓之前**都要过它。它现在的规则是：**如果目标是一个符号链接，并且链接指向的位置在目标自己的父目录之外，就拒绝清理**（返回 `safety.symlinkOutside`）。

这条规则是合理的——在普通扫描里，一个指向别处的链接很可能是「扫描目录的出口」，跟随它可能删到不该删的东西。

但去重要移除的悬空链接恰恰是这类链接：`~/.trae/skills/foo` 是个软链接，指向 `../../.agents/skills/foo`，而目标已被删除。按现有规则它会被直接拒绝，也就是说**没有这个档位，一个悬空链接都移除不了**。

这里需要澄清一个容易误解的点：**移除软链接不会碰到目标**。把 `~/.trae/skills/foo` 移入废纸篓，移动的只是链接这个「指针」文件本身，`~/.agents/skills/foo` 里的数据一个字节都不动。`SafetyGuard` 担心的「穿透」在这里不会发生。

`.skillMount` 档位做的事只有一件：**告诉 `SafetyGuard`「我知道这是一个链接，我要移除的就是链接本身，不是它指向的东西」**。它的边界很窄：

- **仅限 macOS / Linux**：Windows 上 `SafetyGuard.validateNode` 对所有符号链接与重解析点返回 `safety.windows.reparseProtected`，且 `HostPlatformAdapter.moveToTrash` 的 Windows 分支只接受 `regular` / `directory`。本设计**不放宽 Windows 的重解析点保护**——Windows 上悬空链接/失效联接仅展示、不提供清理（`removable = false`）。
- 仅当链接路径是**某个声明 skills 根的直接子项**时放行（即 `~/.trae/skills/<一级条目>` 这种位置）。根目录以外的任何链接仍按原规则处理。
- **合法根集合由 `SafetyGuard` 持有，不接受调用方传入**（见 §9.4）：`SafetyGuard` 新增 `skillMountRoots: Set<String>`（规范化路径），由 `SidecarServer` 在每次 `inventory.list` 成功后用 `InventorySourceCatalog` 的结果重建，与盘点快照严格同生命周期。集合为空（尚未盘点）时 `.skillMount` 对所有链接都拒绝（fail-closed）。
- 仅对**悬空链接**（readlink 目标已不存在）放行。指向存活目标的链接（即冗余挂载）不在清理候选内，本档位对它们也不放行，仍按原规则处理。
- 仅对**链接本身**放行。真实目录副本仍走原有 `.standard` 的全部软/硬保护规则，一条都不放宽。
- 解析后的目标仍要过 `validateHardProtection`：如果目标命中系统凭据目录（`.ssh`、`.gnupg`、Keychains）或 socket 等节点，仍然拒绝。

安全模型上的效果：即使前端被劫持、传回伪造的 ID，能被移除的也只限于「声明 skills 根下、core 自己算出来的候选」那几个链接。

**已知保守限制**：真实目录副本若内部（任意深度）含名为 `memory/`、`commands/`、`hooks/`、`plugins/` 的子目录或 `config.json`、`mcp.json`、`memory.md` 等文件，会被软保护拦截并跳过（带原因）。本机实测 16 组副本里仅 **1 组**（`media-use` 含 `references/memory.md`）触发此限制，影响很小；接受此保守行为，不为去重放宽软保护。注意这一例是**嵌套**命中（`references/memory.md`），顶层预检看不到它，会在执行时才被 `TrashCleaner` 拦截——这是预检「不是防线」的直接体现。

移除悬空链接时只移除链接本身，**不释放磁盘空间**；真正的释放量来自移除真实目录的副本。

### 5.6 记录

写入 `CleanupHistoryStore`，`kind: .cleanup`，与普通清理同形态，可在「清理记录」中查看与恢复。

## 6. RPC 契约

分阶段新增 4 个方法，四层同步（schema → sidecar → Rust whitelist → TS types）。M1 新增 `inventory.list` 与 `inventory.resolvePath`（`ALLOWED_METHODS` 43 → 45）；M1.5 新增 `inventory.preview` 与 `inventory.execute`（45 → 47）。

| 方法 | 阶段 | 参数 | 返回 |
|---|---|---|---|
| `inventory.list` | M1 | `{}` | `{ revision, generatedAt, sources[], rejectedSources[], skillEntities[], unlinkedMounts[], skillGroups[], mcpServers[] }` |
| `inventory.resolvePath` | M1 | `{ entryId: string }` | `{ path: string }`（查内存快照，供 host 显示用） |
| `inventory.preview` | M1.5 | `{ entryIds: string[] }`（1–200 项，去重，全部必须是快照内 `removable == true` 的条目） | `{ token, revision, plan: { groups[], removals[], skipped[] }, totalBytes }` |
| `inventory.execute` | M1.5 | `{ token }` | `{ result, historyRecord? }` |

- `inventory.preview` 的 `plan.removals[]` 每项：`entryId`、`path`、`kind`（`duplicateCopy` / `danglingMount`）、`bytes`、`groupID`；`plan.groups[]` 每项：`groupID`、`name`、`keptEntryId`、`keptPath`；`plan.skipped[]` 每项：`entryId`、`path`、`reason`、`reasonMessage`。`totalBytes` 只累计 `removals[]`。
- `inventory.execute` 的 `result` 与 `trash.execute` 同形态（`trashedItems` / `skippedProtected` / `failed` / `trashedBytes`）。

- `inventory.list` 响应上限约 300KB（本机实测约 160 实体 / 300+ 挂载 / 约 40 MCP 条目）。
- `sources[]` 每项：`sourceID`、`clientID`、`kind`、`path`、`format`、`trust`（`builtIn` / `officialRegistry` / `localUnverified`）、`allowsCleanup`、`status`（`ok` / `empty` / `unreadable` / `parseError`）。`rejectedSources[]` 是被三道闸拦下的源，带拦截原因，供 UI 解释「为什么某个插件的 skills 没出现」。
- `unlinkedMounts[]`：专门承载没有真实目录实体的挂载项——**悬空链接**（`kind: "dangling"`）与多层/祖先含链接的不可解析链接（`kind: "unresolved"`）。每项带 `entryId`、`sourceID`、`clientID`、`path`、`targetPath`、`kind`、`removable`（`unresolved` 恒为 false；`dangling` 在 macOS/Linux 且源允许清理时为 true，Windows 恒为 false）。
- 每个实体和挂载带 `entryId`、`sourceID`、`managedByLock` 与 `removable`；`removable` 为 core 综合「源允许清理」「在候选规则内」「依赖数为 0」「未被 lock 托管」「当前平台支持」之后的结果，前端只展示不计算。
- 响应中的挂载条目带 `targetPath`（一层 readlink 的直接目标），实体带 `contentHash`、`reclaimableBytes`、`sharedBytes`、`dependentMountCount`、`depsMissing[]`。
- 推送：`inventory.snapshot` 通知（可选，M1 可先不做，用请求-响应即可）。
- Rust host 超时：`inventory.list` 走默认 45 秒；`inventory.execute` 与 `trash.execute` 同档 180 秒。
- 并发：`SidecarServer` 是 actor，请求串行处理（现有 `uninstall.preview` 最长 60 秒也是这样）。`inventory.list` 的构建放在 detached Task 中并 await，期间其他 RPC 排队，与现状一致。

## 7. UI 设计

### 7.1 侧栏

「总览」分组内、「客户端插件」之前新增「技能与 MCP」入口（图标 `Blocks`，`Puzzle` 已被插件页占用；强调色 `--chart-4`）。右侧显示异常计数徽标（重复 + 悬空 + 失效）。

### 7.2 页面结构

- **顶部**：标题 + 副标题 + 刷新按钮。
- **摘要条**（格式）：`{skills} 个 Skill · {dupGroups} 组重复副本 · {dangling} 个悬空`（M2 起追加 `· {depsMissing} 个依赖缺失 · {mcps} 个 MCP · {mcpSuspect} 个可能失效`）。另有「`{sharedGroups}` 组共享挂载」作为信息项展示，不计入可清理。
- **Tab**：`Skill` / `MCP`（M2 启用）。
- **Skill Tab**：
  - 筛选：`全部 / 仅重复 / 仅悬空`、按客户端、搜索框。
  - 列表：一行一个实体——名称 + 描述 + 客户端 chips（`ClientLogo` + 强调色，>3 个折叠为「+N」）+ 大小 + 修改时间。
  - 选中行 → 右侧详情面板：该组内全部实体与挂载，分「保留 / 可移除（M1.5）/ 不处理（有依赖或由 lock 托管）」三组；可移除项带勾选框（默认全选，用户可逐项取消）；保留项因依赖改选时显示「因 N 个挂载依赖而改选此项」，由 `.skill-lock.json` 托管时显示「由 `.skill-lock.json` 托管」。纯挂载组（无重复副本）只展示各客户端的挂载关系，不提供移除操作。
  - 副本的释放量显示：`预计释放 X`；有硬链接共享时追加「其中 Y 与其他路径共享，移除后不会释放」。
  - 依赖缺失的 Skill 行（M2）显示「依赖缺失：`<bin>`」徽标。
- **MCP Tab**（M2）：
  - 列表：名称 + transport 徽标 + 来源客户端 chips + 判定徽标 + 原因。
  - 展开详情：command / 脱敏后的 args / 脱敏后的 URL / env 键名 / header 键名（值永不显示）/ 配置文件路径。
- **底部操作栏**（M1.5 启用；M1 无清理操作栏）：`清理已勾选的 N 项（预计释放 X）` → 调 `inventory.preview({ entryIds })` → 确认弹窗（复用 `TrashConfirmationModal`，列出 `plan.removals[]` 全部路径；若 `plan.skipped[]` 非空，单独列出「以下 N 项将被安全策略拦截，不会移除」及原因；并提示「未纳入盘点的项目级符号链接无法自动检测」）→ `inventory.execute({ token })` → 刷新快照。零勾选时按钮禁用。`preview` 返回 `invalidParams`（某 ID 已不再 `removable`）时提示「盘点结果已变化，请刷新」。

### 7.3 动作

- 「显示」：新 Tauri 命令 `reveal_inventory_item(entryId)`，沿用 `reveal_scan_item` 的模式：host 调 `inventory.resolvePath({ entryId })` 从 sidecar 内存中的最近快照查绝对路径（毫秒级，不重扫全盘）→ `validate_existing_path_from_core`（绝对路径 + 无 NUL）→ `reveal_in_file_manager`。前端只传 ID，不传路径。
- 「复制路径」：复用 `handleCopyText`。
- URL 只显示为文本，M1 不渲染为可点击链接。

### 7.4 渲染安全

名称、描述、参数、URL 全部来自用户磁盘，按不可信数据处理：React 默认转义，禁止 `dangerouslySetInnerHTML`。

### 7.5 响应式

沿用现有约束：`1020×660` 无横向溢出；列表用 `@tanstack/react-virtual`；只动 `transform` / `opacity`；遵守 `prefers-reduced-motion`。

## 8. 安全模型

| 威胁 | 防线 |
|---|---|
| 前端被劫持，尝试传任意路径或任意 ID | 执行只接受 token；token 绑定 `revision` + 精确 `entryIds`；`preview` 只接受快照内 `removable == true` 的 ID，路径由 core 从自身快照派生 |
| 调用方伪造 `.skillMount` 根 | 合法根集合由 `SafetyGuard` 持有、`SidecarServer` 注入，`validateTarget` 不接受调用方传根；空集 fail-closed |
| 恶意 / 写错的插件包把 skills 根指向敏感或无关目录 | 结构 + 命名 + 位置三道闸（§2.1）；任一不过整个源丢弃；执行时 `.skillMount` 只对**通过校验的根**的直接子项放行 |
| 移除非候选条目 | 候选资格由 core 判定（§3.6），前端无法扩大范围 |
| 扫描后条目被替换 | `FileCleanupSnapshot` 根身份 + 内容摘要复核 |
| 误删内置 Skill | 自管目录不盘点；`builtIn` 标记不进候选 |
| 误删唯一一份 | 唯一副本不进候选；冗余挂载不进候选；执行前复核保留项仍存在 |
| 移除后被依赖的实体导致挂载悬空 | 依赖数 > 0 的实体不进候选；执行前重新枚举依赖（§5.4 第 6 条） |
| 高估释放空间 | 按链接数区分可回收字节与共享字节（§2.4） |
| 泄漏 MCP 机密 | env/headers 值不出 sidecar；`args` 疑似密钥参数值与 URL query/userinfo 在 sidecar 端脱敏（§2.2）；原文不入哈希、不入日志 |
| 删掉外部 CLI 托管的 Skill 导致反复拉回 | 读取 `.skill-lock.json`，托管实体标记 `managedByLock` 不进移除候选（§3.5） |
| Windows 重解析点误删 | 不放宽 Windows `validateNode` 与 `moveToTrash`；悬空链接清理仅 macOS/Linux（§5.5） |
| 符号链接穿透 | 一层 readlink；`trashItem` 作用于链接本身 |
| Prompt injection（SKILL.md 内容） | 只解析 frontmatter 字段；描述按纯文本渲染 |

零信任语义依赖内核原语（`openat + O_NOFOLLOW` / `CreateFileW + FILE_FLAG_OPEN_REPARSE_POINT`），任何歧义都 fail-closed。

## 9. 数据与代码落点

### 9.1 Swift Core（新增）

```
Sources/AICleanerCore/Inventory/
  InventoryModels.swift        # SkillEntity, SkillMount, MCPServerEntry, InventorySnapshot
  InventorySourceCatalog.swift # 合并内置 + 插件包的声明，三道校验，输出带信任级别的源列表
  SkillInventoryScanner.swift  # 枚举 skills 根、分类、一层 readlink、哈希
  MCPSConfigReader.swift       # JSON / JSONC / TOML 子集解析，脱敏提取
  SkillDedupePlanner.swift     # 分组、保留策略、依赖检查、候选判定
  SkillDependencyChecker.swift # M2：metadata.requires.bins 的 which/where 查找
  MCPHealthEvaluator.swift     # M2：判定 + 只读探测
  InventoryCleaner.swift       # M1.5：方案复核 + CleanableItem 派生 + 调用 TrashCleaner
```

### 9.2 TOML 子集解析

只需支持 `[mcp_servers.<name>]` 表头（含点号在引号内的情形，如 `mcp_servers."node_repl.env"`）、`key = "value"`、字符串数组、布尔值、注释。不需要内联表。

### 9.3 平台层（CPlatformSupport）

- 新增 `aicl_read_link(path, buf, cap)`：单层 readlink。POSIX 用 `readlink()`；Windows 读取重解析点数据。`PlatformAdapter` 增加对应方法，返回目标字符串（相对或绝对原样返回，由调用方解析）。
- `aicl_file_identity_t` 增加 `uint32_t link_count`：POSIX `statx` 掩码加 `STATX_NLINK`（回退 `st.st_nlink`）；Windows 用 `nNumberOfLinks`。`FileIdentity.linkCount: UInt32?`。
- 现有调用方不读 `linkCount`，行为不变；`FileCleanupSnapshot` 不纳入链接数（避免改变现有快照比对语义）。

### 9.4 SafetyGuard（M1.5；M1 不修改 `SafetyGuard`）

- `RuleSafetyProfile` 新增 `.skillMount`（仅 macOS / Linux 生效；Windows 仍走原有 `reparseProtected` 拒绝）。
- `SafetyGuard` 新增 `skillMountRoots: Set<String>`（规范化路径，默认空集），`init` 带默认参数不影响现有调用方；提供 `withSkillMountRoots(_:)` 返回重建实例（`SafetyGuard` 是 `struct`，重建而非原地改）。**校验通过的根集合由 core 在盘点时计算并持有**，`validateTarget` 不接受调用方直接传入根路径——否则任何调用方都能自己声明一个根。
- `validateTarget` 对 `.skillMount` 档位的处理顺序：
  1. Windows → 立即 `.blocked("safety.windows.reparseProtected")`（与现有 `validateNode` 一致，不放宽）；
  2. 节点不是符号链接 → 按原规则处理（`.skillMount` 对真实目录不生效，真实目录副本走 `.standard`）；
  3. 链接父目录规范化后不在 `skillMountRoots` 中 → `.blocked("safety.skillMount.outsideRoot")`；
  4. `platform.readLink(at:)` 为 nil 或目标仍存在（不是悬空）→ `.blocked("safety.skillMount.notDangling")`；
  5. 解析后的目标路径过 `validateHardProtection`：命中系统凭据目录（`.ssh`、`.gnupg`、Keychains）或 socket 等节点 → 拒绝；
  6. 以上全过 → `.allowed`（跳过 `symlinkOutside` 检查，因为移除的是链接本身，不跟随）。
- `validateTargetRecursively` 对非目录根直接返回 `.allowed`（现有行为，无需改）。
- `SafetyGuardTests` 补：`.skillMount` 放行 macOS/Linux 根内悬空链接、拒绝根外链接、拒绝指向存活目标的链接、拒绝目标命中系统凭据目录、`skillMountRoots` 为空时拒绝、Windows 上始终拒绝、`.skillMount` 对真实目录不生效（走原规则）。

### 9.5 数据源声明的触点

- `protocol/client-pack-v1.schema.json`：新增根级可选字段 `inventory`（按 `macos` / `windows` / `linux` 分组的数组，每项为 `skillsRoot` 或 `mcpConfig`，`additionalProperties: false`）。`path` 的占位符枚举与扫描规则共用同一个 `$defs`；`servers` 表达式用正则约束为「点号分隔的标识符 + 可选 `*`」。
- `ClientPackLoader`：`RawManifest` 键白名单（`ClientPackField.validate`）新增 `inventory`；按 §2.1 的表做类型校验，并记录来源包的 `kind` 与 `effectiveTrustTier`（用于裁剪清理能力）。**与 `clientDataProtection` 不同，这个字段对第三方包开放**——它只声明「读哪些路径」，不改变任何保护规则。
- `ClientPackModels`：`InstalledPluginSnapshot` 与内置 `BuiltInClientState` 增加解析后的 `inventory` 声明（原样的 `kind` / `path` / `format` / `servers`，尚未解析成绝对路径）。
- **`InventorySourceCatalog`**（Swift，新增）：合并内置包与已启用插件包的源，对每个源跑上面三道闸，输出 `[(sourceID, clientID, kind, resolvedURL, format, servers, trust, allowsCleanup)]`。不通过的源进 `rejectedSources[]` 上报给 UI（与扫描规则的 `droppedRules` 同一种展示方式）。被停用的内置客户端或插件，其源不参与。
- `scripts/generate-built-in-rules.py`：把各 `clients/<id>/manifest.json` 的 `inventory` 编译为 `EmbeddedBuiltInRules.inventory`，`--check` 覆盖；复用现有 `split_path()` 校验路径，再叠加命名约束（`skillsRoot` 目录名为 `skills`；`mcpConfig` 扩展名与 `format` 一致且不命中凭据/数据库名）。
- `scripts/validate-client-pack.py`：增加 `inventory` 的校验（占位符合法、相对路径安全、`mcpConfig` 必带 `format` 与 `servers`、`skillsRoot` 不得带 `format`）。
- `docs/rules/client-pack-capabilities.md`：登记新字段，写明开放范围（内置 + 第三方 client / extension）。
- `AGENTS.md` §4：补充「新客户端的 skills / MCP 路径如何声明」。

### 9.6 Sidecar

`SidecarServer.swift`：M1 增加 `inventory.list`、`inventory.resolvePath` 与最近快照/revision 状态；M1.5 增加 `inventory.preview` / `inventory.execute` 与待执行令牌/服务端方案快照。

M1.5 具体状态与生命周期：

- `listInventory()` 成功后，用本次 `InventorySourceCatalog.resolve` 得到的 `accepted` 源（`kind == .skillsRoot`，且 `allowsCleanup == true`）重建 `SafetyGuard`（`withSkillMountRoots`），并同步重建持有该 guard 的 `TrashCleaner`。根集合与 `inventorySnapshot` 严格同时更新。
- 新增 `private var inventoryPreview: InventoryPreview?`（`token`、`revision`、`sortedEntryIDs`、`plan`、预览时捕获的快照/哈希）。`inventory.preview` 写入；`inventory.execute` 读取后立即清空（无论成败）；`listInventory()` 开头也清空（新快照使旧方案失效）。`isIdle()` 条件追加 `inventoryPreview == nil`。
- `inventory.execute` 归入 Rust host 的 180 秒超时档（与 `trash.execute` 同档）。

### 9.7 协议

- `protocol/rpc-v1.schema.json`：方法枚举 + `inventoryListParams` / `inventoryResolvePathParams` / `inventoryPreviewParams` / `inventoryExecuteParams`（`additionalProperties: false`）。
- `protocol/inventory-v1.schema.json`（新）：DTO 形状。
- `protocol/fixtures/rpc-v1-samples.json`：补 fixture。

### 9.8 Rust host

- `sidecar.rs`：`ALLOWED_METHODS` 分阶段新增（M1：+2 `inventory.list` / `inventory.resolvePath`；M1.5：+2 `inventory.preview` / `inventory.execute`，其中 `inventory.execute` 归入 180 秒档）。
- `lib.rs`：新命令 `reveal_inventory_item`。

### 9.9 前端

```
apps/desktop/src/views/InventoryView.tsx (+ .css)
apps/desktop/src/rpc/types.ts      # DTO
apps/desktop/src/rpc/client.ts     # listInventory / previewInventoryCleanup / executeInventoryCleanup
apps/desktop/src/components/Sidebar.tsx   # 新入口
apps/desktop/src/App.tsx           # selection kind 'inventory'
apps/desktop/src/i18n/messages/{zh-CN,en}.ts
apps/desktop/src/i18n/dtoLocalizers.ts
```

### 9.10 i18n

所有文案进 `zh-CN.ts` / `en.ts`，`MessageKey` 类型检查；新视图加入 `bilingualViews.test.tsx` 验证英文模式零 CJK。后端动态文案走 `LocalizedMessage` 结构化载荷。

来自插件包的客户端名称与描述不在应用文案里，而是用插件自带的 i18n catalog（与 `PluginsView` 一致，通过 `setPluginLocaleCatalog` 注入），由 `localizeClientName(clientId, fallback)` 解析。被拒源的拦截原因是后端产生的结构化消息，走 `dtoLocalizers`。

## 10. 里程碑

| 阶段 | 内容 |
|---|---|
| **M1（只读盘点）** | 平台层 `aicl_read_link` + `link_count`；清单字段 `inventory`（schema + loader 校验 + codegen + 校验脚本 + 文档）；`InventorySourceCatalog`（三道闸）；`SkillInventoryScanner`（含子链接哈希、悬空/不可解析挂载与 lock 文件识别）；`SkillDedupePlanner`（含依赖检查）；`inventory.list` + `inventory.resolvePath`（2 个只读 RPC，`ALLOWED_METHODS` 43→45）；`InventoryView` Skill Tab（含被拒源展示、零删除操作）；测试。**不碰 `SafetyGuard`** |
| **M1.5（统一清理，单独评审）** | `SafetyGuard` `.skillMount`（仅 macOS/Linux 悬空链接）；`InventoryCleaner`；`inventory.preview` + `inventory.execute`（`ALLOWED_METHODS` 45→47）；确认弹窗与清理记录；测试 |
| **M2（MCP 与依赖检测）** | `MCPSConfigReader` 全部格式 + `args`/`url` 脱敏；`MCPHealthEvaluator`；`SkillDependencyChecker`（`requires.bins`）；MCP Tab 与判定徽标；测试 |
| **M3（可选增强）** | 插件缓存目录 Skill 盘点（`~/.claude/plugins/cache/**/skills`，只展示不清理）；`inventory.snapshot` 推送 |

## 11. 测试策略

- **Core 单测**（`Tests/AICleanerCoreTests/`）：
  - `SkillInventoryScannerTests`：真实目录 / 符号链接 / 联接 / 悬空 / 多层链 / 非目录跳过 / 一层 readlink 相对路径解析；**目录内子符号链接不同时内容哈希不同**；`.skill-lock.json` 托管识别。
  - `SkillDedupePlannerTests`：三种保留策略、平局规则、唯一副本不进候选、内置不进候选、同名不同内容不进候选、**冗余挂载不进候选**、**`managedByLock` 实体不进候选**；**依赖改选**（期望保留项 0 依赖而其他项有依赖 → 自动切换）；有依赖的实体不进候选。
  - `InventorySourceCatalogTests`：三道闸各自拦截（占位符不属于该平台、目录名不是 `skills`、解析后命中 `.ssh`、`mcpConfig` 扩展名与 `format` 不匹配或命中凭据/数据库名）；**内置非 `mcp` 命名配置（`.claude.json`、`config.toml`、`opencode.json`、`claude_desktop_config.json`）正常通过**；不通过的源整体丢弃且进 `rejectedSources`；安装后目录/文件被换成符号链接时在盘点时被拦。
  - `ClientPackLoaderTests`（扩充）：第三方 `client` / `extension` 包可声明 `inventory`；`extension` 包不得声明 `uninstall`（现有）与 `inventory` 无冲突；本地未验证包的源 `allowsCleanup == false`。
  - `PlatformLinkTests`：`aicl_read_link` 单层语义（两层链只返回第一层目标）、相对目标原样返回、`linkCount` 正确读取（用 `link()` 创建硬链接 fixture）。
  - `SkillDependencyCheckerTests`（M2）：`requires.bins` 存在 / 缺失 / 未声明。
  - `MCPSConfigReaderTests`（M2）：各格式 fixture、JSONC 注释/尾逗号、TOML 点号引号、env/headers 值不泄漏、**`args` 密钥参数与 URL query/userinfo 脱敏**。
  - `MCPHealthEvaluatorTests`（M2）：命令存在/缺失、缓存命中/未命中、`unknown` 回退、绝不 spawn 非白名单进程。
  - `InventoryCleanerTests`（M1.5）：`preview` 拒绝非 `removable` ID / 未知 ID / 空 / 重复 ID；顶层软保护预检把命中者放进 `skipped[]` 且不计入 `totalBytes`；A 类复核（revision 不符、保留项消失、依赖数变 0→N）整批抛 `invalidConfirmation` 且**零文件移动**；B 类复核（哈希变、悬空链接目标变活、类型变）只跳过该条其余继续；macOS/Linux 悬空链接只移除链接自身且目标（若中途出现）不受影响；Windows 上悬空链接被拒绝；指向存活目标的链接被 `SafetyGuard` 拒绝；执行后写入 `CleanupHistoryStore` 记录（`kind: .cleanup`）。
- **Sidecar 测试**（`SidecarFlowTests.swift`）：M1 覆盖 `inventory.list`（含 `unlinkedMounts`）与 `inventory.resolvePath`；M1.5 覆盖 `inventory.preview`/`execute` 的参数校验（额外字段 / 空 `entryIds` / 非 removable ID）、令牌绑定（错 token、重复执行、`list` 后旧 token 失效）、revision 不匹配、执行后令牌清空、`isIdle()` 在有待执行预览时为 false、真实沙箱里悬空链接与重复副本被移入 mock trash 且保留项完好。
- **协议测试**：`protocol.test.ts` 校验 fixture + Rust whitelist 同步（M1：43 → 45；M1.5：45 → 47）。
- **前端**：`InventoryView.test.tsx`（筛选、分组、勾选候选、底部操作栏计数与字节、确认弹窗列出 `removals[]` 路径与 `skipped[]` 原因、执行后刷新快照、零勾选时按钮禁用）；`bilingualViews.test.tsx`；`Sidebar.test.tsx` 更新导航顺序。
- **E2E**：`sidecar-bridge.mjs` 补 whitelist；沙箱内种 skills 根与 MCP 配置；`1020×660` 布局断言。
- **验证命令**：`generate-built-in-rules.py --check`、`swift test`、`npm run typecheck && npm test && npm run build`、`cargo test`、`npm run test:e2e`。

## 12. 决定记录

| # | 问题 | 结论 |
|---|---|---|
| 1 | 新增 `SafetyGuard` 档位 `.skillMount` | **推迟到 M1.5 单独评审**。用途：仅用于 macOS/Linux 移除**悬空链接**（§5.5）。Windows 不放宽重解析点保护，悬空链接仅展示。M1 只读盘点不碰 `SafetyGuard` |
| 2 | `~/.agents/skills` 的地位 | 作为独立「共享技能库」进盘点；默认保留优先项（`keepAgents`），但依赖关系与 `.skill-lock.json` 托管保护优先于它（§3.3、§3.5） |
| 3 | 插件缓存里的 Skill | M3，只展示不清理 |
| 4 | MCP 跨客户端同步 | 不提供。只展示同一 server 出现在哪些客户端 |
| 5 | 默认保留策略 | `keepAgents`，无 `.agents` 份时回退 `keepLatest` |
| 6 | Skill 依赖检查 | 降到 M2（§3.7），与 MCP 命令探测共用 `which`/`where` 能力 |
| 7 | 盘点源写死在代码里，还是走配置 | **走配置**。新增清单字段 `inventory`，按操作系统声明；内置客户端与第三方 Client Pack 共用同一字段与校验（§2.1）。开放给第三方是因为它只声明「读哪些路径」，不改变任何保护规则；恶意包由三道闸拦下 |
| 8 | M1 是否拆分为只读盘点与清理两阶段 | **拆分**：M1 只做只读盘点（`inventory.list` + `inventory.resolvePath`，零删除风险）；M1.5 再做统一清理与 `.skillMount`（单独评审） |
| 9 | 被 `.skill-lock.json` 托管的实体 | 标记 `managedByLock`，不进移除候选，避免与外部 CLI 打架（§3.5） |
| 10 | **M1.5**：`inventory.preview` 接收 `candidateIds + keepRule` 还是只接收快照内 `removable` 的 `entryIds` | **只接收 `entryIds`**。保留策略在 `list` 时一次算定，`preview` 不重算，保证列表展示与确认弹窗永远是同一份计算结果；非 `removable` ID 整个请求拒绝。`keepRule` 切换是独立 UI 功能，留待以后加到 `list` 参数（§5.2） |
| 11 | **M1.5**：`.skillMount` 的合法根集合放哪 | **`SafetyGuard.skillMountRoots`**，由 `SidecarServer` 在每次 `list` 成功后用 `InventorySourceCatalog` 结果重建，与快照同生命周期；空集 fail-closed；`validateTarget` 不接受调用方传根（§5.5 / §9.4） |
| 12 | **M1.5**：Skill 目录容易命中软保护，要不要放宽 | **不放宽**。`preview` 做顶层预检把命中者列进 `plan.skipped[]`，执行时 `TrashCleaner` 递归检查仍是防线；预检通过但执行时被拦的走「跳过继续」（§5.5） |
| 13 | **M1.5**：执行前复核失败是整批中止还是逐条跳过 | **按性质分两类**：方案前提失效（revision 不符 / 保留项消失 / 依赖数变）→ 整批中止且零移动；单条漂移（哈希 / 目标 / 类型 / 位置变）→ 跳过该项其余继续，与 `TrashCleaner` 逐条语义一致（§5.4） |

### 关于第 5 条的解释

"保留策略"回答的问题是：**一组重复的 Skill 里，留哪一份、删哪几份？** 默认 `keepAgents` 的意思是——如果这组里有一份在 `~/.agents/skills`（共享技能库），就默认留它，因为多数客户端的软链接最终都指向这里，删它风险最大。

不过这条默认规则会被 §3.5 的依赖检查和 lock 文件保护覆盖：如果其他挂载实际指向的是另一份（如 `hyperframes` 的情况），系统会自动改选被依赖的那份保留；被 `.skill-lock.json` 托管的实体不进入移除候选。

