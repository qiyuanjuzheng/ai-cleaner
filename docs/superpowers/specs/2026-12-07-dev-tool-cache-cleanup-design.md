# 开发工具缓存扫描与清理设计

## 1. 背景与目标

AI 开发者日常使用的包管理器和构建工具（如 `uv`、`pip`、`npm`、`pnpm`、`yarn`、`bun`、`Homebrew`、`Cargo`）会在本机累积大量下载、解压与编译产物缓存，往往占用数 GB 至数十 GB 空间。

本设计在 AI Cleaner 中新增独立的 **开发工具缓存（Dev Caches）** 子系统，实现：
- **跨平台扫描**首期 8 个高频开发工具的全局缓存目录，以及基于已有代码扫描目录（`repoRoots`）的项目级 Cargo 构建产物（`target/`）；
- **混合清理策略**：对具备“仅清理未引用/过期对象”语义的工具调用受控官方剪枝命令（`cliPrune`），对纯可重建下载缓存目录与 Cargo `target/` 构建产物走系统废纸篓/回收站（`trashDirectory`）；
- **安全不变量零妥协**：固定可执行文件与 `argv` 白名单（不经 shell、不用 `sudo`）、运行中进程阻断、`SafetyGuard` 路径校验、`ProjectProtectionStore` 受保护项目复核、`FileCleanupSnapshot` TOCTOU 复核，绝不接受前端传入任意路径或命令；
- **独立侧边栏视图与双语体验**：与 AI 客户端主列表解耦，同页分块展示「全局工具缓存」与「项目构建产物」，并清晰区分“精确可释放体积”与“CLI 剪枝总缓存体积”。

### 范围边界（YAGNI）
- **首期包含**：8 个内置工具的全局缓存（`uv`、`pnpm`、`Homebrew`、`pip`、`npm`、`yarn`、`bun`、`Cargo`）、基于 `repoRoots` 的项目级 Cargo `target/` 构建产物（等价 `cargo clean` 且可恢复）、手动扫描、单条与批量清理、二次确认预览、历史记录留痕、Finder / 资源管理器定位、完整中英文支持。
- **首期不包含**：系统级定时自动清理（`launchd` / Task Scheduler / `systemd` timer，留待二期）、社区 JSON 插件动态注入开发工具 CLI 命令、Docker / Xcode / Go / `node_modules` 等其他扩展工具。

---

## 2. 工具目录与清理语义

首期通过强类型目录 `DevCacheCatalog` 维护两类扫描目标：**全局工具缓存（`globalCache`，8 个工具）** 与 **项目级构建产物（`projectBuild`，Cargo `target/`）**。每项明确声明生态、路径解析优先级、默认清理方式、运行中检测进程名与安全边界。

### 2.1 全局工具缓存（`scope = .globalCache`）

| 工具 (`toolID`) | 生态 (`ecosystem`) | 缓存路径解析顺序（环境变量 → 只读探测 → 平台默认） | 清理方式 (`actionKind`) | 固定命令 (`argv`) | 检测进程名 |
| --- | --- | --- | --- | --- | --- |
| `uv` | `python` | `UV_CACHE_DIR` → macOS `~/Library/Caches/uv` / Linux `${XDG_CACHE_HOME:-~/.cache}/uv` / Win `%LOCALAPPDATA%\uv\cache` | `cliPrune` | `["cache", "prune"]` | `uv` |
| `pnpm` | `javascript` | `PNPM_STORE_DIR` → 只读探测 `pnpm store path` → macOS `~/Library/pnpm/store` / Linux `${XDG_DATA_HOME:-~/.local/share}/pnpm/store` / Win `%LOCALAPPDATA%\pnpm\store` | `cliPrune` | `["store", "prune"]` | `pnpm` |
| `homebrew` | `system` | `HOMEBREW_CACHE` → macOS `~/Library/Caches/Homebrew` / Linux `${XDG_CACHE_HOME:-~/.cache}/Homebrew`（Windows 跳过） | `cliPrune` | `["cleanup", "--prune=7"]` | `brew` |
| `pip` | `python` | `PIP_CACHE_DIR` → macOS `~/Library/Caches/pip` / Linux `${XDG_CACHE_HOME:-~/.cache}/pip` / Win `%LOCALAPPDATA%\pip\Cache` | `trashDirectory` | — | `pip`, `pip3` |
| `npm` | `javascript` | `npm_config_cache` → `NPM_CONFIG_CACHE` → POSIX `~/.npm` 下 `_cacache` / `_npx` / `_logs` 三个独立条目；Win `%LOCALAPPDATA%\npm-cache` 下对应子目录（若自定义缓存目录直接含 `_cacache` 则按子目录拆分，否则仅当目录存在且非配置目录时作为单条目） | `trashDirectory` | — | `npm` |
| `yarn` | `javascript` | `YARN_CACHE_FOLDER` → macOS `~/Library/Caches/Yarn` / Linux `${XDG_CACHE_HOME:-~/.cache}/yarn` / Win `%LOCALAPPDATA%\Yarn\Cache` | `trashDirectory` | — | `yarn` |
| `bun` | `javascript` | `BUN_INSTALL_CACHE_DIR` → `~/.bun/install/cache`（三平台一致） | `trashDirectory` | — | `bun` |
| `cargo` | `rust` | `CARGO_HOME` → 默认 `~/.cargo` 下 `registry/cache`、`registry/src`、`git/db`、`git/checkouts` 四个独立缓存条目 | `trashDirectory` | — | `cargo`, `rustc`, `rust-analyzer` |

