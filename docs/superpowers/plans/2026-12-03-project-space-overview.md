# 项目空间实施计划

> 分任务实现时使用 `subagent-driven-development` 或 `executing-plans`，在每个任务内完成回归验证。开始改代码前，从选定的基线建立独立工作树并验证基线。

**目标**　扫描结束后，从侧栏「项目空间」按本地项目查看会话、任务目录和 Worktree，并在同一页面进入「全部 Worktree」。

**架构**　Swift Core 生成一次扫描内的项目归属索引。Sidecar 从当前有效报告构建视图，继续持有清理选中状态和保护检查。React 负责导航和展示，复用既有 Worktree 视图和确认流程。

**技术栈**　Swift 6、JSON-RPC 2.0、Tauri 2、React 19、TypeScript、Vitest、Playwright。

**设计**　[项目空间总览设计](../specs/2026-12-03-project-space-overview-design.md)

## 共同约束

- 使用现有扫描范围和平台路径规则。仅从已知工作区和现有扫描目录取证，拒绝跨越符号链接、重解析点和扫描边界的归属探测。归属只用于展示和扩大显式保护的覆盖范围，不能将文件变为可清理目标。
- JSON-RPC 保持 `1.0`，项目空间通过新增方法及新增 scope 接入。旧会话项目 ID 和已有调用继续有效。用户操作只接受当前扫描的项目 ID 和条目 ID。
- 复用文件快照、风险确认、路径级保护和系统废纸篓或回收站。测试使用隔离目录和测试替身。界面使用现有设计令牌和 i18n，中英文与 `1020×660` 一并验证。

## 任务一　确定项目归属

**文件**　新增 `Sources/AICleanerCore/Services/ProjectSpaceIndex.swift` 和 `Tests/AICleanerCoreTests/ProjectSpaceIndexTests.swift`。接入 `ScanEngine.swift`、`RepoWorktreeScanner.swift`、`GitWorktreeService.swift` 和 `Models/CleanableItem.swift` 中的 `ScanReport`。

- [ ] **先写回归用例。** 在隔离目录中创建同一仓库的根目录和子目录、仓库外的 linked Worktree、同一远端的两个独立 clone、嵌套仓库和子模块，以及两个互为父子的非 Git 工作区。加入证据冲突的会话、带唯一会话关联的任务目录和无会话的 Worktree。断言同仓库共享标识、独立 clone 和嵌套仓库分别归属、冲突进入未识别、非 Git 父子分别归属。断言不可访问或越界的工作区只按已有可信证据显示。
- [ ] **验证测试先失败。** 运行 `swift test --filter ProjectSpaceIndexTests`。用例应暴露跨路径合并和保守回退尚未实现。
- [ ] **实现扫描索引。** 定义 `ProjectSpaceID`，本地 Git 项目使用规范化后的已验证共享 Git 管理目录，普通工作区使用规范化绝对路径，另设未识别分组。`ProjectSpaceIndex` 提供按条目 ID 查询归属和按项目查成员的接口，并保存展示路径和已验证的 checkout 路径。对每个唯一已知工作区做一次有界向上探测，在最近的 Git 根停下。复用 Worktree 双向登记校验，单独验证子模块管理目录与 checkout 的关系。普通 `.git` 目录的识别与是否拥有 `worktrees/` 分开处理。证据缺失或冲突时按设计回退。缓存解析结果并随扫描报告返回，避免每次打开界面都访问文件系统。
- [ ] **验证。** 运行 `swift test --filter 'ProjectSpaceIndexTests|ProjectSessionTests|RepoWorktreeScannerTests|GitWorktreeServiceTests'`。检查取消扫描仍可及时结束，既有 Worktree 条目和安全分级仍可通过现有用例。

## 任务二　生成项目列表和详情

**文件**　在 `ProjectSpaceIndex.swift` 所在目录新增 `ProjectSpaceSummary.swift`，扩充 `ProjectSpaceIndexTests.swift`。接入 Sidecar 的 `Session`、`refreshSession` 和 `RPCWire.swift`。

- [ ] **先写回归用例。** 构造同路径重复条目、覆盖子文件的 Worktree 目录、同前缀但无包含关系的目录、受保护项和需手动确认的条目。断言总占用按路径并集计量，建议清理体积只在符合资格的条目内去重，同前缀目录不被误抑制。断言一棵 Worktree 在项目详情和全部 Worktree 使用同一条目 ID。
- [ ] **验证测试先失败。** 运行 `swift test --filter ProjectSpaceIndexTests`，新加入的统计断言应暴露缺失行为。
- [ ] **实现从有效报告派生统计。** 使用原始证据建立归属，再以应用排除和保护后的有效条目计算列表。沿用平台路径等价与祖先判断，按路径深度优先处理父目录，并仅在目录确实覆盖候选条目时跳过后代。按 `recommendation == .recommended`、`isBulkSelectable` 和无硬保护筛出建议清理集合，再独立计算占用。重复路径的展示复用当前扫描的稳定代表条目，Worktree 代表以现有 Worktree 数据源为准。将项目按总占用降序排列，同值按名称和路径稳定排序。详情按会话、任务目录和 Worktree 分组，沿用本地化 DTO。
- [ ] **验证。** 运行 `swift test --filter ProjectSpaceIndexTests`，并确认清理或排除条目后，项目统计从修订后的报告重新生成。

## 任务三　贯通项目保护

**文件**　修改 `Sources/AICleanerCore/Services/ProjectProtectionStore.swift`、`Models/ProjectSession.swift`、`Services/TrashCleaner.swift`、`Uninstall/UninstallPlanner.swift`、`Uninstall/UninstallExecutor.swift` 和 `Sources/AICleanerSidecar/SidecarServer.swift`。在 `ProjectSpaceIndexTests.swift`、`UninstallTests.swift`、`SidecarFlowTests.swift` 验证失败关闭和执行前复核。

