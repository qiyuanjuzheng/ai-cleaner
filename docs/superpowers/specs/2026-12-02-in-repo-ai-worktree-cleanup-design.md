# AI 仓库内 Worktree 残留清理（Phase 1）设计文档

- **日期**：2026-12-02
- **状态**：待审阅
- **关联能力**：`GitWorktreeService`、`ScanEngine`、`TrashCleaner`、`ClientPackLoader`、`ProjectProtectionStore`

---

## 1. 背景与目标

AI Cleaner 现有 `taskWorkspaces` 规则与 `GitWorktreeService` 已覆盖 6 款客户端的**集中式全局 worktree 目录**（Codex `~/.codex/worktrees`、Cursor `~/.cursor/worktrees`、Windsurf `~/.windsurf/worktrees`、OpenCode `~/.local/share/opencode/worktree`、Multica `~/multica_workspaces*`、T3 Code `~/.t3/worktrees`），并在移入废纸篓后自动执行 `git --git-dir <common> worktree prune`。

但以 **Claude Code**（`<repo>/.claude/worktrees/<name>`）为代表的一类 AI 编程工具会将隔离 worktree 直接创建在**用户代码仓库内部**。这类目录往往带有独立的 `node_modules` 或构建产物，长期累积占用数 GB 空间，但当前版本无法发现。

### Phase 1 目标

1. **零配置发现仓库内 AI Worktree**：复用单次扫描已解析出的项目路径与主仓库线索，不扫描 `~` 或全盘，不触发 macOS TCC 隐私弹窗，不触碰 iCloud/OneDrive 云盘占位文件。
2. **数据驱动且原生支持插件**：在 `client-pack-v1` 顶层新增可选字段 `repoWorktreePaths`（与 `tempSignatures` 完全对称），内置客户端与社区插件（`kind: "client"` / `"extension"`）均可声明并受相同白名单规则约束。
3. **零误伤边界**：仅识别明确带 AI 客户端标识的仓库内相对路径（如 `.claude/worktrees`），且条目必须同时通过主仓 `.git/worktrees/` 登记与 `GitWorktreeService` 合法 linked worktree 校验，绝不误伤开发者手动创建的 `.worktrees/` 或普通源码目录。
4. **未合并/未推送提交探测**：为 `GitWorktreeService` 新增只读 `hasUnmergedCommits` 检测（同时惠及现有 6 个集中式 `taskWorkspaces` 规则），在 UI 安全说明中醒目提示并强制逐条手动勾选。
5. **RPC 协议零破坏**：复用既有 `CleanableItem`、`worktreeSubpath`、`LocalizedMessage`、`sourceBadgeKey`、`ProjectProtectionStore` 与 `TrashCleaner`，保持 `protocolVersion: "1.0"` 100% 向后兼容。

### 非目标（留待 Phase 2+）

- 不引入用户自定义“代码根目录”递归遍历（Phase 2 可叠加，复用同一 `RepoWorktreeScanner` 核心）。
- 不扫描仓库内非 worktree 的 AI 缓存/日志（如 `.aider.tags.cache.v*`）或工具无关目录（如 `.worktrees/`、`.git-worktrees/`）。
- 不对工作目录已被手动删除的 `prunable` 幽灵 worktree 元数据提供独立清理条目。
- 不读取 `~/.claude.json` 等凭据级配置文件来提取项目路径。

---

## 2. 架构总览

采用**方案 A：声明式 `repoWorktreePaths` + 独立 `RepoWorktreeScanner` 阶段**，与现有 `tempSignatures` + `TempDirectoryScanner` 保持完全对称：

