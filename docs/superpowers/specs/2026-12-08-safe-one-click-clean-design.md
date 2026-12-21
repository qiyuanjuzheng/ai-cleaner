# 安心一键清理（低心智负担主流程）设计方案

- **日期**：2026-12-08
- **状态**：待审阅
- **关联模块**：`AICleanerSidecar`、`protocol/rpc-v1.schema.json`、`apps/desktop`（`Sidebar`、`SafeCleanView`、`ItemListView`、`BottomActionBar`、`TrashConfirmationModal`、`i18n`）

---

## 1. 背景与问题定义

当前 AI Cleaner 底层已经具备严格的安全护栏（仅移入系统废纸篓、`SafetyGuard` 硬保护、TOCTOU 快照校验、三级清理建议），但用户在实际使用时依然**不敢点一键清理**，核心痛点集中在两点：

1. **黑盒焦虑（「建议清理」里到底混了什么？）**：扫描完成后点击「勾选建议清理项」，底部只显示“已选 300 项 · 4.2 GB”和红色发光危险按钮（`btn-glow-danger`），弹窗里平铺数百条底层文件路径。用户无法一眼确认其中不包含正在用的聊天会话、登录态、项目配置或插件。
2. **界面过重、入口过多**：侧栏并列 7 个总览入口 + 十几个 AI 客户端；扫描完直接铺开环形图、三级分类条、6 个类别 Tab、搜索/排序菜单和数百条原始路径，心智模型偏“专业排障工具”，而非“可安心一键清理的工具”。

### 设计目标

- **双层渐进（Progressive Disclosure）**：保留全部现有深度功能（单客户端明细、项目空间、Skills & MCP、开发缓存、插件、已排除、多维筛选器等），但将**第一屏默认重构为极简「安心清理」概览**，把深度排查与进阶工具收进二级入口。
- **零黑盒、严丝合缝**：第一屏展示的安全大类卡片与实际一键清理集合**100% 同源**，绝不隐藏任何将被清理的条目；同时用本次扫描的真实数据明确承诺“绝对不会动什么”。
- **去恐惧化 + 轻量摘要确认**：纯安全清理使用温和主色视觉和轻量摘要确认弹窗（默认折叠具体文件路径）；一旦涉及 `reviewSuggested` 或 `notRecommended` 条目，自动升级为原有警示/高风险确认流程，安全护栏零削弱。

---

## 2. 信息架构与侧栏分层

### 2.1 侧栏结构与总览体积对齐（`Sidebar.tsx`）

本方案直接复用 `dev` 分支已落地的 **3 分区侧栏 + 折叠长客户端列表 + 底部紧凑工具坞** 布局（主清理区、AI 客户端区、底部插件/记录/已排除/检查更新工具坞），不新增额外折叠分区；仅将 `Sidebar.tsx` 的 `formatOverviewBytes` 升级为与 `SafeCleanView` Hero 严格同源：

- 顶层 `空间总览`（`allClients`）右侧体积徽标优先取 `sumSafeBuckets(reportSummary.safeBuckets).totalBytes`；旧版 sidecar 未返回 `safeBuckets` 时回退到 `recommendedSizeBytes ?? totalSizeBytes`。若为 0 且存在受保护数据则保持盾牌提示，若全为 0 则显示 `0 B`。

---

## 3. 第一屏「安心清理」概览与「全部明细」双视图

当侧栏选中 `一键清理`（`selection.kind === 'allClients'`）且扫描已完成时，主视图顶部提供轻量分段切换：

- **`安心概览`**（默认）：`SafeCleanView`
- **`全部明细`**：原有完整的 `ItemListView`（环形图、三级筛选、6 个类别 Tab、搜索、排序、分组、虚拟列表全部零改动保留）

> 注：点击侧栏具体某个 AI 客户端（`selection.kind === 'client'`）时，直接展示该客户端的 `ItemListView` 明细视图，不套用全局安心概览。

### 3.1 「安心概览」四块结构（`SafeCleanView.tsx`）

按自上而下顺序，控制在 1020×660 最小窗口下清晰可读、无横向溢出：

