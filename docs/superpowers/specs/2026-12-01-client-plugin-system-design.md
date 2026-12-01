# AI Cleaner 声明式客户端插件系统（Client Pack v1）设计文档

- **日期**：2026-12-01
- **状态**：待评审（Phase 1 架构设计）
- **适用平台**：macOS、Windows、Linux

---

## 1. 背景与目标

AI Cleaner 目前内置支持 42 款 AI 客户端，核心规则已高度数据化（`rules/{macos,windows,linux}.json`、`rules/install/*.json`、`rules/i18n/en.json`）。但随着 AI 工具生态快速迭代，每次新增客户端或适配新路径都需要修改多个集中式 JSON 文件并等待主应用发版。

本设计定义一个**纯声明式、零代码执行、跨平台一致的客户端插件系统（Client Pack v1）**，目标如下：

1. **安全优先**：插件不包含任何可执行脚本或二进制代码；全部扫描、清理与卸载能力必须经过现有 `SafetyGuard`、`PlatformSafetyPolicy`、废纸篓专属清理（Trash-only）及固定 `argv` 模板的纵深防御。
2. **社区低门槛维护**：每个客户端插件是一个扁平自包含目录（`manifest.json` + 可选 PNG Logo + 可选 i18n），社区通过 GitHub PR 即可贡献并由 CI 自动校验发布到官方 Registry。
3. **跨平台零额外构建痛点**：`aicleaner-core`（Swift Core/Sidecar）保持 **100% 离线纯本地**（完全兼容 Linux/Windows `FoundationEssentials`）；网络拉取与 SHA-256 校验由已集成 `reqwest` 的 Tauri Rust Host 负责。
4. **分阶段平滑演进**：
   - **Phase 1（本设计覆盖）**：落地 `ClientPack v1` 格式与 Schema、Swift 运行时热加载引擎、Tauri Rust 社区 Registry 客户端、App 内「客户端插件」管理面板以及社区仓库校验脚本，同时 100% 保持现有 42 款内置规则零回归。
   - **Phase 2（后续独立 PR）**：提供迁移脚本将 42 款内置客户端转换为同格式的 `clients/<id>/` 插件包目录，使构建期与运行期完全共用同一套格式与校验器。

### 非目标（Phase 1 不包含）
- 不支持任意可执行脚本/WASM/原生动态库插件。
- 不支持自定义第三方远程 Registry URL 订阅（仅连接固定官方社区 Registry URL，外加本地目录/`manifest.json` 导入）。
- 不允许任何外部插件覆写或削弱内置客户端的受保护项或既有规则。

---

## 2. 跨平台架构与模块分工

系统沿用 AI Cleaner 现有的三层桌面架构，每层职责清晰解耦：

```text
┌────────────────────────────────────────────────────────────────────┐
│ React + TypeScript UI (apps/desktop/src/)                          │
│  • PluginsView（已安装 / 社区插件库 / 本地导入 / 权限预览 / 诊断） │
│  • 动态 dtoLocalizers + ClientLogo(PNG data URL) + --plugin-accent │
└───────────────┬─────────────────────────────┬──────────────────────┘
                │ Tauri Commands (联网/文件)   │ JSON-RPC 2.0 (本地加载)
                ▼                             ▼
┌──────────────────────────────┐  ┌──────────────────────────────────┐
│ Tauri Rust Host (src-tauri/) │  │ Swift Sidecar (aicleaner-core)   │
│  • 拉取/缓存 registry.json    │  │  • 100% 离线，只读本地插件目录    │
│  • 白名单文件下载 + SHA-256   │  │  • ClientPackLoader / Store      │
│  • 原子落盘 installed/<id>/  │  │  • 复算 SHA-256 防篡改降级       │
│  • 本地目录/文件安全拷贝导入  │  │  • 分级信任裁切 + SafetyGuard    │
│  • 写入 plugins-state.json   │  │  • 合并入 ScanEngine/Uninstall   │
└──────────────┬───────────────┘  └───────────────┬──────────────────┘
               │                                  │
               └──────► 统一插件数据目录 ◄─────────┘
        macOS:   ~/Library/Application Support/AICleaner/plugins/
        Windows: %LOCALAPPDATA%\AICleaner\plugins\
        Linux:   ${XDG_DATA_HOME:-~/.local/share}/aicleaner/plugins/
```

