# Client Pack 能力与迁移记录

Client Pack v1 通过 `clients/<id>/manifest.json` 声明内置配置。第三方包使用相同的 v1 schema。构建内置目录时运行 `scripts/generate-built-in-rules.py`，安装第三方包时由 Core 复核，并可提前运行 `scripts/validate-client-pack.py <目录>`。新增字段均可省略。旧包沿用原有规则和元数据回退。依赖新字段的包应在发布时用 `minCoreVersion` 声明支持这些字段的最低 Core 版本。

## 声明字段

| 字段 | 范围和默认值 | 约束与验证 |
| --- | --- | --- |
| `projectSpaceHints` | 内置及独立 client。缺省为空。内置线索可识别不同客户端报告的同一个工作区，第三方线索用于该包所属客户端的条目。 | 最多 8 条。按不区分大小写的路径段匹配已扫描证据。`workspaceContainer` 按前缀找到容器，其下第 `containerDepth` 层为分组根，范围 1–4，默认 1。可选 `stripTrailingHexHash` 默认为 false，可选 `bareRepositoryComponent` 要求先验证真实 Git 注册。`dateBucket` 匹配指定父目录后紧跟的 `YYYY-MM-DD` 形状，仅影响类型。 |
| `tempLockMarkers` | 内置及独立 client。缺省为空。按照顶层临时项归属选择，在该项及其后代检查精确名称。 | 最多 16 个 2–64 位 ASCII 名称，只允许字母、数字、点、下划线和连字符，至少含一个字母或数字。比较时忽略大小写，存在即保护。扫描及回收前使用同一判定。 |
| `sessionMetadata` | 内置、独立 client 和扩展包的新增规则。缺省时沿用通用 JSON/JSONL 预览及现有索引匹配回退。 | `artifact` 支持 `imageCache`、`fileSnapshot`、`debugLog`、`temporaryDirectory`、`runtime`。前两种对 UUID 目录记录精确归属，调试日志使用 UUID 命名的 `.txt`；其余策略提供显示关联。目录策略可用 `workspace` 或 `nestedTranscripts`。不透明文件可用 `indexedFile` 声明点开头的后缀及 1–64 字符的无标题标签，无需读取二进制。 |
| `sessionIndexAdapter`、规则内的 `directoryAdapter` 和 `artifactAdapter` | 仅内置。缺省时使用共有读取流程。 | 由 `crates/aicleaner-core/src/scan/sessions.rs` 内的内置会话适配器实现，通过只读索引、目录预览和产物预览接口接入。运行时安装包和社区校验均拒绝这些入口。 |
| `workspaceCompletion` | 仅内置 `taskWorkspaces`。缺省时沿用未确认完成的工作区提示和选择限制。 | 必须引用 `anyMarkers` 中的精确名称。按 `titleKeys` 的顺序匹配 JSON 属性，最多读取 16 KiB。Git 状态和清理复核继续独立执行。 |
| `sharedTempLockMarkers`、`encodedProjectNameMarkers` | 仅内置。缺省为空。 | 前者沿用临时锁名称校验，覆盖目录归属不确定及共享运行时的条目。后者最多 8 个有序名称段，用于提炼已有编码路径的显示名。 |
| `clientDataProtection` | 仅内置。缺省为空。与扫描画像、启用状态和插件目录独立加载。 | `homeCleanupRoot` 保护主目录下的精确根，`homeProtectedSubtree` 保护主目录下的子树。平台根按 Windows AppData / LocalAppData 和 Linux XDG 实际位置解析，沿用客户端根、会话容器及可显式覆盖子树原有规则。每个清单最多 64 项。`configName` 和 `databaseName` 沿用原有全局精确文件名保护，主库同时覆盖 `-wal`、`-shm` 和 `-journal`；其余条目使用安全的相对路径。 |
| `inventory` | 内置、独立 client 和扩展包。缺省为空。按 `macos` / `windows` / `linux` 声明只读 Skills 根目录与 MCP 配置文件。 | 每个平台最多 16 项，路径复用对应平台的根占位符与安全相对路径校验且禁止 `*` 通配符。`skillsRoot` 末级目录名忽略大小写必须为 `skills`；`mcpConfig` 扩展名须与 `format`（`json` / `jsonc` / `toml`）匹配、避开凭据与数据库文件名黑名单，且 `servers` 定位表达式每项最多含一个 `*`。未验证本地包仅只读展示。 |

扩展包可以追加自己的扫描规则和允许的会话声明。扩展规则不进入卸载计划。社区包的裸仓和临时目录线索只能处理扫描规则已获准访问的路径，不能扩大文件系统访问范围；卸载仍依赖规则白名单和原有信任分级。

## 审计与回归

| 入口 | 迁移结果与保留的通用行为 | 回归 |
| --- | --- | --- |
| 项目空间和代码扫描 | Multica 的容器、共享仓库和 Codex 的日期目录由清单提供。核心通过真实 Git 注册合组，对工作树与条目去重，并应用项目级和旧工作区保护。 | `ProjectSpaceIndexTests`、`ProjectSpaceProtectionTests`、`RepoWorktreeScannerTests`，以及第三方样例的两级归组与独立客户端归属。 |
| 扫描和会话 | 移除按客户端 ID 和规则 ID 的分派。保留标题优先级、精确 ID 冲突处理、文件名回退和 `promptExtraction`。SQLite、历史 JSON/YAML 和专用目录读取器随内置客户端维护；通用引擎继续识别转录格式和通用 Git/任务路径形状。 | `SessionTitleAssociationTests`、`SessionScanningTests`、`TaskWorkspaceScanAndTrashTests`，以及第三方快照按精确 UUID 关联标题和工作区。 |
| 临时目录和清理 | Multica 的 `.task_lock` 作为共享占用标记保护旧目录。Multica 活跃会话继续使用该客户端的活动守卫。Electron 单实例标记、系统文件锁、属主、节点类型和快照复核由公共逻辑执行。`magpie-`、`cline-`、`roo-code-` 保留为没有内置包时的通用「其他 AI 临时项」兜底。 | `TempDirectoryScannerTests`、`TrashCleanerTests` 验证归属范围、未归属目录、旧锁和扫描后出现的锁。 |
| 路径保护和卸载 | 客户端路径从原有主目录及平台名单按原值迁入内置清单。核心统一实施系统、用户目录、凭据与链接保护。卸载计划继续使用已验证的路径、固定命令模板和原有清理层级。 | `SafetyGuardTests`、`PlatformSafetyGuardTests`、`UninstallTests`、`UninstallRPCTests` 验证精确根与后代、相邻路径、平台别名和卸载层级。 |
| Sidecar 和桌面 UI | 分组、项目类型、受保护状态和客户端标识仍通过已有 DTO 传输。首页的精选客户端图标只用于展示，品牌和本地化目录继续由内置清单生成。 | `SidecarFlowTests` 验证分组、选择、清理预览和插件重载。 |

本地验证可运行 `cargo test --locked`、`python3 scripts/generate-built-in-rules.py --check` 和 `python3 scripts/test_validate_client_pack.py`。Rust 套件用隔离的模拟平台目录覆盖 Windows 和 Linux 的路径语义，真实平台构建及设备行为由 CI 验证。
