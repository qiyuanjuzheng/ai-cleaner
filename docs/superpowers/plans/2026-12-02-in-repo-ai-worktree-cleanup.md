# AI 仓库内 Worktree Phase 1 实施计划

> **给执行者** 使用测试驱动开发，按模块验证后汇总测试结果。

**目标** 从现有 AI 扫描线索发现已登记的仓库内 AI worktree，并通过人工逐条选择完成清理。

**架构** Client Pack 声明目录，Swift 仓库扫描阶段复用 Git 登记与清理能力。桌面端使用现有条目与本地化字段。

**设计** [设计稿](../specs/2026-12-02-in-repo-ai-worktree-cleanup-design.md)

- [x] 为 `AIClientProfile`、Client Pack loader、schema 和代码生成接入 `repoWorktreePaths`。测试独立包、扩展包、非法路径和字段缺省行为，检查生成文件。
- [x] 为 `GitWorktreeService` 增加双向登记校验、登记枚举与只读提交可达性检查。使用实际 Git 仓库验证分支、远端跟踪引用、detached HEAD 与锁定。对登记文件、Git 管理目录和工作目录的路径实行逐级边界校验。
- [x] 在 `ScanEngine` 汇总本轮会话与集中式 worktree 的线索，将 `RepoWorktreeScanner` 结果按客户端合并。覆盖跨客户端发现、路径不匹配、去重、排除项、进度与项目归属。
- [x] 在 `TrashCleaner` 复核登记和项目保护，并将操作限定在选中的 worktree。测试登记变化、已锁定、无关登记以及废纸篓恢复条件。
- [x] 在桌面端接入来源徽章与风险文案，覆盖英文显示和检索。运行代码生成检查、Swift 测试、桌面端类型检查与测试、生产构建和 Rust 测试。