### 插件存储目录布局

```text
<userDataDirectory>/plugins/
├── plugins-state.json         # 已安装插件清单、启用状态、trustTier、manifestSha256、安装时间
├── registry-cache.json        # 最近一次成功拉取的官方社区 registry.json（离线降级缓存）
├── .staging/                  # Rust 下载校验暂存区（失败自动清理，校验全部通过后原子 rename）
└── installed/
    └── <plugin-id>/
        ├── manifest.json
        ├── logo.png           # 可选
        ├── logo-light.png     # 可选
        ├── logo-dark.png      # 可选
        └── i18n/
            ├── en.json        # 可选
            └── zh-CN.json     # 可选
```

---

## 3. `ClientPack v1` 格式与 Schema 规范

新增 JSON Schema 文件：`protocol/client-pack-v1.schema.json`。

### 3.1 文件白名单与体积限制
任何插件目录（无论来自官方 Registry 还是本地导入）仅允许包含以下白名单相对路径，**禁止符号链接、禁止重解析点、禁止 `..` 路径穿越、禁止 SVG/HTML/可执行文件**：
- `manifest.json`（必填，UTF-8 JSON，最大 `256 KB`）
- `logo.png`、`logo-light.png`、`logo-dark.png`（可选，必须通过 PNG 文件魔数 `89 50 4E 47 0D 0A 1A 0A` 校验，单文件最大 `128 KB`）
- `i18n/en.json`、`i18n/zh-CN.json`（可选，UTF-8 JSON，单文件最大 `128 KB`）

### 3.2 `manifest.json` 字段定义

```json
{
  "schemaVersion": "1.0",
  "id": "acme-ai",
  "kind": "client",
  "version": "1.0.0",
  "minCoreVersion": "2.2.0",
  "name": "Acme AI",
  "author": "github-handle",
  "homepage": "https://acme.ai",
  "description": "Acme AI 桌面端与 CLI 的会话、缓存与日志",
  "protectedSummary": "已锁定保护登录凭据与主配置",
  "symbolName": "sparkles",
  "accentColor": "#5B6CFF",
  "platforms": {
    "macos": {
      "rules": [
        {
          "id": "acme-sessions",
          "displayName": "聊天会话记录",
          "path": "{home}/.acme/sessions",
          "category": "sessions",
          "mode": "children",
          "explanation": "按单条对话展示本地会话记录。"
        },
        {
          "use": "electronCache",
          "with": { "prefix": "acme-desktop", "root": "{appSupport}/Acme" }
        }
      ],
      "uninstall": {
        "apps": [
          {
            "id": "acme-app",
            "displayName": "Acme AI 应用本体",
            "paths": ["{applications}/Acme.app"],
            "processNames": ["Acme"]
          }
        ],
        "packages": [
          {
            "id": "acme-brew",
            "displayName": "Acme CLI (Homebrew)",
            "manager": "brew",
            "name": "acme-cli",
            "kind": "formula",
            "processNames": ["acme"]
          }
        ],
        "residues": [
          { "id": "acme-support", "displayName": "应用支持目录", "path": "{appSupport}/Acme" }
        ],
        "dataRoots": [
          { "id": "acme-auth", "displayName": "登录凭据", "path": "{home}/.acme/auth.json", "tier": "credentials" }
        ]
      }
    },
    "windows": {
      "rules": [
        {
          "id": "acme-sessions",
          "displayName": "聊天会话记录",
          "path": "{appData}/Acme/sessions",
          "category": "sessions",
          "mode": "children",
          "explanation": "按单条对话展示本地会话记录。"
        }
      ]
    },
    "linux": {
      "rules": [
        {
          "id": "acme-sessions",
          "displayName": "聊天会话记录",
          "path": "{xdgConfig}/acme/sessions",
          "category": "sessions",
          "mode": "children",
          "explanation": "按单条对话展示本地会话记录。"
        }
      ]
    }
  }
}
```