1. **顶部结论卡（Hero）**：
   - 若存在可安全清理条目：
     - 标题数值：大字展示当前已勾选安全大类的合计体积（如 **`可安全释放 3.42 GB`**）。
     - 副标题：覆盖 `N` 款 AI 客户端 · 共 `M` 项可自动重建文件 · 仅移入系统{trash}。
     - 主操作按钮（温和主色 `btn-glow-primary`，非红色）：**`安全清理 3.42 GB`**（若用户取消勾选了全部大类则禁用）。
   - 若无可安全清理条目（`safeBuckets` 为空）：
     - 展示清爽的“当前已很干净”空态卡，明确提示“没有发现需要清理的缓存、日志或过期临时文件”，并提供 `重新扫描` 与 `查看全部明细` 次级入口。

2. **「将要清理什么」安全大类卡片列表**：
   - 数据来自后端 `reportSummary.safeBuckets`，仅渲染 `itemCount > 0` 的大类，按固定顺序排列：`cache` → `logs` → `temporary` → 其余非空分类（如 `custom` / `sessions` 若被规则显式标为 `recommended` 也会如实展示，**绝不隐瞒**）。
   - 每个大类的固定人话文案（通过 `zh-CN.ts` / `en.ts` 维护）：
     - `cache`（**应用缓存**）：界面、脚本编译与渲染缓存，下次打开客户端自动重建，不影响登录与数据。
     - `logs`（**运行日志**）：历史运行记录与崩溃诊断日志，清理不影响任何功能。
     - `temporary`（**过期临时文件**）：安装更新残留与超过 7 天未修改的临时文件。
     - `custom`（**其他安全清理项**）：客户端规则标记为可安全清理的临时产物。
     - `sessions`（**可安全清理的临时会话缓存**）：仅包含规则明确标记为可安全清理的条目。
   - 每张卡片包含：
     - 左侧勾选框（每次新扫描完成后默认全选所有非空安全大类）。
     - 大类名称 + 一句话人话说明 + 涉及的前 3 个客户端名称/Logo（超出显示 `等 N 款`）。
     - 右侧体积（等宽数字）+ 项数 + 轻链接 **`查看明细 →`**（点击切换至「全部明细」并自动设置 `filter = { recommendation: 'recommended', category: bucket.category }`）。

3. **「绝对不会动」安全承诺条**：
   - 使用温和的护盾样式（`--surface-selected-recommended` + `--text-recommended` 图标，不刺眼），明确列出本次扫描中已被隔离保护的内容：
     - **聊天会话与历史记录**：若 `preservedSessionCount > 0`，显示 `保留 {count} 条聊天会话`；否则显示 `不触碰聊天会话`。
     - **登录态、API Key、主数据库与项目配置**：系统已自动锁定跳过。
     - **已安装插件、扩展与本地模型**：不在安全清理范围内。

4. **「需要你亲自决定」次级引导卡（仅当 `totalReviewSuggestedCount > 0` 时展示）**：
   - 柔和中性样式，不参与一键勾选：
   - 文案：例如“另外检测到 **`{size}`** 历史会话与按需清理项（共 `{count}` 项），未包含在上方一键清理中。”
   - 右侧轻按钮：**`逐项查看 →`**（切换至「全部明细」并自动设置 `filter = { recommendation: 'reviewSuggested', category: null }`）。

---

## 4. 去恐惧化清理链路与确认弹窗

### 4.1 安心概览的清理触发（无多余底部浮条）

- 在 `安心概览` 模式下，**不展示**底部浮动操作条 `BottomActionBar`（即使安全大类卡片默认全选），避免一扫完底部就弹出浮条造成视觉压迫。
- 点击 Hero 主按钮 **`安全清理 X.XX GB`** 的执行流程：
  1. 调用 `selection.apply({ scope: { kind: 'all' }, op: 'selectSafeBuckets', categories: enabledSafeCategories })`。
  2. 紧接着调用 `trash.preview()` 获取带 `confirmationToken` 的快照预览，打开 `TrashConfirmationModal`。
  3. 标记本次预览来源 `previewOrigin = 'safeOverview'`：
     - 若用户在确认弹窗中点击**取消**，调用 `selection.apply({ scope: { kind: 'all' }, op: 'clearAll' })` 清理本次临时选中态，回到干净的「安心概览」，不残留底部浮条。
     - 若用户点击**确认移入废纸篓**，执行现有 `trash.execute({ confirmationToken, acknowledgedRisk: false })`；成功后刷新扫描结果与 `safeBuckets`，底部展示轻量庆祝结果条与「查看清理记录」入口。

### 4.2 明细模式与单客户端视图的 `BottomActionBar` 三态视觉

