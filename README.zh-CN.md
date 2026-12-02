**[English](README.md) | [简体中文](README.zh-CN.md)**

# AI Cleaner

AI Cleaner 的 Tauri 桌面版面向 macOS、Windows 和 Linux，可扫描 41 款内置 AI 客户端的会话、缓存、日志和临时文件，并支持社区插件扩展。

## 下载安装

从 GitHub Releases 下载适用于当前系统的安装包。macOS 14.0 或更新版本使用 Universal DMG，将 **AI Cleaner.app** 拖入「应用程序」。Windows x64 使用 NSIS 安装程序（`.exe`）或 MSI。Linux x64 可按发行版选择 DEB、RPM 或 AppImage。各版本页面提供该版本附件的 `SHA256SUMS.txt`。[下载最新版](https://github.com/qiyuanjuzheng/ai-cleaner/releases/latest)

Tauri 版在工具栏提供「检查更新」。macOS、Windows 和 Linux AppImage 用户确认后，客户端会下载并验签安装。Linux DEB 和 RPM 用户会跳转 GitHub Releases 下载新版安装包。

## 界面截图

### 扫描结果

![空间总览与按需清理会话](docs/screenshots/scan-results.png)

### 移入废纸篓确认

![待移入条目和恢复提示](docs/screenshots/trash-confirmation.png)

### 清理记录

![清理记录与客户端排行](docs/screenshots/cleanup-trends.png)

## 使用流程

1. 打开应用，点击首页居中图标（或使用工具栏扫描按钮 / `⌘R`）开始扫描。扫描结束后，在「空间总览」查看扫描项及占用大小，也可切换到单个客户端。需要刷新结果时点击「重新扫描」。
2. 按类别、时间或清理等级缩小范围，或搜索条目名称、会话标题、摘要、项目或路径。会话行优先显示客户端保存的标题，可点击「查看完整会话标题」查看被截断的文字。需要检查其他文件时，选择「添加自定义目录」，可添加缓存、导出文件或日志所在的文件夹。
3. 可一键勾选建议清理项，在「按需清理」分组头使用「全选本组 / 取消本组」批量勾选历史会话与归档，或逐条勾选需要处理的条目。点击「移入废纸篓」后，核对条目、路径和拟移入的大小，再确认。需要恢复文件时，在 macOS 废纸篓中选择「放回原处」。
4. 在「清理记录」中查看累计、单日和客户端排行。统计仅计入成功移入的条目。查看超过 180 天的全部历史时，非累计图表按周汇总。
5. 切换到已安装的内置 AI 客户端后，可点击详情头部的「卸载…」进入分级卸载向导：默认仅移走应用本体（含受控的包管理器 CLI 卸载）与缓存/日志/系统残留，保留会话与凭据；按需勾选用户数据或彻底清除凭据（需勾选确认并输入客户端名称）。

## 卸载 AI 客户端

- **白名单规则驱动**：安装位置与包管理器包名均声明在 `clients/<id>/manifest.json`（`platforms.<os>.uninstall`）或经官方社区市场验签的插件包中，由 Core 统一生成卸载计划，前端不传入任意路径或命令。
- **默认保留用户数据**：默认仅处理「应用本体 + 缓存、日志与系统残留」；「聊天会话与用户数据」和「配置、登录态与主数据库」默认不勾选，其中凭据层须完成勾选与输入客户端名的二次确认。
- **安全护栏**：客户端仍在运行时阻断卸载（不强杀进程）；已设置受保护项目时自动跳过涉及会话与用户数据的条目；所有文件目标统一移入系统废纸篓，不执行永久删除。
- **受控包管理器执行**：对 npm / pnpm / yarn / bun / brew / pipx / uv 安装的 CLI 工具，先验证确实由该管理器安装，再通过固定参数模板直接执行（不经过 shell、不使用 sudo），并在界面明确提示包管理器卸载无法从废纸篓恢复。

## 外观与布局

- **主题**：浅色磨砂、深色极光、跟随系统三种外观，以及限时的 Kiroween 主题（每年 10 月 25 日至 12 月 15 日自动开放）。主题面板提供预览卡片直观切换，原生菜单「外观」同步支持单选切换；macOS 窗口外观（vibrancy 材质）随主题自动同步，选择经本地设置持久化。
- **过渡与动效**：切换主题播放圆形扩散揭示过渡（Kiroween 使用专属的召唤 / 破晓过渡），系统不支持时自动降级为交叉淡入淡出；开启系统「减少动态效果」时直接切换、跳过动画。统一动效令牌覆盖进出场、视图切换、列表行动画、数字滚动统计与扫描/清理动画；应用窗口隐藏时自动暂停动画。
- **Kiroween 装饰**：扫描与清理界面叠加官方 Kiro 幽灵标识、扫描轨道装饰，清理成功以幽灵迸发特效取代默认粒子效果；季节窗口内最多弹出一次主题邀请，可随时关闭并保留当前主题。
- **布局**：磁盘空间状态栏常驻底部，控制栏随窗口宽度自适应收放，长路径居中省略并在悬停行上显示操作按钮，仪表头更紧凑，列表留白适配系统 Dock；1020×660 最小窗口尺寸下所有内容不溢出。

## 清理分级

| 等级 | 常见条目 | 如何选择 |
| --- | --- | --- |
| 建议清理 | 缓存、日志、超过 24 小时未修改的 AI 临时文件、更新包 | 「勾选建议清理项」作用于当前客户端或目录。空间总览中的按钮覆盖全部客户端、系统临时目录和自定义目录。 |
| 按需清理 | 聊天会话（含超过 14 天旧会话与归档）、任务产出、快照、可重建索引、24 小时内修改的临时项、`/tmp` 未归属临时项 | 支持在分组头一键「全选本组 / 取消本组」（与搜索和时间筛选联动），也可通过批量菜单全选或反选；24 小时内近期修改的临时项及 `/tmp 未归属临时项` 仍须逐条手动勾选，所有批量勾选操作均会自动跳过它们。 |
| 不建议清理 | 凭据、主数据库、插件、模型权重 | 查看条目旁的保护原因。凭据和主库锁定。可覆盖的插件、模型权重等条目须通过两次风险确认。 |

## 扫描与保护

- 扫描仅读取文件。非压缩 JSONL 会话的头部和尾部各读取最多 64 KB，用于提取标题、项目名和首条提问摘要。Codex 会话及压缩归档也可从本地会话索引读取标题。
- **`/tmp` 分层扫描与仅手选边界**：
  - **第一层（AI 特征精准归属）**：扫描规范化后的 `/private/tmp`（自动解析 `/tmp` 符号链接）与 macOS 用户临时目录（`DARWIN_USER_TEMP_DIR` / `NSTemporaryDirectory()`）中明确带有 AI 客户端或 Agent 命名特征的顶层条目（如 `claude-*`、`claude-desktop*`、`codex-*`、`.com.openai.codex.*`、`com.openai.sky.CUAService`、`opencode*`、`cursor-*`、`windsurf-*`、`com.lbjlaq.antigravity-tools`、`workbuddy-*`、`multica-task-*`、`pi-bash-*.log`、`t3code*`、`magpie-*` 等），优先归入对应已有客户端分组，未单独建组的归入「其他 AI 临时文件（/tmp）」并标注来源标签。超过 24 小时未修改且无活跃占用的条目归为「建议清理」；24 小时内有修改的条目降级为「按需清理（仅手选）」并显示「近期修改」提示。
  - **第二层（`/tmp` 未归属临时项）**：仅扫描 `/private/tmp` 顶层未被第一层命中的当前用户非空普通文件/目录（不混入 `/var/folders/.../T/` 中的无关缓存，自动忽略 `.sboxcache_*` 等隐藏缓存与 0 字节占位），在侧边栏以独立分组「/tmp 未归属临时项」展示，全部强制归为「按需清理（仅手选）」。一键勾选建议清理、全选本组、全选与反选均会跳过这些条目，只能核对路径后逐条手动勾选。
- **活跃进程与通用安全防护**：
  - `/tmp` 扫描严格限定为当前用户拥有（`uid == getuid()`），绝对跳过 `root` 及其他用户的条目；
  - 绝对跳过 Unix Domain Socket（`*.sock`、`S_IFSOCK`）、FIFO、设备节点及特殊符号链接，不展示且在移入废纸篓前双重拦截；
  - 自动跳过当前应用自身、匹配或包含当前运行环境 `TMPDIR` 的目录，以及包含 `.task_lock`、24 小时内近期锁文件或持有活跃 OS 文件锁的目录；
  - 普通和强制清理均保护已知凭据、密钥、登录态目录、客户端主库及其 `-wal`、`-shm`、`-journal` 附属文件，例如 `auth.json`、`Cookies`、`opencode.db`、`thread_history_1.sqlite` 和 `state.vscdb`。移入前会重新检查目标和目录后代。`~/Library/Caches/` 下可重建的 URLCache `Cache.db` 及其附属文件可按缓存规则清理。
  - 系统和敏感目录、`/tmp` 与 `/private/tmp` 根目录、用户主目录、客户端根目录及会话总目录受保护。扫描目录时不会穿透符号链接。所有清理统一调用 macOS 的系统废纸篓接口（`FileManager.trashItem`），绝不执行永久删除。

## 支持的客户端

当前共内置 **41 款** AI 客户端（macOS 41 款 / Windows 40 款 / Linux 34 款），另可通过官方社区插件市场（`qiyuanjuzheng/ai-cleaner-plugins`）一键安装 WorkDaddy、Cline、Roo Code 等客户端插件。

> 说明：**支持（含卸载）** 表示同时支持空间扫描清理与应用/CLI 卸载；**支持（仅扫描）** 表示 IDE 插件、Windows/Linux 系统级包或纯数据目录形态，仅提供扫描清理与数据清除；**—** 表示该平台暂无官方客户端或暂未收录规则。Windows 卸载仅处理 `%LOCALAPPDATA%\Programs` 等用户级安装目录，Linux 卸载仅处理用户级 AppImage / `~/.local` 及用户级包管理器安装。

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

## 客户端插件（编写与扩展）

除内置 41 款客户端外，AI Cleaner 支持通过纯声明式 JSON **Client Pack v1** 插件新增独立客户端（`kind: "client"`）或为现有客户端补充扫描规则与 `/tmp` 归属特征（`kind: "extension"`），无需修改主程序代码或等待发版：

- **应用内管理**：在左侧栏打开 **客户端插件**，可从社区市场一键安装，或直接点击 **导入插件目录… / 导入 manifest.json…** 导入本地插件，支持一键启停与诊断详情查看。
- **安全边界**：插件不含任何可执行脚本，所有扫描规则均受 `SafetyGuard` 与「仅移入废纸篓 / 回收站」保护；本地未验证插件自动禁用卸载规则，官方市场插件经 SHA-256 逐文件验签并在加载期防篡改校验。
- **编写文档与示例**：
  - 完整编写与字段参考指南：[`community-plugins/README.md`](community-plugins/README.md)
  - 独立客户端示例：[`community-plugins/examples/sample-ai-client/`](community-plugins/examples/sample-ai-client/)
  - 规则扩展示例：[`community-plugins/examples/sample-codex-extension/`](community-plugins/examples/sample-codex-extension/)
  - 静态校验命令：`python3 scripts/validate-client-pack.py <your-plugin-dir>`

## macOS 源码构建环境

- macOS 14.0（Sonoma）或更新版本，Xcode 16 或更新版本（Swift 6+）
- Node.js 22、Rust 1.90 或更新版本，以及 `aarch64-apple-darwin` 和 `x86_64-apple-darwin` Rust 目标

---

## 构建、测试与运行

```bash
# 测试 Swift Core 与 sidecar
swift test

# 构建并打开本地 macOS 通用安装包
(cd apps/desktop && npm ci)
./scripts/build-tauri-macos-assets.sh --tag v1.0.0 --local
open "dist/tauri-local/v1.0.0/AI-Cleaner-v1.0.0-macOS.dmg"
```

如需在隔离目录中运行，解开同版本 ZIP，并通过 `open --env` 将 `AI_CLEANER_HOME` 和 `AI_CLEANER_SYSTEM_TMP` 指向空目录。

```bash
sandbox="$(mktemp -d)"
mkdir "$sandbox/home" "$sandbox/tmp"
ditto -x -k "dist/tauri-local/v1.0.0/AI-Cleaner-v1.0.0-macOS.zip" "$sandbox"
open -n "$sandbox/AI Cleaner.app" --env "AI_CLEANER_HOME=$sandbox/home" \
  --env "AI_CLEANER_SYSTEM_TMP=$sandbox/tmp"
```

内置客户端规则包以单客户端目录定义在 `clients/<id>/`（含 `manifest.json`、`i18n/en.json` 以及共享 `clients/_templates.json`、`clients/_order.json`）。编辑规则后，用装有 `jsonschema==4.23.0` 的 Python 环境运行
`python3 scripts/generate-built-in-rules.py`，并提交生成的 Swift 与 TypeScript 文件。CI 会校验规则格式和生成结果。

新增一个内置 AI 客户端只需要改数据，不需要改代码（若以社区插件方式分发，见 [`community-plugins/README.md`](community-plugins/README.md)）：

1. 创建 `clients/<id>/manifest.json`（声明各平台扫描规则、可选卸载规则、可选 `/tmp` `tempSignatures` 与 `accentToken`）及 `clients/<id>/i18n/en.json`，并在 `clients/_order.json` 登记 `<id>`；
2. 在 `apps/desktop/src/styles/tokens.css` 的各主题块中为该 token 添加 `--client-accent-<token>` 颜色变量（随主题浅色/深色自动切换）；
3. 可选：在 `apps/desktop/public/client-logos/` 放置 `<id>.png`（或 `<id>-light.png` + `<id>-dark.png` 双主题），并在 `SOURCES.md` 登记来源与许可；
4. 运行 `python3 scripts/generate-built-in-rules.py` 并提交生成物。

Swift 侧通过 `BuiltInClientRules.profile(forID:)` 按需查找；前端 accent token 集合、客户端映射与 logo 表由脚本从规则包、`tokens.css` 和 logo 目录生成，漏配会在 CI 的 `--check` 中报错。

## 后续发版流程

仓库采用 **Release PR 自动发版**。日常合入 `main` 时累计更新日志。成员审阅并合并 Release PR 后，GitHub Actions 创建版本标签、构建三端安装包并发布 GitHub Release。

### 首次启用前必须开启的仓库权限

在 GitHub 仓库中确认开启以下选项，否则工作流无法自动创建 Release PR：

- **Settings → Actions → General → Workflow permissions → 勾选 `Allow GitHub Actions to create and approve pull requests`**

### 日常发版流程（Release PR）

1. **正常合并功能或修复 PR 到 `main`**：`Release PR automation` 工作流（`.github/workflows/release-pr.yml`）会自动扫描自上一个 `vX.Y.Z` 标签以来的未发布改动，在固定分支 `release-pr/main` 上创建或原地更新唯一的 Release PR（标题形如 `chore(release): 发布 v0.2.0`），并累计更新 `CHANGELOG.md`。此阶段**不会**运行耗时的 macOS 编译打包任务。
2. **审阅与可选微调**：合并前可直接在该 Release PR 中编辑 `CHANGELOG.md` 润色中文说明或调整目标版本号。若期间 `main` 继续合入新 PR，工作流会保留你此前对 `CHANGELOG.md` 的手动编辑，并仅增量追加新提交。
3. **合并 Release PR 触发发布**。工作流读取 `CHANGELOG.md` 确认版本，在合并提交上创建标签，再调用 `.github/workflows/release.yml` 构建三端安装包、更新包、`latest.json` 和校验和。所有附件上传到草稿后，工作流发布 GitHub Release 并回帖链接。官网从 GitHub Releases API 读取最新版本。

### 版本号递增规则、手动覆盖与跳过

- **自动推算规则**（兼容 Conventional Commits 与中文 / `AICL-XX` 标题，避免非标准提交静默漏触发）：
  - **主版本（Major，`vX+1.0.0`）**：提交含 `feat!:` / `fix!:`、`BREAKING CHANGE:`、`破坏性变更` / `不兼容变更`，或显式标记 `[release:major]`。
  - **次版本（Minor，`vX.Y+1.0`）**：提交含 `feat:`，或（去除 `AICL-XX` 任务前缀后）以 `新增`、`支持`、`添加`、`增加`、`引入`、`接入`、`实现`、`提供`、`上线`、`add`、`support`、`introduce`、`implement`、`enable` 开头，或显式标记 `[release:minor]`。
  - **修订版本（Patch，`vX.Y.Z+1`）**：`fix:` / `修复` / `恢复` 等修复类提交，以及其余所有应用/构建脚本变更均默认纳入并至少递增 Patch（也可通过 `[release:patch]` 显式指定）。
- **手动覆盖版本号**：
  - 方式一（推荐）：直接编辑 Release PR 中的 `CHANGELOG.md` 顶部版本标题（例如将 `## [v0.2.0] - YYYY-MM-DD` 改为 `## [v0.1.1] - YYYY-MM-DD` 或 `## [v1.0.0] - YYYY-MM-DD`），合并后将以该最终版本号打标并发布。
  - 方式二：在提交或 PR 标题/正文中加入 `[release:major]`、`[release:minor]` 或 `[release:patch]`。
- **跳过自动发版（噪音过滤）**：
  - 仅修改 `site/`、`docs/`、`.github/`、根目录 `*.md`、`LICENSE*`、`.gitignore` 或 Release PR 自身辅助脚本的提交会自动跳过，不触发空发客户端版本。
  - 如需让某次代码提交也不触发或纳入 Release PR，在提交或 PR 标题/正文中加入 `[skip release]` 即可。

### 手动兜底发版与本地打包

- **手动打标签发版**：在已包含对应 `CHANGELOG.md` 章节的 `main` 提交上执行 `git tag -a vX.Y.Z -m "AI Cleaner vX.Y.Z"` 并 `git push origin vX.Y.Z`，将直接触发 `Build and publish AI Cleaner`（`.github/workflows/release.yml`）完成测试、打包与发布。
- **重试发布**：在 GitHub Actions 的 `Build and publish AI Cleaner` 工作流中点击 **Run workflow**（`workflow_dispatch`），输入待发布的 `vX.Y.Z` 标签即可重试构建和发布。修正已发布的安装包时请发新版本。
- **本地预演 Tauri macOS 安装包**。见[构建、测试与运行](#构建测试与运行)。本地打包使用临时 Tauri 更新密钥和 ad-hoc 签名，生成 Universal DMG、ZIP、签名更新包和校验和。
- **下载三端 Tauri 预览包**。在 GitHub Actions 的 `Tauri installer preview` 运行记录中下载构建产物。工作流从各类安装包提取 Swift sidecar 并检查 JSON-RPC 握手。

### 配置发布签名

在 `apps/desktop` 运行 `npm run tauri -- signer generate --write-keys /安全目录/ai-cleaner-updater.key`。将私钥文件内容保存到 Actions Secret `TAURI_SIGNING_PRIVATE_KEY`，将密钥密码保存到 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，将 `.pub` 文件内容保存到仓库变量 `TAURI_UPDATER_PUBLIC_KEY`。备份私钥，后续发布继续使用同一密钥。

macOS 安装包统一使用 ad-hoc 签名，首次打开时可能需要在「系统设置 → 隐私与安全性」确认。Windows 安装包跳过 Authenticode，可能提示未知发布者，启用 Smart App Control 的设备可能拦截安装包。

正式构建将更新公钥嵌入客户端。发布工作流从签名更新包生成 `latest.json`，应用通过 `releases/latest/download/latest.json` 检查更新，并验证签名与公告版本是否匹配。

---

## 官网

- [AI Cleaner 官网](https://qiyuanjuzheng.github.io/ai-cleaner/)
- 站点源码位于 `site/`。在仓库根目录运行 `python3 -m http.server --directory site` 后，打开 `http://localhost:8000/` 预览。
- GitHub Pages 的发布源为 GitHub Actions。`main` 分支上的站点或发布工作流有变更时自动部署，也可从 Actions 手动运行 `Deploy AI Cleaner website`。
- 站点图标来自 `scripts/generate-icon.swift`。更新图标时，用该脚本生成 PNG，再缩放为 256 × 256，保存到 `site/assets/app-icon.png`。

---

## 项目结构

```text
ai-cleaner/
├── Package.swift                 # Swift Core 与 sidecar 构建目标
├── Sources/
│   ├── AICleanerCore/            # 扫描、规则、安全校验和用户数据存储
│   ├── AICleanerSidecar/         # aicleaner-core 的 JSON-RPC 服务
│   ├── CPlatformSupport/        # 平台系统调用
│   └── CSQLite/                 # 随包构建的 SQLite
├── Tests/                        # Swift Core 和 sidecar 的隔离测试
├── apps/desktop/
│   ├── src/                     # React + TypeScript 桌面界面
│   ├── src-tauri/               # Rust 宿主和应用内更新
│   └── e2e/                     # 桌面端与真实 sidecar 的端到端测试
├── clients/                      # 41 款内置客户端 Client Pack 规则包与翻译
├── community-plugins/            # 社区插件编写指南、示例插件与市场发布 CI 模板
├── protocol/                     # Client Pack、规则、JSON-RPC 契约与测试夹具
├── scripts/                      # 构建、打包和发布脚本
├── .github/workflows/            # 三端测试、打包与自动发布
└── site/                         # 官网
```

---

## 开源与商业授权

AI Cleaner 采用 **[GNU Affero General Public License v3.0（AGPL-3.0-only）](LICENSE)** 与 **[商业授权](LICENSE-COMMERCIAL.md)** 双重授权模式：

- **开源协议（AGPLv3）**：个人用户、学习研究及开源项目可依据 [LICENSE](LICENSE) 免费使用；如对本项目进行二次开发、对外分发或提供网络服务，须按 AGPLv3 要求以相同协议公开完整源代码。
- **商业授权**：如需将 AI Cleaner 嵌入、打包、二开或集成到闭源商业软件/专有服务中，豁免 AGPLv3 开源传染义务，请先获取商业授权，详见 [LICENSE-COMMERCIAL.md](LICENSE-COMMERCIAL.md)。
- **历史版本说明**：截至 `v1.8.0` 及之前已发布的版本仍遵循其原始发布时的 MIT License。
