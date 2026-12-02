# AI Cleaner 社区客户端插件贡献指南 / Community Client Pack Contributor Guide

AI Cleaner 支持通过声明式 **Client Pack v1** 插件扩展新的 AI 客户端，或为现有客户端补充扫描规则。插件**不包含任何可执行脚本**，所有路径与清理规则都会在运行时受 `SafetyGuard` 与「仅移入废纸篓 / 回收站」安全不变量约束。

AI Cleaner supports declarative **Client Pack v1** plugins to add new AI clients or extend scan rules for existing clients. Packs contain **no executable code**, and every rule is filtered through `SafetyGuard` and AI Cleaner's Trash-only safety invariants.

- 示例插件 / Example pack: [`examples/sample-ai-client/`](examples/sample-ai-client/)
- 社区市场 CI 模板 / Registry CI template: [`workflows/validate-and-publish.yml`](workflows/validate-and-publish.yml)
- 协议规范 / Schemas: [`../protocol/client-pack-v1.schema.json`](../protocol/client-pack-v1.schema.json), [`../protocol/registry-v1.schema.json`](../protocol/registry-v1.schema.json)

---

## 1. 目录结构与文件白名单 / Directory Layout & File Whitelist

每个插件是一个以插件 `id` 命名的独立目录（目录名必须与 `manifest.json` 中的 `id` 完全一致）：

```text
<plugin-id>/
├── manifest.json          # 必填 / Required (<= 256 KB)
├── logo.png               # 可选 / Optional PNG icon (<= 128 KB)
├── logo-light.png         # 可选 / Optional light-theme PNG icon (<= 128 KB)
├── logo-dark.png          # 可选 / Optional dark-theme PNG icon (<= 128 KB)
└── i18n/                  # 可选 / Optional localized labels
    ├── en.json            # 可选 / Optional English bundle (<= 128 KB)
    └── zh-CN.json         # 可选 / Optional Simplified Chinese bundle (<= 128 KB)
```

约束要求 / Strict constraints:
- **仅允许白名单文件 / Whitelist-only**: 除上表列出的文件外，禁止任何额外文件、子目录或符号链接（symlink / reparse point）。
- **ID 规范 / ID format**: 匹配 `^[a-z0-9][a-z0-9-]{1,38}$`，且不能使用 Windows 保留设备名（`con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`）。
- **图标校验 / Icon checks**: 所有 `.png` 文件必须具备合法 PNG 魔数头（`\x89PNG\r\n\x1a\n`），体积不超过 `128 KB`，并请确保具备可再分发授权。
- **翻译文件 / i18n bundles**: `i18n/en.json` 和 `i18n/zh-CN.json` 仅允许 `name`、`description`、`protectedSummary`、`rules`（`{ "<rule-id>": { "displayName", "explanation" } }`）和 `installEntries`（`{ "<entry-id>": "<label>" }`）字段。

---

## 2. `kind: "client"` 与 `kind: "extension"` 的区别

| 字段 / 行为 | `kind: "client"`（独立客户端） | `kind: "extension"`（规则扩展） |
| --- | --- | --- |
| 适用场景 / Use case | 为内置列表尚未收录的 AI 客户端新增完整扫描条目 | 为内置或已有插件客户端补充额外缓存/日志/会话路径 |
| `id` 限制 | 禁止与内置客户端 ID 冲突 | 不得与其他插件 ID 冲突 |
| `protectedSummary` | **必填**（说明受保护的凭据/配置） | 可选 |
| `extendsClientId` | **禁止声明** | **必填**（指向目标客户端 ID） |
| `platforms.<os>.uninstall` | 可选（需遵守白名单卸载规范） | **禁止声明**（仅允许扩展扫描规则） |
| 规则 ID 冲突 | 插件内部不可重复 | 与目标客户端已有规则 ID 冲突时会被安全丢弃并记录诊断 |

---

## 3. 跨平台路径占位符 / Cross-Platform Path Placeholders

所有路径必须采用 `{placeholder}/relative/path` 形式（统一使用正斜杠 `/`）：

| 平台 / Platform | 可用扫描占位符 / Scan Placeholders | 仅卸载额外占位符 / Uninstall-only | 典型解析位置 / Typical Resolution |
| --- | --- | --- | --- |
| **macOS** | `{home}` | — | `~/` |
| | `{appSupport}` | — | `~/Library/Application Support` |
| | `{caches}` | — | `~/Library/Caches` |
| | `{logs}` | — | `~/Library/Logs` |
| | `{tmp}` | — | 用户临时目录 / User temp root |
| | — | `{applications}` | `/Applications`（仅 `uninstall` 可用） |
| **Windows** | `{home}` | — | `%USERPROFILE%` |
| | `{appData}` | — | `%APPDATA%` (`AppData/Roaming`) |
| | `{localAppData}` | — | `%LOCALAPPDATA%` (`AppData/Local`) |
| | `{tmp}` | — | `%TEMP%` |
| **Linux** | `{home}` | — | `$HOME` |
| | `{xdgConfig}` | — | `$XDG_CONFIG_HOME` 或 `~/.config` |
| | `{xdgCache}` | — | `$XDG_CACHE_HOME` 或 `~/.cache` |
| | `{xdgData}` | — | `$XDG_DATA_HOME` 或 `~/.local/share` |
| | `{tmp}` | — | 临时目录 / Temp root |