在「全部明细」或单客户端视图手动勾选条目时，`BottomActionBar` 根据 `SelectionSummaryDTO` 自动呈现三种语义层级：

| 选中集合状态 | 判断条件 | 状态点颜色 | 主按钮样式 | 主按钮文案 |
|---|---|---|---|---|
| **纯安全项** | `!hasNotRecommended && !hasReviewSuggested` | 推荐绿（`RECOMMENDATION_FILL.recommended`） | `btn-glow-primary`（温和主色） | `安全移入{trash}` |
| **含按需清理项** | `!hasNotRecommended && hasReviewSuggested` | 审阅琥珀（`RECOMMENDATION_FILL.reviewSuggested`） | `btn-glow-review`（温和琥珀，使用 `tokens.css` 语义变量） | `移入{trash}` |
| **含高风险项** | `hasNotRecommended` | 风险红（`RECOMMENDATION_FILL.notRecommended`） | `btn-glow-danger`（现有红光危险态）+ `含高风险项` 徽标 | `移入{trash}` |

### 4.3 `TrashConfirmationModal` 双模式

根据 `preview.items` 自动判定模式，底层 `confirmationToken`、TOCTOU 过期刷新（`staleError`）、防误删逻辑全部复用：

- **模式 A：纯安全摘要模式**
  - **触发条件**：`preview.items.length > 0 && preview.items.every(item => item.recommendation === 'recommended')`（即同时满足 `!preview.hasNotRecommended` 且不含 `reviewSuggested`）。
  - **顶部**：温和安全盾牌图标（`--surface-selected-recommended` 底色 + `--text-recommended` 图标，替换原有的红圈）；标题 **`确认安全清理`**；副标题 `预计释放 {size}（共 {count} 项），全部移入系统{trash}`。
  - **摘要卡片**：
    - 按 `category` 分组展示本次清理的大类清单（大类名称、一句人话后果、项数、体积）。
    - 一行展示涉及的客户端列表（如 `涉及客户端：Cursor、Claude Code、Codex 等 4 款`）。
    - 绿色安心提示条：`不含任何聊天会话、登录态、配置或插件；所有文件仅移入系统{trash}，随时可还原。`
  - **折叠明细**：默认收起，按钮 **`查看全部 {count} 项文件路径 ▸`**；点击展开后复用现有的按客户端分组路径清单。
  - **底部按钮**：`取消` + 温和主色按钮（`btn-glow-primary`）**`确认移入{trash}`**。

- **模式 B：按需 / 高风险明细模式**
  - **触发条件**：`preview.items` 中包含任意 `reviewSuggested` 或 `notRecommended` 条目。
  - **行为**：保持现有完整按客户端分组明细默认展开；包含 `notRecommended` 时仍保留红色警示框、强制风险知情勾选框与 `btn-glow-danger` 红色确认按钮。

---

## 5. 数据契约与后端聚合（向后兼容 `protocolVersion: "1.0"`）

不新增 JSON-RPC 方法名（`apps/desktop/src-tauri/src/sidecar.rs` 的 `ALLOWED_METHODS` 无需变更），所有协议演进均为增量、向后兼容字段与已有方法枚举扩展，并同步更新四层（`protocol/rpc-v1.schema.json`、`Sources/AICleanerSidecar/`、`apps/desktop/src/rpc/types.ts`、`apps/desktop/src/rpc/client.ts`）：

### 5.1 `ReportSummaryDTO` 增量字段

```ts
export interface SafeBucketSummaryDTO {
  category: ScanCategory;
  itemCount: number;
  totalBytes: number;
  /** 按该客户端在此大类下占用字节降序排列的去重 clientId 列表 */
  clientIds: string[];
}

// ReportSummaryDTO 新增可选字段：
safeBuckets?: SafeBucketSummaryDTO[];
preservedSessionCount?: number;
```

- **Swift 聚合规则（`RPCWire.summary`）**：
  - `safeItems` 严格过滤：`item.recommendation == .recommended && item.isBulkSelectable && item.hardProtectionReason == nil`（与 `ScanItemSelection.selecting(..., recommendation: .recommended)` 规则完全一致）。
  - 按 `item.category` 聚合 `itemCount`、`totalBytes`（整数字节和）及按客户端字节降序排列的 `clientIds`，按固定顺序 `cache`、`logs`、`temporary`、`custom`、`sessions`、`protectedData` 过滤非空项输出。
  - `preservedSessionCount`：统计 `report.allDisplayedItems` 中 `item.category == .sessions && !(item.recommendation == .recommended && item.isBulkSelectable && item.hardProtectionReason == nil)` 的数量。

