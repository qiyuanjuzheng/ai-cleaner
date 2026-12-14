(() => {
  "use strict";

  const STORAGE_KEY = "ai-cleaner-site-lang";
  const SUPPORTED_PREFS = new Set(["system", "en", "zh-CN", "ja"]);

  const MESSAGES = {
    en: {
      "meta.title": "AI Cleaner — The Cleaner for the AI Era",
      "meta.description":
        "AI Cleaner is the cross-platform cleaner for the AI era on macOS, Windows, and Linux. One parallel space checkup covers AI clients & community plugins, Agent Git worktrees, developer toolchain caches, and Skills / MCP inventory — always moving files to Trash / Recycle Bin.",
      "meta.ogTitle": "AI Cleaner — The Cleaner for the AI Era",
      "meta.ogDescription":
        "4-domain space checkup, Safe One-Click Clean, three-tier safety guardrails, and allowlist tiered uninstaller. Transparent and reversible.",
      "a11y.skipLink": "Skip to content",
      "a11y.home": "AI Cleaner Home",
      "a11y.mainNav": "Main navigation",
      "a11y.github": "GitHub Repository",
      "a11y.langSwitch": "Switch language",
      "a11y.themeSwitch": "Switch theme",
      "a11y.osSwitch": "Quick switch download platform",
      "a11y.heroStats": "Core capability metrics",
      "a11y.radarDeck": "Interactive disk scan telemetry demo",
      "a11y.radarSvg": "AI Cleaner storage orbital radar",
      "a11y.tierTabs": "Inspect sample scan items by safety tier",
      "a11y.shotTabs": "Switch product screenshots",
      "a11y.workflow": "Three-step safe cleanup workflow",
      "a11y.themeSwatches": "Desktop theme previews",
      "a11y.uninstallConsole": "Interactive tiered uninstaller preview",
      "a11y.clientSearch": "Search supported AI clients",
      "a11y.regionFilter": "Filter by ecosystem",
      "a11y.osFilter": "Filter by platform",
      "a11y.installTabs": "Select OS installer",

      "nav.domains": "Checkup",
      "nav.preview": "Preview",
      "nav.architecture": "Safety",
      "nav.uninstaller": "Uninstaller",
      "nav.clients": "Ecosystem",
      "nav.install": "Download",
      "header.download": "Download",

      "lang.short.en": "EN",
      "lang.short.zh-CN": "中文",
      "lang.short.ja": "JA",
      "lang.system": "Follow System",
      "lang.en": "English",
      "lang.zh-CN": "简体中文",
      "lang.ja": "日本語",

      "theme.system": "Follow System",
      "theme.light": "Frosted Light",
      "theme.dark": "Aurora Dark",

      "hero.pill": "macOS · Windows · Linux · Open Source",
      "hero.titleHtml": "The Cleaner for the AI Era.<br>Clear the bloat, keep what matters.",
      "hero.lead":
        "Scan AI clients, Agent Git worktrees, dev caches, and Skills / MCP in one pass. Safe items go to Trash; credentials stay locked.",
      "hero.ctaSecondary": "Explore 4 Domains",
      "hero.checkingRelease": "Checking latest GitHub release…",
      "hero.releaseNotes": "Releases",
      "hero.stat1.label": "Unified Space Checkup",
      "hero.stat1.unit": "Domains",
      "hero.stat2.label": "Native Cross-Platform",
      "hero.stat2.unit": "OSes",
      "hero.stat3.label": "Permanent Deletions",
      "hero.stat3.unit": "Ever",

      "radar.scanBtn": "Run Demo",
      "radar.readoutLabel": "Safe to reclaim",
      "radar.readoutSub": "3.64 GB · 12 items",
      "radar.tab.recommended": "Recommended",
      "radar.tab.review": "Review",
      "radar.tab.protected": "Locked",
      "radar.footerNote": "Moves to OS Trash / Recycle Bin — never permanently deletes",
      "radar.trashBtn": "Simulate Trash",
      "radar.restoreBtn": "Restore from Trash",
      "radar.lockedBtn": "Protected & Locked",
      "radar.trashedLabel": "Moved to OS Trash",
      "radar.trashedSub": "Reclaimed {size} · Restore anytime",
      "radar.trashedNote": "Reversible OS Trash protection active until you empty Trash",
      "radar.trashedFlag": "In Trash",
      "radar.scanningLabel": "Read-only rule scan…",
      "radar.scanningSub": "Verifying paths & active locks",
      "radar.tier.recommended.label": "Safe Clean · 4 Domains",
      "radar.tier.recommended.sub": "AI caches, dev caches & stale /tmp files",
      "radar.tier.recommended.note": "Rebuildable caches or AI temp files untouched for >24h",
      "radar.tier.recommended.i1.title": "CLI & MCP Runtime Cache",
      "radar.tier.recommended.i1.flag": "Safe Clean",
      "radar.tier.recommended.i2.title": "uv / pnpm / Cargo target Caches",
      "radar.tier.recommended.i2.flag": "Dev Cache",
      "radar.tier.recommended.i3.title": "Electron Cache & /tmp Leftovers",
      "radar.tier.recommended.i3.flag": "Safe Clean",
      "radar.tier.review.label": "Review · Item by Item",
      "radar.tier.review.sub": "Old sessions, Agent worktrees & duplicate Skills",
      "radar.tier.review.note": "Review by project; Git worktrees & recent /tmp require manual opt-in",
      "radar.tier.review.i1.title": "Workspace Sessions (>14 days old)",
      "radar.tier.review.i1.flag": "By Project",
      "radar.tier.review.i2.title": "Agent Task Workspace / Git Worktree",
      "radar.tier.review.i2.path": "~/.codex/worktrees/task-7f1a (clean tree)",
      "radar.tier.review.i2.flag": "Manual Only",
      "radar.tier.review.i3.title": "Duplicate Skill Copy & Dangling Symlink",
      "radar.tier.review.i3.path": "~/.agents/skills/code-review (duplicate)",
      "radar.tier.review.i3.flag": "Dedupe",
      "radar.tier.protected.label": "Hard-Locked · Protected",
      "radar.tier.protected.sub": "Credentials, primary SQLite DBs & weights",
      "radar.tier.protected.note": "Credentials and primary DBs are always hard-locked against cleanup",
      "radar.tier.protected.i1.title": "Login Credentials & Session DB",
      "radar.tier.protected.i1.flag": "Hard Locked",
      "radar.tier.protected.i2.title": "Client Primary SQLite Database",
      "radar.tier.protected.i2.flag": "Hard Locked",
      "radar.tier.protected.i3.title": "Local Model Weight Shards",
      "radar.tier.protected.i3.flag": "2x Confirm",

      "domains.title": "Four Domains, One Scan",
      "domains.sub":
        "Clear the four fastest-growing storage hotspots of AI workflows.",
      "domains.c1.title": "AI Clients & Local Models",
      "domains.c1.descHtml":
        "Caches, logs, and temp files across AI IDEs, CLI Agents, desktop apps, and local models.",
      "domains.c1.chip1": "Built-in + Plugin Ecosystem",
      "domains.c1.chip2": "2-Tier /tmp Isolation",
      "domains.c1.chip3": "Allowlist Uninstaller",
      "domains.c2.title": "Project Space & Agent Worktrees",
      "domains.c2.descHtml":
        "Stale Agent Git worktrees and build artifacts—with dirty or unpushed branches automatically locked.",
      "domains.c2.chip1": "Protect Project Locks",
      "domains.c2.chip2": "Safe Worktree Deregister",
      "domains.c2.chip3": "Dirty-Tree Guard",
      "domains.c3.title": "Developer Toolchain Caches",
      "domains.c3.descHtml":
        "Rebuildable package and build caches across <code>uv / pnpm / npm / Cargo / Homebrew</code>.",
      "domains.c3.chip1": "Python / JS / Rust",
      "domains.c3.chip2": "Cargo target/",
      "domains.c3.chip3": "Shell-Free CLI Prune",
      "domains.c4.title": "Skills & MCP Inventory",
      "domains.c4.descHtml":
        "Spot duplicate Skills, dangling symlinks, and broken MCP entries across every client.",
      "domains.c4.chip1": "Skill Dedupe",
      "domains.c4.chip2": "Dangling Symlinks",
      "domains.c4.chip3": "MCP Health Check",
      "domains.callout.title": "Growing Ecosystem via Official Client Packs",
      "domains.callout.desc":
        "Get a cross-domain reclaimable bill in one scan. Move safe rebuildable caches to Trash in a single click, or switch to Details anytime to filter by category, age, and localized keywords.",
      "domains.callout.cta": "Browse Plugin Registry ↗",

      "preview.title": "See Every Byte Clearly Before You Decide",
      "preview.sub":
        "Real screenshots from AI Cleaner. From unified space overview to pre-trash confirmation and long-term reclaimed trends, every step stays transparent and reversible.",
      "preview.tab.scan": "Space Overview",
      "preview.tab.trash": "Trash Review",
      "preview.tab.trends": "Cleanup Trends",
      "preview.rawLink": "Open Full Image ↗",
      "preview.shot.scan.caption": "Space Overview · Live Grouping & Three-Tier Classification",
      "preview.shot.scan.alt": "AI Cleaner Space Overview showing reclaimable space across AI clients, three safety tiers, and itemized details.",
      "preview.shot.trash.caption": "Trash Confirmation · Full Path Verification & Recovery Guide",
      "preview.shot.trash.alt": "AI Cleaner pre-trash confirmation modal listing target items, full paths, and OS Trash recovery notice.",
      "preview.shot.trends.caption": "Cleanup Trends · Cumulative Reclaimed Chart & Client Ranking",
      "preview.shot.trends.alt": "AI Cleaner Cleanup History showing daily/cumulative space reclaimed and per-client ranking.",
      "preview.step1.title": "Parallel 4-Domain Read-Only Scan",
      "preview.step1.descHtml":
        "Press <kbd class=\"mono\">⌘R</kbd> or click Scan. The Swift Core engine scans built-in & plugin AI clients, project workspaces & worktrees, developer caches, and Skills / MCP inventory in read-only mode.",
      "preview.step2.title": "Safe One-Click Clean or Granular Filters",
      "preview.step2.descHtml":
        "Clean safe rebuildable cache buckets in one click, or drill into Details to filter by project, age, and keywords. Git worktrees, unattributed <code class=\"mono\">/tmp</code> items, and recent (&lt;24h) files require manual opt-in.",
      "preview.step3.title": "TOCTOU Re-Check & Move to Trash",
      "preview.step3.descHtml":
        "Immediately before cleanup, Core re-verifies file identity, mtime, symlink boundaries, and project locks. Every file moves to the OS Trash / Recycle Bin — restorable anytime and tracked in history.",

      "arch.title": "Native Performance, Verifiable Open Source",
      "arch.sub":
        "Zero Electron overhead. Built on a pure Swift 6 filesystem core, a hardened Tauri 2 Rust host, and a live trilingual interface that matches your desktop theme.",
      "arch.tiers.title": "Three-Tier Cleanup Guardrails",
      "arch.tiers.descHtml":
        "Credentials, login state, and primary databases along with their <code class=\"mono\">-wal / -shm / -journal</code> sidecars are permanently hard-locked against every cleanup mode.",
      "arch.t1.pill": "Recommended",
      "arch.t1.rule": "One-Click Safe Clean",
      "arch.t1.desc": "Runtime caches, debug logs, updater installers, and AI temp files unmodified for over 24 hours with no active locks.",
      "arch.t2.pill": "Review Suggested",
      "arch.t2.rule": "Group Review / Manual Only for Recent",
      "arch.t2.desc": "Chat sessions (including >14-day archives), task outputs, snapshots, rebuildable indexes, Agent worktrees, and temp files modified within 24h.",
      "arch.t2.chip3": "Unattributed /tmp (manual)",
      "arch.t3.pill": "Not Recommended",
      "arch.t3.rule": "Hard-Locked Creds / 2x Confirm Weights",
      "arch.t3.desc": "Account credentials and primary databases are hard-locked; large local model weights and extensions require explicit unlock and two risk confirmations.",
      "arch.tmp.titleHtml": "<code class=\"mono\">/tmp</code> Two-Tier Isolation",
      "arch.tmp.l1.title": "Data-Driven AI Attribution",
      "arch.tmp.l1.descHtml":
        "Resolves <code class=\"mono\">/private/tmp</code> and user temp directories, matching signatures like <code class=\"mono\">claude-*</code>, <code class=\"mono\">codex-*</code>, <code class=\"mono\">cursor-*</code>, and <code class=\"mono\">workbuddy-*</code> back to their owning client.",
      "arch.tmp.l2.title": "Unattributed Leftovers Isolated",
      "arch.tmp.l2.desc":
        "Lists non-empty top-level entries owned by you separately. Batch select and invert automatically skip them so every removal is deliberate.",
      "arch.tmp.g1": "Strict uid == getuid() check — skips root & other users",
      "arch.tmp.g2": "Blocks *.sock, FIFOs, device nodes, symlinks & Windows reparse points",
      "arch.tmp.g3": "Skips active TMPDIR, .task_lock, and live OS file locks",
      "arch.themes.title": "Trilingual UI, Themes & Signed Plugins",
      "arch.themes.descHtml":
        "Live <strong>EN / 中文 / 日本語</strong> switching with <strong>Ed25519 + SHA-256</strong> verified community plugins.",
      "arch.swatch.dark": "Aurora Dark",
      "arch.swatch.light": "Frosted Light",

      "uninstall.kicker": "clients/*/manifest.json // ALLOWLIST DRIVEN",
      "uninstall.titleHtml": "Uninstall AI Clients<br>With Equal Restraint",
      "uninstall.descHtml":
        "AI clients scatter across Applications, user data folders, and <code class=\"mono\">npm / pnpm / yarn / bun / brew / pipx / uv</code>. Core builds a 4-tier uninstall plan strictly from built-in manifests or verified plugin packs — the UI never sends arbitrary paths or shell commands.",
      "uninstall.p1.title": "Blocks While Running",
      "uninstall.p1.desc": "Pauses if the app is running—never force-kills processes.",
      "uninstall.p2.title": "Controlled Package Managers",
      "uninstall.p2.descHtml": "Runs verified <code>npm / brew / uv</code> commands via fixed <code>argv</code>, without shell interpolation or <code>sudo</code>.",
      "uninstall.p3.title": "Respects Protected Projects",
      "uninstall.p3.desc": "User data in protected projects is skipped automatically.",
      "uninstall.console.title": "Tiered Uninstall Preview",
      "uninstall.console.badge": "Allowlist Verified",
      "uninstall.l1.title": "Tier 1 · App Binary & Managed CLI Package",
      "uninstall.l1.tag": "Checked",
      "uninstall.l1.descHtml": "Moves the app to Trash or uninstalls verified <code>npm / brew / uv</code> packages.",
      "uninstall.l2.title": "Tier 2 · Caches, Logs & System Leftovers",
      "uninstall.l2.tag": "Checked",
      "uninstall.l2.descHtml": "Moves rebuildable <code>Caches</code>, <code>Logs</code>, and temp residue to Trash.",
      "uninstall.l3.title": "Tier 3 & 4 · Sessions, Config & Login Credentials",
      "uninstall.l3.tag": "Kept by Default",
      "uninstall.l3.desc": "Preserved by default. Wiping credentials and primary databases requires opting in and typing the client name to confirm.",
      "uninstall.sum.app": "Remove app / CLI package",
      "uninstall.sum.cache": "Clean caches & logs",
      "uninstall.sum.creds": "Wipe sessions & credentials",
      "uninstall.sum.none": "<span>No tiers selected · <strong>No local files will be touched</strong></span>",
      "uninstall.sum.danger": "<span>Plan: {actions} · <strong>Includes credentials: typing client name required</strong></span>",
      "uninstall.sum.safe": "<span>Plan: {actions} · <strong>Sessions & credentials preserved</strong></span>",

      "clients.title": "Built-In Rules + Signed Plugins for the Entire AI Ecosystem",
      "clients.subHtml":
        "Ships with dozens of built-in international, China-market, and open-source AI clients, plus dozens more installable in one click from the <a class=\"inline-link\" href=\"https://github.com/qiyuanjuzheng/ai-cleaner-plugins\" target=\"_blank\" rel=\"noopener noreferrer\">Ed25519-verified Community Plugin Registry</a> — no app update required.",
      "clients.searchPlaceholder": "Search client or type, e.g. Cursor, Codex, CLI, Local Model…",
      "clients.region.all": "All",
      "clients.region.intl": "Global & OSS (30)",
      "clients.region.cn": "China Market (11)",
      "clients.os.all": "All OS",
      "clients.legend.full": "Scan, clean & safe uninstall",
      "clients.legend.scan": "Scan & clean only (IDE plugins / system packages / data dirs)",
      "clients.legend.none": "No rules on this OS yet",
      "clients.counter": "Showing {shown} built-in · + Growing Signed Plugin Registry",
      "clients.counterLoading": "Showing {shown} built-in · Syncing community plugins…",
      "clients.counterWithPlugins": "Showing {shown} clients ({builtIn} built-in + {plugins} live community plugins)",
      "clients.pluginBadge": "Plugin",
      "clients.pluginType": "Signed Client Pack",
      "clients.empty": "No built-in client matches “{query}”. Try Cursor, Codex, or CLI — or check the Community Plugin Registry.",
      "clients.expand": "Show All {count} Clients",
      "clients.collapse": "Show Fewer Clients",
      "clients.status.full": "Scan, clean & safe uninstall",
      "clients.status.scan": "Space scan & clean",
      "clients.status.none": "No rules on this OS yet",

      "install.title": "Download AI Cleaner",
      "install.loading": "Fetching latest release from GitHub Releases…",
      "install.ready": "Latest release {tag} · Installers ready for macOS, Windows & Linux",
      "install.fallback": "Official installers available on GitHub Releases",
      "install.mac.badge": "macOS 14 Sonoma+ · Apple Silicon & Intel Universal",
      "install.mac.title": "Universal DMG Installer",
      "install.mac.desc": "Universal binary for Apple Silicon & Intel with signed auto-updates.",
      "install.mac.cta": "Download macOS DMG",
      "install.mac.stepsTitle": "Install & First Launch",
      "install.mac.s1": "Download and open the <code class=\"mono\">.dmg</code> disk image.",
      "install.mac.s2": "Drag <strong>AI Cleaner.app</strong> into your Applications folder.",
      "install.mac.s3": "Ad-hoc signed build: if macOS prompts on first open, verify SHA-256 and approve under System Settings → Privacy &amp; Security.",
      "install.win.badge": "Windows x64 · Signed In-App Updates",
      "install.win.title": "NSIS (.exe) & MSI Installers",
      "install.win.desc": "NSIS installer with signed updates, plus MSI for enterprise rollout.",
      "install.win.cta1": "Download Windows NSIS (.exe)",
      "install.win.cta2": "Download MSI",
      "install.win.stepsTitle": "Install & Security Notes",
      "install.win.s1": "Download your installer and verify checksums against <code class=\"mono\">SHA256SUMS.txt</code>.",
      "install.win.s2": "Windows installers currently omit commercial Authenticode signing; confirm the prompt if SmartScreen / Smart App Control appears.",
      "install.win.s3": "Windows uninstall rules strictly target user-level directories such as <code class=\"mono\">%LOCALAPPDATA%\\Programs</code>.",
      "install.linux.badge": "Linux x64 · AppImage / DEB / RPM",
      "install.linux.title": "Native Packages for Major Distros",
      "install.linux.desc": "AppImage with signed updates, plus .deb and .rpm packages.",
      "install.linux.cta1": "Download AppImage",
      "install.linux.stepsTitle": "Install & Permissions",
      "install.linux.s1": "For AppImage, run <code class=\"mono\">chmod +x AI-Cleaner-*.AppImage</code> and launch.",
      "install.linux.s2": "DEB / RPM installations link directly to GitHub Releases when a new version is detected.",
      "install.linux.s3": "Linux uninstall rules strictly target user-level AppImages, <code class=\"mono\">~/.local</code>, and user package managers.",
      "install.allReleases": "Browse All GitHub Releases ↗",
      "install.checksums": "Verify SHA-256 Checksums ↗",
      "install.sourceSummary": "Build Locally from Source (Swift 6 + rustup + Node.js 22)",
      "install.copy": "Copy",
      "install.copied": "Copied ✓",
      "install.copyOk": "Build commands copied to clipboard.",
      "install.copyErr": "Copy failed — please select and copy manually.",
      "install.buildDocs": "Read full build & sandboxed testing guide ↗",

      "os.hero.macos": "Download for macOS (.dmg)",
      "os.hero.windows": "Download for Windows (.exe)",
      "os.hero.linux": "Download for Linux (.AppImage)",

      "footer.desc": "The open-source cross-platform cleaner for the AI era on macOS, Windows, and Linux.",
      "footer.source": "GitHub Source",
      "footer.releases": "Releases",
      "footer.changelog": "Changelog",
      "footer.license": "AGPLv3 / Commercial License",
      "footer.icons": "Icon Notices",

      "skip": "Skip to main content",
      "a11y.primaryNav": "Primary navigation",
      "a11y.switchOs": "Switch platform",
      "a11y.switchShot": "Switch app view",
      "a11y.filterRegion": "Filter by region",
      "a11y.filterOs": "Filter by OS",
      "nav.safety": "Safety",
      "nav.uninstall": "Uninstall",
      "hero.ctaDomains": "Explore 4 Domains",
      "hero.meta": "Trash-only · Native Swift 6 + Tauri 2",
      "domains.callout.descHtml":
        "Install signed community Client Packs from <code>ai-cleaner-plugins</code> directly inside the app.",
      "safety.title": "Trash-Only. Credentials Hard-Locked.",
      "safety.sub":
        "Zero permanent deletions—every cleanup moves to OS Trash after verification.",
      "safety.c1.title": "Never Permanently Deletes",
      "safety.c1.descHtml":
        "No <code>rm -rf</code> or <code>unlink</code>. Every item moves to Trash / Recycle Bin, recoverable anytime.",
      "safety.c2.title": "Auth & SQLite Hard-Locked",
      "safety.c2.descHtml":
        "<code>auth.json</code>, <code>Cookies</code>, keychains, and main SQLite DBs (<code>-wal/-shm</code>) cannot be selected.",
      "safety.c3.title": "Symlinks, Locks & Sync Guards",
      "safety.c3.descHtml":
        "Re-verifies file identity before trashing; skips symlinks, active locks, and cloud sync roots.",
      "radar.title": "Three-Tier Safety Inspector",
      "radar.rescan": "Rescan",
      "radar.footerDefault": "Safe caches & logs · Rebuilt automatically on next launch",
      "uninstall.title": "Uninstall Cleanly Without Deleting Your History",
      "uninstall.subHtml":
        "Manifest-driven tiered uninstall. Removes app and caches by default while keeping chats and credentials.",
      "uninstall.console.sub": "Tiered Safe Uninstall Preview",
      "uninstall.console.status": "Not Running",
      "uninstall.l1.badge": "Default",
      "uninstall.l2.badge": "Default",
      "uninstall.l3.badge": "Opt-In · Type Name",
      "uninstall.l3.descHtml":
        "Sessions, settings, and logins. Opt-in only with client name confirmation.",
      "clients.sub":
        "Search AI IDEs, CLI Agents, desktop apps, and local runtimes across macOS, Windows, and Linux.",
      "clients.filter.all": "All",
      "clients.filter.intl": "Global & OSS",
      "clients.filter.cn": "China Ecosystem",
      "clients.filter.allOs": "All OS",
      "clients.expandDefault": "Show all built-in clients",
      "clients.morePlugins": "Looking for more? Browse signed community Client Packs ↗",
      "arch.stack.title": "Three-Layer Native Stack",
      "arch.stack.descHtml":
        "Pure <strong>Swift 6</strong> core + <strong>Tauri 2</strong> Rust host + virtualized <strong>React 19</strong> UI. Zero Electron overhead.",
      "arch.i18n.title": "Trilingual & Ed25519 Signed Plugins",
      "arch.themeTitle": "Adaptive Desktop Themes",
      "arch.themeSub":
        "Follows your OS appearance, or switch live between Frosted Light and Aurora Dark.",
      "install.mac.primary": "Download Universal .dmg",
      "install.notes": "Release Notes",
      "install.mac.noteTitle": "Install & First Launch",
      "install.mac.noteDescHtml":
        "Drag <strong>AI Cleaner.app</strong> to Applications. Ad-hoc signed—if prompted, click <strong>Open Anyway</strong> in Privacy &amp; Security.",
      "install.win.primary": "Download .exe Installer",
      "install.win.msi": "Download .msi",
      "install.win.noteTitle": "Windows Native Safeguards",
      "install.win.noteDescHtml":
        "Detects <code>%APPDATA%</code> / <code>%LOCALAPPDATA%</code> client paths and skips NTFS junctions automatically.",
      "install.linux.primary": "Download .AppImage",
      "install.linux.noteTitle": "Launch AppImage",
      "install.source.summary": "Build from Source (Swift 6 · Rust · Node.js 22)",
      "footer.tagline": "AI Cleaner — The Cleaner for the AI Era · AGPLv3 / Commercial License",
      "footer.plugins": "Plugin Registry",
      "demo.chromeTitle": "Live Interactive Desktop UI · Sample Data",
      "demo.reset": "Reset Demo",
      "demo.popout": "Fullscreen ↗",
      "demo.frameLabel": "Interactive AI Cleaner desktop application demo",
    },

    "zh-CN": {
      "meta.title": "AI Cleaner — AI 时代的清理工具",
      "meta.description":
        "AI Cleaner 是 AI 时代的跨平台清理工具，支持 macOS、Windows 与 Linux。一次并行空间体检覆盖主流 AI 客户端与社区插件、Agent Worktrees 与项目空间、开发者工具链缓存及 Skills / MCP 生态资产，确认后移入系统废纸篓。",
      "meta.ogTitle": "AI Cleaner — AI 时代的清理工具",
      "meta.ogDescription": "四大领域联合空间体检、一键安全清理、三档安全边界与白名单分级卸载。全程可见，全程可逆。",
      "a11y.skipLink": "跳到正文",
      "a11y.home": "AI Cleaner 首页",
      "a11y.mainNav": "主导航",
      "a11y.github": "GitHub 仓库",
      "a11y.langSwitch": "切换语言",
      "a11y.themeSwitch": "切换主题",
      "a11y.osSwitch": "快速切换下载平台",
      "a11y.heroStats": "核心能力指标",
      "a11y.radarDeck": "交互式磁盘扫描遥测演示",
      "a11y.radarSvg": "AI Cleaner 存储轨道雷达",
      "a11y.tierTabs": "按清理等级查看样例扫描条目",
      "a11y.shotTabs": "切换产品界面截图",
      "a11y.workflow": "三步安全清理流程",
      "a11y.themeSwatches": "客户端内置主题预览",
      "a11y.uninstallConsole": "分级卸载向导交互预览",
      "a11y.clientSearch": "搜索支持的 AI 客户端",
      "a11y.regionFilter": "按地区生态筛选",
      "a11y.osFilter": "按平台筛选",
      "a11y.installTabs": "选择操作系统安装包",

      "nav.domains": "空间体检",
      "nav.preview": "界面实拍",
      "nav.architecture": "安全边界",
      "nav.uninstaller": "分级卸载",
      "nav.clients": "支持生态",
      "nav.install": "下载安装",
      "header.download": "立即下载",

      "lang.short.en": "EN",
      "lang.short.zh-CN": "中文",
      "lang.short.ja": "JA",
      "lang.system": "跟随系统",
      "lang.en": "English",
      "lang.zh-CN": "简体中文",
      "lang.ja": "日本語",

      "theme.system": "跟随系统",
      "theme.light": "浅色磨砂",
      "theme.dark": "深色极光",

      "hero.pill": "macOS · Windows · Linux · 开源跨平台",
      "hero.titleHtml": "AI 时代的清理工具，<br>扫清冗余，留住核心数据。",
      "hero.lead":
        "一次扫描覆盖 AI 客户端、Git Worktrees、开发缓存与 Skills / MCP。安全项一键移入废纸篓，凭据与主库默认锁定。",
      "hero.ctaSecondary": "了解四大体检领域",
      "hero.checkingRelease": "正在检查 GitHub 最新版本…",
      "hero.releaseNotes": "发布记录",
      "hero.stat1.label": "联合空间体检",
      "hero.stat1.unit": "大领域",
      "hero.stat2.label": "跨平台原生分发",
      "hero.stat2.unit": "大系统",
      "hero.stat3.label": "不可逆永久删除",
      "hero.stat3.unit": "次",

      "radar.scanBtn": "试扫演示",
      "radar.readoutLabel": "可安全释放",
      "radar.readoutSub": "已扫 3.64 GB · 12 项",
      "radar.tab.recommended": "建议清理",
      "radar.tab.review": "按需清理",
      "radar.tab.protected": "锁定保护",
      "radar.footerNote": "仅调用系统废纸篓，不执行永久删除",
      "radar.trashBtn": "模拟移入废纸篓",
      "radar.restoreBtn": "从废纸篓放回原处",
      "radar.lockedBtn": "核心数据已锁定",
      "radar.trashedLabel": "已移入系统废纸篓",
      "radar.trashedSub": "已释放 {size} · 可随时放回原处",
      "radar.trashedNote": "系统废纸篓可逆保护生效中，清空前可一键还原",
      "radar.trashedFlag": "已在废纸篓",
      "radar.scanningLabel": "只读扫描内置规则…",
      "radar.scanningSub": "校验路径与活跃进程锁",
      "radar.tier.recommended.label": "一键安全清理 · 四大领域",
      "radar.tier.recommended.sub": "AI 缓存、开发工具缓存与过期临时项",
      "radar.tier.recommended.note": "全部为可重建缓存或超过 24h 的 AI 临时文件",
      "radar.tier.recommended.i1.title": "CLI 与 MCP 运行缓存",
      "radar.tier.recommended.i1.flag": "一键安全清理",
      "radar.tier.recommended.i2.title": "uv / pnpm / Cargo target 工具链缓存",
      "radar.tier.recommended.i2.flag": "开发缓存",
      "radar.tier.recommended.i3.title": "Electron 渲染缓存与 /tmp 残留",
      "radar.tier.recommended.i3.flag": "一键安全清理",
      "radar.tier.review.label": "按需清理 · 逐项核对",
      "radar.tier.review.sub": "历史会话、Agent Worktree 与重复 Skill 副本",
      "radar.tier.review.note": "支持按项目核对；Git Worktree 与近期 /tmp 项强制手选",
      "radar.tier.review.i1.title": "14 天前历史工作区会话快照",
      "radar.tier.review.i1.flag": "按项目核对",
      "radar.tier.review.i2.title": "Agent 动态任务工作区 / Git Worktree",
      "radar.tier.review.i2.path": "~/.codex/worktrees/task-7f1a (已检查干净)",
      "radar.tier.review.i2.flag": "仅手选",
      "radar.tier.review.i3.title": "跨客户端重复 Skill 副本与失效软链",
      "radar.tier.review.i3.path": "~/.agents/skills/code-review (重复副本)",
      "radar.tier.review.i3.flag": "去重清理",
      "radar.tier.protected.label": "锁定保护 · 禁止误删",
      "radar.tier.protected.sub": "3 项凭据、主数据库与模型权重",
      "radar.tier.protected.note": "凭据与主数据库硬锁定，普通与强制清理均自动拦截",
      "radar.tier.protected.i1.title": "登录凭据与会话主库",
      "radar.tier.protected.i1.flag": "硬锁定",
      "radar.tier.protected.i2.title": "客户端 SQLite 主数据库",
      "radar.tier.protected.i2.flag": "硬锁定",
      "radar.tier.protected.i3.title": "本地模型权重分片",
      "radar.tier.protected.i3.flag": "需二次确认",

      "domains.title": "四大清理领域，一次扫描",
      "domains.sub":
        "直击 AI 开发中最容易膨胀的四类磁盘空间。",
      "domains.c1.title": "AI 客户端与本地模型",
      "domains.c1.descHtml":
        "清理 AI IDE、CLI Agent、桌面客户端与本地模型的缓存、日志与临时文件。",
      "domains.c1.chip1": "内置规则 + 插件生态",
      "domains.c1.chip2": "/tmp 双层隔离",
      "domains.c1.chip3": "白名单分级卸载",
      "domains.c2.title": "项目空间与 Agent Worktrees",
      "domains.c2.descHtml":
        "识别 Agent 遗留的 Git Worktrees 与构建目录，未提交或未推送分支自动保护。",
      "domains.c2.chip1": "项目保护锁",
      "domains.c2.chip2": "Git Worktree 安全注销",
      "domains.c2.chip3": "未提交改动防护",
      "domains.c3.title": "开发者工具链缓存",
      "domains.c3.descHtml":
        "安全回收 <code>uv / pnpm / npm / Cargo / Homebrew</code> 等可重建工具链缓存。",
      "domains.c3.chip1": "Python / JS / Rust",
      "domains.c3.chip2": "Cargo target/",
      "domains.c3.chip3": "受控 CLI Prune",
      "domains.c4.title": "Skills & MCP 生态资产体检",
      "domains.c4.descHtml":
        "盘点各客户端的 Skills 重复副本、悬空软链与失效 MCP 配置。",
      "domains.c4.chip1": "Skills 副本去重",
      "domains.c4.chip2": "悬空软链清理",
      "domains.c4.chip3": "MCP 健康诊断",
      "domains.callout.title": "持续扩展的官方验签插件生态",
      "domains.callout.desc":
        "扫描完成即呈现四大领域统一空间账单；安全缓存项默认收拢一键移入废纸篓，随时可切回明细视图按分类、时间与中/英/日关键词精细筛选。",
      "domains.callout.cta": "浏览插件仓库 ↗",

      "preview.title": "先看清每一字节，再决定去留",
      "preview.sub": "所有界面均来自 AI Cleaner 真实应用实拍。从全局空间总览到废纸篓二次复核，再到长期释放趋势，每一步都透明可控。",
      "preview.tab.scan": "空间总览",
      "preview.tab.trash": "废纸篓复核",
      "preview.tab.trends": "清理趋势",
      "preview.rawLink": "查看原图 ↗",
      "preview.shot.scan.caption": "空间总览 · 实时分组统计与三档分级",
      "preview.shot.scan.alt": "AI Cleaner 空间总览界面，展示各 AI 客户端占用大小、三档清理分级和具体文件明细。",
      "preview.shot.trash.caption": "废纸篓复核 · 路径二次核验与可逆恢复提示",
      "preview.shot.trash.alt": "AI Cleaner 移入系统废纸篓前的确认窗口，列出待清理条目、完整路径与预计释放空间。",
      "preview.shot.trends.caption": "清理趋势 · 累计释放曲线与客户端占用排行",
      "preview.shot.trends.alt": "AI Cleaner 清理记录与客户端排行界面，展示累计与单日释放趋势折线图。",
      "preview.step1.title": "四大领域并行体检",
      "preview.step1.descHtml":
        "按 <kbd class=\"mono\">⌘R</kbd> 或点击扫描，Swift Core 引擎以只读模式并行体检 AI 客户端与社区插件、项目空间与 Worktrees、开发工具缓存以及 Skills / MCP 清单。",
      "preview.step2.title": "一键安全清理或精细筛选",
      "preview.step2.descHtml":
        "首页默认按安全桶一键勾选可重建缓存；也可切入明细视图按项目、时间与关键词筛选。Git Worktree、<code class=\"mono\">/tmp</code> 未归属项与 24h 内活跃项强制逐条手选。",
      "preview.step3.title": "TOCTOU 复核后移入废纸篓",
      "preview.step3.descHtml":
        "清理前再次校验文件身份、修改时间与项目保护锁，拦截符号链接越界；所有文件统一移入系统废纸篓 / 回收站，随时可恢复并自动记入释放趋势。",

      "arch.title": "原生性能，可验证的开源架构",
      "arch.sub": "零 Electron 冗余。基于纯 Swift 6 文件系统引擎、严格方法白名单的 Tauri 2 Rust 宿主，以及与桌面端一致的双生主题与三语实时切换。",
      "arch.tiers.title": "三档清理安全闸门",
      "arch.tiers.descHtml":
        "无论普通清理还是强制清理，核心凭据、登录态及主数据库及其 <code class=\"mono\">-wal / -shm / -journal</code> 附属文件始终硬锁定，不可误删。",
      "arch.t1.pill": "建议清理",
      "arch.t1.rule": "支持一键勾选",
      "arch.t1.desc": "运行缓存、调试日志、更新安装包，以及超过 24 小时未修改且无活跃占用的 AI 临时文件。",
      "arch.t2.pill": "按需清理",
      "arch.t2.rule": "分组勾选 / 近期项仅手选",
      "arch.t2.desc": "历史聊天会话（含 14 天前旧会话与归档）、任务产出、快照、可重建索引，以及 24h 内修改的临时项。",
      "arch.t2.chip3": "/tmp 未归属项 (仅手选)",
      "arch.t3.pill": "不建议清理",
      "arch.t3.rule": "凭据硬锁定 / 权重二次确认",
      "arch.t3.desc": "账号凭据、主数据库默认彻底锁定；体积较大的本地模型权重与插件目录须显式解锁并通过两次风险确认。",
      "arch.tmp.titleHtml": "<code class=\"mono\">/tmp</code> 双层隔离扫描",
      "arch.tmp.l1.title": "AI 特征精准归属",
      "arch.tmp.l1.descHtml":
        "解析 <code class=\"mono\">/private/tmp</code> 与用户临时目录，识别 <code class=\"mono\">claude-*</code>、<code class=\"mono\">codex-*</code>、<code class=\"mono\">cursor-*</code>、<code class=\"mono\">workbuddy-*</code> 等命名特征并自动归入对应客户端。",
      "arch.tmp.l2.title": "未归属临时项独立隔离",
      "arch.tmp.l2.desc": "单独列出当前用户的非空顶层临时项，批量全选与反选均自动跳过，必须核对路径后逐条手动勾选。",
      "arch.tmp.g1": "严格限定 uid == getuid()，跳过 root 及其他用户",
      "arch.tmp.g2": "绝对拦截 *.sock、FIFO、设备节点与越界符号链接",
      "arch.tmp.g3": "自动避开当前 TMPDIR、.task_lock 与活跃 OS 文件锁",
      "arch.themes.title": "三语实时切换、主题与插件验签",
      "arch.themes.descHtml":
        "支持 <strong>EN / 简体中文 / 日本語</strong> 实时切换，社区插件强制 <strong>Ed25519 + SHA-256</strong> 验签。",
      "arch.swatch.dark": "深色极光",
      "arch.swatch.light": "浅色磨砂",

      "uninstall.kicker": "clients/*/manifest.json // 白名单驱动",
      "uninstall.titleHtml": "卸载 AI 客户端，<br>同样安全克制",
      "uninstall.descHtml":
        "市面上的 AI 客户端散落在应用程序目录、用户级目录以及 <code class=\"mono\">npm / pnpm / yarn / bun / brew / pipx / uv</code> 等包管理器中。AI Cleaner 由 Core 引擎依据内置清单与官方验签插件白名单统一生成 4 档卸载计划，前端绝不传入任意路径或 Shell 命令。",
      "uninstall.p1.title": "运行中自动阻断",
      "uninstall.p1.desc": "检测到客户端运行即暂停，绝不强杀进程。",
      "uninstall.p2.title": "受控包管理器执行",
      "uninstall.p2.descHtml": "校验后以固定参数调用 <code>npm / brew / uv</code>，无 Shell 拼接、不用 <code>sudo</code>。",
      "uninstall.p3.title": "受保护项目自动跳过",
      "uninstall.p3.desc": "受保护项目的会话与数据自动跳过。",
      "uninstall.console.title": "分级卸载计划预览",
      "uninstall.console.badge": "白名单校验通过",
      "uninstall.l1.title": "第 1 层 · 应用本体与受控 CLI 包",
      "uninstall.l1.tag": "默认勾选",
      "uninstall.l1.descHtml": "移走主程序本体或通过固定模板卸载 <code>npm / brew / uv</code> CLI 包。",
      "uninstall.l2.title": "第 2 层 · 缓存、日志与系统残留",
      "uninstall.l2.tag": "默认勾选",
      "uninstall.l2.descHtml": "将可重建的 <code>Caches</code>、<code>Logs</code> 与临时残留移入废纸篓。",
      "uninstall.l3.title": "第 3 & 4 层 · 会话记录、配置与登录凭据",
      "uninstall.l3.tag": "默认保留",
      "uninstall.l3.desc": "默认完整保留；如需彻底抹除凭据与主数据库，须勾选并手动输入客户端名称完成二次确认。",
      "uninstall.sum.app": "移除应用本体 / CLI 包",
      "uninstall.sum.cache": "清理缓存与日志残留",
      "uninstall.sum.creds": "彻底清除会话与登录凭据",
      "uninstall.sum.none": "<span>未勾选任何卸载层 · <strong>不会改动本机文件</strong></span>",
      "uninstall.sum.danger": "<span>预计执行：{actions} · <strong>含凭据层：须手动输入客户端名称二次确认</strong></span>",
      "uninstall.sum.safe": "<span>预计执行：{actions} · <strong>完整保留聊天会话与登录凭据</strong></span>",

      "clients.title": "内置规则 + 社区插件，持续覆盖主流 AI 客户端",
      "clients.subHtml":
        "开箱内置国内外及开源主流 AI 客户端规则，更可通过官方 <a class=\"inline-link\" href=\"https://github.com/qiyuanjuzheng/ai-cleaner-plugins\" target=\"_blank\" rel=\"noopener noreferrer\">社区插件市场（Ed25519 验签）</a> 一键扩展更多新工具，无需等待主程序发版。",
      "clients.searchPlaceholder": "搜索客户端名称或形态，例如 Cursor、豆包、CLI、本地模型…",
      "clients.region.all": "全部",
      "clients.region.intl": "国际与开源 30",
      "clients.region.cn": "国内客户端 11",
      "clients.os.all": "全平台",
      "clients.legend.full": "支持扫描与安全卸载",
      "clients.legend.scan": "仅扫描清理（IDE 插件 / 系统包 / 纯数据目录）",
      "clients.legend.none": "该平台暂无规则",
      "clients.counter": "当前显示 {shown} 款内置客户端 · 更多通过官方插件扩展",
      "clients.counterLoading": "当前显示 {shown} 款内置客户端 · 正在同步插件仓库…",
      "clients.counterWithPlugins": "共 {shown} 款客户端（{builtIn} 内置 + {plugins} 社区插件实时同步）",
      "clients.pluginBadge": "插件",
      "clients.pluginType": "官方验签插件包",
      "clients.empty": "没有匹配「{query}」的内置客户端，试试搜索 Cursor、豆包 或 CLI，或前往社区插件市场查看。",
      "clients.expand": "展开全部 {count} 款客户端",
      "clients.collapse": "收起部分客户端",
      "clients.status.full": "支持扫描清理与安全卸载",
      "clients.status.scan": "支持空间扫描清理",
      "clients.status.none": "该平台暂无规则",

      "install.title": "下载 AI Cleaner",
      "install.loading": "正在从 GitHub Releases 读取最新正式版…",
      "install.ready": "最新正式版 {tag} · 三端安装包已就绪",
      "install.fallback": "正式安装包请前往 GitHub Releases 获取",
      "install.mac.badge": "macOS 14 Sonoma+ · Apple Silicon & Intel 通用版",
      "install.mac.title": "Universal DMG 安装包",
      "install.mac.desc": "Apple Silicon 与 Intel 通用包，支持应用内验签更新。",
      "install.mac.cta": "下载 macOS DMG",
      "install.mac.stepsTitle": "安装与首次打开说明",
      "install.mac.s1": "下载并双击打开 <code class=\"mono\">.dmg</code> 镜像。",
      "install.mac.s2": "将 <strong>AI Cleaner.app</strong> 拖入「应用程序」文件夹。",
      "install.mac.s3": "正式包采用 ad-hoc 签名：首次打开若被拦截，核对 SHA-256 后前往「系统设置 → 隐私与安全性」点击「仍要打开」。",
      "install.win.badge": "Windows x64 · 支持应用内验签更新",
      "install.win.title": "NSIS (.exe) 与 MSI 安装包",
      "install.win.desc": "提供支持自动更新的 NSIS 安装包，以及适合批量部署的 MSI。",
      "install.win.cta1": "下载 Windows NSIS (.exe)",
      "install.win.cta2": "下载 MSI 安装包",
      "install.win.stepsTitle": "安装与安全提示",
      "install.win.s1": "下载对应安装包并核对 <code class=\"mono\">SHA256SUMS.txt</code> 校验和。",
      "install.win.s2": "Windows 安装包跳过 Authenticode 商业证书，系统可能提示未知发布者；Smart App Control 开启时需确认来源后放行。",
      "install.win.s3": "Windows 卸载规则仅作用于 <code class=\"mono\">%LOCALAPPDATA%\\Programs</code> 等用户级目录。",
      "install.linux.badge": "Linux x64 · AppImage / DEB / RPM",
      "install.linux.title": "多发行版原生格式",
      "install.linux.desc": "提供支持自动更新的 AppImage，以及 .deb / .rpm 安装包。",
      "install.linux.cta1": "下载 AppImage",
      "install.linux.stepsTitle": "安装与权限说明",
      "install.linux.s1": "AppImage 下载后执行 <code class=\"mono\">chmod +x AI-Cleaner-*.AppImage</code> 即可运行。",
      "install.linux.s2": "DEB / RPM 安装后若检测到新版本，工具栏「检查更新」将引导跳转 GitHub Releases 下载。",
      "install.linux.s3": "Linux 卸载规则仅处理用户级 AppImage、<code class=\"mono\">~/.local</code> 及用户级包管理器安装。",
      "install.allReleases": "查看 GitHub 全部发布版本 ↗",
      "install.checksums": "核对 SHA-256 校验文件 ↗",
      "install.sourceSummary": "从源码本地构建（Swift 6 + rustup + Node.js 22）",
      "install.copy": "复制命令",
      "install.copied": "已复制 ✓",
      "install.copyOk": "构建命令已复制到剪贴板。",
      "install.copyErr": "复制失败，请手动选中命令复制。",
      "install.buildDocs": "阅读完整构建与隔离沙盒运行说明 ↗",

      "os.hero.macos": "下载 macOS 通用版 (.dmg)",
      "os.hero.windows": "下载 Windows 安装包 (.exe)",
      "os.hero.linux": "下载 Linux AppImage",

      "footer.desc": "AI 时代的跨平台开源清理工具，支持 macOS、Windows 与 Linux。",
      "footer.source": "GitHub 源码",
      "footer.releases": "发布记录",
      "footer.changelog": "更新日志",
      "footer.license": "AGPLv3 / 商业授权",
      "footer.icons": "图标许可声明",

      "skip": "跳到正文",
      "a11y.primaryNav": "主导航",
      "a11y.switchOs": "切换操作系统",
      "a11y.switchShot": "切换应用截图",
      "a11y.filterRegion": "按生态筛选",
      "a11y.filterOs": "按平台筛选",
      "nav.safety": "安全机制",
      "nav.uninstall": "安全卸载",
      "hero.ctaDomains": "了解四大清理领域",
      "hero.meta": "仅移入废纸篓 · 原生 Swift 6 + Tauri 2",
      "domains.callout.descHtml":
        "内置规则外，可直接在应用内安装 <code>ai-cleaner-plugins</code> 官方验签插件。",
      "safety.title": "仅移入废纸篓，凭据硬锁定",
      "safety.sub":
        "零永久删除——所有条目经校验后移入系统废纸篓，随时可还原。",
      "safety.c1.title": "绝不永久删除",
      "safety.c1.descHtml":
        "无 <code>rm -rf</code> 或 <code>unlink</code>，全部走系统废纸篓 / 回收站。",
      "safety.c2.title": "凭据与主库硬锁定",
      "safety.c2.descHtml":
        "<code>auth.json</code>、<code>Cookies</code>、钥匙串及 SQLite 主库（含 <code>-wal/-shm</code>）强制不可选。",
      "safety.c3.title": "符号链接、进程锁与云盘防护",
      "safety.c3.descHtml":
        "移入前复核文件身份，自动跳过符号链接、运行锁与云盘同步目录。",
      "radar.title": "三档安全体检预览",
      "radar.rescan": "重新扫描",
      "radar.footerDefault": "安全缓存与日志 · 下次启动自动重建",
      "uninstall.title": "彻底卸载应用，但不动你的聊天记录",
      "uninstall.subHtml":
        "白名单驱动分级卸载。默认只删应用与缓存，聊天记录、配置与凭据完整保留。",
      "uninstall.console.sub": "分级安全卸载交互预览",
      "uninstall.console.status": "未运行 · 可卸载",
      "uninstall.l1.badge": "默认勾选",
      "uninstall.l2.badge": "默认勾选",
      "uninstall.l3.badge": "需手输名称确认",
      "uninstall.l3.descHtml":
        "会话历史、配置与登录态。默认不勾选，需手动输入名称确认。",
      "clients.sub":
        "搜索主流 AI IDE、CLI Agent、桌面端与本地模型引擎，查看三端支持。",
      "clients.filter.all": "全部",
      "clients.filter.intl": "国际与开源",
      "clients.filter.cn": "国内生态",
      "clients.filter.allOs": "全部平台",
      "clients.expandDefault": "展开全部内置客户端",
      "clients.morePlugins": "还想看更多客户端？浏览官方验签插件仓库 ↗",
      "arch.stack.title": "三层原生架构，零 Electron 冗余",
      "arch.stack.descHtml":
        "纯 <strong>Swift 6</strong> 核心 + <strong>Tauri 2</strong> Rust 宿主 + <strong>React 19</strong> 虚拟列表，零 Electron 冗余。",
      "arch.i18n.title": "三语实时切换与 Ed25519 插件验签",
      "arch.themeTitle": "与桌面端一致的双生主题",
      "arch.themeSub":
        "自动跟随系统外观，也可点击下方实时预览桌面端双生主题。",
      "install.mac.primary": "下载 Universal .dmg",
      "install.notes": "更新日志",
      "install.mac.noteTitle": "安装与首次打开说明",
      "install.mac.noteDescHtml":
        "拖入应用程序即可使用。采用 ad-hoc 签名，首次拦截请在「隐私与安全性」点击<strong>仍要打开</strong>。",
      "install.win.primary": "下载 .exe 安装包",
      "install.win.msi": "下载 .msi",
      "install.win.noteTitle": "Windows 原生安全适配",
      "install.win.noteDescHtml":
        "自动识别 <code>%APPDATA%</code> / <code>%LOCALAPPDATA%</code> 客户端路径，并自动跳过 NTFS 重解析点与联接点。",
      "install.linux.primary": "下载 .AppImage",
      "install.linux.noteTitle": "启动 AppImage",
      "install.source.summary": "从源码本地构建（Swift 6 · Rust · Node.js 22）",
      "footer.tagline": "AI Cleaner — AI 时代的清理工具 · AGPLv3 / 商业授权",
      "footer.plugins": "插件仓库",
      "demo.chromeTitle": "真实桌面端交互体验 · 示例数据",
      "demo.reset": "重置演示",
      "demo.popout": "全屏体验 ↗",
      "demo.frameLabel": "AI Cleaner 真实桌面端交互演示",
    },

    ja: {
      "meta.title": "AI Cleaner — AI 時代のクリーナー",
      "meta.description":
        "AI Cleaner は macOS・Windows・Linux 対応の AI 時代向けクロスプラットフォームクリーナーです。AI クライアント＆コミュニティプラグイン、Agent Git Worktree、開発ツールキャッシュ、Skills / MCP 資産を並列診断し、安全にゴミ箱へ移動します。",
      "meta.ogTitle": "AI Cleaner — AI 時代のクリーナー",
      "meta.ogDescription": "4 領域の一括スペース診断、ワンクリック安全クリーン、3 段階ガードレール、ホワイトリスト段階アンインストール。",
      "a11y.skipLink": "本文へスキップ",
      "a11y.home": "AI Cleaner ホーム",
      "a11y.mainNav": "メインナビゲーション",
      "a11y.github": "GitHub リポジトリ",
      "a11y.langSwitch": "言語を切り替え",
      "a11y.themeSwitch": "テーマを切り替え",
      "a11y.osSwitch": "ダウンロード対象 OS を切り替え",
      "a11y.heroStats": "主要機能指標",
      "a11y.radarDeck": "インタラクティブ診断レーダーデモ",
      "a11y.radarSvg": "AI Cleaner ストレージ軌道レーダー",
      "a11y.tierTabs": "安全ランク別にサンプル項目を表示",
      "a11y.shotTabs": "画面スクリーンショットを切り替え",
      "a11y.workflow": "3 ステップ安全クリーンフロー",
      "a11y.themeSwatches": "デスクトップテーマプレビュー",
      "a11y.uninstallConsole": "段階アンインストールプレビュー",
      "a11y.clientSearch": "対応 AI クライアントを検索",
      "a11y.regionFilter": "エコシステムで絞り込み",
      "a11y.osFilter": "OS で絞り込み",
      "a11y.installTabs": "OS インストーラーを選択",

      "nav.domains": "スペース診断",
      "nav.preview": "画面プレビュー",
      "nav.architecture": "安全設計",
      "nav.uninstaller": "安全アンインストール",
      "nav.clients": "対応エコシステム",
      "nav.install": "ダウンロード",
      "header.download": "ダウンロード",

      "lang.short.en": "EN",
      "lang.short.zh-CN": "中文",
      "lang.short.ja": "JA",
      "lang.system": "システムに従う",
      "lang.en": "English",
      "lang.zh-CN": "简体中文",
      "lang.ja": "日本語",

      "theme.system": "システムに従う",
      "theme.light": "フロストライト",
      "theme.dark": "オーロラダーク",

      "hero.pill": "macOS · Windows · Linux · オープンソース",
      "hero.titleHtml": "AI 時代のクリーナー。<br>不要物を一掃し、大切なデータを守る。",
      "hero.lead":
        "AI クライアント、Git Worktree、開発キャッシュ、Skills / MCP を一括スキャン。安全にゴミ箱へ移動し、認証情報はロックします。",
      "hero.ctaSecondary": "4 つの診断領域を見る",
      "hero.checkingRelease": "GitHub 最新リリースを確認中…",
      "hero.releaseNotes": "リリースノート",
      "hero.stat1.label": "統合スペース診断",
      "hero.stat1.unit": "領域",
      "hero.stat2.label": "ネイティブ対応",
      "hero.stat2.unit": "OS",
      "hero.stat3.label": "不可逆な完全削除",
      "hero.stat3.unit": "回",

      "radar.scanBtn": "スキャン体験",
      "radar.readoutLabel": "安全に解放可能",
      "radar.readoutSub": "3.64 GB · 12 件",
      "radar.tab.recommended": "推奨",
      "radar.tab.review": "要確認",
      "radar.tab.protected": "保護ロック",
      "radar.footerNote": "常に OS のゴミ箱へ移動（完全削除は行いません）",
      "radar.trashBtn": "ゴミ箱移動を試す",
      "radar.restoreBtn": "ゴミ箱から戻す",
      "radar.lockedBtn": "保護ロック済み",
      "radar.trashedLabel": "ゴミ箱へ移動済み",
      "radar.trashedSub": "{size} を解放 · いつでも復元可能",
      "radar.trashedNote": "ゴミ箱を空にするまでいつでも元の場所に戻せます",
      "radar.trashedFlag": "ゴミ箱内",
      "radar.scanningLabel": "読み取り専用スキャン中…",
      "radar.scanningSub": "パスとロック状態を検証中",
      "radar.tier.recommended.label": "ワンクリック安全 · 4 領域",
      "radar.tier.recommended.sub": "AI キャッシュ・開発キャッシュ・古い /tmp 項目",
      "radar.tier.recommended.note": "再生成可能なキャッシュ、または 24 時間以上未更新の AI 一時ファイル",
      "radar.tier.recommended.i1.title": "CLI & MCP 実行キャッシュ",
      "radar.tier.recommended.i1.flag": "安全クリーン",
      "radar.tier.recommended.i2.title": "uv / pnpm / Cargo target キャッシュ",
      "radar.tier.recommended.i2.flag": "開発キャッシュ",
      "radar.tier.recommended.i3.title": "Electron キャッシュと /tmp 残骸",
      "radar.tier.recommended.i3.flag": "安全クリーン",
      "radar.tier.review.label": "要確認 · 個別チェック",
      "radar.tier.review.sub": "古いセッション・Agent Worktree・重複 Skill",
      "radar.tier.review.note": "プロジェクト単位で確認；Git Worktree と直近 /tmp は手動選択のみ",
      "radar.tier.review.i1.title": "14 日以上前のワークスペース履歴",
      "radar.tier.review.i1.flag": "プロジェクト別",
      "radar.tier.review.i2.title": "Agent タスク作業領域 / Git Worktree",
      "radar.tier.review.i2.path": "~/.codex/worktrees/task-7f1a (クリーン確認済)",
      "radar.tier.review.i2.flag": "手動のみ",
      "radar.tier.review.i3.title": "重複 Skill コピーとリンク切れ",
      "radar.tier.review.i3.path": "~/.agents/skills/code-review (重複)",
      "radar.tier.review.i3.flag": "重複整理",
      "radar.tier.protected.label": "強固ロック · 誤削除防止",
      "radar.tier.protected.sub": "認証情報・主 DB・ローカルモデル重み",
      "radar.tier.protected.note": "認証情報と主データベースはすべてのクリーン処理で強制ロック",
      "radar.tier.protected.i1.title": "ログイン認証情報とセッション主 DB",
      "radar.tier.protected.i1.flag": "強制ロック",
      "radar.tier.protected.i2.title": "クライアント主 SQLite データベース",
      "radar.tier.protected.i2.flag": "強制ロック",
      "radar.tier.protected.i3.title": "ローカルモデル重みファイル",
      "radar.tier.protected.i3.flag": "二重確認が必要",

      "domains.title": "4 つの清掃領域を一括スキャン",
      "domains.sub":
        "AI 開発で肥大化しやすい 4 領域をまとめて可視化。",
      "domains.c1.title": "AI クライアント & ローカルモデル",
      "domains.c1.descHtml":
        "AI IDE・CLI Agent・デスクトップ・ローカルモデルのキャッシュやログを安全に整理。",
      "domains.c1.chip1": "内蔵ルール + プラグイン",
      "domains.c1.chip2": "/tmp 二層分離",
      "domains.c1.chip3": "安全アンインストール",
      "domains.c2.title": "プロジェクト空間 & Agent Worktrees",
      "domains.c2.descHtml":
        "Agent が残した Git Worktree やビルド残骸を検出。未コミット作業は自動保護。",
      "domains.c2.chip1": "プロジェクト保護ロック",
      "domains.c2.chip2": "Worktree 安全解除",
      "domains.c2.chip3": "未コミット保護",
      "domains.c3.title": "開発ツールチェーンキャッシュ",
      "domains.c3.descHtml":
        "<code>uv / pnpm / npm / Cargo / Homebrew</code> の再生成可能なキャッシュを解放。",
      "domains.c3.chip1": "Python / JS / Rust",
      "domains.c3.chip2": "Cargo target/",
      "domains.c3.chip3": "シェル非経由 Prune",
      "domains.c4.title": "Skills & MCP 資産インベントリ",
      "domains.c4.descHtml":
        "クライアント横断で重複 Skill・壊れたリンク・異常な MCP 設定を棚卸し。",
      "domains.c4.chip1": "Skill 重複整理",
      "domains.c4.chip2": "リンク切れ検出",
      "domains.c4.chip3": "MCP ヘルス診断",
      "domains.callout.title": "公式署名済みプラグインで広がる対応範囲",
      "domains.callout.desc":
        "スキャン完了と同時に 4 領域の解放可能容量を表示。安全なキャッシュはワンクリックでゴミ箱へ、必要に応じて詳細ビューで細かく絞り込めます。",
      "domains.callout.cta": "プラグイン一覧を見る ↗",

      "preview.title": "すべてのバイトを確認してから決める",
      "preview.sub": "AI Cleaner の実際の動作画面。スペース総覧からゴミ箱移動前の最終確認、解放トレンドまで透明に管理できます。",
      "preview.tab.scan": "スペース総覧",
      "preview.tab.trash": "ゴミ箱確認",
      "preview.tab.trends": "解放トレンド",
      "preview.rawLink": "原寸表示 ↗",
      "preview.shot.scan.caption": "スペース総覧 · リアルタイム集計と 3 段階分類",
      "preview.shot.scan.alt": "AI Cleaner のスペース総覧画面。",
      "preview.shot.trash.caption": "ゴミ箱確認 · パス再検証と復元ガイド",
      "preview.shot.trash.alt": "AI Cleaner のゴミ箱移動確認モーダル。",
      "preview.shot.trends.caption": "解放トレンド · 累計解放グラフとクライアント別内訳",
      "preview.shot.trends.alt": "AI Cleaner のクリーン履歴とトレンド画面。",
      "preview.step1.title": "4 領域の並列・読み取り専用スキャン",
      "preview.step1.descHtml":
        "<kbd class=\"mono\">⌘R</kbd> またはスキャンボタンで、Swift Core が AI クライアント、Worktree、開発キャッシュ、Skills / MCP を読み取り専用で並列診断します。",
      "preview.step2.title": "ワンクリック安全クリーンまたは詳細絞り込み",
      "preview.step2.descHtml":
        "安全なキャッシュは一括選択可能。Git Worktree、未帰属 <code class=\"mono\">/tmp</code>、24 時間以内の変更項目は手動選択のみに限定されます。",
      "preview.step3.title": "TOCTOU 再検証のうえゴミ箱へ移動",
      "preview.step3.descHtml":
        "実行直前にファイル同一性・更新時刻・シンボリックリンク境界・保護ロックを再検証し、必ず OS のゴミ箱へ移動します。",

      "arch.title": "ネイティブ性能と検証可能なオープンソース設計",
      "arch.sub": "Electron 不要の軽量ネイティブ構成。Swift 6 コア、厳格なホワイトリストを備えた Tauri 2 Rust ホスト、デスクトップと統一されたテーマと 3 言語 UI。",
      "arch.tiers.title": "3 段階クリーン安全ゲート",
      "arch.tiers.descHtml":
        "認証情報・ログイン状態・主データベースおよび <code class=\"mono\">-wal / -shm / -journal</code> 付随ファイルは常に強制ロックされます。",
      "arch.t1.pill": "推奨",
      "arch.t1.rule": "ワンクリック安全クリーン",
      "arch.t1.desc": "実行キャッシュ、ログ、更新ファイル、24 時間以上未更新でロックのない AI 一時ファイル。",
      "arch.t2.pill": "要確認",
      "arch.t2.rule": "グループ確認 / 直近項目は手動のみ",
      "arch.t2.desc": "古いチャット履歴、タスク出力、スナップショット、再構築可能インデックス、Agent Worktree、24 時間以内の一時項目。",
      "arch.t2.chip3": "未帰属 /tmp (手動のみ)",
      "arch.t3.pill": "非推奨",
      "arch.t3.rule": "認証は強制ロック / モデル重みは二重確認",
      "arch.t3.desc": "認証情報と主 DB は完全ロック。大規模モデル重みや拡張機能は明示的な解除と二重確認が必要です。",
      "arch.tmp.titleHtml": "<code class=\"mono\">/tmp</code> 二層分離スキャン",
      "arch.tmp.l1.title": "AI シグネチャによる自動帰属",
      "arch.tmp.l1.descHtml":
        "<code class=\"mono\">/private/tmp</code> とユーザー一時領域を正規化し、<code class=\"mono\">claude-*</code>・<code class=\"mono\">codex-*</code>・<code class=\"mono\">cursor-*</code>・<code class=\"mono\">workbuddy-*</code> 等を対応クライアントへ帰属します。",
      "arch.tmp.l2.title": "未帰属項目を独立表示",
      "arch.tmp.l2.desc": "現在ユーザー所有の未帰属項目は一括選択から自動除外され、パス確認後の手動チェックのみ許可されます。",
      "arch.tmp.g1": "uid == getuid() を厳格検証し他ユーザー領域をスキップ",
      "arch.tmp.g2": "*.sock・FIFO・デバイスノード・リンク越境を完全遮断",
      "arch.tmp.g3": "稼働中の TMPDIR・.task_lock・OS ファイルロックを回避",
      "arch.themes.title": "3 言語即時切替・テーマ・署名検証プラグイン",
      "arch.themes.descHtml":
        "<strong>EN / 简体中文 / 日本語</strong> の即時切替と、<strong>Ed25519 + SHA-256</strong> 署名検証プラグイン。",
      "arch.swatch.dark": "オーロラダーク",
      "arch.swatch.light": "フロストライト",

      "uninstall.kicker": "clients/*/manifest.json // ホワイトリスト駆動",
      "uninstall.titleHtml": "AI クライアントの削除も、<br>同じ安全基準で",
      "uninstall.descHtml":
        "AI ツールはアプリ本体や <code class=\"mono\">npm / pnpm / yarn / bun / brew / pipx / uv</code> に分散しています。Core がホワイトリストから 4 段階プランを生成し、UI から任意パスやシェルコマンドは一切送信しません。",
      "uninstall.p1.title": "実行中は自動ブロック",
      "uninstall.p1.desc": "起動中のクライアントを検知すると停止し、強制終了しません。",
      "uninstall.p2.title": "安全なパッケージ管理実行",
      "uninstall.p2.descHtml": "検証済み <code>npm / brew / uv</code> を固定引数で実行。シェル結合・<code>sudo</code> なし。",
      "uninstall.p3.title": "保護プロジェクトを自動スキップ",
      "uninstall.p3.desc": "保護中プロジェクトのデータは自動でスキップされます。",
      "uninstall.console.title": "段階アンインストールプレビュー",
      "uninstall.console.badge": "ホワイトリスト検証済",
      "uninstall.l1.title": "第 1 層 · アプリ本体 & 管理下 CLI パッケージ",
      "uninstall.l1.tag": "既定で選択",
      "uninstall.l1.descHtml": "アプリ本体をゴミ箱へ移動、または検証済み <code>npm / brew / uv</code> パッケージを削除。",
      "uninstall.l2.title": "第 2 層 · キャッシュ・ログ・システム残骸",
      "uninstall.l2.tag": "既定で選択",
      "uninstall.l2.descHtml": "再生成可能な <code>Caches</code>・<code>Logs</code>・一時残骸をゴミ箱へ移動。",
      "uninstall.l3.title": "第 3・4 層 · 会話履歴・設定・ログイン認証情報",
      "uninstall.l3.tag": "既定で保持",
      "uninstall.l3.desc": "既定で完全に保持されます。認証情報と主 DB を消去する場合はチェックのうえクライアント名の手入力確認が必要です。",
      "uninstall.sum.app": "アプリ本体 / CLI を削除",
      "uninstall.sum.cache": "キャッシュとログを整理",
      "uninstall.sum.creds": "履歴と認証情報を消去",
      "uninstall.sum.none": "<span>未選択 · <strong>ローカルファイルは変更されません</strong></span>",
      "uninstall.sum.danger": "<span>予定: {actions} · <strong>認証層を含むためクライアント名の入力確認が必要</strong></span>",
      "uninstall.sum.safe": "<span>予定: {actions} · <strong>会話履歴とログイン認証情報を保持</strong></span>",

      "clients.title": "内蔵ルール + 署名付きプラグインで広がる AI エコシステム",
      "clients.subHtml":
        "国内外および OSS の主要 AI クライアントを標準内蔵し、さらに <a class=\"inline-link\" href=\"https://github.com/qiyuanjuzheng/ai-cleaner-plugins\" target=\"_blank\" rel=\"noopener noreferrer\">Ed25519 署名検証済みプラグイン市場</a> から新しいツールをワンクリックで追加できます。",
      "clients.searchPlaceholder": "クライアント名や種別で検索（例: Cursor、Codex、CLI、Local）…",
      "clients.region.all": "すべて",
      "clients.region.intl": "グローバル & OSS (30)",
      "clients.region.cn": "中国系 (11)",
      "clients.os.all": "全 OS",
      "clients.legend.full": "スキャン・クリーン・安全アンインストール対応",
      "clients.legend.scan": "スキャン・クリーンのみ（IDE 拡張 / システム管理 / データ領域）",
      "clients.legend.none": "この OS では未収録",
      "clients.counter": "内蔵 {shown} 件を表示 · 署名済みプラグインで随時拡張",
      "clients.counterLoading": "内蔵 {shown} 件を表示 · プラグイン一覧を同期中…",
      "clients.counterWithPlugins": "全 {shown} 件のクライアント（内蔵 {builtIn} + コミュニティプラグイン {plugins}）",
      "clients.pluginBadge": "プラグイン",
      "clients.pluginType": "署名済みクライアントパック",
      "clients.empty": "「{query}」に一致する内蔵クライアントはありません。Cursor・Codex・CLI やプラグイン市場をお試しください。",
      "clients.expand": "全 {count} 件を表示",
      "clients.collapse": "折りたたむ",
      "clients.status.full": "スキャン・クリーン・安全アンインストール対応",
      "clients.status.scan": "スペーススキャン・クリーン対応",
      "clients.status.none": "この OS では未収録",

      "install.title": "AI Cleaner をダウンロード",
      "install.loading": "GitHub Releases から最新版を確認中…",
      "install.ready": "最新正式版 {tag} · macOS / Windows / Linux 準備完了",
      "install.fallback": "公式インストーラーは GitHub Releases から取得できます",
      "install.mac.badge": "macOS 14 Sonoma+ · Apple Silicon & Intel ユニバーサル",
      "install.mac.title": "Universal DMG インストーラー",
      "install.mac.desc": "Apple Silicon・Intel 両対応ユニバーサル版。署名済み自動更新に対応。",
      "install.mac.cta": "macOS DMG をダウンロード",
      "install.mac.stepsTitle": "インストールと初回起動",
      "install.mac.s1": "<code class=\"mono\">.dmg</code> をダウンロードして開きます。",
      "install.mac.s2": "<strong>AI Cleaner.app</strong> を「アプリケーション」フォルダへドラッグします。",
      "install.mac.s3": "ad-hoc 署名版のため、初回起動時に警告が出た場合は SHA-256 確認後に「システム設定 → プライバシーとセキュリティ」から許可してください。",
      "install.win.badge": "Windows x64 · 署名検証済みアプリ内更新対応",
      "install.win.title": "NSIS (.exe) & MSI インストーラー",
      "install.win.desc": "自動更新対応の NSIS と、企業展開向け MSI を提供。",
      "install.win.cta1": "Windows NSIS (.exe) をダウンロード",
      "install.win.cta2": "MSI をダウンロード",
      "install.win.stepsTitle": "インストールとセキュリティ注意",
      "install.win.s1": "インストーラーを取得し <code class=\"mono\">SHA256SUMS.txt</code> で照合してください。",
      "install.win.s2": "Authenticode 商用証明書は未付与のため、SmartScreen / Smart App Control 確認画面が表示される場合があります。",
      "install.win.s3": "Windows のアンインストール規則は <code class=\"mono\">%LOCALAPPDATA%\\Programs</code> などユーザー領域のみを対象とします。",
      "install.linux.badge": "Linux x64 · AppImage / DEB / RPM",
      "install.linux.title": "主要ディストリビューション向けパッケージ",
      "install.linux.desc": "自動更新対応 AppImage と .deb / .rpm パッケージを提供。",
      "install.linux.cta1": "AppImage をダウンロード",
      "install.linux.stepsTitle": "インストールと実行権限",
      "install.linux.s1": "AppImage は <code class=\"mono\">chmod +x AI-Cleaner-*.AppImage</code> 後にそのまま実行できます。",
      "install.linux.s2": "DEB / RPM 版は更新検出時に GitHub Releases へ案内します。",
      "install.linux.s3": "Linux のアンインストール規則はユーザー領域の AppImage・<code class=\"mono\">~/.local</code>・ユーザーパッケージ管理のみを対象とします。",
      "install.allReleases": "GitHub の全リリースを見る ↗",
      "install.checksums": "SHA-256 チェックサムを確認 ↗",
      "install.sourceSummary": "ソースからローカルビルド（Swift 6 + rustup + Node.js 22）",
      "install.copy": "コピー",
      "install.copied": "コピー済 ✓",
      "install.copyOk": "ビルドコマンドをクリップボードにコピーしました。",
      "install.copyErr": "コピーに失敗しました。手動で選択してコピーしてください。",
      "install.buildDocs": "詳細なビルド・サンドボックス検証ガイド ↗",

      "os.hero.macos": "macOS 向けダウンロード (.dmg)",
      "os.hero.windows": "Windows 向けダウンロード (.exe)",
      "os.hero.linux": "Linux 向けダウンロード (.AppImage)",

      "footer.desc": "macOS・Windows・Linux 対応の AI 時代向けオープンソースクリーナー。",
      "footer.source": "GitHub ソース",
      "footer.releases": "リリース",
      "footer.changelog": "変更履歴",
      "footer.license": "AGPLv3 / 商用ライセンス",
      "footer.icons": "アイコン権利表記",

      "skip": "本文へスキップ",
      "a11y.primaryNav": "メインナビゲーション",
      "a11y.switchOs": "プラットフォーム切替",
      "a11y.switchShot": "画面プレビュー切替",
      "a11y.filterRegion": "エコシステムで絞り込み",
      "a11y.filterOs": "OS で絞り込み",
      "nav.safety": "安全設計",
      "nav.uninstall": "安全アンインストール",
      "hero.ctaDomains": "4 つの清掃領域を見る",
      "hero.meta": "ゴミ箱移動のみ · Swift 6 + Tauri 2",
      "domains.callout.descHtml":
        "内蔵ルールに加え、アプリ内から <code>ai-cleaner-plugins</code> の署名済みプラグインを導入可能。",
      "safety.title": "ゴミ箱移動のみ。認証情報は完全ロック。",
      "safety.sub":
        "永久削除ゼロ。すべての対象は検証のうえ OS のゴミ箱へ移動します。",
      "safety.c1.title": "永久削除は一切なし",
      "safety.c1.descHtml":
        "<code>rm -rf</code> / <code>unlink</code> 不使用。いつでもゴミ箱から復元できます。",
      "safety.c2.title": "認証情報・SQLite をロック",
      "safety.c2.descHtml":
        "<code>auth.json</code>・<code>Cookies</code>・キーチェーン・SQLite 主 DB（<code>-wal/-shm</code> 含む）は選択不可。",
      "safety.c3.title": "リンク・ロック・同期フォルダ保護",
      "safety.c3.descHtml":
        "直前にファイル同一性を再検証。シンボリックリンク・ロック中ファイル・同期先は回避。",
      "radar.title": "3 段階安全インスペクター",
      "radar.rescan": "再スキャン",
      "radar.footerDefault": "安全なキャッシュ・ログ · 次回起動時に自動再生成",
      "uninstall.title": "会話履歴を守りながら、きれいにアンインストール",
      "uninstall.subHtml":
        "ホワイトリスト方式の段階アンインストール。既定はアプリとキャッシュのみ削除し、履歴と認証情報を保持。",
      "uninstall.console.sub": "段階的安全アンインストール・プレビュー",
      "uninstall.console.status": "未起動 · 実行可能",
      "uninstall.l1.badge": "既定",
      "uninstall.l2.badge": "既定",
      "uninstall.l3.badge": "任意・名称入力必須",
      "uninstall.l3.descHtml":
        "履歴・設定・ログイン情報。既定オフ、名称入力による確認が必須。",
      "clients.sub":
        "AI IDE・CLI Agent・デスクトップ・ローカルモデルを検索し、3 OS 対応を確認。",
      "clients.filter.all": "すべて",
      "clients.filter.intl": "グローバル・OSS",
      "clients.filter.cn": "中国エコシステム",
      "clients.filter.allOs": "全 OS",
      "clients.expandDefault": "内蔵クライアントをすべて表示",
      "clients.morePlugins": "さらに探す？署名済みコミュニティプラグイン一覧 ↗",
      "arch.stack.title": "3 層ネイティブ構成・軽量高速",
      "arch.stack.descHtml":
        "<strong>Swift 6</strong> コア + <strong>Tauri 2</strong> Rust ホスト + <strong>React 19</strong> 仮想リスト。Electron 不要。",
      "arch.i18n.title": "3 言語即時切替・Ed25519 プラグイン検証",
      "arch.themeTitle": "デスクトップアプリと統一されたテーマ",
      "arch.themeSub":
        "OS 外観に自動追従。下のボタンでデスクトップ同一テーマを今すぐ切替。",
      "install.mac.primary": "Universal .dmg をダウンロード",
      "install.notes": "リリースノート",
      "install.mac.noteTitle": "インストールと初回起動",
      "install.mac.noteDescHtml":
        "アプリケーションへ移動して起動。ad-hoc 署名のため警告時は「プライバシーとセキュリティ」から<strong>このまま開く</strong>を選択。",
      "install.win.primary": ".exe インストーラーを取得",
      "install.win.msi": ".msi をダウンロード",
      "install.win.noteTitle": "Windows ネイティブ保護",
      "install.win.noteDescHtml":
        "<code>%APPDATA%</code> / <code>%LOCALAPPDATA%</code> を自動検出し、NTFS ジャンクションを安全に回避します。",
      "install.linux.primary": ".AppImage をダウンロード",
      "install.linux.noteTitle": "AppImage の起動",
      "install.source.summary": "ソースからビルド（Swift 6 · Rust · Node.js 22）",
      "footer.tagline": "AI Cleaner — AI 時代のクリーナー · AGPLv3 / 商用ライセンス",
      "footer.plugins": "プラグイン一覧",
      "demo.chromeTitle": "デスクトップ UI ライブ体験 · サンプルデータ",
      "demo.reset": "リセット",
      "demo.popout": "全画面 ↗",
      "demo.frameLabel": "AI Cleaner デスクトップアプリのインタラクティブデモ",
    },
  };

  const CLIENT_NAMES = {
    en: {
      doubao: "Doubao / DoubaoWork",
      lingma: "Tongyi Lingma",
      zcode: "ZCode / ChatGLM",
      stepfun: "StepFun",
      yuanbao: "Tencent Yuanbao",
    },
    ja: {
      doubao: "Doubao / DoubaoWork",
      lingma: "Tongyi Lingma",
      zcode: "ZCode / ChatGLM",
      stepfun: "StepFun",
      yuanbao: "Tencent Yuanbao",
    },
  };

  const CLIENT_TYPES = {
    en: {
      "桌面 Agent": "Desktop Agent",
      "桌面 / CLI": "Desktop / CLI",
      "AI IDE": "AI IDE",
      "IDE 插件": "IDE Plugin",
      "CLI Agent": "CLI Agent",
      "AI IDE / 桌面": "AI IDE / Desktop",
      "桌面端": "Desktop",
      "本地 Agent 网关": "Local Agent Gateway",
      "AI 终端": "AI Terminal",
      "本地模型桌面端": "Local Model Desktop",
      "本地模型引擎": "Local Model Engine",
      "AI 编辑器": "AI Editor",
    },
    ja: {
      "桌面 Agent": "デスクトップ Agent",
      "桌面 / CLI": "デスクトップ / CLI",
      "AI IDE": "AI IDE",
      "IDE 插件": "IDE 拡張",
      "CLI Agent": "CLI Agent",
      "AI IDE / 桌面": "AI IDE / デスクトップ",
      "桌面端": "デスクトップ",
      "本地 Agent 网关": "ローカル Agent GW",
      "AI 终端": "AI ターミナル",
      "本地模型桌面端": "ローカルモデル UI",
      "本地模型引擎": "ローカルモデル基盤",
      "AI 编辑器": "AI エディタ",
    },
  };

  function resolveLocaleFromList(list) {
    for (const raw of list || []) {
      const tag = String(raw || "").trim().toLowerCase().replace(/_/g, "-");
      if (!tag) continue;
      if (tag === "zh" || tag.startsWith("zh-")) return "zh-CN";
      if (tag === "ja" || tag.startsWith("ja-")) return "ja";
      if (tag === "en" || tag.startsWith("en-")) return "en";
    }
    return "en";
  }

  function detectSystemLocale() {
    const langs =
      Array.isArray(navigator.languages) && navigator.languages.length > 0
        ? navigator.languages
        : [navigator.language || "en"];
    return resolveLocaleFromList(langs);
  }

  function readInitialPreference() {
    try {
      const urlParam = new URLSearchParams(window.location.search).get("lang");
      if (urlParam && SUPPORTED_PREFS.has(urlParam) && urlParam !== "system") {
        return urlParam;
      }
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved && SUPPORTED_PREFS.has(saved)) return saved;
    } catch {
      // Ignore storage access restrictions
    }
    return "system";
  }

  let preference = readInitialPreference();
  let locale = preference === "system" ? detectSystemLocale() : preference;
  const listeners = new Set();

  function format(str, params) {
    if (!params) return str;
    return str.replace(/\{(\w+)\}/g, (_, k) => (k in params ? String(params[k]) : `{${k}}`));
  }

  function t(key, params) {
    const dict = MESSAGES[locale] || MESSAGES.en;
    const raw = key in dict ? dict[key] : MESSAGES.en[key] ?? key;
    return format(raw, params);
  }

  function clientName(client) {
    return (CLIENT_NAMES[locale] && CLIENT_NAMES[locale][client.id]) || client.name;
  }

  function clientType(type) {
    return (CLIENT_TYPES[locale] && CLIENT_TYPES[locale][type]) || type;
  }

  function applyDom() {
    document.documentElement.lang = locale;
    document.title = t("meta.title");
    const descMeta = document.querySelector('meta[name="description"]');
    if (descMeta) descMeta.setAttribute("content", t("meta.description"));
    const ogTitle = document.querySelector('meta[property="og:title"]');
    if (ogTitle) ogTitle.setAttribute("content", t("meta.ogTitle"));
    const ogDesc = document.querySelector('meta[property="og:description"]');
    if (ogDesc) ogDesc.setAttribute("content", t("meta.ogDescription"));

    document.querySelectorAll("[data-i18n]").forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });
    document.querySelectorAll("[data-i18n-html]").forEach((el) => {
      el.innerHTML = t(el.dataset.i18nHtml);
    });
    document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
      el.setAttribute("placeholder", t(el.dataset.i18nPlaceholder));
    });
    document.querySelectorAll("[data-i18n-aria-label]").forEach((el) => {
      el.setAttribute("aria-label", t(el.dataset.i18nAriaLabel));
    });
  }

  function setPreference(next) {
    if (!SUPPORTED_PREFS.has(next)) return;
    preference = next;
    locale = preference === "system" ? detectSystemLocale() : preference;
    try {
      window.localStorage.setItem(STORAGE_KEY, preference);
    } catch {
      // Ignore storage access restrictions
    }
    applyDom();
    listeners.forEach((fn) => fn(locale, preference));
  }

  window.AICleanerI18n = {
    getLocale: () => locale,
    getPreference: () => preference,
    setPreference,
    t,
    clientName,
    clientType,
    applyDom,
    onChange: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
})();