路径安全规则 / Path validation rules:
- 禁止使用 `..`、`.`、`~`、`\`、控制字符或额外 `{...}`。
- 最多允许一个末尾通配符段（如 `sample-*`），前缀至少 3 个非隐藏字符（不能以 `.` 开头）。
- Windows 路径段禁止包含 `*?<>|"` 或末尾空格/点号。
- 规则 `recommendation` 应准确反映风险级别：`recommended`（可自动重建缓存/日志）、`reviewSuggested`（会话/历史记录）或 `notRecommended`（谨慎项）。

---

## 4. 两级信任模型与安全不变量 / Two-Tier Trust Model & Safety Invariants

AI Cleaner 对所有插件实施两级信任模型与纵深防御：

1. **官方社区市场 (`officialRegistry`)**
   - 从官方仓库 `qiyuanjuzheng/ai-cleaner-plugins` 的 `registry.json` 安装。
   - 安装时，桌面端会逐文件校验 **SHA-256 摘要**与字节长度，并记录已安装的 `manifest.json` 摘要到 `plugins-state.json`。
   - **防篡改降级 / SHA-256 Tamper Protection**: 每次加载插件时，`aicleaner-core` 都会重新计算磁盘上 `manifest.json` 的 SHA-256；若与安装记录不符，该插件会自动降级为 `localUnverified`、在界面显示校验异常警告，并立即停用其卸载规则。
   - 仅当插件属于 `officialRegistry` **且**通过完整性校验时，声明的 `uninstall` 规则才会生效。

2. **本地未验证 (`localUnverified`)**
   - 通过「导入插件目录…」或「导入 manifest.json…」从本地导入的插件默认处于 `localUnverified` 级别。
   - 所有扫描规则正常生效（仍受 `SafetyGuard` 过滤），但 **`uninstall` 规则会被自动剥离禁用**，防止未经审核的本地包执行卸载动作。

3. **不可逾越的 `SafetyGuard` 与废纸篓不变量 / Non-Negotiable Invariants**
   - **仅移入废纸篓 / 回收站（Trash-only）**: 任何插件规则触发的清理和文件级卸载均只能调用系统 Trash / Recycle Bin，绝不永久删除用户文件。
   - **纵深防御 (`SafetyGuard`)**: 无论插件规则如何声明，核心引擎都会强制保护凭据/Token/钥匙串/登录态（如 `auth.json`、`Cookies`）、客户端主 SQLite 数据库及 `-wal`/`-shm`/`-journal` 附属文件、系统/隐私/云同步目录、用户主目录、符号链接与 Windows 重解析点、以及含活跃锁文件的目录。
   - **不安全规则自动过滤**: 违反路径约束或安全策略的规则会在加载期被丢弃，并在插件卡片的「查看详情」诊断面板中展示原因。

---

## 5. 本地校验与测试流程 / Local Validation & Testing Workflow

### 第 1 步：运行静态校验脚本 / Run Schema & Safety Validator

在 `ai-cleaner` 仓库根目录（需安装 `jsonschema==4.23.0`）执行：

```bash
python3 scripts/validate-client-pack.py community-plugins/examples/sample-ai-client
```

校验你自己的插件目录时替换为你的目录路径：

```bash
python3 scripts/validate-client-pack.py /path/to/my-ai-client
```

若要模拟社区仓库构建 `registry.json`，可将多个插件放入同一根目录 `plugins/` 下执行：

```bash
python3 scripts/validate-client-pack.py plugins/ \
  --build-registry /tmp/registry.json \
  --base-url https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/plugins/
```

### 第 2 步：在 AI Cleaner 中本地导入测试 / Import & Test Locally

1. 打开 AI Cleaner（如需隔离测试、避免触碰真实环境数据，可设置环境变量 `AI_CLEANER_HOME=/tmp/aicleaner-sandbox` 启动）。
2. 在左侧栏进入 **客户端插件 / Client Plugins** → **已安装 / Installed**。
3. 点击 **导入插件目录… / Import Plugin Directory…**（选择包含 `manifest.json`、可选图标与 `i18n/` 的整个目录）或 **导入 manifest.json… / Import manifest.json…**。
4. 确认插件卡片显示 **已启用 / Active** 且无加载错误或被过滤规则。
5. 点击 **重新扫描 / Rescan**，在侧栏与列表中验证扫描结果、分类、英文/中文切换以及移入废纸篓预览均符合预期。

---

## 6. 提交 PR 检查清单 / PR Submission Checklist

向 `qiyuanjuzheng/ai-cleaner-plugins` 提交新插件或更新 PR 前，请逐项确认：

- [ ] 目录名与 `manifest.json` 中的 `id` 完全一致，符合 `^[a-z0-9][a-z0-9-]{1,38}$` 且非 Windows 保留名。
- [ ] 已运行 `python3 scripts/validate-client-pack.py plugins/<your-plugin-id>` 并 0 报错通过。
- [ ] 目录内仅包含白名单文件，无符号链接、隐藏文件（如 `.DS_Store`）或超限文件。
- [ ] `manifest.json` 中每条规则都在目标操作系统实测验证，未误伤登录凭据、账号状态、核心配置或主数据库。
- [ ] 已补充 `i18n/en.json`（及按需 `i18n/zh-CN.json`），确保中英文界面文案清晰准确。
- [ ] 若提供 `logo*.png`，已确认为合法 PNG、尺寸 ≤ 128 KB 且附带图标来源/授权说明。
- [ ] 若包含 `uninstall` 配置，已核实所有路径与包管理器名称均为精确白名单条目，并在 PR 描述中说明验证环境与版本。