#### 字段约束
- **`id`**：匹配 `^[a-z0-9][a-z0-9-]{1,38}$`，且不可命中 Windows 保留设备名（`con`/`prn`/`aux`/`nul`/`com1-9`/`lpt1-9`）。
- **`kind`**：
  - `"client"`：新增独立 AI 客户端；`name`、`description`、`protectedSummary` 必填。
  - `"extension"`：为已有客户端追加扫描规则；`extendsClientId` 必填（指向目标客户端 ID），`uninstall` 块不允许出现在 `extension` 类型中。
- **`version` / `minCoreVersion`**：严格 SemVer `MAJOR.MINOR.PATCH`。若 `minCoreVersion` 高于当前 Core 版本，加载器将该插件标记为 `error`（`plugin.error.coreVersionTooOld`）。
- **`accentColor`**：可选，严格匹配 `^#[0-9A-Fa-f]{6}$`；缺省或非法时回退到默认语义色。
- **`platforms`**：至少包含 `macos`、`windows`、`linux` 之一。所有路径统一使用 `/` 分隔符及现有 `PathPlaceholder`（`{home}`、`{appSupport}`、`{caches}`、`{logs}`、`{applications}`、`{appData}`、`{localAppData}`、`{xdgConfig}`、`{xdgCache}`、`{xdgData}`）。
- **`rules`**：完全复用 `protocol/rules-v1.schema.json` 的规则结构（含 `electronCache` 模板展开、`taskWorkspaces`、受限单段前缀通配符、`promptExtraction`、`protected: true`）。
- **`uninstall`**：完全复用 `protocol/install-rules-v1.schema.json` 的客户端卸载块结构（`apps`、`packages`、`binaries`、`residues`、`dataRoots`），无需重新发明第二套卸载模型。

### 3.3 插件 i18n 文件格式（`i18n/<locale>.json`）

```json
{
  "name": "Acme AI",
  "description": "Sessions, caches, and logs for Acme AI Desktop & CLI",
  "protectedSummary": "Protects sign-in credentials and core settings",
  "rules": {
    "acme-sessions": {
      "displayName": "Chat Sessions",
      "explanation": "Individual local chat session files."
    }
  },
  "installEntries": {
    "acme-app": "Acme AI Application",
    "acme-brew": "Acme CLI (Homebrew)",
    "acme-support": "Application Support Directory",
    "acme-auth": "Sign-In Credentials"
  }
}
```

---

## 4. 安全边界、分级信任模型与规则合并

### 4.1 底座安全不变量（所有插件强制执行）
1. **Trash-only**：插件规则产出的任何 `CleanableItem` 与文件卸载目标，一律经 `TrashCleaner` / `UninstallExecutor` 移入操作系统废纸篓/回收站，绝不执行永久删除。
2. **`SafetyGuard` + `PlatformSafetyPolicy` 全量校验**：
   - 加载期对插件中每一条目标平台规则执行 `validateBuiltInContainer`（展开式模式：`children` / `projectSessions` / `recursiveFiles` / `taskWorkspaces`）或 `validateTarget`（`directory` 模式）。
   - 任何指向敏感路径（如 `~/`、系统目录、Windows `Documents`/OneDrive、Linux XDG Keyrings、macOS Keychains、`.ssh`/`.aws`、主数据库、凭据文件）或非法通配符的规则，**单条丢弃并记录结构化诊断告警**，不影响同一插件内其他合法规则。
   - 卸载路径同样经过现有 `SafetyGuard.validateUninstallTarget` 及 `PackageManagerRunner` 的固定 `argv` 包名正则校验，且目标客户端运行中一律阻断。

