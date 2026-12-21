# AI Cleaner 客户端插件编写与贡献指南 / Client Pack Authoring & Contributor Guide

AI Cleaner 采用**纯声明式 JSON（Client Pack v1）**扩展体系，用于新增 AI 客户端支持，或为内置/已有客户端补充扫描规则与 `/tmp` 归属特征。插件**不包含任何可执行代码或脚本**，所有规则均在运行时接受 `SafetyGuard` 纵深防护与「仅移入废纸篓 / 回收站（Trash-only）」安全不变量约束。

AI Cleaner uses declarative JSON **Client Pack v1** bundles to add new AI clients or extend existing ones with additional scan rules and `/tmp` attribution signatures. Packs contain **no executable code**, and every rule is enforced by `SafetyGuard` and Trash-only safety invariants at runtime.

- 独立客户端示例 / Standalone client example: [`examples/sample-ai-client/`](examples/sample-ai-client/)
- 规则扩展示例 / Extension pack example: [`examples/sample-codex-extension/`](examples/sample-codex-extension/)
- 内置客户端真实范例 / Real built-in packs: [`../clients/`](../clients/)
- 协议 Schema / JSON Schemas: [`../protocol/client-pack-v1.schema.json`](../protocol/client-pack-v1.schema.json), [`../protocol/rules-v1.schema.json`](../protocol/rules-v1.schema.json), [`../protocol/install-rules-v1.schema.json`](../protocol/install-rules-v1.schema.json), [`../protocol/registry-v1.schema.json`](../protocol/registry-v1.schema.json)
- 社区市场 CI 模板 / Registry CI template: [`workflows/validate-and-publish.yml`](workflows/validate-and-publish.yml)

---

## 目录 / Table of Contents