### 5.2 `SelectionSummaryDTO` 增量字段

```ts
// SelectionSummaryDTO 新增可选字段：
hasReviewSuggested?: boolean;
```

- **Swift 计算规则（`CleanupSelectionSummary` / `RPCWire.selection`）**：
  - `hasReviewSuggested = items.contains { $0.recommendation == .reviewSuggested }`。

### 5.3 `selection.apply` 新增操作 `selectSafeBuckets`

- **请求参数**（同步写入 `protocol/rpc-v1.schema.json`，保持 `additionalProperties: false`）：
  - `op: "selectSafeBuckets"`
  - `categories?: ScanCategory[]`（在 `selectSafeBuckets` 时必填，允许空数组表示清空）
- **Swift 执行规则（`SidecarServer.swift`）**：
  - 将当前选择集替换为 `scope.all` 中满足 `item.recommendation == .recommended && item.isBulkSelectable && item.hardProtectionReason == nil && categories.contains(item.category)` 的所有条目 ID。
- **旧版 Sidecar 降级**：
  - 若前端收到的 `reportSummary.safeBuckets` 为 `undefined`（例如连接旧版 sidecar），自动将默认首屏回退为「全部明细」，不阻塞任何功能。

---

## 6. 样式、国际化与测试策略

### 6.1 样式与国际化约束

- **零原始颜色**：所有新增样式（包括 `btn-glow-review`、安全大类卡片、安全承诺条、侧栏折叠区）必须严格使用 `apps/desktop/src/styles/tokens.css` 的语义变量与 `color-mix(...)`，确保 `light` / `dark` / `system` / `kiroween` 四套主题和谐一致，通过 `no-raw-colors.test.ts`。
- **响应式**：在 `1020×660` 最小窗口下无截断、无横向滚动条，通过 `layout.test.ts`。
- **全量双语**：所有新增 UI 文案（侧栏名称、大类名称与人话说明、安全承诺条、轻量确认弹窗、三态按钮）同步写入 `zh-CN.ts` 与 `en.ts`，通过 `bilingualViews.test.tsx` 验证英文模式下零 CJK 残留。

### 6.2 验证与测试矩阵

1. **Swift Sidecar 集成测试（`Tests/AICleanerSidecarTests/SidecarFlowTests.swift`）**：
   - 验证 `reportSummary.safeBuckets` 聚合结果与 `selection.apply(op: "selectSafeBuckets")` 选中条目总项数、总字节数严格相等。
   - 验证 `preservedSessionCount` 正确统计非一键清理的会话数量。
   - 验证 `SelectionSummaryDTO.hasReviewSuggested` 在纯安全 / 含按需 / 含高风险三种选中态下的准确性。
   - 验证 `selectSafeBuckets` 永远不会选中硬保护项、`notRecommended` 项或 `isBulkSelectable == false` 项。
2. **协议契约测试（`apps/desktop/src/rpc/protocol.test.ts`）**：
   - 验证 `rpc-v1.schema.json` 对 `selectSafeBuckets`、`safeBuckets`、`preservedSessionCount`、`hasReviewSuggested` 的合法/非法 payload 校验。
3. **前端单元与双语测试（Vitest）**：
   - `SafeCleanView.test.tsx`：大类卡片渲染、取消勾选大类后主按钮数值联动、点击「查看明细」下钻筛选、点击「逐项查看」跳转按需清理、空态表现。
   - `TrashConfirmationModal.test.tsx`：纯安全摘要模式默认折叠路径、展开路径明细、含 `reviewSuggested` 自动切模式 B、含 `notRecommended` 保持红框与强制知情勾选。
   - `BottomActionBar.test.tsx`：纯安全（安心主色）、含按需（温和琥珀）、含高风险（红色危险）三态渲染。
   - `Sidebar.test.tsx`：「更多工具」默认折叠、展开持久化、导航至折叠子项时自动展开。
   - `bilingualViews.test.tsx`：补充「安心概览」与纯安全确认弹窗英文零 CJK 校验。
4. **全量门禁**：
   - `python3 scripts/generate-built-in-rules.py --check`
   - `swift test`
   - `cd apps/desktop && npm run typecheck && npm test && npm run build`