- [ ] **先写回归用例。** 预存一个旧工作区保护，归并后兄弟工作区仍可按自身规则勾选。开启项目级保护后，同项目会话和外部 Worktree 都被锁定，关闭后旧保护仍生效。分别测试预览之后开启保护、保护文件损坏、无扫描会话时卸载。断言执行前拒绝受保护文件，测试替身未收到移入废纸篓调用。
- [ ] **验证测试先失败。** 运行 `swift test --filter 'ProjectSpaceIndexTests|UninstallTests|SidecarFlowTests'`，新断言应暴露现有工作区保护无法表达项目级保护的缺口。
- [ ] **实现追加式存储和联合判定。** `ProjectProtectionStore.load()` 和 `save(_:)` 保留旧工作区格式。在同一存储服务内单独原子保存项目级保护，记录项目标识和可信 checkout 路径。扫描将现有路径级 `ProjectLocationMatcher` 与项目归属合并，以二者的并集阻止清理。部分保护状态依据项目成员与旧保护的交集计算。Sidecar 保存保护后失效化清理预览并剔除已保护的选中条目。`TrashCleaner` 执行前严格重读两类保护。卸载计划及执行将项目保护纳入现有相交路径检查，在存在保护时继续遵循现有用户数据和凭据层级的整体保护，覆盖尚未扫描的情况。存储无法读取时沿用现有失败关闭处理。
- [ ] **验证。** 运行上一条测试命令。确认关闭项目保护时，旧存储文件和旧保护仍可读取，报告与执行使用同一保护口径。

## 任务四　扩展 RPC 并接入页面

**文件**　修改 `protocol/rpc-v1.schema.json`、`protocol/fixtures/rpc-v1-samples.json`、`Sources/AICleanerSidecar/SidecarServer.swift`、`Sources/AICleanerSidecar/RPCWire.swift`、`apps/desktop/src-tauri/src/sidecar.rs`、`apps/desktop/src/rpc/types.ts`、`client.ts`、`protocol.test.ts`、`apps/desktop/src/App.tsx`、`components/Sidebar.tsx` 和 `i18n/messages/{zh-CN,en}.ts`。新增 `apps/desktop/src/views/ProjectSpaceView.tsx`，复用 `WorktreesView.tsx`。在 `SidecarFlowTests.swift`、`App.test.tsx` 和 `i18n/bilingualViews.test.tsx` 覆盖端到端的状态链路。

- [ ] **先覆盖数据合同。** 新增 `projectSpace.list` 请求 `{scanId}` 和 `projectSpace.setProtection` 请求 `{scanId, projectId, enabled}`。列表返回项目标识、展示路径、`identifiedBytes`、`recommendedBytes` 和保护状态 `none | partial | full`。已有 `items.query` 与 `selection.apply` 接受 `{kind: 'projectSpace', projectId}` scope，分别查询详情和执行单条勾选。复用 `CleanableItemDTO`，在查询结果中通过可选 `projectSpaceKind` 区分 `session | taskWorkspace | worktree`。合同测试拒绝未知字段、无效 ID、旧扫描会话和跨项目勾选。未识别分组可查详情，保护变更拒绝该分组。
- [ ] **先覆盖页面流程。** 通过标签「项目空间」进入，详情勾选一棵 Worktree，切到「全部 Worktree」确认同一条目仍选中，清理预览只列一次。确认无结果时仍可进入「全部 Worktree」管理额外扫描目录，保护切换后选中数更新，英文模式和最小窗口可用。
- [ ] **验证用例先失败。** 运行 `swift test --filter SidecarFlowTests` 和 `npm --prefix apps/desktop test -- src/rpc/protocol.test.ts src/App.test.tsx src/i18n/bilingualViews.test.tsx`。新增断言应暴露方法、scope 或入口尚未接入。
- [ ] **实现合同与界面。** 同步 schema、Sidecar 路由、Rust 白名单和 TS 签名，项目 scope 使用当前报告的有序条目与现有分页机制。项目 ID 比较按服务端索引处理。App 将侧栏 Worktree 入口替换为「项目空间」，英文使用 `Project Space`。项目页顶部进入「全部 Worktree」，将现有组件接到该入口，保留分组、筛选和代码目录配置。项目详情与 Worktree 视图使用同一 selection revision，所有勾选从 App 现有风险确认和清理入口进入。响应通过 scan ID 和 report revision 对齐，忽略过期页请求。
- [ ] **验证。** 重跑新增合同和页面用例，确认旧 `projects.*`、Worktree 查询和选中用例继续通过。

## 任务五　验证真实扫描流程

**文件**　在 `apps/desktop/e2e/desktop.e2e.spec.ts` 添加项目空间场景，使用现有 sidecar 测试桥接及隔离目录。

- [ ] 构造 Codex 根目录会话、Claude Code 子目录会话和另一客户端的仓库外 Worktree。通过正常扫描入口确认一个项目、三个来源、去重统计和受保护项不可勾选。另验同名独立 clone、归属待确认的 Worktree、现有代码目录配置及项目详情和「全部 Worktree」之间的选中同步。
- [ ] 在仓库根目录运行 `python3 scripts/generate-built-in-rules.py --check`、`swift test` 和 `swift build --product aicleaner-core`。
- [ ] 在 `apps/desktop` 运行 `npm run typecheck`、`npm test`、`npm run build`、`npm run test:e2e`，在 `apps/desktop/src-tauri` 运行 `cargo test`。确认跨平台 CI 按现有矩阵运行，核对未验证的平台和环境限制。