### 4.2 两级信任模型（`PluginTrustTier`）

`plugins-state.json` 记录每个插件的 `trustTier` 与安装时的 `manifestSha256`：

| 能力 | `officialRegistry`（官方社区 Registry + SHA-256 校验通过） | `localUnverified`（本地导入或校验降级） |
|---|---|---|
| 扫描与废纸篓清理（含 `taskWorkspaces` / `ephemeralWorkspace` / `promptExtraction`） | 允许 | 允许（UI 展示「本地未验证」徽章） |
| 新增独立客户端（`kind: "client"`） | 允许（禁止抢占内置客户端 ID） | 允许（禁止抢占内置客户端 ID） |
| 扩展已有客户端（`kind: "extension"`） | **仅追加**新规则，不可覆盖已有 `rule.id` 或削弱 `protected: true` 项 | **仅追加**新规则，不可覆盖已有 `rule.id` 或削弱 `protected: true` 项 |
| 卸载能力（`uninstall`：应用路径 + 包管理器命令） | 允许（受白名单与进程阻断保护） | **默认剥离禁用**，加载器自动忽略其 `uninstall` 块并记录告警 |

**防篡改复核机制**：
- `ClientPackLoader` 每次加载标记为 `officialRegistry` 的插件时，都会用纯 Swift SHA-256 复算本地 `manifest.json` 的哈希并与 `plugins-state.json` 中的 `manifestSha256` 比对。
- 若检测到哈希不一致（本地文件被手动修改），自动将该插件本次加载降级为 `localUnverified`（即时剥离卸载权限）并附带 `tampered: true` 诊断标记提示用户。

### 4.3 合并优先级与冲突策略

`ClientPackLoader.merge(builtInProfiles:builtInInstallSpecs:)` 按确定性顺序产出最终运行时目录：
1. **底层**：42 款内置 `AIClientProfile` 及内置 `ClientInstallSpec`。
2. **独立客户端插件（`kind: "client"`，按 `id` 升序）**：
   - 若 `id` 与任一内置客户端冲突 → 拒绝加载，插件状态置为 `error`（`plugin.error.idConflictsWithBuiltIn`）。
   - 正常通过的插件作为新 `AIClientProfile` 追加到目录；若为 `officialRegistry` 且声明了合法 `uninstall`，同步注册其 `ClientInstallSpec`。
3. **扩展插件（`kind: "extension"`，按 `id` 升序）**：
   - 若 `extendsClientId` 不存在 → 标记 `error`（`plugin.error.targetClientMissing`）。
   - 仅追加 `rule.id` 未被目标客户端占用的新规则；冲突 `rule.id` 单条跳过并记告警；绝不修改或移除原有规则与 `protected: true` 条目。

---

## 5. 社区 Registry 协议与 Rust / Swift 协同接口

### 5.1 社区仓库与 `registry.json`（`protocol/registry-v1.schema.json`）

社区插件目录托管在官方 GitHub 仓库（Phase 1 在本仓库 `community-plugins/` 或独立仓库 `qiyuanjuzheng/ai-cleaner-plugins` 共用同一套结构与 CI 工作流）。

**CI 门禁脚本（`scripts/validate-client-pack.py`）**：
1. 校验每个插件目录仅含白名单文件、无软链、单文件不超限、PNG 魔数合法；
2. 用 `protocol/client-pack-v1.schema.json` 校验 `manifest.json`；
3. 验证 `id`、`rule.id` 全局唯一且不与内置 42 款客户端冲突；
4. 合并到主分支后由 GitHub Actions 自动生成并发布 `registry.json`（包含每个文件的 `sha256` 与 `bytes`）。

### 5.2 Tauri Rust Host 命令（`apps/desktop/src-tauri/src/plugins.rs`）

所有命令失败均返回结构化 `HostError { code, params, message }`：