```text
ScanEngine.scan(...)
 ├─ Step 1: 并发 scanProfile(...) 扫描所有内置客户端与已启用插件
 │    ├─ 构建各客户端 ClientSessionIndex + 产出 CleanableItem
 │    └─ 顺手收集候选工作区路径线索（sessionIndex + projectEvidence + taskWorkspaces.commonGitDirURL）
 ├─ Step 2: TempDirectoryScanner 分层扫描 /tmp 与系统用户临时目录
 ├─ Step 2.5 (新增): RepoWorktreeScanner 扫描仓库内 AI Worktree
 │    ├─ 候选路径归一化为去重后的 (repoRoot, commonGitDir)（仅保留含 <commonGitDir>/worktrees/ 的仓库）
 │    ├─ GitWorktreeService.enumerateRegisteredWorktrees 零进程读取 .git/worktrees/*/gitdir
 │    ├─ 按编译后的 repoWorktreePaths 匹配表归属到客户端（最长/最深路径优先）
 │    ├─ 排除检查 + 与 Step 1 结果按 canonical path 去重 + SafetyGuard(.ephemeralWorkspace)
 │    ├─ GitWorktreeService.inspectWorktree(..., checkDirtyStatus: true) 含 locked / dirty / hasUnmergedCommits
 │    └─ DirectorySizer 计量 + 构造 CleanableItem(worktreeSubpath: ".", projectEvidence: .reported(repoRoot))
 └─ Step 3: 合并回对应客户端 ClientScanSummary（含 Step 1 未检出的客户端补齐卡片与进度统计）
```

---

## 3. 详细设计

### 3.1 声明式 Schema、模型与代码生成

#### `protocol/client-pack-v1.schema.json`
在顶层 `properties` 新增可选字段（不修改 `required`，向后兼容）：

```json
"repoWorktreePaths": {
  "type": "array",
  "maxItems": 8,
  "items": {
    "type": "string",
    "minLength": 3,
    "maxLength": 120,
    "pattern": "^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*$"
  }
}
```

#### 统一路径校验规则（`generate-built-in-rules.py` 与 `ClientPackLoader.swift` 一致）
单条 `repoWorktreePath` 必须同时满足：
1. 长度在 `3...120` 之间，不包含 `\`、控制字符、空白字符或通配符（`*`、`?`、`[`、`]`）；
2. 不以 `/` 开头或结尾，不含空段（`//`）；
3. 至少包含 **2 个路径段**（如 `.claude/worktrees`），确保具备客户端命名空间前缀，禁止单段泛化目录（如 `.worktrees`、`worktrees`）；
4. 任意路径段均不得为 `.` 或 `..`；
5. 首段不得为 `.git`（大小写不敏感比较）。

非法配置在 codegen 阶段直接失败，在 `ClientPackLoader` 加载第三方插件时直接拒载并返回 `plugin.error.invalidManifest`（与 `tempSignatures` 校验失败行为一致）。

#### Phase 1 内置客户端配置
在对应 `clients/<id>/manifest.json` 顶层添加 `repoWorktreePaths` 并运行 `python3 scripts/generate-built-in-rules.py`：

| 客户端 ID | `repoWorktreePaths` | 说明 |
|---|---|---|
| `claude-code` | `[".claude/worktrees"]` | Claude Code `claude -w` / `EnterWorktree` 默认仓库内目录 |
| `codex` | `[".codex/worktrees"]` | Codex 仓库内 worktree 目录（与集中式 `~/.codex/worktrees` 互补去重） |
| `cursor` | `[".cursor/worktrees"]` | Cursor 仓库内 worktree 目录（与集中式 `~/.cursor/worktrees` 互补去重） |
| `windsurf` | `[".windsurf/worktrees"]` | Windsurf 仓库内 worktree 目录（与集中式 `~/.windsurf/worktrees` 互补去重） |
| `qwen-code` | `[".qwen/worktrees"]` | Qwen Code 仓库内 worktree 目录 |
| `opencode` | `[".opencode/worktrees"]` | OpenCode 仓库内 worktree 目录（与集中式 `opencode/worktree` 互补去重） |

#### Swift 模型与插件加载
- `Sources/AICleanerCore/Models/AIClientProfile.swift`：
  - 新增 `public let repoWorktreePaths: [String]`（`init` 默认 `[]`，`Decodable` 容错缺省为 `[]`）。
- `Sources/AICleanerCore/Rules/BuiltInRuleCatalog.swift`：
  - `RawProfile` 新增 `let repoWorktreePaths: [String]?`，解码后传入 `AIClientProfile`。
- `Sources/AICleanerCore/Plugins/ClientPackLoader.swift`：
  - `RawClientPackManifest` 新增 `let repoWorktreePaths: [String]?`；
  - 校验最多 8 项且每项满足上述 `isValidRepoWorktreePath` 规则；
  - `kind == "client"`：直接透传去重后的 `repoWorktreePaths`；
  - `kind == "extension"`：将目标客户端尚未包含的 `repoWorktreePaths` 追加合并到 `targetProfile.repoWorktreePaths`（规范化小写去重比较）。

