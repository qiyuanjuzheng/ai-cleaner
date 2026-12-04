## [Unreleased]

## [v2.4.0] - 2026-12-04

### 新增

- AICL-56: 为客户端插件页增加分类筛选 (#119)

## [v2.3.2] - 2026-12-04

### 修复

- **rules**：修正 pi npm 包名、codex brew 类型与 ollama 重复 cask (#115)

## [v2.3.1] - 2026-12-03

### 修复

- AICL-54 修复更新弹窗日志截断和滚动 (#111)
- **core**：ignore build and dependency artifact heuristics in repo worktrees (#112)
- AICL-53 将通用引擎中的客户端特判迁移到 Client Pack (#109)

## [v2.3.0] - 2026-12-03

### 新增

- **core**：活跃会话守卫契约（SessionActivityGuard）——扫描期归属 client 判定活跃会话目录（受管标记 + 24h 活跃窗口 + 归属登记表），默认排除出清理清单并置灰，保留「我了解风险，仍要清理」显式覆盖；进程锁在清理前复核拦截并计入统计 (AICL-52)
- **clients**：`clients/multica/` 内置活跃判定读取 `.task_lock`、`.managed_env.json` 标记和工作区任务登记表。其他内置客户端可复用通用的标记与时间窗口探测。
- **desktop**：守卫条目徽标与清理记录守卫统计（保护 N 个 / 含用户显式覆盖 N 个 / 进程锁拦截 N 个）

### 新增

- **core**：活跃会话守卫契约 + Multica client 内置活跃判定 (AICL-52) (#108)
- add Project Space overview with cross-client grouping and worktree discovery (#107)
- enable FTS5 and add Pro extension points (#102)

### 修复

- **windows**：bundle MSVC CRT DLLs, drop native menu bar, and recover from mid-scan sidecar exit (#106)
- **desktop**：optimize large-list responsiveness and eliminate selection re-render flash (#104)

### 优化与变更

- **macos**：Developer ID 签名与公证支持（凭据自动检测，AICL-40） (#101)

## [v2.2.0] - 2026-12-03

### 新增

- Feat/in repo ai worktree cleanup (#99)

### 修复

- **desktop**：整理会话分组头部操作区与体积列布局 (AICL-48) (#97)

### 优化与变更

- stabilize Windows worktree checks (#100)

## [v2.1.1] - 2026-12-02

### 修复

- AICL-46 修复项目会话分组并支持整组排除 (#96)
- Feat/plugin registry icons (#94)

## [v2.1.0] - 2026-12-02

### 新增

- cache and render pre-install and extension plugin logos (#93)

### 优化与变更

- extract WorkDaddy into official community plugin registry (#91)

## [v2.0.0] - 2026-12-02

### 破坏性变更

- **license**：切换为 AGPL-3.0-only + 商业双授权 (#90)

### 新增

- show built-in client packs in Plugins view with enable/disable toggles (#89)
- unify built-in clients into client packs and data-drive /tmp signatures (#88)
- **plugins**：add declarative Client Pack v1 plugin system (Phase 1) (#86)

## [v1.8.0] - 2026-12-01

### 新增

- **codex**：scan Documents/Codex chat workspaces and associate with sessions (#84)

## [v1.7.0] - 2026-12-01

### 新增

- support dynamic task workspaces, safe git worktree cleanup, and… (#81)

## [v1.6.0] - 2026-11-30

### 新增

- **desktop**：启动后延迟静默检查更新，发现新版本才弹窗 (#76)
- Feature/uninstall ai client (#75)

## [v1.5.1] - 2026-11-30

### 修复

- **desktop**：修复更新提醒拿不到当前版本号的 serde 字段命名根因 (#73)

## [v1.5.0] - 2026-11-30

### 新增

- **desktop**：项目会话分组支持展开/收起整个列表 (#71)
- Feature/desktop i18n (#70)

## [v1.4.0] - 2026-11-30

### 新增

- Feature/uninstall ai client (#68)

### 修复

- **desktop**：更新弹窗只展示用户关心的变更，剥离 markdown 与发布页噪音 (#66)

## [v1.3.0] - 2026-11-30

### 新增

- **desktop**：会话分类默认按项目分组 (#64)
- Feature/uninstall ai client (#63)

## [v1.2.0] - 2026-11-30

### 新增

- **desktop**：更新弹窗展示版本间变更说明 (#61)
- **desktop**：落地动效审查建议（会话展开、列表退场、趋势图过渡） (#60)

## [v1.1.0] - 2026-11-30

### 主题系统与动效重设计
- **主题**：新增浅色/深色/跟随系统与 Kiroween 主题；主题面板提供预览卡片，原生菜单「外观」支持单选切换，macOS 窗口外观随主题同步，选择经设置持久化
- **主题过渡**：圆形扩散揭示与 Kiroween 召唤过渡，不支持时降级为交叉淡入淡出，开启「减少动态效果」时直接切换
- **动效**：统一动效令牌，新增 Presence 进出场、视图切换、列表行进出场、CountUp 数字滚动与扫描/清理动画；窗口隐藏时暂停动画，动效仅使用白名单属性
- **Kiroween 装饰**：官方 Kiro 标识幽灵、扫描轨道装饰、清理幽灵迸发与主题卡片迷你预览动画；每年 10 月 25 日至 12 月 15 日最多弹出一次季节邀请
- **布局**：磁盘底栏常显、响应式控制栏、路径中间省略、悬停显示行操作、紧凑仪表头、列表按 Dock 留白，1020×660 最小窗口下不溢出
- **扫描**：客户端跑马灯按 Core 真实量出顺序（`measuredSeq`）播放

### 新增

- 新增客户端收敛为纯数据：品牌表改为生成物 (#56)
- Feature/kiro theme (#57)

## [v1.0.3] - 2026-11-28

### 修复

- 修复后台闲置后扫描结果失效 (#54)

## [v1.0.2] - 2026-11-28

### 修复

- 修复 AI 客户端侧栏长列表无法滚动 (#52)

## [v1.0.1] - 2026-11-27

### 修复

- **desktop**：register updater plugin only when configured (#48)
- 修复各页面标题区域无法滚动 (#47)

## [v1.0.0] - 2026-11-27

### 新增

- AICL-40：切换三端 Tauri 发布和应用内更新 (#44)
- **desktop**：Tauri 2 三端统一前端与 Rust 宿主功能对齐 (AICL-39) (#43)
- **rules,safety**：Windows 与 Linux 规则包及 SafetyGuard 平台护栏（AICL-37 / AICL-38） (#42)
- AICL-36: Core 筛选勾选与 sidecar 清理主链路 (#41)

### 优化与变更

- AICL-35: Core 三端平台适配与系统回收站 (#40)
- AICL-34 将内置清理规则迁移为平台清单 (#39)
- AICL-33 跨平台探针：Windows/Linux 构建测试、体积实测与 Tauri 空壳 sidecar (#37)

## [v0.4.0] - 2026-11-26

### 新增

- AICL-27 实现按项目查看、保护和清理 AI 会话 (#30)
- AICL-28 在侧栏底部固定显示启动磁盘用量 (#32)

### 优化与变更

- AICL-27 项目会话分组头支持一键全选本组 (#35)
- AICL-30 扫描页改版（第一版）：步骤条 + 客户端发现卡片 + 实时统计 (#34)
- AICL-29 固定清理记录顶栏并分页浏览 (#31)

## [v0.3.2] - 2026-11-25

### 修复

- AICL-25 修复切换到未归属临时项时的窗口溢出 (#28)
- AICL-24: 修复控制栏筛选菜单按钮的居中与点击反馈 (#27)

## [v0.3.1] - 2026-11-25

### 优化与变更

- AICL-23: 用原生 AppKit NSTableView 替换清理列表实现真正 Cell 复用与 5,000+ 条流畅滚动 (#25)

## [v0.3.0] - 2026-11-25

### 新增

- 支持应用内更新与弹窗更新日志 (#23)

## [v0.2.1] - 2026-11-25

### 优化与变更

- AICL-20: 为全量 AI 客户端压缩会话归档与关联产物补齐会话标题溯源 (#22)
- AICL-21: 「移入废纸篓趋势」改名「清理记录」并修复完成提示跳位重播与单日柱状图对齐 (#20)
- AICL-22: 按需清理开放一键全选/取消本组并保留 /tmp 防误删边界 (#19)

## [v0.2.0] - 2026-11-25

### 新增

- AICL-15: 接入 Release PR 自动发版流程与合并后自动构建发布 (#15)
- AICL-14: 支持 /tmp 分层扫描与清理（AI 特征精准归类 + 未归属项仅手选） (#13)
- AICL-13: 支持清理条目右键排除、查看已排除列表及恢复 (#12)

### 修复

- AICL-14: 修复 macOS 15 CI 下离屏 NavigationSplitView fittingSize 测试失败 (#14)
- AICL-10 恢复环中心数字滚动 (#9)

### 优化与变更

- AICL-17: Pause animations by real window visibility instead of focus … (#17)
- AICL-18: 清理完成后取消自动全量重扫，改为原位扣减并实时刷新列表 (#18)
- AICL-11 在待清理会话列表中显示会话标题 (#10)

## [v0.1.0] - 2026-11-25

### 新增

- **多客户端可视化扫描**。内置 31 款 AI 客户端规则，覆盖 Claude Code / Desktop、Cursor、Codex、ChatGPT Desktop、OpenCode、Windsurf、Zed、Trae、Ollama、LM Studio、Cherry Studio、豆包、通义灵码、Kimi 和腾讯元宝等。支持添加自定义扫描目录，并优先展示本机已安装客户端的实际应用图标。
- **分级清理与旧会话逐条手选**。扫描结果按「建议清理 / 按需清理 / 不建议清理」展示。超过 14 天未活跃的会话及归档会话必须逐条勾选，所有批量勾选入口均会跳过这些条目。可解析的 JSONL 会话会显示项目名和首条提问摘要。
- **凭据与主数据库保护**。普通和强制清理均拦截已知登录凭据、密钥、客户端主数据库及其 `-wal`、`-shm`、`-journal` 附属文件。可解锁的模型权重、插件等高风险项需要两次确认。
- **废纸篓恢复与清理趋势**。选中的条目移入系统废纸篓，可在 Finder 中使用「放回原处」。应用提供累计与单日的「已移入废纸篓」趋势及客户端排行。
- **原生 macOS 界面**。支持浅色、深色和跟随系统外观。在待扫描首页点击居中 Logo，或按 `⌘R`，即可开始只读扫描。
