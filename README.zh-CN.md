**[English](README.md) | [简体中文](README.zh-CN.md)**

# AI Cleaner

**AI 时代的清理工具** —— 面向 **macOS、Windows 与 Linux** 的跨平台空间体检、安全清理与分级卸载工具，基于 Tauri 2、Rust 与 React 19 构建。

一次只读并行空间体检，覆盖 AI 时代的四大磁盘增长热点：**主流 AI 客户端与社区插件**、**项目空间与 Agent Git Worktrees**、**开发者工具链缓存（Dev Caches）** 以及 **Skills & MCP 生态资产**。所有文件清理与基于文件的卸载操作均统一移入系统废纸篓 / 回收站，绝不执行永久删除。

[下载最新版](https://github.com/qiyuanjuzheng/ai-cleaner/releases/latest) · [官方网站](https://qiyuanjuzheng.github.io/ai-cleaner/) · [支持的客户端](#支持的客户端) · [客户端插件](#5-客户端插件与扩展) · [源码构建与开发](#源码构建与开发)

---

## 核心特性

- **四大领域联合空间体检 & 一键安全清理（Safe Clean）**：首页一次扫描并行体检 **AI 客户端**、**项目空间 / Git Worktrees**、**开发者工具链缓存** 与 **Skills & MCP 清单**，清晰呈现跨领域可释放账单，支持安全桶一键移入废纸篓，并可随时切入明细核对。
- **内置主流 AI 客户端 + 持续扩展的验签插件生态**：开箱覆盖国际、国内与开源主流 AI 客户端（macOS / Windows / Linux），并可通过 **Ed25519 签名校验** 的官方社区插件市场（`qiyuanjuzheng/ai-cleaner-plugins`）一键扩展更多新工具，支持零代码声明式 JSON **Client Pack v1** 规则扩展。
- **三档安全分级 & 仅移入废纸篓**：自动划分为 **建议清理 / 按需清理 / 不建议清理**。凭据、登录态与主数据库默认硬锁定；所有文件移除均走系统废纸篓 / 回收站，并在执行前进行 TOCTOU 文件身份与修改时间复核。
- **项目空间、Agent Worktrees 与开发者缓存**：会话按工作区项目分组并支持 **项目保护锁**；安全扫描动态代理工作区与 Git Worktree（Cursor、Codex、Windsurf、OpenCode、Multica、T3 Code）；清理 Python / JS / Rust / Homebrew 全局开发缓存与项目 Cargo `target/`。
- **Skills & MCP 资产体检 + 白名单分级卸载**：跨客户端盘点 Skills 重复副本、悬空软链与异常 MCP 配置；分级安全卸载默认仅移走应用本体 / CLI 包与系统残留，保留会话与凭据，运行中自动阻断，包管理器执行不经 shell、不使用 `sudo`。
- **实时三语界面 & 自适应主题**：支持 **跟随系统 / 简体中文 / English / 日本語** 无重启实时切换（含原生系统菜单热重建），提供 **浅色磨砂**、**深色极光**、**跟随系统** 及限时 **Kiroween** 节日主题。

---

## 界面一览

### 空间总览（浅色磨砂）

三档空间环形仪表盘、侧栏实时客户端统计、分类/时间/排序筛选、实时搜索，以及底部常驻的磁盘用量状态栏。

![浅色磨砂主题下的空间总览](docs/screenshots/zh-CN/scan-results.png)

### 移入废纸篓确认（深色极光）

执行清理前按客户端分组核对所有待移入条目、完整路径、总占用空间与当前系统的废纸篓 / 回收站恢复提示。

![深色极光主题下的移入废纸篓确认](docs/screenshots/zh-CN/trash-confirmation.png)

### 清理记录与客户端排行（深色极光）

查看累计与单日清理趋势（超过 180 天自动按周聚合）、客户端清理排行及分页展示的最近清理记录。

![清理记录与客户端清理排行](docs/screenshots/zh-CN/cleanup-trends.png)

### 客户端插件与规则扩展

管理已安装插件、一键启停任意内置客户端规则包、浏览社区市场，或导入本地插件目录与 `manifest.json`。

![客户端插件管理视图](docs/screenshots/zh-CN/plugins.png)

### 节日主题 — Kiroween

每年 10 月 25 日至 12 月 15 日自动开放，融合茄紫夜色、南瓜橙与幽灵绿配色及官方 Kiro 幽灵装饰。

![Kiroween 节日主题](docs/screenshots/zh-CN/kiroween-theme.png)

---

## 下载安装

前往 [GitHub Releases](https://github.com/qiyuanjuzheng/ai-cleaner/releases/latest) 下载适用于当前操作系统的安装包（每次发布均附带 `SHA256SUMS.txt` 校验文件）：

| 平台 | 安装包格式 | 说明 |
| --- | --- | --- |
| **macOS 14.0+** | Universal DMG（`.dmg`） | 同时支持 Apple Silicon 与 Intel，将 **AI Cleaner.app** 拖入「应用程序」。 |
| **Windows x64** | NSIS 安装程序（`.exe`）/ MSI（`.msi`） | 标准用户级安装。 |
| **Linux x64** | `.deb` / `.rpm` / `.AppImage` | 按发行版选择对应格式。 |

### 应用内更新

- **启动延迟静默检查**：启动后自动在后台静默检查更新，仅在发现新版本时弹出更新提示并展示版本区间变更说明。
- **手动检查更新**：随时通过原生系统菜单触发（macOS：**AI Cleaner → 检查更新…**；Windows / Linux：**帮助 → 检查更新…**）。
- **签名校验**：macOS、Windows 与 Linux AppImage 用户确认后自动下载并验签安装；Linux DEB 与 RPM 用户会跳转至 GitHub Releases 下载新版安装包。

> **首次打开签名说明**：macOS 安装包使用 ad-hoc 签名，首次打开可能需要在「系统设置 → 隐私与安全性」中确认允许运行。Windows 安装包未含 Authenticode 签名，可能出现未知发布者提示（启用 Smart App Control 的设备可能拦截运行）。

---

## 界面导航与使用流程

### 界面布局

- **顶部工具栏**：实时语言切换（`中文` / `EN` / `日本語` / 跟随系统）、带预览卡片的主题切换面板，以及 **重新扫描**（`⌘R` / `Ctrl+R`）。
- **左侧导航栏**：
  - **总览**：**空间总览**（四大领域联合体检与一键安全清理）、**项目空间**、**Worktrees**、**开发缓存**、**Skills & MCP**、**清理记录**（`⌘2` / `Ctrl+2`）、**已排除**（`⌘3` / `Ctrl+3`）、**客户端插件**。
  - **AI 客户端**：扫描检测到的内置与插件客户端，实时展示可清理大小与适配明暗主题的官方图标。
  - **系统临时目录**：扫描命中时展示「其他 AI 临时文件（`/tmp`）」与「`/tmp` 未归属临时项」。
  - **底部磁盘栏**：常驻显示当前系统磁盘可用空间进度条与上次扫描时间。

### 使用步骤

1. **开始扫描**：打开应用，点击首页 **开始扫描**（或按 `⌘R` / `Ctrl+R`）。扫描期间，轨道扫描动画会按 Core 真实量出顺序实时播报已发现的客户端与体积。
2. **筛选与核对**：在 **空间总览** 或单个客户端视图中，按类别（`会话`、`缓存`、`临时`、`日志`、`受保护`）、时间范围（`7 / 30 / 90 天以上`）、清理等级、排序方式筛选，或按名称、会话标题、摘要、项目名、路径实时搜索（中英文标签均支持匹配）。可展开截断的完整会话标题、在 Finder / 文件资源管理器 / 文件管理器中定位、复制路径，或将条目加入「已排除」。
3. **勾选并移入废纸篓**：点击 **勾选建议清理项** 一键勾选安全项，或在 **按需清理** 中按组勾选（与当前搜索/时间筛选联动），也可逐条勾选。点击 **移入废纸篓 / 回收站** 核对确认清单后执行。清理完成后原位扣减体积并实时刷新列表，无需等待全量重扫。
4. **查看记录或卸载客户端**：在 **清理记录** 中追踪释放趋势，或在已安装客户端详情头部点击 **卸载…** 打开分级卸载向导。

### 快捷键

| 功能 | macOS | Windows / Linux |
| --- | --- | --- |
| 开始 / 重新扫描 | `⌘R` | `Ctrl+R` |
| 全选当前可见项（可批量项） | `⌥⌘A` | `Ctrl+Alt+A` |
| 打开清理记录 | `⌘2` | `Ctrl+2` |
| 打开已排除列表 | `⌘3` | `Ctrl+3` |

---

## 核心功能详解

### 1. 三档清理分级

| 等级 | 常见条目 | 选择规则 |
| --- | --- | --- |
| **建议清理** | 缓存、日志、超过 24 小时未修改的 AI 临时文件、更新包缓存 | **勾选建议清理项** 作用于当前客户端或系统临时目录视图。在空间总览中覆盖全部客户端与系统临时目录。 |
| **按需清理** | 聊天会话（含超过 14 天的旧会话与归档）、任务产出、快照、可重建索引、动态任务工作区与 Git Worktree、24 小时内修改的临时项、`/tmp` 未归属临时项 | 支持分组头一键 **全选本组 / 取消本组** 及批量全选/反选（与搜索和时间筛选联动）；24 小时内近期修改临时项、`/tmp` 未归属临时项以及动态任务工作区 / Git Worktree 均强制**仅手选**，所有批量操作均会自动跳过。 |
| **不建议清理** | 凭据、登录态、主数据库、编辑器扩展/插件、模型权重 | 行内直接显示保护原因。凭据与主数据库硬锁定；插件、模型权重等可覆盖项须经过两次明确风险确认。 |

### 2. 按项目管理会话、动态工作区与已排除项

- **按项目分组与项目保护锁**：在 `会话` 分类下默认按工作区项目分组展示（支持整个项目列表的展开/收起与分组勾选）。在单个客户端内可进入专属的 **按项目** 分栏视图，切换查看当前客户端或跨全部客户端的会话，并随时开启 **保护此项目**——受保护项目在清理移入前与卸载流程中均会被再次校验并自动跳过。
- **动态任务工作区与 Git Worktree 安全清理**：内置支持 **Cursor**、**Codex**、**Windsurf**、**OpenCode**、**Multica** 与 **T3 Code** 的动态任务工作区扫描（`mode: "taskWorkspaces"`），自动检测 Git Worktree 未提交改动与锁定状态，强制逐条手动勾选，并在移入废纸篓后同步注销主仓库 worktree 登记。Codex 同时支持扫描 `Documents/Codex` 聊天工作区并与对应会话关联。
- **已排除项管理**：对不想清理的条目可在行操作菜单中一键排除，后续扫描自动跳过；在左侧栏 **已排除** 页面可搜索、查看磁盘存在状态，并支持单条恢复或全部恢复。

### 3. 只读扫描、`/tmp` 分层隔离与安全护栏

- **严格只读扫描**：扫描过程不修改任何文件。非压缩 JSONL 会话仅读取头部与尾部各最多 64 KB 以提取标题、项目名与首条提问摘要；Codex 会话与 Zstandard 压缩归档同样支持从本地会话索引溯源标题。
- **`/tmp` 双层隔离扫描**：
  - **第一层（AI 特征精准归属）**：扫描规范化后的 `/private/tmp`（自动解析 `/tmp` 符号链接）与系统用户临时目录，按内置与插件客户端包声明的 `tempSignatures` 数据规则归类至对应客户端或「其他 AI 临时文件（`/tmp`）」。超过 24 小时未修改且无活跃占用的归为 **建议清理**；24 小时内修改的降级为 **按需清理（仅手选）**。
  - **第二层（`/tmp` 未归属临时项）**：仅扫描 `/private/tmp` 顶层未被第一层命中的当前用户非空普通文件/目录（不混入 `/var/folders/.../T/` 无关缓存，自动忽略 `.sboxcache_*` 隐藏缓存与 0 字节占位），在侧栏独立分组并强制 **按需清理（仅手选）**。
- **纵深安全防护 `SafetyGuard`**：
  - **仅移入废纸篓 / 回收站**：全平台统一调用系统废纸篓接口（macOS `FileManager.trashItem`、Windows Recycle Bin、Linux FreeDesktop Trash），绝不执行永久删除。
  - **归属与特殊文件边界**：`/tmp` 扫描严格限定 `uid == getuid()`，跳过 `root` 及其他用户文件；绝对跳过 Unix Domain Socket（`S_IFSOCK`）、FIFO、设备节点、符号链接及 Windows 重解析点/联接点；自动跳过当前应用自身、`TMPDIR` 目录以及含 `.task_lock`、24 小时内近期锁文件或活跃 OS 文件锁的目录。
  - **凭据主库保护 & TOCTOU 复核**：锁定已知凭据、密钥、登录态（如 `auth.json`、`Cookies`）、客户端主数据库（如 `opencode.db`、`thread_history_1.sqlite`、`state.vscdb`）及其 `-wal`/`-shm`/`-journal` 附属文件，保护系统/同步目录、用户主目录、客户端根目录与会话总目录（同时保留 `~/Library/Caches/` 下可重建 URLCache `Cache.db` 的缓存清理能力）。移入前通过 `FileCleanupSnapshot` 实时复核文件身份、修改时间与项目保护状态，若有变动即中止并提示重新扫描。

### 4. 白名单分级安全卸载

在已安装的内置 AI 客户端或经官方社区市场验签的插件客户端详情头部点击 **卸载…** 即可启动分级卸载向导：

- **白名单规则驱动**：安装位置、残留项、数据目录与包管理器包名均声明在 `clients/<id>/manifest.json`（`platforms.<os>.uninstall`）或经官方验签的插件包中，由 Core 统一生成卸载计划，前端不传入任意路径或命令。
- **四级清晰分层**：
  1. **应用本体 / CLI 程序**（默认勾选）
  2. **缓存、日志与系统残留**（默认勾选）
  3. **聊天会话与用户数据**（默认不勾选）
  4. **配置、登录态与主数据库**（默认不勾选，需勾选风险确认并输入客户端名称）
- **运行时与包管理器护栏**：目标客户端仍在运行时阻断卸载（不强杀进程）；自动跳过涉及受保护项目的用户数据；所有文件目标统一移入系统废纸篓 / 回收站；对 `npm` / `pnpm` / `yarn` / `bun` / `brew` / `pipx` / `uv` 安装的 CLI，先验证确由该管理器安装，再按固定 `argv` 模板直接执行（无 shell 拼接、无 `sudo`），并在界面明确提示包管理器卸载无法从废纸篓恢复。

### 5. 客户端插件与扩展

除内置客户端外，AI Cleaner 支持通过纯声明式 JSON **Client Pack v1** 插件新增独立客户端（`kind: "client"`）或为现有客户端补充扫描规则与 `/tmp` 归属特征（`kind: "extension"`），无需等待主应用发版：

- **应用内管理**：在左侧栏打开 **客户端插件**，切换 **已安装**、**内置**（支持对内置客户端按需启停）与 **社区市场**（`qiyuanjuzheng/ai-cleaner-plugins`，内置 WorkDaddy、Cline、Roo Code 等插件）。支持社区插件一键安装/更新、点击 **导入插件目录… / 导入 manifest.json…** 导入本地插件，以及重新加载与诊断信息查看。
- **两级信任与安全边界**：插件不含任何可执行脚本，所有规则均受 `SafetyGuard` 与废纸篓不变量约束。本地导入插件（`localUnverified`）自动禁用卸载规则；官方社区市场索引强制 **Ed25519 公钥验签**（`registry.json.sig`），插件包安装时逐文件 SHA-256 校验，每次加载期均进行防篡改检查。
- **编写指南与可运行示例**：
  - 完整编写与字段参考指南：[`community-plugins/README.md`](community-plugins/README.md)
  - 独立客户端示例：[`community-plugins/examples/sample-ai-client/`](community-plugins/examples/sample-ai-client/)
  - 规则扩展示例：[`community-plugins/examples/sample-codex-extension/`](community-plugins/examples/sample-codex-extension/)
  - 静态校验命令：`python3 scripts/validate-client-pack.py <your-plugin-dir>`
- **规则自动巡检**：`qiyuanjuzheng/ai-cleaner-plugins` 里的每日 GitHub Actions 机器人轮询 `clients/<id>/manifest.json` 和已发布 community pack 声明的所有 npm / Homebrew / PyPI 包及对应 GitHub Releases，标记已弃用或 formula/cask 标错的包，并发现新的 AI 客户端候选。需要处理的项汇总到**一个常驻 Issue**（「[rules-bot] AI Client Rule Changes — Pending Review」），附带证据与 Client Pack 骨架；修好并合并后对应项自动移除。详见 [`community-plugins/README.md` §12](community-plugins/README.md#12-规则巡检机器人-rules-bot)。

### 6. 开发者工具链缓存与 Skills / MCP 清单体检

- **开发者工具链缓存（Dev Caches）**：扫描 Python（`uv`、`pip`）、JavaScript（`npm`、`pnpm`、`yarn`、`bun`）、Rust 与系统包管理器（`Homebrew`）等 8 类全局开发缓存，并在已登记仓库根目录下有界扫描 Cargo `target/` 目录；支持系统废纸篓移入与无 shell 拼接的受控 CLI prune 清理。
- **Skills & MCP 资产体检**：跨内置与插件 AI 客户端统一盘点本地 Skills 根目录与 MCP 配置文件，自动识别重复 Skill 副本、悬空软链、依赖缺失与不可用 MCP 命令（`commandNotFound`、`packageNotCached`、`remoteTransport` 等），预览确认后安全去重并移入废纸篓。

### 7. 主题、动效与多语言

- **实时三语（i18n）**：支持 **跟随系统**（默认）、**简体中文**、**English** 与 **日本語**，切换即时生效无需重启或重扫；原生操作系统菜单实时重建，平台术语（废纸篓/回收站、Finder/文件资源管理器/文件管理器）自动本地化，搜索框跨语言标签自动联动匹配。
- **主题体系**：内置 **浅色磨砂**、**深色极光**、**跟随系统** 与限时 **Kiroween**（每年 10 月 25 日至 12 月 15 日自动开放，季节内最多弹出一次可关闭的邀请）。工具栏主题面板提供预览卡片，macOS 窗口材质随主题同步并持久化保存。
- **动效与响应式布局**：切换主题播放圆形扩散揭示过渡（Kiroween 为专属召唤 / 破晓过渡），不支持时降级为交叉淡入淡出，开启系统「减少动态效果」时直接切换；窗口隐藏时自动暂停循环动效。列表采用虚拟化渲染支持 5,000+ 条目流畅滚动，长路径居中省略，悬停显示行操作，`1020×660` 最小窗口尺寸下无溢出。

---

## 支持的客户端

当前已内置数十款 AI 客户端，覆盖 macOS、Windows 与 Linux，另可通过官方社区插件市场（`qiyuanjuzheng/ai-cleaner-plugins`）一键安装 WorkDaddy、Cline、Roo Code 等客户端插件。

> **说明**：**支持（含卸载）** 表示同时支持空间扫描清理与应用/CLI 卸载；**支持（仅扫描）** 表示 IDE 插件、系统级包或纯数据目录形态，仅提供扫描清理与数据清除；**—** 表示该平台暂无官方客户端或暂未收录规则。Windows 卸载仅处理 `%LOCALAPPDATA%\Programs` 等用户级安装目录；Linux 卸载仅处理用户级 AppImage / `~/.local` 及用户级包管理器安装。

### 国内客户端（11 款）

| 客户端 | 形态 | macOS | Windows | Linux |
| --- | --- | :---: | :---: | :---: |
| WorkBuddy（腾讯 WorkBuddy / CodeBuddy） | 桌面 Agent | 支持（含卸载） | 支持（含卸载） | 支持（仅扫描） |
| 豆包工作伙伴 / 豆包（Doubao / DoubaoWork） | 桌面 Agent | 支持（含卸载） | 支持（含卸载） | — |
| DeepSeek Harness | 桌面 / CLI | 支持（含卸载） | 支持（含卸载） | 支持（仅扫描） |
| Trae / Trae CN | AI IDE | 支持（含卸载） | 支持（含卸载） | — |
| Qoder | AI IDE | 支持（含卸载） | 支持（含卸载） | — |
| 通义灵码（Lingma） | IDE 插件 | 支持（仅扫描） | 支持（仅扫描） | 支持（仅扫描） |
| Qwen Code | CLI Agent | 支持（含卸载） | 支持（仅扫描） | 支持（含卸载） |
| ZCode / 智谱清言（ChatGLM） | AI IDE / 桌面 | 支持（含卸载） | 支持（含卸载） | 支持（仅扫描） |
| 阶跃星辰（StepFun） | 桌面端 | 支持（含卸载） | 支持（含卸载） | — |
| Kimi | 桌面端 | 支持（含卸载） | 支持（含卸载） | — |
| 腾讯元宝 | 桌面端 | 支持（含卸载） | 支持（含卸载） | — |

### 国际与开源客户端（30 款）

| 客户端 | 形态 | macOS | Windows | Linux |
| --- | --- | :---: | :---: | :---: |
| Claude Code | CLI Agent | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| Codex | 桌面 / CLI | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| Cursor | AI IDE | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| Windsurf | AI IDE | 支持（含卸载） | 支持（含卸载） | 支持（仅扫描） |
| Claude Desktop | 桌面端 | 支持（含卸载） | 支持（含卸载） | 支持（仅扫描） |
| ChatGPT Desktop | 桌面端 | 支持（含卸载） | — | — |
| OpenCode | 桌面 / CLI | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| Pi | CLI Agent | 支持（含卸载） | 支持（仅扫描） | 支持（含卸载） |
| Gemini / Antigravity | 桌面 / CLI | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| Kiro | AI IDE | 支持（含卸载） | 支持（含卸载） | 支持（仅扫描） |
| KiroCrew | 桌面 Agent | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| Goose | 桌面 / CLI | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| OpenClaw | 本地 Agent 网关 | 支持（含卸载） | 支持（仅扫描） | 支持（含卸载） |
| Aider | CLI Agent | 支持（含卸载） | 支持（仅扫描） | 支持（含卸载） |
| Warp | AI 终端 | 支持（含卸载） | 支持（含卸载） | 支持（仅扫描） |
| Msty Studio | 本地模型桌面端 | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| GPT4All | 本地模型桌面端 | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| LobeHub | 桌面端 | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| Continue | IDE 插件 | 支持（仅扫描） | 支持（仅扫描） | 支持（仅扫描） |
| Amp | CLI Agent | 支持（含卸载） | 支持（仅扫描） | 支持（含卸载） |
| GitHub Copilot | CLI Agent | 支持（含卸载） | 支持（仅扫描） | 支持（含卸载） |
| Multica | 桌面 Agent | 支持（含卸载） | 支持（含卸载） | 支持（仅扫描） |
| Cherry Studio | 桌面端 | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| AnythingLLM | 本地模型桌面端 | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| T3 Code | AI IDE | 支持（含卸载） | 支持（含卸载） | 支持（仅扫描） |
| Ollama | 本地模型引擎 | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| LM Studio | 本地模型桌面端 | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| Chatbox | 桌面端 | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |
| Jan | 本地模型桌面端 | 支持（含卸载） | 支持（含卸载） | 支持（仅扫描） |
| Zed | AI 编辑器 | 支持（含卸载） | 支持（含卸载） | 支持（含卸载） |

---

## 技术架构与项目结构

AI Cleaner 采用统一单进程 Rust + React 跨平台桌面架构（详见 [`docs/adr/0001-cross-platform-architecture.md`](docs/adr/0001-cross-platform-architecture.md)）：

1. **Rust Core 与 JSON-RPC 引擎（`crates/`）**：纯 Rust 领域扫描与安全引擎（`aicleaner-core`）+ **JSON-RPC 2.0** 服务（`aicleaner-rpc`），内置 `rusqlite`（bundled SQLite）与 `zstd-safe`（Zstandard 解码），并提供精简 CLI 入口（`aicleaner-core`）用于 Playwright E2E 与 CI 验证。
2. **Tauri 2 Rust 宿主（`apps/desktop/src-tauri/`）**：将 `aicleaner-rpc` 直接**进程内嵌**（正式安装包零独立 sidecar 进程），负责严格 RPC 方法白名单、原生多语言菜单实时重建、Ed25519 验签的社区插件市场拉取与 SHA-256 安装器（`src/plugins/`）、文件定位以及签名自动更新。
3. **React 19 + TypeScript 桌面界面（`apps/desktop/src/`）**：强类型 RPC 客户端、`@tanstack/react-virtual` 列表虚拟化、语义令牌主题与动效引擎、按域拆分样式表（`src/styles/app/`），以及零依赖三语多语言运行时。

```text
ai-cleaner/
├── Cargo.toml                    # 统一 Cargo Workspace（core、rpc、sidecar、desktop 宿主）
├── rust-toolchain.toml           # 锁定的 Rust 工具链（1.91.1）
├── crates/
│   ├── aicleaner-core/           # 扫描、规则、SafetyGuard、TrashCleaner、卸载、DevCache、Inventory
│   ├── aicleaner-rpc/            # 进程内与 stdio JSON-RPC 2.0 服务、DTO 序列化与 SettingsStore
│   └── aicleaner-sidecar/        # 精简 `aicleaner-core` CLI 入口（用于 E2E / CI）
├── apps/desktop/
│   ├── src/                      # React 19 + TypeScript UI、hooks、i18n、主题系统与 Vitest 测试
│   ├── src-tauri/                # Tauri 2 Rust 宿主（进程内嵌 aicleaner-rpc）、原生菜单、插件与自动更新
│   └── e2e/                      # 基于真实 aicleaner-core 的 Playwright 端到端测试
├── clients/                      # 内置客户端 Client Pack 规则包、翻译与共享模板
├── community-plugins/            # 社区插件编写指南、示例插件与市场发布 CI 模板
├── protocol/                     # JSON Schema（rpc-v1、rules-v1、install-rules-v1、client-pack-v1、registry-v1）
├── scripts/                      # 规则代码生成、校验、打包与发版脚本
├── docs/                         # 架构 ADR、检查清单与界面截图
├── .github/workflows/            # 三端测试、打包与 Release PR 自动发布
└── site/                         # 静态官网（GitHub Pages）
```

---

## 源码构建与开发

### 环境要求

- **Rust**：安装 [rustup](https://rustup.rs/)。统一 Workspace 与 CI 使用根目录 [`rust-toolchain.toml`](rust-toolchain.toml) 锁定的工具链。
- **Node.js**：22（`apps/desktop/`）
- **Python 3**：需安装 `jsonschema==4.23.0` 用于规则 Schema 校验与代码生成
- **各平台原生依赖**：macOS 14+ Xcode CLT / Linux GTK 与 WebKit2GTK 开发包 / Windows MSVC Build Tools。

### 常用开发与验证命令

```bash
# 1. 校验内置客户端规则包与生成物一致性
python3 scripts/generate-built-in-rules.py --check

# 2. 运行 Rust Core 与 RPC 测试，并构建 CLI 可执行文件（用于 E2E）
cargo test --locked
cargo build --locked --bin aicleaner-core

# 3. Tauri Rust 宿主单元测试（同时覆盖进程内核心与外部传输）
cargo test -p ai-cleaner-desktop --locked

# 4. 桌面端前端类型检查、单元测试（Vitest）与生产构建
cd apps/desktop
npm ci
npm run typecheck
npm test
npm run build

# 5. 基于真实 aicleaner-core 的 Playwright E2E 测试（在 apps/desktop 目录运行）
npm run test:e2e

# 6. 启动 Tauri 桌面开发窗口（在 apps/desktop 目录运行）
npm run tauri dev
```

### 本地 macOS 打包与沙箱隔离运行

```bash
# 为锁定的工具链安装两个 macOS 目标，然后构建通用安装包
rustc --version && rustup target add aarch64-apple-darwin x86_64-apple-darwin
tag="v$(node -p 'require("./apps/desktop/src-tauri/tauri.conf.json").version')"
./scripts/build-tauri-macos-assets.sh --tag "$tag" --local
open "dist/tauri-local/$tag/AI-Cleaner-$tag-macOS.dmg"
```

如需在不触碰真实用户数据的隔离环境中测试，将 `AI_CLEANER_HOME` 与 `AI_CLEANER_SYSTEM_TMP` 指向空临时目录：

```bash
sandbox="$(mktemp -d)"
mkdir "$sandbox/home" "$sandbox/tmp"
tag="v$(node -p 'require("./apps/desktop/src-tauri/tauri.conf.json").version')"
ditto -x -k "dist/tauri-local/$tag/AI-Cleaner-$tag-macOS.zip" "$sandbox"
open -n "$sandbox/AI Cleaner.app" \
  --env "AI_CLEANER_HOME=$sandbox/home" \
  --env "AI_CLEANER_SYSTEM_TMP=$sandbox/tmp"
```

### 新增内置客户端（纯数据驱动）

内置客户端规则包位于 `clients/<id>/`（若想以社区插件形式分发、无需等待发版，见 [`community-plugins/README.md`](community-plugins/README.md)）：

1. 创建 `clients/<id>/manifest.json`（声明各平台 `rules`、可选 `uninstall`、可选 `/tmp` `tempSignatures` 与 `accentToken`）和 `clients/<id>/i18n/en.json`，并在 `clients/_order.json` 登记 `<id>`；
2. 在 `apps/desktop/src/styles/tokens.css` 的每个主题块中添加 `--client-accent-<token>` 颜色变量；
3. 可选：在 `apps/desktop/public/client-logos/` 放置 `<id>.png`（或 `<id>-light.png` + `<id>-dark.png` 双主题图标），并在 `apps/desktop/public/client-logos/SOURCES.md` 登记来源与许可；
4. 运行 `python3 scripts/generate-built-in-rules.py`（并用 `--check` 验证），提交源 JSON 与生成物。

---

## 发版流程与官网

仓库采用 **Release PR 自动发版**（`.github/workflows/release-pr.yml`）：日常 PR 合入 `main` 时会在 `release-pr/main` 分支自动累计更新 `CHANGELOG.md`；审阅并合并 Release PR 后，GitHub Actions 自动打标并调用 `.github/workflows/release.yml` 完成三端构建、签名、校验和与 GitHub Release 发布。

<details>
<summary><strong>展开查看发版权限、版本号递增规则、手动兜底与签名配置</strong></summary>

### 首次启用仓库权限

在 GitHub 仓库开启：**Settings → Actions → General → Workflow permissions → 勾选 `Allow GitHub Actions to create and approve pull requests`**。

### 版本号递增规则与覆盖

- **主版本（Major，`vX+1.0.0`）**：包含 `feat!:` / `fix!:`、`BREAKING CHANGE:`、`破坏性变更` / `不兼容变更` 或 `[release:major]`。
- **次版本（Minor，`vX.Y+1.0`）**：包含 `feat:`、功能类前缀（`新增` / `支持` / `添加` / `引入` / `接入` / `实现` / `add` / `support` 等）或 `[release:minor]`。
- **修订版本（Patch，`vX.Y.Z+1`）**：`fix:` / 修复类提交及其他代码与构建脚本变更（或 `[release:patch]`）。
- **手动覆盖版本**：合并前直接在 Release PR 中修改 `CHANGELOG.md` 顶部版本号，或在提交/PR 标题正文中加入 `[release:major|minor|patch]`。
- **噪音过滤与跳过**：仅修改 `site/`、`docs/`、`.github/`、根目录 `*.md`、`LICENSE*`、`.gitignore` 或 Release PR 辅助脚本的提交会自动跳过；其他代码提交也可添加 `[skip release]` 显式跳过。

### 手动兜底与三端预览包

- **手动打标发版**：在已包含对应 `CHANGELOG.md` 章节的 `main` 提交执行 `git tag -a vX.Y.Z -m "AI Cleaner vX.Y.Z" && git push origin vX.Y.Z`。
- **重试发布**：在 GitHub Actions 的 `Build and publish AI Cleaner` 点击 **Run workflow** 并输入 `vX.Y.Z` 标签。
- **三端预览包**：在 `Tauri installer preview` 工作流产物中下载（已自动验证各格式安装包内的 sidecar 与 JSON-RPC 握手）。

### 发布更新签名配置

在 `apps/desktop` 运行 `npm run tauri -- signer generate --write-keys /安全目录/ai-cleaner-updater.key`，将私钥存入 Actions Secret `TAURI_SIGNING_PRIVATE_KEY`，密钥密码存入 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，`.pub` 内容存入仓库变量 `TAURI_UPDATER_PUBLIC_KEY`。正式构建会嵌入公钥并校验 `releases/latest/download/latest.json` 的更新签名。

</details>

### 官方网站

- 访问地址：[https://qiyuanjuzheng.github.io/ai-cleaner/](https://qiyuanjuzheng.github.io/ai-cleaner/)
- 本地预览：在仓库根目录运行 `python3 -m http.server --directory site` 后访问 `http://localhost:8000/`。
- 通过 GitHub Actions（`Deploy AI Cleaner website`）自动部署到 GitHub Pages。
- 站点图标由 `scripts/generate-icon.swift` 生成（缩放为 256×256 后保存至 `site/assets/app-icon.png`）。

---

## 开源与商业授权

AI Cleaner 采用 **[GNU General Public License v3.0（GPL-3.0-only）](LICENSE)** 与 **[商业授权](LICENSE-COMMERCIAL.md)** 双重授权模式：

- **开源协议（GPLv3）**：个人用户、学习研究及开源项目可依据 [LICENSE](LICENSE) 免费使用；如对本项目进行二次开发并对外分发，须按 GPLv3 要求以相同协议公开完整源代码。
- **商业授权**：如需将 AI Cleaner 嵌入、打包、二开或集成到闭源商业软件中，豁免 GPLv3 开源传染义务，请先获取商业授权，详见 [LICENSE-COMMERCIAL.md](LICENSE-COMMERCIAL.md)。
- **历史版本说明**：截至 `v1.8.0` 及之前已发布的版本仍遵循其原始发布时的 MIT License；`v1.8.0` 之后至 `v2.4.0` 的历史版本遵循 AGPL-3.0-only + 商业双授权。