1. [5 分钟快速上手 / Quick Start](#1-5-分钟快速上手--quick-start)
2. [目录结构与文件白名单 / Directory Layout & File Whitelist](#2-目录结构与文件白名单--directory-layout--file-whitelist)
3. [选择插件形态：`client`、`extension` 还是内置客户端？](#3-选择插件形态clientextension-还是内置客户端)
4. [`manifest.json` 顶层字段完整说明 / Manifest Reference](#4-manifestjson-顶层字段完整说明--manifest-reference)
5. [编写扫描规则 `rules` / Authoring Scan Rules](#5-编写扫描规则-rules--authoring-scan-rules)
6. [编写 `/tmp` 归属特征 `tempSignatures` / Authoring `/tmp` Signatures](#6-编写-tmp-归属特征-tempsignatures--authoring-tmp-signatures)
7. [编写卸载规则 `uninstall` / Authoring Whitelist Uninstall Rules](#7-编写卸载规则-uninstall--authoring-whitelist-uninstall-rules)
8. [多语言翻译与自定义图标 / Localization & Icons](#8-多语言翻译与自定义图标--localization--icons)
9. [两级信任模型与安全不变量 / Two-Tier Trust Model & Safety Invariants](#9-两级信任模型与安全不变量--two-tier-trust-model--safety-invariants)
10. [本地校验、隔离测试与常见报错排查 / Validation, Testing & Troubleshooting](#10-本地校验隔离测试与常见报错排查--validation-testing--troubleshooting)
11. [提交 PR 检查清单 / PR Submission Checklist](#11-提交-pr-检查清单--pr-submission-checklist)
12. [规则巡检机器人 / Rules Bot](#12-规则巡检机器人--rules-bot)

---

## 1. 5 分钟快速上手 / Quick Start

1. **复制模板目录**：
   - 新增一款独立 AI 客户端：复制 [`examples/sample-ai-client/`](examples/sample-ai-client/) 并改名为你的插件 ID（例如 `my-ai-tool/`）。
   - 给已有客户端（如 `codex`、`cursor`）补充额外规则：复制 [`examples/sample-codex-extension/`](examples/sample-codex-extension/)。
2. **编辑 `manifest.json` 与 `i18n/en.json`**：把 `id`、`name`、`description`、各平台路径和英文翻译替换为真实路径（路径占位符见第 5 节）。
3. **运行静态校验**：
   ```bash
   python3 scripts/validate-client-pack.py /path/to/my-ai-tool
   ```
4. **导入 AI Cleaner 实测**：打开应用 → 左侧栏 **客户端插件** → **已安装** → 点击 **导入插件目录…**（或 **导入 manifest.json…**）→ 回到主视图点击 **重新扫描** 验证扫描与预览效果。

---

## 2. 目录结构与文件白名单 / Directory Layout & File Whitelist

每个插件是一个以插件 `id` 命名的独立目录（**目录名必须与 `manifest.json` 中的 `id` 完全一致**）：

```text
<plugin-id>/
├── manifest.json          # 必填 / Required (<= 256 KB)
├── logo.png               # 可选 / Optional single-theme PNG icon (<= 128 KB)
├── logo-light.png         # 可选 / Optional light-theme PNG icon (<= 128 KB)
├── logo-dark.png          # 可选 / Optional dark-theme PNG icon (<= 128 KB)
└── i18n/                  # 可选 / Optional localized copy
    ├── en.json            # 可选 / Optional English bundle (<= 128 KB)
    └── zh-CN.json         # 可选 / Optional Simplified Chinese bundle (<= 128 KB)
```

严格约束 / Strict constraints:
- **仅允许白名单文件**：除上表列出的文件外，禁止任何额外文件（含 `.DS_Store`、`README.md`、脚本等）、额外子目录或符号链接（symlink / reparse point）。
- **ID 规范**：匹配 `^[a-z0-9][a-z0-9-]{1,38}$`（2–39 位小写字母/数字/连字符），且不得使用 Windows 保留设备名（`con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`）。
- **图标规范**：所有 `.png` 必须具备合法 PNG 魔数头（`\x89PNG\r\n\x1a\n`），不支持 SVG，单文件不超过 `128 KB`，且需具备可再分发授权。

---

## 3. 选择插件形态：`client`、`extension` 还是内置客户端？

| 维度 | `kind: "client"`（独立客户端插件） | `kind: "extension"`（规则扩展插件） | 内置客户端（`clients/<id>/`） |
| --- | --- | --- | --- |
| 适用场景 | 为尚未内置的 AI 客户端新增完整扫描（及可选卸载）支持 | 为内置或已有插件客户端补充额外缓存、工作区或 `/tmp` 特征 | 随主应用版本编译内置的通用主流客户端 |
| 安装方式 | 本地导入或社区市场一键安装（无需等主应用发版） | 本地导入或社区市场一键安装 | 随 AI Cleaner 发版内置 |
| `id` 限制 | 禁止与内置客户端 ID 冲突 | 不得与其他插件 ID 冲突 | 需登记到 `clients/_order.json` |
| `protectedSummary` | **必填** | 可选 | **必填** |
| `extendsClientId` | **禁止声明** | **必填**（指向目标客户端 ID） | **禁止声明** |
| `platforms.<os>.uninstall` | 可选（仅官方社区市场验签包生效） | **禁止声明** | 可选（编译期内嵌生效） |
| 主题色字段 | `accentColor`（`#RRGGBB`） | 可选 `accentColor` | `accentToken` + `tokens.css` 变量 |
| 规则 ID 冲突行为 | 插件内部不可重复 | 与目标客户端已有规则 ID 冲突时安全丢弃（仅追加不覆盖） | 全库唯一 |

> 提示：如果你想直接为主仓库贡献内置客户端，请遵循仓库根目录 [`AGENTS.md`](../AGENTS.md) 第 4 节（在 `clients/<id>/` 创建包并在 `clients/_order.json`、`apps/desktop/src/styles/tokens.css` 登记后运行 `python3 scripts/generate-built-in-rules.py`）。绝大多数新工具或个人工作流规则，推荐直接写成社区插件。

---

## 4. `manifest.json` 顶层字段完整说明 / Manifest Reference

完整定义见 [`protocol/client-pack-v1.schema.json`](../protocol/client-pack-v1.schema.json)（`additionalProperties: false`，不可出现未定义字段）：

| 字段 | 类型 | 必填 | 约束与说明 |
| --- | --- | :---: | --- |
| `$schema` | `string` | 否 | 建议填写 Schema 路径或 URL，获得编辑器自动补全与校验 |
| `schemaVersion` | `"1.0"` | **是** | 固定为 `"1.0"` |
| `id` | `string` | **是** | 匹配 `^[a-z0-9][a-z0-9-]{1,38}$`，必须与插件目录名一致 |
| `kind` | `"client"` \| `"extension"` | **是** | 独立客户端或规则扩展 |
| `extendsClientId` | `string` | 扩展必填 | 仅 `kind: "extension"` 时必填，指向目标客户端 `id` |
| `version` | `string` | **是** | 严格 SemVer `MAJOR.MINOR.PATCH`（如 `"1.0.0"`） |
| `minCoreVersion` | `string` | **是** | 所需最低 `aicleaner-core` 版本，当前填 `"2.0.0"` |
| `name` | `string` | **是** | 展示名称（1–64 字符） |
| `author` | `string` | 否 | 作者名或 GitHub 账号（1–64 字符） |
| `homepage` | `string` | 否 | 项目或客户端主页，必须以 `https://` 开头 |
| `description` | `string` | **是** | 一句话中文说明（1–300 字符；英文放 `i18n/en.json`） |
| `protectedSummary` | `string` | `client` 必填 | 说明受保护的凭据、配置或主数据库（1–300 字符） |
| `symbolName` | `string` | 否 | SF Symbol 兜底图标名（1–64 字符，默认 `"puzzlepiece.extension"`） |
| `accentColor` | `string` | 否 | 社区插件主题色，6 位十六进制 `#RRGGBB`（如 `"#5B6CFF"`） |
| `accentToken` | `string` | 否 | 仅内置客户端使用的语义 CSS Token（社区插件请使用 `accentColor`） |
| `tempSignatures` | `array` | 否 | `/tmp` 与系统用户临时目录的归属匹配规则，最多 32 条（见第 6 节） |
| `platforms` | `object` | **是** | 至少包含 `macos`、`windows`、`linux` 之一；每个平台含 `rules`（必填，至少 1 条）及可选 `uninstall` |

---

## 5. 编写扫描规则 `rules` / Authoring Scan Rules

每个 `platforms.<os>.rules` 数组的元素可以是**直接规则对象**或**内置模板调用（`electronCache`）**。

### 5.1 跨平台路径占位符 / Path Placeholders

所有路径必须采用 `{placeholder}/relative/path` 格式（跨平台统一使用正斜杠 `/`）：

| 平台 | 可用扫描占位符 | 仅卸载额外占位符 | 典型解析位置 |
| --- | --- | --- | --- |
| **macOS** | `{home}` / `{appSupport}` / `{caches}` / `{logs}` / `{tmp}` | `{applications}` | `~/` · `~/Library/Application Support` · `~/Library/Caches` · `~/Library/Logs` · 用户临时目录 · `/Applications` |
| **Windows** | `{home}` / `{appData}` / `{localAppData}` / `{tmp}` | — | `%USERPROFILE%` · `%APPDATA%` · `%LOCALAPPDATA%` · `%TEMP%` |
| **Linux** | `{home}` / `{xdgConfig}` / `{xdgCache}` / `{xdgData}` / `{tmp}` | — | `$HOME` · `~/.config` · `~/.cache` · `~/.local/share` · 临时目录 |

路径安全约束：
- 禁止 `..`、`.`、`~`、`\`、控制字符或额外 `{...}`。
- 最多允许**一个末尾通配符段**（如 `{home}/my-tool-workspaces*`），且通配符前缀至少 3 个非隐藏字符（不能以 `.` 开头）。
- Windows 路径段禁止 `*?<>|"` 及末尾空格或点号。

### 5.2 扫描规则字段详解

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | :---: | --- |
| `id` | `string` | **是** | 规则唯一 ID（建议以 `<plugin-id>-` 开头，如 `my-ai-cache`） |
| `displayName` | `string` | **是** | 界面显示的中文名称（英文放 `i18n/en.json`） |
| `explanation` | `string` | **是** | 告诉用户这是什么文件、清理后是否可重建、有无风险 |
| `path` | `string` | 二选一 | 单路径，如 `"{caches}/MyAI"` |
| `paths` | `object` | 二选一 | 按平台映射（Linux 支持字符串数组，便于同时覆盖原生 XDG / Flatpak / Snap） |
| `category` | enum | 非受保护必填 | `sessions` \| `cache` \| `temporary` \| `logs` \| `custom` \| `protectedData` |
| `mode` | enum | 非受保护必填 | 扫描展开方式（见下方 5.3 表） |
| `recommendation` | enum | 否 | `recommended`（建议清理）\| `reviewSuggested`（按需清理）\| `notRecommended`（不建议清理） |
| `protected` | `boolean` | 否 | 设为 `true` 时自动展开为 `category: "protectedData"`, `mode: "directory"`, `recommendation: "notRecommended"`，用于明确标注不可清理的高风险数据 |
| `allowedFileSuffixes` | `string[]` | 否 | 仅对 `recursiveFiles` / `children` 过滤文件后缀（如 `[".jsonl", ".jsonl.zst", ".log"]`） |
| `isSessionArchive` | `boolean` | 否 | 标记历史归档会话（超过 14 天将提示按需清理） |
| `safetyProfile` | enum | 否 | `"standard"`（默认）或 `"ephemeralWorkspace"`（仅允许用于带 `anyMarkers` 的 `taskWorkspaces` 规则，允许安全识别包含 Git worktree 指针 `.git` 的临时任务工作区） |
| `anyMarkers` | `string[]` | `taskWorkspaces` 必填 | 任务工作区目录内必须存在的特征文件名（单文件名，不含路径分隔符） |
| `lockFiles` | `string[]` | 否 | 检测到这些锁文件时视为活跃工作区并自动跳过 |
| `workspaceMaxDepth` | `1` \| `2` | 否 | `taskWorkspaces` 扫描深度（默认 `2`） |
| `excludeDirNames` | `string[]` | 否 | 扫描时跳过的子目录名（如 `["node_modules", ".git"]`） |
| `skipHiddenDirs` | `boolean` | 否 | 是否跳过 `.` 开头的隐藏子目录（默认 `true`） |
| `worktreeSubpath` | `string` | 否 | 任务工作区中 Git worktree 所在子路径（如 `"."` 或 `"repo"`），用于安全执行 `git worktree prune` |
| `promptExtraction` | `object` | 否 | 会话首条提问摘要清洗配置（`boilerplatePrefixes`、`inlineMarkers`、`blockMarkers`、`toolResultTitleFields`、`toolResultContextKeys`） |

### 5.3 五种扫描模式 `mode` 选型指南

| `mode` | 扫描行为 | 典型适用场景 |
| --- | --- | --- |
| `directory` | 将 `path` 本身作为**单个整体条目**展示 | 整个可重建缓存目录（如 `Cache`、`GPUCache`、`logs`）或受保护目录 |
| `children` | 枚举 `path` 下的**一级子文件/子目录**分别展示 | 按日期/任务分目录存放的临时输出、归档会话、导出文件 |
| `recursiveFiles` | 递归枚举 `path` 下的普通文件（常配合 `allowedFileSuffixes`） | 按年/月分目录存放的 `.jsonl` 会话文件（如 Codex `sessions/`） |
| `projectSessions` | 按 `<project>/<session>` 两级结构解析并关联本地项目名与会话标题 | 按项目分组存放 JSONL 会话的 CLI Agent（如 Claude Code `projects/`） |
| `taskWorkspaces` | 扫描具备 `anyMarkers` 标记的独立任务工作区（强制 `reviewSuggested`，支持活跃锁与 Git worktree 检测） | 自动化 Agent 为每次任务创建的临时代码工作区（如 Multica / Codex worktrees） |

### 5.4 使用内置 `electronCache` 模板（推荐 Electron 客户端）

绝大多数基于 Electron / Chromium 的桌面客户端共享同一套缓存与崩溃日志目录（`Cache`、`Code Cache`、`GPUCache`、`GPUPersistentCache`、`GrShaderCache`、`GraphiteDawnCache`、`DawnGraphiteCache`、`DawnWebGPUCache`、`Crashpad`、`logs`，可选 `CachedData` 和 `CachedExtensionVSIXs`）。

无需手写 10–12 条重复规则，直接调用 `electronCache` 模板即可：

```json
{
  "use": "electronCache",
  "with": {
    "prefix": "my-ai-desktop",
    "root": "{appSupport}/MyAIDesktop",
    "includeCachedData": true
  }
}
```

- `prefix`：展开后每条规则 ID 的前缀（如 `my-ai-desktop-cache`、`my-ai-desktop-gpu-cache`）。
- `root`：Electron 用户数据根目录（macOS 通常为 `{appSupport}/AppName`，Windows 为 `{appData}/AppName`，Linux 为 `{xdgConfig}/app-name`）。
- `includeCachedData`：可选布尔值（默认 `false`）；设为 `true` 时额外展开 `CachedData` 和 `CachedExtensionVSIXs`（适合 VS Code / Fork IDE 类客户端）。

---

## 6. 编写 `/tmp` 归属特征 `tempSignatures` / Authoring `/tmp` Signatures

AI Cleaner 扫描系统临时目录（`/private/tmp` 与系统用户临时目录）时，会根据客户端声明的 `tempSignatures` 将高置信度临时文件/目录自动归属到对应客户端，而非落入「未归属临时项」。**内置客户端与社区插件（含 `client` 和 `extension`）共用同一套匹配引擎。**

支持三种大小写不敏感的匹配形式：

```json
"tempSignatures": [
  { "exact": "my-ai-tool" },
  { "prefix": "my-ai-tool-" },
  { "prefix": "my-ai-job-", "suffix": ".log" }
]
```

匹配优先级与安全规则：
1. **特异性自动排序（与插件顺序无关）**：显式客户端（含社区插件）优先于兜底组 `other-ai-temp`；同类内按 `.exact` > `.prefix + .suffix` > 更长 `.prefix` > 更短 `.prefix` 排序。例如 `claude-desktop`（14 字符）永远优先于 `claude-`（7 字符）。
2. **最小长度与路径安全约束**：
   - 最多声明 **32** 条；
   - `exact` 长度 `2–80`，`prefix` 长度 `3–80`，`suffix` 长度 `2–40`（禁止过短前缀劫持无关临时文件）；
   - 禁止包含 `/`、`\`、控制字符，且不可为 `.` 或 `..`。
3. **冷却期与活跃锁保护由引擎自动接管**：超过 24 小时未修改且无活跃锁的条目自动标记「建议清理」，24 小时内修改的条目自动降级为「按需清理（仅手选）」，含 Socket/FIFO/锁文件/其他用户属主的条目自动跳过。

---

## 7. 编写卸载规则 `uninstall` / Authoring Whitelist Uninstall Rules

仅 `kind: "client"` 允许在 `platforms.<os>.uninstall` 中声明白名单卸载条目（`kind: "extension"` **禁止**声明 `uninstall`）。

> **重要**：出于安全考虑，通过本地导入（`localUnverified`）安装的插件会自动禁用 `uninstall`；仅通过官方社区市场（`officialRegistry`）安装且通过 SHA-256 完整性校验的插件才会激活卸载向导。

`uninstall` 支持五个可选分段（完整定义见 [`protocol/install-rules-v1.schema.json`](../protocol/install-rules-v1.schema.json)）：

```json
"uninstall": {
  "apps": [
    {
      "id": "my-ai-app",
      "displayName": "My AI 应用本体",
      "paths": ["{applications}/My AI.app"],
      "bundleId": "com.example.myai",
      "processNames": ["My AI"]
    }
  ],
  "packages": [
    {
      "id": "my-ai-npm",
      "displayName": "My AI CLI (npm)",
      "manager": "npm",
      "name": "@example/my-ai-cli",
      "processNames": ["my-ai"]
    }
  ],
  "binaries": [
    {
      "id": "my-ai-bin",
      "displayName": "My AI 命令行可执行文件",
      "paths": ["{home}/.local/bin/my-ai"],
      "processNames": ["my-ai"]
    }
  ],
  "residues": [
    {
      "id": "my-ai-plist",
      "displayName": "偏好设置残留",
      "path": "{home}/Library/Preferences/com.example.myai.plist"
    }
  ],
  "dataRoots": [
    {
      "id": "my-ai-user-data",
      "displayName": "历史会话与工作区数据",
      "path": "{appSupport}/MyAI/sessions",
      "tier": "userData"
    },
    {
      "id": "my-ai-credentials",
      "displayName": "配置、登录态与主数据库",
      "path": "{home}/.myai",
      "tier": "credentials"
    }
  ]
}
```

关键规范：
- **macOS `apps.paths`**：必须以 `.app` 结尾；支持 `{applications}` 占位符。
- **`packages.manager`**：仅允许 `npm`、`pnpm`、`yarn`、`bun`、`brew`（须同时声明 `"kind": "formula"` 或 `"cask"`）、`pipx`、`uv`。执行器先检测真实已安装，再以固定参数数组无 shell / 无 sudo 执行。
- **`dataRoots.tier`**：严格区分 `"userData"`（会话与用户数据，默认不勾选）与 `"credentials"`（登录态/配置/主库，默认不勾选且须勾选确认 + 输入客户端名）。
- **`processNames`**：客户端运行中时自动阻断卸载，绝不强杀用户进程。

---

## 8. 多语言翻译与自定义图标 / Localization & Icons

### 8.1 翻译文件（`i18n/en.json`、`i18n/zh-CN.json`）

`manifest.json` 内的文案默认作为中文回退；建议为每个插件提供 `i18n/en.json`（英文界面自动切换，无需重启）：

```json
{
  "name": "My AI",
  "description": "Local caches, logs, and temporary artifacts for My AI",
  "protectedSummary": "Protects sign-in tokens, settings, and primary databases",
  "rules": {
    "my-ai-cache": {
      "displayName": "Application Cache",
      "explanation": "Rebuildable static and network cache. Does not affect sign-in."
    }
  },
  "installEntries": {
    "my-ai-app": "My AI App Bundle",
    "my-ai-npm": "My AI CLI (npm)"
  }
}
```

- 仅允许顶层字段：`name`、`description`、`protectedSummary`、`rules`、`installEntries`。
- 使用 `electronCache` 模板展开的规则若未在 `i18n/en.json` 中单独覆盖，会自动回退到内置 Electron 缓存英文译文或 `manifest` 默认文案。

### 8.2 自定义图标（PNG）

- 单图标：放置 `logo.png`（推荐 128×128 或 256×256 透明底 PNG，≤ 128 KB）。
- 明暗双主题图标：同时放置 `logo-light.png` 与 `logo-dark.png`（不要与 `logo.png` 混用）。
- 未提供 PNG 时，桌面端会自动回退到 `symbolName` + `accentColor` 渲染徽章图标。

---

## 9. 两级信任模型与安全不变量 / Two-Tier Trust Model & Safety Invariants

1. **官方社区市场 (`officialRegistry`)**
   - 从官方仓库 `qiyuanjuzheng/ai-cleaner-plugins` 的 `registry.json` 安装，逐文件校验 **SHA-256 摘要**与字节长度。
   - **防篡改降级**：每次启动加载插件时，`aicleaner-core` 会重算磁盘 `manifest.json` 的 SHA-256；若被外部篡改，自动降级为 `localUnverified`、展示校验异常警告并立即停用 `uninstall`。
2. **本地未验证 (`localUnverified`)**
   - 通过「导入插件目录…」或「导入 manifest.json…」导入的本地包处于 `localUnverified`：扫描规则与 `/tmp` 归属正常生效（仍受 `SafetyGuard` 过滤），但 **`uninstall` 自动禁用**。
3. **不可逾越的安全红线**
   - **Trash-only**：任何清理和文件级卸载均仅移入 OS 废纸篓 / 回收站，绝不永久删除。
   - **纵深防御 (`SafetyGuard`)**：无论规则如何声明，核心引擎强制拦截凭据/Token/钥匙串/登录态（`auth.json`、`Cookies` 等）、客户端主 SQLite 数据库及其 `-wal`/`-shm`/`-journal` 附属文件、系统/隐私/OneDrive 等云同步目录、用户主目录、客户端根目录、符号链接与 Windows 重解析点、以及含活跃锁的目录。
   - **违规规则自动丢弃并可诊断**：单条不合法或不安全的规则会被丢弃而不影响其他规则加载，原因可在「客户端插件 → 查看详情」中直接排查。

---

## 10. 本地校验、隔离测试与常见报错排查 / Validation, Testing & Troubleshooting

### 第 1 步：运行静态校验脚本

在 `ai-cleaner` 仓库根目录（需安装 `jsonschema==4.23.0`）执行：

```bash
# 校验独立客户端示例
python3 scripts/validate-client-pack.py community-plugins/examples/sample-ai-client

# 校验规则扩展示例
python3 scripts/validate-client-pack.py community-plugins/examples/sample-codex-extension

# 校验你自己的插件目录
python3 scripts/validate-client-pack.py /path/to/my-ai-tool
```

模拟社区仓库生成并校验 `registry.json`：

```bash
python3 scripts/validate-client-pack.py plugins/ \
  --build-registry /tmp/registry.json \
  --base-url https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/plugins/
```

### 第 2 步：在隔离沙箱中导入实测

为避免触碰本机真实 AI 客户端数据，推荐通过环境变量启动隔离沙箱：

```bash
sandbox="$(mktemp -d)"
mkdir -p "$sandbox/home" "$sandbox/tmp"
AI_CLEANER_HOME="$sandbox/home" AI_CLEANER_SYSTEM_TMP="$sandbox/tmp" \
  open -n "/Applications/AI Cleaner.app"
```

（本地源码开发时可在 `apps/desktop` 使用 `AI_CLEANER_HOME="$sandbox/home" npm run tauri dev`。）

导入验证步骤：
1. 在左侧栏进入 **客户端插件 / Client Plugins** → **已安装 / Installed**。
2. 点击 **导入插件目录…**（含图标与 `i18n/` 时选此项）或 **导入 manifest.json…**。
3. 确认插件卡片状态为 **已启用 / Active**，点开 **查看详情** 确认无被 `SafetyGuard` 丢弃的规则。
4. 在沙箱 `home` / `tmp` 下造测试文件后点击 **重新扫描**，核对扫描结果、中英文切换、以及移入废纸篓确认弹窗。

### 常见报错速查 / Common Errors

| 现象 / 报错 | 原因与解决方法 |
| --- | --- |
| `directory name ... must match manifest id` | 插件文件夹名必须与 `manifest.json` 里的 `id` 完全一致 |
| `client plugin id ... collides with built-in client` | `kind: "client"` 不能与内置客户端重名；若要补充内置客户端规则请改用 `kind: "extension"` + `extendsClientId` |
| `disallowed file: .DS_Store` | macOS Finder 生成了隐藏文件；删除目录内的 `.DS_Store` 后再校验/导入 |
| 规则在「查看详情」中被 `SafetyGuard` 丢弃 | 规则路径指向了受保护路径（如用户主目录、客户端根目录、凭据或主库目录），请将路径收敛到具体的缓存/日志/会话子目录，或标记 `"protected": true` |
| 本地导入后卸载按钮未出现 | 正常安全行为：`localUnverified` 插件禁用 `uninstall`，提交合入官方社区市场后自动激活 |
| `tempSignatures` 校验失败 | 确认每条只填 `exact` 或 `prefix`（加可选 `suffix`），且 `prefix` ≥ 3 字符、不含 `/` 或 `\` |

---

## 11. 提交 PR 检查清单 / PR Submission Checklist

向 `qiyuanjuzheng/ai-cleaner-plugins` 提交新插件或更新 PR 前，请逐项确认：

- [ ] 目录名与 `manifest.json` 中的 `id` 完全一致，符合 `^[a-z0-9][a-z0-9-]{1,38}$` 且非 Windows 保留名。
- [ ] 已运行 `python3 scripts/validate-client-pack.py plugins/<your-plugin-id>` 并 0 报错通过。
- [ ] 目录内仅包含白名单文件，无符号链接、隐藏文件（如 `.DS_Store`）或超限文件。
- [ ] `manifest.json` 中每条规则都在目标操作系统实测验证，未误伤登录凭据、账号状态、核心配置或主数据库。
- [ ] 如声明 `tempSignatures`，已确认前缀具备高区分度、不会误伤系统或其他工具临时文件。
- [ ] 已补充 `i18n/en.json`（及按需 `i18n/zh-CN.json`），确保中英文界面文案清晰准确。
- [ ] 若提供 `logo*.png`，已确认为合法 PNG、体积 ≤ 128 KB 且附带图标来源/授权说明。
- [ ] 若包含 `uninstall` 配置，已核实所有路径与包管理器名称均为精确白名单条目，并在 PR 描述中说明验证环境与版本。

---

## 12. 规则巡检机器人 / Rules Bot

`qiyuanjuzheng/ai-cleaner-plugins` 仓库里有一个每日自动运行的 GitHub Actions 机器人（`.github/workflows/rules-bot.yml`，北京时间 01:17），用于发现内置与插件客户端规则需要更新的地方。**它只读、只出报告和 Issue，不会自动改规则、不会自动开 PR。**

### 巡检什么 / What it watches

| 信号 / Signal | 来源 / Source | 说明 / Notes |
| --- | --- | --- |
| 版本更新 | npm registry、Homebrew API、PyPI | 监视源从主仓库 `clients/<id>/manifest.json` 和本仓库 `plugins/<id>/manifest.json` 的 `uninstall.packages` 自动派生，无需手工维护 |
| 注册表异常 | 同上 | 包被标记 `deprecated`、包不存在、formula/cask 类型与 manifest 声明不符 |
| 新客户端候选 | npm 搜索（周下载 ≥ 1000）、GitHub 搜索（14 天内新建、≥ 50 star）、Homebrew cask 目录、每周一次的 LLM 主动发现 | 排除已内置与已发布的插件 |

版本更新与新候选会交给 LLM（OpenAI 兼容 `/chat/completions` 接口）做初步分类，LLM 同时拿到一份「已支持客户端及其声明的包名」清单，用来识别只是换了包名的已覆盖候选；注册表异常是确定性发现，**不经过 LLM** 直接列为待办。

### 结果在哪 / Where to look

**一个常驻 Issue**：开在**主仓库 `qiyuanjuzheng/ai-cleaner`**，标题固定为 **「[rules-bot] AI Client Rule Changes — Pending Review」**，标签 `rules-bot`。它不会关闭，没有待办时显示 Nothing pending。这是唯一的待办入口——不管最终要改哪个仓库，都先看这里。

正文按落地位置分四块：

| 区块 | 含义 | 去哪里处理 |
| --- | --- | --- |
| 需要在本仓库修改内置规则（`core-change`） | 内置客户端的路径改名/迁移、卸载残留变化、受保护路径变化、卸载声明的包名或 formula/cask 类型有误 | **`ai-cleaner`**：改 `clients/<id>/manifest.json`，走正常 PR 与发版 |
| 在 `ai-cleaner-plugins` 修改 community pack（`core-change` / `extension`） | 已发布 pack 自己声明的包出了注册表问题，或它的规则需要增改 | **`ai-cleaner-plugins`**：改 `plugins/<id>/manifest.json` |
| 去 `ai-cleaner-plugins` 追加 extension pack（`extension`） | 只需为已有内置客户端追加扫描路径或 `/tmp` 特征 | **`ai-cleaner-plugins`**：新建 `kind: "extension"` 的 pack |
| 去 `ai-cleaner-plugins` 新建 client pack（`new-plugin`） | 候选是尚未支持的 AI 客户端 | **`ai-cleaner-plugins`**：新建 `kind: "client"` 的 pack |

每一项是一个 checkbox。**修好并合并就等于处理完，不需要勾选**：

- 新建 client pack：pack 声明的包名 / cask token 与待办一致即出队。合并到 `main`、`registry.json` 发布之后，会立刻刷新一次队列，不用等到第二天的巡检。
- 注册表异常：下一轮巡检里该包状态恢复正常（内置客户端的修复需要先发版到 `main`），或已不再被任何 pack 声明，即出队。
- 候选已有结论（此前被 LLM 判为 `none` 或已覆盖）的待办同样出队。

勾选表示**确认不处理**：勾掉的 `new-plugin` 候选之后不会再被提名。只有 LLM 从 release notes 判出来的规则变更、以及 extension 这类无法由合并自动确认的项，才需要在改完后勾掉。待办不会因为放久了而消失。

> [!IMPORTANT]
> Issue 链接的运行 artifacts 里，`skeletons.md` 中的 Client Pack 骨架**所有路径都是 `TODO` 占位**。LLM 只判断「这个候选值得支持」，并不知道真实路径。必须从源码、文档或真实安装中核实后再填写，再按第 11 节检查清单提交。

> [!NOTE]
> 为什么针对内置客户端的 `core-change` 不能在插件仓库解决：extension pack 只能追加规则，不能修改/删除已有规则、不能携带 `uninstall`、不能新增受保护路径。详见 [设计文档 §4.3](../docs/superpowers/specs/2026-12-01-client-plugin-system-design.md#43-合并优先级与冲突策略)。community pack 自己声明的包不在此列，直接改该 pack 即可。

### 闭环 / Who closes the loop

机器人只负责**发现问题、给出证据和骨架**，不做最后一步：卸载规则里一条错误路径的后果是把用户不该删的东西移进废纸篓，所以 LLM 猜的路径不能直接上线。闭环动作是「**人在对应仓库合并 PR**」，合并本身就让待办出队；回 Issue 勾选只用于确认不处理。

```mermaid
flowchart TD
    Bot["rules-bot 每天巡检<br/>（每周一另有 LLM 主动发现）"] --> Issue["主仓库常驻 Issue<br/>「AI Client Rule Changes — Pending Review」"]
    Issue --> A["① 内置客户端的 core-change<br/>改 clients/manifest.json"]
    Issue --> P["② community pack 自己的包<br/>改 plugins/manifest.json"]
    Issue --> B["③ extension<br/>plugins/ 新增 pack"]
    Issue --> C["④ new-plugin<br/>plugins/ 新增 pack<br/>路径需人工核实"]
    A -->|"PR → 合并 → 发版到 main"| Registry["注册表类的项<br/>下一轮巡检自动移除"]
    P -->|"PR → 合并 → 发布 registry 后立即刷新"| Auto["自动移除，无需勾选"]
    C -->|"PR → 合并 → 发布 registry 后立即刷新"| Auto
    A -->|"LLM 判出的路径变更"| Tick["改完后回 Issue 勾 [x]"]
    B -->|"PR → 合并"| Tick
```

**新客户端的具体流程**（③/④）：

1. 机器人通过 npm / GitHub / cask 搜索和每周的 LLM 主动发现找到候选，先经 LLM 过滤——SDK、框架、MCP server、测试工具直接判 `none`，已经支持的客户端换了包名判 `covered`，都不会进 Issue。
2. 判为 `new-plugin` 的进入 Issue，运行 artifacts 里附一份 manifest 骨架（路径全是 `TODO`）。
3. 在 `ai-cleaner-plugins` 的 `plugins/<id>/` 新建目录，把骨架贴进去。
4. **核实路径**——这是唯一需要人做的实质工作：翻源码 / 文档，或者装一次看它往哪写数据。
5. `python3 scripts/validate-client-pack.py plugins/<id>`，提 PR。
6. 合并后 CI 自动发布 `registry.json`，**用户不用升级 App**，在插件面板刷新即可安装；对应的待办同时自动移除。

> [!TIP]
> 包改名时保留一条 legacy 条目。例如 pi 的 npm 包从 `@mariozechner/pi-coding-agent` 改到 `@earendil-works/pi-coding-agent`，两条都写进 `uninstall.packages`，已经装了旧包的用户才仍能卸载。

### 配置 / Configuration

在 `ai-cleaner-plugins` 仓库 Settings → Secrets and variables → Actions 中设置：

| 名称 | 类型 | 说明 |
| --- | --- | --- |
| `LLM_API_KEY` | Secret | 必填。未配置时 LLM 步骤跳过，注册表异常仍会进 Issue |
| `LLM_BASE_URL` | Variable | 默认 `https://open.bigmodel.cn/api/paas/v4`，任何 OpenAI 兼容接口均可 |
| `LLM_MODEL` | Variable | 默认 `glm-4.5` |
| `MAIN_REPO_ISSUE_TOKEN` | Secret | 跨仓库开 Issue 用的 fine-grained PAT（Resource owner 选组织，仅 `ai-cleaner`，仅 Issues 读写）。不配则退回在 `ai-cleaner-plugins` 开 Issue。到期前 GitHub 会邮件提醒，重新生成后替换即可 |

### 处理 bot 开出的 `core-change` / Handling a `core-change` item

1. 打开 Issue 里证据列指向的 release notes / registry 页面，确认变化属实。
2. 按第 4 节修改 `clients/<id>/manifest.json`（路径改名、`uninstall.packages` 包名或 `kind` 等）。
3. 运行 `python3 scripts/generate-built-in-rules.py` 并用 `--check` 验证；如涉及新客户端，同步更新 `clients/_order.json` 与 `tokens.css`。
4. 提交 PR，合并后由 release-pr 自动发版。
5. 发版到 `main` 后，下一轮巡检发现该包状态恢复正常，待办自动移除；LLM 从 release notes 判出来的路径变更改完后勾掉。

> [!NOTE]
> bot 的描述可能和实际情况有出入，**以证据链接为准**。例如它报「ollama 声明为 cask 实际是 formula」，核实后发现 formula `ollama`（CLI）本身没错，真正的问题是 cask token `ollama` 已改名为 `ollama-app`、manifest 里两个都写了——修法是删重复条目而不是改类型。

若发现 bot 误判（例如版本号变化但路径未变），直接勾掉即可，勾掉的候选不会再被提名；如果某类误判反复出现，调整 `ai-cleaner-plugins/_watch/prompts/triage-system.md`，再手动触发一次 Rules bot 的 `retriage_pending` 让已排队的候选用新 prompt 重新判定。