### 2.2 项目级构建产物（`scope = .projectBuild`）

| 工具 (`toolID`) | 生态 (`ecosystem`) | 发现范围与识别条件 | 清理方式 (`actionKind`) | 检测进程名 |
| --- | --- | --- | --- | --- |
| `cargoTarget` | `rust` | 在用户已配置的 `RepoRootStore`（`repoRoots`）内进行有界深度遍历（最大深度 4 层，跳过 `.git`、`node_modules`、`.venv`、符号链接及 `target` 内部）。仅当目录**同时存在 `Cargo.toml` 文件与真实目录 `target/`**，且 `target/` 内存在 Cargo 产物标记（`CACHEDIR.TAG`、`.rustc_info.json`、`debug/` 或 `release/`）时收录 | `trashDirectory`（效果等价 `cargo clean` 且可从废纸篓恢复） | `cargo`, `rustc`, `rust-analyzer` |

### 关键语义规则
1. **绝不触碰用户配置、凭据与已安装二进制**：
   - `npm` 仅扫描 `_cacache`、`_npx`、`_logs`，不触碰 `~/.npmrc` 或全局安装目录；
   - `bun` 仅扫描 `~/.bun/install/cache`，不触碰 `~/.bun/bin`；
   - `cargo` 全局缓存仅扫描 `registry/{cache,src}` 与 `git/{db,checkouts}`，绝不触碰 `~/.cargo/bin`、`credentials.toml`、`credentials`、`config.toml`、`.crates*.json/.toml`；
   - `cargoTarget` 仅移入经 Cargo 标记验证的 `target/` 目录，且受 `ProjectProtectionStore` 受保护项目规则约束；
   - `pip` / `yarn` 仅扫描缓存目录，不触碰 `pip.conf`、虚拟环境、`~/.yarnrc`、`.yarnrc.yml`；
   - `pnpm` / `uv` / `homebrew` 仅调用官方安全剪枝命令，不整目录删除缓存。
2. **CLI 缺失时的保守行为**：
   - 若 `cliPrune` 工具存在缓存目录但本地白名单路径下未找到对应可执行文件，条目状态标为 `cliUnavailable`（`statusReason = "cliNotFound"`），展示磁盘占用但不允许勾选清理，绝不自动降级为整目录删除。
3. **体积统计口径**：
   - `trashDirectory`：`sizeIsEstimate = false`，扫描体积即预计释放体积；
   - `cliPrune`：`sizeIsEstimate = true`，扫描体积表示当前缓存目录总大小，执行完成后立即重算目录大小，以 `max(0, beforeBytes - afterBytes)` 作为本次实际释放字节数。

---

## 3. 后端架构（Swift Core + Sidecar + Rust Host）

### 3.1 模块划分（`Sources/AICleanerCore/DevCache/`）

参考现有 `Sources/AICleanerCore/Inventory/`，拆分为 4 个边界清晰的文件：