| Tauri Command | 参数 | 行为与安全校验 |
|---|---|---|
| `plugins_fetch_registry` | `{ forceRefresh?: bool }` | 通过 `reqwest`（15s 超时、强制 HTTPS、固定官方域名白名单）拉取 `registry.json`，成功则原子写入 `registry-cache.json`；离线/失败时若缓存存在则返回 `{ registry, fromCache: true, cachedAt }`，否则返回 `HostError`。 |
| `plugins_install_from_registry` | `{ pluginId: string }` | 从最新/缓存 `registry.json` 查找条目 → 仅下载白名单文件名到 `.staging/<id>-<uuid>/` → 逐文件校验字节上限、PNG 魔数及 SHA-256 → 原子替换 `installed/<id>/` → 原子更新 `plugins-state.json`（`trustTier: "officialRegistry"`, `manifestSha256`）。 |
| `plugins_import_local` | `{ sourcePath: string }` | 验证路径非符号链接（支持目录或单个 `manifest.json`）→ 读取并验证 `manifest.json` 的 `id` 合法性 → 仅复制白名单文件到 `.staging/`（校验大小与 PNG 魔数）→ 原子替换 `installed/<id>/` → 更新 `plugins-state.json`（`trustTier: "localUnverified"`）。 |
| `plugins_remove` | `{ pluginId: string }` | 校验 `pluginId` 正则后安全删除 `installed/<pluginId>/` 并从 `plugins-state.json` 移除条目。 |

### 5.3 Swift Sidecar JSON-RPC 2.0 扩展（同步更新 4 层）

严格遵守 `AGENTS.md` 四层协议同步要求（`protocol/rpc-v1.schema.json`、`Sources/AICleanerSidecar/SidecarServer.swift`、`apps/desktop/src-tauri/src/sidecar.rs` 的 `ALLOWED_METHODS`、`apps/desktop/src/rpc/{types,client}.ts`）：

| RPC Method | Request Params (`additionalProperties: false`) | Response Payload |
|---|---|---|
| `plugins.list` | `{}` | `{ plugins: InstalledPluginDTO[] }`（含 `id`, `kind`, `extendsClientId?`, `version`, `name`, `author?`, `homepage?`, `description`, `enabled`, `status` (`active`/`disabled`/`error`), `trustTier`, `tampered`, `ruleCount`, `droppedRules: DroppedPluginRuleDTO[]`, `hasUninstall`, `uninstallActive`, `accentColor?`, `logoDataUrl?`, `logoLightDataUrl?`, `logoDarkDataUrl?`, `locales: Record<string, PluginLocaleBundleDTO>`, `errorMessage?`） |
| `plugins.setEnabled` | `{ id: string, enabled: boolean }` | `{ plugin: InstalledPluginDTO }`（持久化到 `plugins-state.json` 并刷新内存客户端与卸载目录） |
| `plugins.reload` | `{}` | `{ plugins: InstalledPluginDTO[] }`（重读磁盘插件并刷新 `ScanEngine` / `UninstallPlanner` 使用的活跃规则目录，无需重启 App） |

> `scan.start` 与 `uninstall.status` / `uninstall.preview` / `uninstall.execute` 自动使用 `ClientPackLoader` 合并后的客户端目录，无需变更现有扫描/卸载 RPC 参数，保持 `protocolVersion: "1.0"` 100% 向后兼容。

---

## 6. 桌面端 UI、动态品牌/i18n 与错误处理

### 6.1 「客户端插件」视图（`apps/desktop/src/views/PluginsView.tsx`）
- 位于左侧边栏底部工具区，布局满足最小窗口 `1020×660` 无裁切、无横向溢出；所有样式使用 `tokens.css` 语义变量（通过 `no-raw-colors.test.ts` 与 `layout.test.ts`）。
- **已安装（Installed）页签**：
  - 展示插件图标、名称、版本、作者、信任徽章（官方社区 / 本地未验证 / 本地已修改）、启用开关、状态标签与规则数。
  - 展开可查看声明路径清单与被 `SafetyGuard` 拦截丢弃的规则告警。
  - 提供「导入本地插件」（调用原生文件/文件夹选择框）、「移除」与「更新」操作。