---

### 3.2 `GitWorktreeService` 增强

文件：`Sources/AICleanerCore/Services/GitWorktreeService.swift`

#### 1. `GitWorktreeInfo` 新增字段
```swift
public let hasUnmergedCommits: Bool?
```
默认构造参数为 `nil`（保持现有调用方与测试平滑兼容）。

#### 2. 零进程枚举已登记 worktree
```swift
/// 只读枚举 `<commonGitDir>/worktrees/*/gitdir` 中登记的所有 linked worktree 目录（不启动 git 子进程，不穿透符号链接）。
public func enumerateRegisteredWorktrees(inCommonGitDir commonGitDirURL: URL) -> [URL]
```
实现规则：
1. 检查 `<commonGitDirURL>/worktrees` 是否为非符号链接目录（`platform.identity(at:)?.kind == .directory`），否则立即返回 `[]`；
2. 遍历一级子项，仅处理非符号链接目录 `<entryURL>`；
3. 读取 `<entryURL>/gitdir`（`readBoundedUTF8`，上限 4096 字节），取首行去首尾空白；
4. 按 `resolveRelativePath(rawPath, baseDirectory: entryURL)` 解析为绝对 `URL`；
5. 若末尾文件名等于 `.git`（大小写不敏感），取 `deletingLastPathComponent()` 作为 worktree 工作目录；否则忽略该异常条目；
6. 忽略解析结果本身指向 `<commonGitDirURL>` 或其父目录（主仓库本身）的条目；
7. 按 `PlatformPath.comparisonKey` 去重后返回。

#### 3. 只读未合并/未推送提交探测
在 `inspectWorktree(at:checkDirtyStatus:)` 内，当 `checkDirtyStatus && !isLocked` 且 `gitURL != nil` 时执行：
1. 只读读取 `<gitDirURL>/HEAD`（上限 4096 字节，不启动子进程）：
   - 若首行以 `ref:` 开头且引用值以 `refs/heads/` 开头，记 `currentBranchRef = "refs/heads/<branch>"`；
   - 否则视为 detached HEAD（`currentBranchRef = nil`）。
2. 通过 `ProcessLaunching` 以固定 `argv` 和 `gitEnvironment(readOnly: true)`（包含 `GIT_OPTIONAL_LOCKS=0`、`GIT_TERMINAL_PROMPT=0`、`LC_ALL=C`）执行：
   - 有当前本地分支：
     `["-C", worktreePath, "rev-list", "--max-count=1", "HEAD", "--not", "--remotes", "--exclude=\(currentBranchRef)", "--branches"]`
   - Detached HEAD：
     `["-C", worktreePath, "rev-list", "--max-count=1", "HEAD", "--not", "--remotes", "--branches"]`
3. 判定结果：
   - `result.succeeded == true`：若标准输出去空白后非空，则 `hasUnmergedCommits = true`，否则 `false`；
   - `result == nil`（超时）或 `!result.succeeded`（如 unborn branch / 损坏 HEAD / git 缺失）：`hasUnmergedCommits = nil`。
4. 说明：
   - 若分支曾通过 squash-merge 合入主干，Git 无法仅凭提交拓扑判定等价性，此处保守返回 `true`（提醒人工确认，仍允许逐条勾选），符合 AI Cleaner 宁可多提醒也不漏报风险的原则。

---

### 3.3 零配置主仓库发现与 `RepoWorktreeScanner`

#### 1. Step 1 线索收集（`ScanEngine.swift` & `SessionMetadataReader.swift`）
- 修复 `SessionMetadataReader.loadClaudeCodeIndex`：`index.register(sessionID: sessionID, workspacePath: projectPath, record: record, preferExisting: true)`，确保 Claude Code 的 `sessions-index.json` 项目路径同步进入 `byWorkspacePath`。
- 在 `ClientSessionIndex` 暴露只读方法 `allWorkspacePaths() -> [String]`（汇总 `byWorkspacePath` 与 `bySessionID.values.compactMap(\.workspacePath)`）。
- `ScanEngine.scanProfile` 返回内部结构体 `ProfileScanOutcome`（包含 `summary: ClientScanSummary` 与 `workspacePathHints: Set<String>`）：
  - 来源 1：`sessionIndex.allWorkspacePaths()`；
  - 来源 2：`discoveredItems` 中所有 `item.projectEvidence?.path`；
  - 来源 3：`taskWorkspaces` 扫描出的 `worktreeInfo.commonGitDirURL`（若末尾为 `.git`，取其父目录；否则保留路径）。

#### 2. `RepoWorktreeScanner`（新增 `Sources/AICleanerCore/Services/RepoWorktreeScanner.swift`）

职责清晰单一、无全局状态、可完全独立单测：

1. **编译路径匹配表 `CompiledRepoWorktreePattern`**：
   - 从本次扫描启用的 `builtInProfiles` 收集所有 `(clientID, profile, normalizedRelPath)`；
   - 将 `normalizedRelPath` 按 `/` 拆为路径段数组（macOS/Windows 按小写比较）；
   - 按「路径段数降序 → 字符长度降序 → profiles 原序」排序，保证更具体的路径优先命中。
   - 若无任何 profile 声明 `repoWorktreePaths`，直接短路返回空结果。

2. **候选线索归一化为主仓库 `DiscoveredGitRepo(repoRootURL, commonGitDirURL)`**：
   - 对每条候选路径先验证其为存在的目录（跳过不存在、非目录或处于文件系统根/用户主目录本身的路径）；
   - 向上查找 Git 根（最多 8 层，到达用户主目录 `homeDirectory` 或文件系统根之前即停止，遇到符号链接目录即停止）：
     - 若 `<dir>/.git` 为非符号链接目录 → `DiscoveredGitRepo(repoRootURL: dir, commonGitDirURL: dir/.git)`；
     - 若 `<dir>/.git` 为常规文件 → 调 `gitWorktreeService.inspectWorktree(at: dir, checkDirtyStatus: false)`：
       - 若解析出 `commonGitDirURL` 且 `commonGitDirURL.lastPathComponent == ".git"` → `repoRootURL = commonGitDirURL.deletingLastPathComponent()`；
       - 裸仓（非 `.git` 子目录，无工作区根目录可承载仓库内子路径）→ 跳过。
   - 对解析出的 `commonGitDirURL` 按 `PlatformPath.comparisonKey` 去重；
   - **快速过滤**：检查 `<commonGitDirURL>/worktrees` 是否为非符号链接目录，不存在则跳过。

3. **枚举、路径归属与安全校验**：
   - 对每个去重后的 `DiscoveredGitRepo`，调用 `gitWorktreeService.enumerateRegisteredWorktrees(inCommonGitDir: repo.commonGitDirURL)`；
   - 对每个 `worktreeURL`：
     1. 校验取消标记 `isCancelled()`；
     2. 计算 `worktreeURL` 相对于 `repo.repoRootURL` 的路径段（按解析符号链接后的规范路径计算，确保位于 `repoRootURL` 严格内部，排除兄弟目录与外部目录）；
     3. 用编译好的匹配表匹配：要求 `relativeSegments` 以 `pattern.segments` 为**严格真前缀**（即 `relativeSegments.count > pattern.segments.count`），保证永远只匹配声明目录内的单个 worktree，绝不匹配容器目录本身；
     4. 检查 `excludedMatcher.isExcluded(worktreeURL)`，已排除则跳过；
     5. 检查 `seenCanonicalPaths`（预先灌入 Step 1 已产出的全部条目 canonical path），重复则跳过；
     6. 调 `safetyGuard.validateTarget(worktreeURL, fileManager: fileManager, safetyProfile: .ephemeralWorkspace)`，拦截则 `skippedProtectedCount += 1` 并跳过；
     7. 调 `gitWorktreeService.inspectWorktree(at: worktreeURL, checkDirtyStatus: true)`：
        - 返回 `nil`（无效或孤儿目录）→ 跳过；
        - `info.isLocked == true` → `skippedProtectedCount += 1` 并跳过；
     8. 调 `sizer.inspect(url: worktreeURL, safetyGuard: safetyGuard, safetyProfile: .ephemeralWorkspace, fileManager: fileManager, isCancelled: isCancelled)`：
        - `protectedDescendantReason != nil` → `skippedProtectedCount += 1` 并跳过；
        - 空目录（`fileCount == 0 && sizeBytes == 0`）→ 跳过；
     9. 构造 `CleanableItem`：
        - `clientID`: `profile.id`，`clientName`: `profile.name`
        - `ruleID`: `"\(profile.id)-repo-worktrees"`
        - `displayName`: `"\(repoName) / \(worktreeURL.lastPathComponent)"`（若 `repoName` 为空则用 `worktreeURL.lastPathComponent`）
        - `fileName`: `worktreeURL.lastPathComponent`
        - `url`: `worktreeURL`
        - `category`: `.sessions`
        - `recommendation`: `.reviewSuggested`
        - `requiresIndividualSelection`: `true`
        - `safetyProfile`: `.ephemeralWorkspace`
        - `worktreeSubpath`: `"."`
        - `sourceBadge`: `"仓库内 Worktree"`，`sourceBadgeKey`: `"repoWorktree"`
        - `sessionProjectName`: `info.repositoryName`
        - `projectEvidence`: `SessionProjectEvidence.workspacePath(PlatformPath.normalize(repo.repoRootURL), platform: platform).map(SessionProjectEvidence.reported)`
        - `cleanupSnapshot`: `FileCleanupSnapshot.capture(at: worktreeURL, platform: platform)`
        - `safetyNote` / `safetyNoteMessage`: 走统一的 `ScanEngine.resolveTaskWorkspaceGuidance(...)`

4. **合并回 `ScanEngine.scan` 结果**：
   - 在合并 `tempScanResult` 的同一循环中，同时合并 `repoWorktreeResult.builtInClientItems[profile.id]`（按 canonical path 去重、体积降序重排、累加 `skippedProtectedCount` 与进度 `addScanStats`）；
   - 若某客户端在 Step 1 中未检出任何本地缓存/会话（此前未发出占位卡片），但 `repoWorktreeResult` 为其发现了仓库内 worktree，则 `mergedSummary.items` 非空，`detectedBuiltInCount += 1`、`summaries.append(mergedSummary)`，并通过 `progress?.measureClient(..., insertIfMissing: true)` 补齐客户端卡片。

---

### 3.4 安全说明优先级与双语 i18n

#### 统一 `resolveTaskWorkspaceGuidance` 规则（共享给集中式与仓库内 worktree）
按风险从高到低判定：

| 条件 | `LocalizedMessage.key` | 中文文案 | 英文文案 | `requiresIndividualSelection` |
|---|---|---|---|---|
| `hasUncommittedChanges == true && hasUnmergedCommits == true` | `core.workspace.dirtyAndUnmerged` | 工作树包含未提交改动及未合并/未推送的本地提交，请确认无需保留后再逐条勾选；移入废纸篓后将自动注销 Git worktree 登记。 | Worktree has uncommitted changes and unmerged/unpushed local commits. Select individually once confirmed unnecessary; Git worktree metadata will be pruned after moving to Trash. | `true` |
| `hasUncommittedChanges == true` | `core.workspace.uncommittedChanges` | （沿用现有文案） | （沿用现有文案） | `true` |
| `hasUnmergedCommits == true` | `core.workspace.unmergedCommits` | 工作树分支包含尚未合并或推送的本地提交，请确认无需保留后再逐条勾选；移入废纸篓后将自动注销 Git worktree 登记。 | Worktree branch has local commits not yet merged or pushed. Select individually once confirmed unnecessary; Git worktree metadata will be pruned after moving to Trash. | `true` |
| `worktreeInfo != nil && hasGCCompletedMarker` | `core.workspace.completedWorktree` | （沿用现有文案） | （沿用现有文案） | `false` |
| `worktreeInfo != nil` | `core.workspace.gitWorktree` | （沿用现有文案） | （沿用现有文案） | `true` |

#### 前端 i18n 同步点
- `apps/desktop/src/rpc/types.ts`：`sourceBadgeKey?: 'tmpSystem' | 'tmpUser' | 'repoWorktree' | string;`
- `apps/desktop/src/i18n/messages/zh-CN.ts` 与 `en.ts`：
  - 新增 `items.badge.repoWorktree`（`'仓库内 Worktree'` / `'Repo Worktree'`）；
  - 新增 `core.workspace.unmergedCommits` 与 `core.workspace.dirtyAndUnmerged`。
- `apps/desktop/src/i18n/dtoLocalizers.ts`：
  - `localizeItem` 补充 `item.sourceBadgeKey === 'repoWorktree' || item.sourceBadge === '仓库内 Worktree'` 映射到 `t('items.badge.repoWorktree')`。
- `apps/desktop/src/i18n/searchHints.ts`：
  - 检查并确保英文搜索 `worktree` / `repo worktree` 可正常匹配。

---

### 3.5 安全与清理闭环核对

1. **Trash-only + 自动 Prune**：`CleanableItem` 携带 `worktreeSubpath: "."`，`TrashCleaner` 在移入废纸篓前自动复核 `locked`、`SafetyGuard.validateTargetRecursively`、`FileCleanupSnapshot`（TOCTOU），移入成功后调用 `gitWorktreeService.pruneWorktree(info:)`。
2. **受保护项目联动**：`projectEvidence = .reported(normalizedRepoRoot)` 使条目进入 `ProjectSessionCatalog.ownedLocations[repoRoot]`；当用户在 `ProjectProtectionStore` 保护了该仓库时，扫描端受保护标记与 `TrashCleaner` 清理前复核自动拦截，且不影响非受保护仓库清理（`safetyProfile == .ephemeralWorkspace` 避免误触 `wouldRemoveWorkspace`）。
3. **跨平台一致**：Windows 下沿用 `SafetyGuard` 对 `.ephemeralWorkspace` 中常规 `.git` 隐藏指针文件的放行规则，同时拦截隐藏目录、重解析点/符号链接与占用锁文件。

---

## 4. 测试与验证计划

### Swift Core 单元测试（`Tests/AICleanerCoreTests/`）
1. **`GitWorktreeServiceTests.swift`**（扩展）：
   - `enumerateRegisteredWorktrees`：正常多 worktree 解析、相对路径 `gitdir`、忽略损坏条目/符号链接/无 `worktrees` 目录；
   - `hasUnmergedCommits`：工作树与主干同提交（`false`）、主干已合并（`false`）、已推送到裸远端仓（`false`）、存在未合并本地 commit（`true`）、detached HEAD 新 commit（`true`）、`git` 不可用或超时降级（`nil`）。
2. **`RepoWorktreeScannerTests.swift`**（新增）：
   - 从 `ClientSessionIndex`（含子目录 `cwd` 与 worktree 内 `cwd`）及集中式 worktree 反推主仓库根；
   - 命中声明路径（如 `.claude/worktrees/feat-1`）并正确归属客户端与设置 `sourceBadgeKey: "repoWorktree"`、`worktreeSubpath: "."`、`projectEvidence`；
   - 忽略开发者手动建的 `.worktrees/manual`、兄弟目录 `../repo-wt` 及容器目录本身；
   - 跨客户端发现（Codex 会话发现的仓库中含 `.claude/worktrees/feat-1` → 归属 `claude-code` 且 Step 1 未检出 Claude Code 时仍产出摘要）；
   - 去重（与 Step 1 已扫条目不重复）；
   - `locked` worktree 跳过并计入 `skippedProtectedCount`；
   - 无合法 `.git` 指针的孤儿目录跳过；
   - 受保护项目联动（仓库被加入 `ProjectProtectionStore` 后，`TrashCleaner` 拒绝清理）；
   - 端到端清理闭环：非受保护的仓库内 worktree 经 `TrashCleaner` 移入废纸篓后，原目录消失且主仓 `git worktree list` 中对应记录已被 prune。
3. **`ClientPackLoaderTests.swift`**（扩展）：
   - `kind: "client"` 与 `kind: "extension"` 声明合法 `repoWorktreePaths` 正常加载与合并；
   - 非法 `repoWorktreePaths`（单段 `.worktrees`、含 `..`、首段 `.git`、超过 8 项、含通配符）被拒载。

### Codegen、前端与端到端验证
1. `python3 scripts/generate-built-in-rules.py --check`
2. `swift test`
3. `cd apps/desktop && npm run typecheck && npm test && npm run build`（含 `bilingualViews.test.tsx` 新增 `repoWorktree` 徽章与 `unmergedCommits` / `dirtyAndUnmerged` 英文零 CJK 断言）
4. `cd apps/desktop/src-tauri && cargo test`