1. **`DevCacheModels.swift`**
   - `DevCacheToolID: String, Codable, Hashable, Sendable, CaseIterable`（`uv`, `pnpm`, `homebrew`, `pip`, `npm`, `yarn`, `bun`, `cargo`, `cargoTarget`）
   - `DevCacheEcosystem: String, Codable, Hashable, Sendable`（`python`, `javascript`, `rust`, `system`）
   - `DevCacheScope: String, Codable, Hashable, Sendable`（`globalCache`, `projectBuild`）
   - `DevCacheActionKind: String, Codable, Hashable, Sendable`（`cliPrune`, `trashDirectory`）
   - `DevCacheItemStatus: String, Codable, Hashable, Sendable`（`ready`, `cliUnavailable`, `runningBlocked`, `empty`, `protected`）
   - `DevCacheScanItem`：
     - `id: String`（确定性 ID，如 `devcache:uv:cache`、`devcache:npm:_cacache`、`devcache:cargo:registry-cache`、`devcache:cargo-target:<sha256-prefix>`）
     - `toolID: DevCacheToolID`、`toolName: String`、`subLabelKey: String?`（用于 `npm` / `cargo` 子目录本地化子标签）、`projectName: String?`（仅 `projectBuild` 项显示所属项目名）
     - `ecosystem: DevCacheEcosystem`、`scope: DevCacheScope`
     - `cachePath: String`、`sizeBytes: Int64`、`sizeIsEstimate: Bool`
     - `actionKind: DevCacheActionKind`、`commandPreview: String?`（仅展示用，绝不直接执行）
     - `status: DevCacheItemStatus`、`statusReason: String?`（稳定机器可读键）、`statusMessage: LocalizedMessage?`
     - 内部保留 `fileSnapshot: FileCleanupSnapshot?`（不直接信任客户端回传，仅存 Sidecar 内存快照用于 TOCTOU 复核）
   - `DevCacheSnapshot`：`snapshotID: String`、`scannedAt: Date`、`items: [DevCacheScanItem]`、`totalBytes: Int64`、`readyTrashBytes: Int64`、`readyPruneTotalBytes: Int64`、`configuredRepoRootCount: Int`
   - `DevCachePreviewItem` / `DevCachePreviewResult`：实时复核后的待执行列表、阻断项列表、按模式汇总的字节数与命令行预览。
   - `DevCacheExecuteItemResult` / `DevCacheExecuteResult`：逐项状态（`succeeded` / `blocked` / `failed`）、`beforeBytes`、`afterBytes`、`freedBytes`、`commandOutputSummary: String?`（截断至安全长度）、`messageDetail: LocalizedMessage?`、汇总 `totalFreedBytes` 与刷新后的 `snapshot`。

2. **`DevCacheCatalog.swift`**
   - 声明 8 个全局工具的静态规格（平台路径解析器、环境变量名、进程名、可执行文件名、`cliPrune` 固定 `argv`）以及 `cargoTarget` 的有界目录发现规则（最大深度 4 层、Cargo 产物标记校验、忽略目录列表）。
   - 提供可注入 `PlatformAdapter` 与 `ProcessLaunching` 的路径解析方法，便于跨平台单测（无需真实本机环境）。

3. **`DevCacheScanner.swift`**
   - 按目录规格解析所有适用当前平台的全局条目，并从 `RepoRootStore` 读取用户已配置的代码根目录扫描 Cargo `target/` 构建产物（并核对 `ProjectProtectionStore`，命中受保护项目时标为 `status = .protected`、`statusReason = "projectProtected"`）。
   - **安全路径闸门**：所有解析出的路径（尤其是环境变量与 `pnpm store path` 输出）必须满足：
     - 非空、绝对路径、无 `..` 逃逸；
     - 经过 `SafetyGuard` 检查，拒绝用户主目录根、系统敏感目录、隐私目录、符号链接逃逸；
     - 校验失败时标记 `status = .protected`、`statusReason = "envPathProtected"`，禁止勾选与清理。
   - **体积与快照**：对存在的目录复用 `DirectorySizer` 并发统计体积；对 `trashDirectory` 且非空的条目捕获 `FileCleanupSnapshot`。条目收录规则如下：缓存目录存在且非空时正常返回；缓存目录存在但为 0 字节（或 `cliPrune` 工具 CLI 已安装但尚无缓存目录）时返回并标记 `status = .empty`，由前端置底/弱化展示；当前平台不适用（如 Windows 下的 Homebrew）或既无缓存目录也未检测到 CLI 的工具不纳入扫描结果。
   - **CLI 探测**：对 `cliPrune` 工具复用 `PackageManagerRunner` 的固定白名单目录查找 + 所有者校验（当前用户或 root）定位可执行文件（并扩展支持 `uv` 在 `~/.local/bin` / `~/.cargo/bin` / Homebrew `bin`、`pnpm` 在 `PNPM_HOME` / Volta / fnm / Homebrew `bin` / `/usr/local/bin`、`brew` 在 `/opt/homebrew/bin` / `/usr/local/bin` / `/home/linuxbrew/.linuxbrew/bin`）。
   - **运行状态初检**：扫描阶段调用一次 `RunningProcessListing`，若对应工具正在运行直接标记 `runningBlocked`（`statusReason = "processRunning"`）。