- **社区插件库（Community Registry）页签**：
  - 展示官方 Registry 插件列表、搜索框、当前 OS 适配标记、已安装/可更新状态。
  - 点击「安装」弹出权限审查弹窗，明示该插件声明的扫描路径与（若有）卸载项，确认后依次执行 `plugins_install_from_registry` → `plugins.reload`，完成后提示「已生效，重新扫描即可检测该客户端」。

### 6.2 动态 Logo、主题色与 i18n
- **动态翻译层**：`apps/desktop/src/i18n/dtoLocalizers.ts` 新增运行时 `setPluginLocaleCatalog(plugins)` 注入点；渲染非中文界面时按「内置编译词典 → 外部插件动态 `locales[locale]` → manifest 默认文案」回退，语言实时切换无需重扫。
- **动态图标与色板**：
  - `ClientLogo.tsx` 优先查内置 Logo，未命中时使用插件提供的已校验 `logoLightDataUrl` / `logoDarkDataUrl` / `logoDataUrl`，缺省回退 `symbolName`。
  - 外部插件若提供合法 `accentColor`（`#RRGGBB`），通过内联 CSS 自定义属性 `--plugin-accent` 注入语义样式公式 `color-mix(in srgb, var(--plugin-accent) ...)`，适配亮色/暗色/Kiroween 主题。

### 6.3 容错与边界处理
- 单个损坏/版本不兼容/ID 冲突的插件只影响自身（标记 `status: "error"`），绝不阻塞 App 启动或扫描。
- 禁用或移除当前正在查看的外部插件客户端时，前端自动将选中视图切回总览页，避免空状态报错。
- 离线访问社区插件库时平滑降级展示本地 `registry-cache.json` 并标明缓存时间，同时保留本地导入可用。

---

## 7. 测试与验证策略

1. **Swift Core & Sidecar 测试（macOS / Linux / Windows 三端 CI）**：
   - `ClientPackLoaderTests`：合法 `client` 与 `extension` 加载、多平台占位符展开、`electronCache` 模板、ID 冲突拒绝、`minCoreVersion` 拦截、非法路径单条丢弃、SHA-256 篡改自动降级为 `localUnverified` 并剥离 `uninstall`、`extension` 无法覆盖既有规则或削弱 `protected` 项。
   - `SidecarFlowTests`：`plugins.list` / `plugins.setEnabled` / `plugins.reload` 端到端与 `scan.start` 联动扫描验证。
2. **Tauri Rust Host 测试（`cargo test`）**：
   - 本地 mock HTTP 服务测试 `plugins_fetch_registry`（正常 + 离线缓存回退）、`plugins_install_from_registry`（SHA-256 校验通过与篡改拦截、白名单外文件名拒绝、路径穿越拒绝、原子替换）。
   - `plugins_import_local`（目录导入、单 `manifest.json` 导入、非法 PNG 魔数拒绝、符号链接拒绝）。
3. **前端与 E2E 测试（Vitest + Playwright）**：
   - `protocol.test.ts` 校验新增 3 个 `plugins.*` RPC 契约；
   - `bilingualViews.test.tsx` 覆盖 `PluginsView` 英文模式零 CJK 残留；
   - `no-raw-colors.test.ts` 与 `layout.test.ts` 校验样式合规与 `1020×660` 布局；
   - Playwright E2E 验证导入本地插件 → `plugins.reload` → 侧边栏出现新客户端 → 扫描并安全移入废纸篓完整链路。
4. **规则校验脚本测试**：
   - `python3 scripts/validate-client-pack.py` 验证示例社区插件包，确保 Phase 1 与未来 Phase 2（42 款内置客户端迁移）完全同构。