4. **`DevCacheCleaner.swift`**
   - **快照绑定**：`preview(snapshot:itemIDs:)` 与 `execute(snapshot:itemIDs:)` 仅查服务端内存中的 `DevCacheSnapshot`，未知 `snapshotID` 或非法 `itemID` 直接返回 RPC 错误。
   - **执行前实时复核**：
     - 每次 `preview` 和 `execute` 均重新拉取 `RunningProcessListing`，正在运行则阻断并返回 `statusReason = "processRunning"`。
     - `trashDirectory`：核对 `FileCleanupSnapshot`（防 TOCTOU，文件变更或被替换则阻断并提示重新扫描）→ 对 `projectBuild` 项复核 `ProjectProtectionStore` → `SafetyGuard` 复核 → 调用 `TrashCleaner` 移入系统废纸篓/回收站。
     - `cliPrune`：重新验证可执行文件归属 → 统计 `beforeBytes` → 通过 `ProcessLaunching` 以固定 `argv`、空 `stdin`、白名单环境变量（透传对应工具必需的缓存环境变量如 `UV_CACHE_DIR` / `PNPM_STORE_DIR` / `HOMEBREW_CACHE` 与基础 `HOME`/`PATH`/`LANG`，绝不透传无关凭据变量）、超时 120s、输出上限 64KB 执行 → 成功后重算 `afterBytes`，计算 `freedBytes = max(0, beforeBytes - afterBytes)`。
   - **历史记录集成**：扩展 `CleanupOperationKind` 新增 `case devCache`，单次执行存在成功清理条目时写入 `CleanupHistoryStore`（记录 `totalFreedBytes`、成功条目数、按工具名聚合的 `clientBreakdown` 及样本名）。旧版 `history.json` 无此枚举值，完全向后兼容。

### 3.2 稳定状态原因键（`statusReason`）

遵循 `AGENTS.md` §6 的机器可读键约定，后端返回稳定 `statusReason` + 兜底 `LocalizedMessage`，前端映射到 `devCache.reason.<key>`：
- `cliNotFound`：未在受信任路径找到工具可执行文件
- `processRunning`：检测到工具正在运行，已阻断清理
- `envPathProtected`：缓存路径位于受保护目录或包含不安全符号链接
- `projectProtected`：所属项目已开启项目保护，已跳过构建产物清理
- `snapshotStale`：缓存目录在扫描后发生变化，请重新扫描
- `commandTimedOut`：剪枝命令执行超时（120 秒）
- `commandFailed`：剪枝命令返回非零退出码
- `trashFailed`：移入系统废纸篓失败

### 3.3 JSON-RPC 2.0 协议（保持 `protocolVersion: "1.0"` 兼容）

新增 4 个方法，四层同步更新（`protocol/rpc-v1.schema.json`、`SidecarServer.swift`、`apps/desktop/src-tauri/src/sidecar.rs` 的 `ALLOWED_METHODS`、`apps/desktop/src/rpc/{types.ts,client.ts}`）：

| 方法 | 请求参数 (`additionalProperties: false`) | 返回结果 |
| --- | --- | --- |
| `devCache.scan` | `{ forceRefresh?: boolean }` | `DevCacheSnapshot` |
| `devCache.preview` | `{ snapshotID: string, itemIDs: string[] }` | `DevCachePreviewResult` |
| `devCache.execute` | `{ snapshotID: string, itemIDs: string[] }` | `DevCacheExecuteResult` |
| `devCache.resolvePath` | `{ snapshotID: string, itemID: string }` | `{ path: string }` |

---

## 4. 前端视图与交互（`apps/desktop/src/`）

### 4.1 侧边栏与视图结构
- 在 `App.tsx` 侧边栏导航模型中新增 `devCache` 视图类型（「开发工具缓存 / Dev Caches」），与 `inventory` 同级；首次切入时触发 `devCache.scan`，后续复用缓存快照，工具栏提供「重新扫描」按钮。
- 新增 `apps/desktop/src/views/DevCacheView.tsx` 与 `DevCacheView.css`：
  - **顶部摘要卡片**：分两列清晰呈现：
    1. **可移入废纸篓（精确体积）**：显示 `readyTrashBytes`；
    2. **CLI 剪枝目标（总缓存）**：显示 `readyPruneTotalBytes`，附短说明“仅清理未引用/过期部分”。
  - **筛选与批量操作栏**：生态筛选（全部 / Python / JS & TS / Rust / 系统）、全选可清理项、批量「清理所选」按钮。
  - **分块列表**：
    - **全局工具缓存**：每行展示工具名、子项标签（如 npm `_cacache`、Cargo `registry/cache`）、生态徽章、清理方式徽章（`CLI 剪枝` / `移入废纸篓`）、规范化路径（带「在 Finder / 资源管理器中显示」按钮，调用 `devCache.resolvePath` + Tauri `reveal`）、体积与固定命令预览（如 `uv cache prune`）。
    - **项目构建产物（Cargo `target/`）**：展示所属项目名、精确可释放体积与 `target/` 路径；当 `configuredRepoRootCount === 0` 时展示引导提示与快捷入口（复用现有 `repoRoots.add` 添加代码目录并自动重扫）。
  - **状态处理**：`ready` 项可勾选且支持单行快捷清理；`cliUnavailable` / `runningBlocked` / `protected` / `empty` 项禁用勾选并显示本地化原因。

### 4.2 确认弹窗与结果反馈
- 点击批量或单行清理后先调用 `devCache.preview`：
  - 分区列出 **「将执行官方剪枝命令」**（展示每条固定命令，提示“仅清理未引用/过期缓存，不进入废纸篓”）与 **「将移入系统废纸篓」**（展示路径与精确体积，提示“可从废纸篓恢复”）；
  - 若有阻断项，在警告区块单独列出原因并自动排除出执行列表。
- 执行期间按钮进入加载态并禁止重复提交；执行完成后展示结果横幅（总释放字节数 + 逐项释放明细与失败原因），自动更新视图快照并通知清理历史刷新。

### 4.3 样式、响应式与 i18n
- 全部样式仅使用 `apps/desktop/src/styles/tokens.css` 语义变量（零 raw color），兼容 `light` / `dark` / `system` / `kiroween` 主题，并在 `1020×660` 最小窗口下无横向溢出与文字裁剪。
- 所有新增文案、状态原因、清理历史类型标签（`devCache`）同步补齐 `apps/desktop/src/i18n/messages/zh-CN.ts` 与 `en.ts`，通过 `dtoLocalizers.ts` 渲染，严禁硬编码中文或英文字符串。

---

## 5. 测试与验证计划

1. **Swift Core 单元测试（`Tests/AICleanerCoreTests/DevCacheTests.swift`）**：
   - 8 个全局工具在 macOS / Linux / Windows 下的默认路径解析与环境变量覆盖优先级（含 `CARGO_HOME` 仅覆盖缓存子目录、绝不碰 `bin/` 与 `credentials.toml`）；
   - `cargoTarget` 在 `RepoRootStore` 下的有界深度发现、Cargo 特征标记校验（避免误扫无标记的普通 `target/` 目录）、跳过符号链接，以及 `ProjectProtectionStore` 受保护项目拦截（`projectProtected`）；
   - 非法环境变量（如指向 `$HOME`、`/etc`、含 `..` 或指向外部的符号链接）被 `SafetyGuard` 拦截并标记 `protected`；
   - `RunningProcessListing` 替身验证运行中工具在 `scan` / `preview` / `execute` 三阶段均被阻断；
   - `ProcessLaunching` 替身验证 `uv` / `pnpm` / `brew` 传入的精确 `argv`、白名单环境变量、超时（`commandTimedOut`）与非零退出（`commandFailed`）；
   - `trashDirectory` 条目验证 `TrashCleaner` 移入废纸篓（不永久删除）及 `FileCleanupSnapshot` 变更时的 TOCTOU 阻断；
   - `cliPrune` 前后体积差值计算（包括目录未缩小或微增时钳位到 `0`）以及写入 `CleanupHistoryStore`（`kind == .devCache`）。
2. **Sidecar 与 Rust 集成测试**：
   - `Tests/AICleanerSidecarTests/SidecarFlowTests.swift` 覆盖 `devCache.scan`、`devCache.preview`、`devCache.execute`、`devCache.resolvePath` 及未知 `snapshotID` / `itemID` 拒绝；
   - `apps/desktop/src-tauri` 运行 `cargo test` 验证 `ALLOWED_METHODS` 白名单同步。
3. **前端与协议测试**：
   - `apps/desktop/src/rpc/protocol.test.ts` 验证 `rpc-v1.schema.json` 与前端 RPC 客户端一致；
   - 新增 `apps/desktop/src/views/DevCacheView.test.tsx` 覆盖扫描渲染、生态筛选、禁用态、确认弹窗分区展示与执行结果反馈；
   - 更新 `apps/desktop/src/i18n/bilingualViews.test.tsx` 验证英文模式下零残留 CJK 字符；
   - 运行 `npm run typecheck`、`npm test`（含 `no-raw-colors.test.ts` 与 `layout.test.ts`）和 `npm run build`。
