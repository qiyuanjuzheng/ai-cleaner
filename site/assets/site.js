(() => {
  "use strict";

  const REPO_URL = "https://github.com/qiyuanjuzheng/ai-cleaner";
  const LATEST_RELEASE_API = "https://api.github.com/repos/qiyuanjuzheng/ai-cleaner/releases/latest";
  const REDUCED_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ========================================================================
     1. Ambient Deep-Space Telemetry Canvas
     ======================================================================== */
  function initAmbientCanvas() {
    const canvas = document.getElementById("aurora-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let rafId = 0;
    let particles = [];

    const palette = [
      "rgba(31, 219, 148, 0.52)",
      "rgba(26, 174, 199, 0.45)",
      "rgba(56, 158, 255, 0.45)",
      "rgba(138, 112, 250, 0.35)",
    ];

    function resize() {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const count = Math.min(44, Math.max(18, Math.floor((width * height) / 36000)));
      particles = Array.from({ length: count }, (_, idx) => ({
        x: Math.random() * width,
        y: Math.random() * height,
        r: 0.9 + Math.random() * 1.5,
        vx: (Math.random() - 0.5) * 0.18,
        vy: -0.06 - Math.random() * 0.16,
        color: palette[idx % palette.length],
        phase: Math.random() * Math.PI * 2,
      }));
      drawFrame(0);
    }

    function drawFrame(now) {
      ctx.clearRect(0, 0, width, height);
      for (const p of particles) {
        if (!REDUCED_MOTION) {
          p.x += p.vx;
          p.y += p.vy;
          if (p.y < -8) {
            p.y = height + 8;
            p.x = Math.random() * width;
          }
          if (p.x < -8) p.x = width + 8;
          if (p.x > width + 8) p.x = -8;
        }
        const twinkle = REDUCED_MOTION ? 0.75 : 0.45 + 0.55 * Math.sin(now * 0.0014 + p.phase);
        ctx.globalAlpha = twinkle;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    function loop(now) {
      if (document.hidden || REDUCED_MOTION) {
        rafId = 0;
        return;
      }
      drawFrame(now);
      rafId = requestAnimationFrame(loop);
    }

    resize();
    if (!REDUCED_MOTION) {
      rafId = requestAnimationFrame(loop);
    }

    let resizeTimer = 0;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(resize, 160);
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && !REDUCED_MOTION && !rafId) {
        rafId = requestAnimationFrame(loop);
      }
    });
  }

  /* ========================================================================
     2. Sticky Header Scroll State
     ======================================================================== */
  function initHeaderScroll() {
    const header = document.querySelector("[data-header]");
    if (!header) return;
    const sync = () => header.classList.toggle("is-scrolled", window.scrollY > 18);
    sync();
    window.addEventListener("scroll", sync, { passive: true });
  }

  /* ========================================================================
     3. Interactive Orbital Telemetry Radar
     ======================================================================== */
  const TELEMETRY_TIERS = {
    recommended: {
      label: "建议清理 · 一键勾选",
      value: "2.46 GB",
      sub: "6 项缓存与过期临时目录",
      note: "全部为可重建缓存或超过 24h 的 AI 临时文件",
      canTrash: true,
      flagClass: "flag-mint",
      items: [
        {
          client: "Claude Code",
          logo: "./assets/clients/claude-code.webp",
          title: "CLI 与 MCP 运行缓存",
          path: "~/Library/Caches/claude-cli-nodejs",
          size: "902 MB",
          flag: "可一键勾选",
        },
        {
          client: "Codex",
          logo: "./assets/clients/codex.webp",
          title: "系统级应用缓存与 /tmp 目录",
          path: "/private/tmp/codex-session-cache (>24h)",
          size: "814 MB",
          flag: "可一键勾选",
        },
        {
          client: "Cursor",
          logo: "./assets/clients/cursor.webp",
          title: "Electron 渲染缓存与旧日志",
          path: "~/Library/Caches/Cursor/CachedData",
          size: "744 MB",
          flag: "可一键勾选",
        },
      ],
    },
    review: {
      label: "按需清理 · 分组核对",
      value: "346 MB",
      sub: "3 项历史会话与近期临时项",
      note: "支持按组全选；/tmp 未归属项与 24h 内文件仅手选",
      canTrash: true,
      flagClass: "flag-amber",
      items: [
        {
          client: "Cursor",
          logo: "./assets/clients/cursor.webp",
          title: "14 天前历史工作区会话快照",
          path: "~/Library/Application Support/Cursor/workspaceStorage",
          size: "178 MB",
          flag: "按组核对",
        },
        {
          client: "豆包",
          logo: "./assets/clients/doubao.webp",
          title: "历史对话归档与导出附件",
          path: "~/Library/Application Support/Doubao/archives",
          size: "112 MB",
          flag: "按组核对",
        },
        {
          client: "Codex",
          logo: "./assets/clients/codex.webp",
          title: "/tmp 近期修改任务产出 (24h 内)",
          path: "/private/tmp/codex-task-7f1a",
          size: "56 MB",
          flag: "仅手选",
        },
      ],
    },
    protected: {
      label: "锁定保护 · 禁止误删",
      value: "833 MB",
      sub: "3 项凭据、主数据库与模型权重",
      note: "凭据与主数据库硬锁定，普通与强制清理均自动拦截",
      canTrash: false,
      flagClass: "flag-rose",
      items: [
        {
          client: "Codex",
          logo: "./assets/clients/codex.webp",
          title: "登录凭据与会话主库",
          path: "~/.codex/auth.json · state.sqlite-wal",
          size: "14.2 MB",
          flag: "硬锁定",
        },
        {
          client: "OpenCode",
          logo: "./assets/clients/opencode.webp",
          title: "客户端 SQLite 主数据库",
          path: "~/.local/share/opencode/opencode.db",
          size: "68.8 MB",
          flag: "硬锁定",
        },
        {
          client: "Ollama",
          logo: "./assets/clients/ollama.webp",
          title: "本地模型权重分片",
          path: "~/.ollama/models/blobs/sha256-9a3f…",
          size: "750 MB",
          flag: "需二次确认",
        },
      ],
    },
  };

  function initTelemetryRadar() {
    const stage = document.getElementById("radar-stage");
    const listEl = document.getElementById("telemetry-list");
    const labelEl = document.getElementById("radar-readout-label");
    const valueEl = document.getElementById("radar-readout-value");
    const subEl = document.getElementById("radar-readout-sub");
    const noteEl = document.getElementById("deck-footer-note");
    const badgeEl = document.getElementById("radar-state-badge");
    const scanBtn = document.getElementById("radar-scan-btn");
    const trashBtn = document.getElementById("simulate-trash-btn");
    const tabs = document.querySelectorAll("[data-tier]");
    const arcs = document.querySelectorAll("[data-arc]");

    if (!stage || !listEl) return;

    let activeTier = "recommended";
    let trashedTiers = new Set();
    let isScanning = false;

    function renderTier(tierKey) {
      activeTier = tierKey;
      const data = TELEMETRY_TIERS[tierKey];
      const isTrashed = trashedTiers.has(tierKey);

      tabs.forEach((tab) => {
        const selected = tab.dataset.tier === tierKey;
        tab.classList.toggle("is-active", selected);
        tab.setAttribute("aria-selected", String(selected));
      });

      arcs.forEach((arc) => {
        const focused = arc.dataset.arc === tierKey;
        arc.classList.toggle("is-focused", focused);
        arc.classList.toggle("is-dimmed", !focused);
      });

      if (isTrashed) {
        labelEl.textContent = "已移入系统废纸篓";
        valueEl.textContent = "0 B";
        subEl.textContent = `已释放 ${data.value} · 可随时放回原处`;
        noteEl.textContent = "系统废纸篓可逆保护生效中，清空前可一键还原";
        trashBtn.textContent = "从废纸篓放回原处";
        trashBtn.disabled = false;
      } else {
        labelEl.textContent = data.label;
        valueEl.textContent = data.value;
        subEl.textContent = data.sub;
        noteEl.textContent = data.note;
        if (data.canTrash) {
          trashBtn.textContent = "模拟移入废纸篓";
          trashBtn.disabled = false;
        } else {
          trashBtn.textContent = "核心数据已锁定";
          trashBtn.disabled = true;
        }
      }

      listEl.innerHTML = data.items
        .map(
          (item) => `
          <li class="telemetry-item${isTrashed ? " is-trashed" : ""}">
            <div class="telemetry-item-left">
              <img src="${item.logo}" width="22" height="22" alt="">
              <div class="telemetry-item-text">
                <span class="telemetry-item-title">${item.title}</span>
                <span class="telemetry-item-path mono">${item.path}</span>
              </div>
            </div>
            <div class="telemetry-item-right">
              <span class="telemetry-size mono">${item.size}</span>
              <span class="telemetry-flag mono ${data.flagClass}">${isTrashed ? "已在废纸篓" : item.flag}</span>
            </div>
          </li>`
        )
        .join("");
    }

    tabs.forEach((tab) => {
      tab.addEventListener("click", () => {
        if (isScanning) return;
        renderTier(tab.dataset.tier);
      });
    });

    arcs.forEach((arc) => {
      arc.addEventListener("click", () => {
        if (isScanning) return;
        renderTier(arc.dataset.arc);
      });
    });

    trashBtn.addEventListener("click", () => {
      if (isScanning) return;
      if (!TELEMETRY_TIERS[activeTier].canTrash) return;
      if (trashedTiers.has(activeTier)) {
        trashedTiers.delete(activeTier);
      } else {
        trashedTiers.add(activeTier);
      }
      renderTier(activeTier);
    });

    scanBtn.addEventListener("click", () => {
      if (isScanning) return;
      isScanning = true;
      trashedTiers.clear();
      stage.classList.add("is-scanning");
      scanBtn.classList.add("is-spinning");
      badgeEl.textContent = "SCANNING";
      badgeEl.classList.add("is-scanning");
      labelEl.textContent = "只读扫描 42 款规则…";
      subEl.textContent = "校验路径与活跃进程锁";
      trashBtn.disabled = true;

      const duration = REDUCED_MOTION ? 200 : 1050;
      const targetGB = 2.81;
      const start = performance.now();

      function step(now) {
        const progress = Math.min(1, (now - start) / duration);
        const eased = 1 - Math.pow(1 - progress, 3);
        valueEl.textContent = `${(targetGB * eased).toFixed(2)} GB`;
        if (progress < 1) {
          requestAnimationFrame(step);
        } else {
          isScanning = false;
          stage.classList.remove("is-scanning");
          scanBtn.classList.remove("is-spinning");
          badgeEl.textContent = "VERIFIED";
          badgeEl.classList.remove("is-scanning");
          renderTier("recommended");
          labelEl.textContent = "可安全释放";
          valueEl.textContent = "2.81 GB";
          subEl.textContent = "3.64 GB · 12 项";
        }
      }
      requestAnimationFrame(step);
    });

    // Initial render
    renderTier("recommended");
    labelEl.textContent = "可安全释放";
    valueEl.textContent = "2.81 GB";
    subEl.textContent = "3.64 GB · 12 项";
  }

  /* ========================================================================
     4. Product Screenshot Showcase Tabs
     ======================================================================== */
  function initShowcaseTabs() {
    const tabs = document.querySelectorAll("[data-shot]");
    const img = document.getElementById("shot-image");
    const caption = document.getElementById("shot-caption");
    const rawLink = document.getElementById("shot-raw-link");
    if (!tabs.length || !img) return;

    const shots = {
      scan: {
        src: "./assets/scan-results.webp",
        width: 1180,
        height: 760,
        alt: "AI Cleaner 空间总览界面，展示各 AI 客户端占用大小、三档清理分级和具体文件明细。",
        caption: "空间总览 · 实时分组统计与三档分级",
      },
      trash: {
        src: "./assets/trash-confirmation.webp",
        width: 580,
        height: 524,
        alt: "AI Cleaner 移入系统废纸篓前的确认窗口，列出待清理条目、完整路径与预计释放空间。",
        caption: "废纸篓复核 · 路径二次核验与可逆恢复提示",
      },
      trends: {
        src: "./assets/cleanup-trends.webp",
        width: 1180,
        height: 760,
        alt: "AI Cleaner 清理记录与客户端排行界面，展示累计与单日释放趋势折线图。",
        caption: "清理趋势 · 累计释放曲线与客户端占用排行",
      },
    };

    tabs.forEach((tab) => {
      tab.addEventListener("click", () => {
        const key = tab.dataset.shot;
        const shot = shots[key];
        if (!shot) return;

        tabs.forEach((t) => {
          const active = t === tab;
          t.classList.toggle("is-active", active);
          t.setAttribute("aria-selected", String(active));
        });

        img.style.opacity = "0.25";
        setTimeout(() => {
          img.src = shot.src;
          img.width = shot.width;
          img.height = shot.height;
          img.alt = shot.alt;
          caption.textContent = shot.caption;
          rawLink.href = shot.src;
          img.style.opacity = "1";
        }, REDUCED_MOTION ? 0 : 120);
      });
    });
  }

  /* ========================================================================
     5. Interactive 3-Layer Uninstaller Preview
     ======================================================================== */
  function initUninstallerPreview() {
    const container = document.getElementById("uninstall-layers");
    const summary = document.getElementById("uninstall-summary");
    if (!container || !summary) return;

    const checks = container.querySelectorAll("[data-ucheck]");

    function sync() {
      const state = {};
      checks.forEach((input) => {
        state[input.dataset.ucheck] = input.checked;
        input.closest(".u-layer").classList.toggle("is-checked", input.checked);
      });

      const actions = [];
      if (state.app) actions.push("移除应用本体 / CLI 包");
      if (state.cache) actions.push("清理缓存与日志残留");
      if (state.creds) actions.push("彻底清除会话与登录凭据");

      if (!actions.length) {
        summary.classList.remove("is-danger");
        summary.innerHTML = "<span>未勾选任何卸载层 · <strong>不会改动本机文件</strong></span>";
        return;
      }

      if (state.creds) {
        summary.classList.add("is-danger");
        summary.innerHTML = `<span>预计执行：${actions.join(" + ")} · <strong>含凭据层：须手动输入客户端名称二次确认</strong></span>`;
      } else {
        summary.classList.remove("is-danger");
        summary.innerHTML = `<span>预计执行：${actions.join(" + ")} · <strong>完整保留聊天会话与登录凭据</strong></span>`;
      }
    }

    checks.forEach((input) => input.addEventListener("change", sync));
    sync();
  }

  /* ========================================================================
     6. 42 AI Clients Interactive Matrix (Exact Match with README.md)
     ======================================================================== */
  const CLIENTS = [
    // 国内客户端 (12 款)
    { id: "workbuddy", name: "WorkBuddy", alias: "腾讯 WorkBuddy CodeBuddy", type: "桌面 Agent", region: "cn", mac: "full", win: "full", linux: "scan" },
    { id: "doubao", name: "豆包 / 豆包工作伙伴", alias: "Doubao DoubaoWork", type: "桌面 Agent", region: "cn", mac: "full", win: "full", linux: "none" },
    { id: "workdaddy", name: "WorkDaddy", alias: "WorkDaddy", type: "桌面 Agent", region: "cn", mac: "full", win: "full", linux: "scan", monogram: "WD" },
    { id: "deepseek", name: "DeepSeek Harness", alias: "深度求索 DeepSeek", type: "桌面 / CLI", region: "cn", mac: "full", win: "full", linux: "scan" },
    { id: "trae", name: "Trae / Trae CN", alias: "字节 Trae", type: "AI IDE", region: "cn", mac: "full", win: "full", linux: "none" },
    { id: "qoder", name: "Qoder", alias: "阿里 Qoder", type: "AI IDE", region: "cn", mac: "full", win: "full", linux: "none" },
    { id: "lingma", name: "通义灵码", alias: "Lingma 阿里云", type: "IDE 插件", region: "cn", mac: "scan", win: "scan", linux: "scan" },
    { id: "qwen-code", name: "Qwen Code", alias: "通义千问 Qwen CLI", type: "CLI Agent", region: "cn", mac: "full", win: "scan", linux: "full" },
    { id: "zcode", name: "ZCode / 智谱清言", alias: "ChatGLM 智谱", type: "AI IDE / 桌面", region: "cn", mac: "full", win: "full", linux: "scan" },
    { id: "stepfun", name: "阶跃星辰", alias: "StepFun", type: "桌面端", region: "cn", mac: "full", win: "full", linux: "none" },
    { id: "kimi", name: "Kimi", alias: "月之暗面 Moonshot", type: "桌面端", region: "cn", mac: "full", win: "full", linux: "none" },
    { id: "yuanbao", name: "腾讯元宝", alias: "Yuanbao", type: "桌面端", region: "cn", mac: "full", win: "full", linux: "none" },

    // 国际与开源客户端 (30 款)
    { id: "claude-code", name: "Claude Code", alias: "Anthropic CLI", type: "CLI Agent", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "codex", name: "Codex", alias: "OpenAI Codex", type: "桌面 / CLI", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "cursor", name: "Cursor", alias: "Cursor IDE", type: "AI IDE", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "windsurf", name: "Windsurf", alias: "Codeium Windsurf", type: "AI IDE", region: "intl", mac: "full", win: "full", linux: "scan" },
    { id: "claude-desktop", name: "Claude Desktop", alias: "Anthropic Desktop", type: "桌面端", region: "intl", mac: "full", win: "full", linux: "scan" },
    { id: "chatgpt-desktop", name: "ChatGPT Desktop", alias: "OpenAI ChatGPT", type: "桌面端", region: "intl", mac: "full", win: "none", linux: "none" },
    { id: "opencode", name: "OpenCode", alias: "OpenCode CLI", type: "桌面 / CLI", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "pi", name: "Pi", alias: "Pi Agent", type: "CLI Agent", region: "intl", mac: "full", win: "scan", linux: "full" },
    { id: "gemini-antigravity", name: "Gemini / Antigravity", alias: "Google Gemini Antigravity", type: "桌面 / CLI", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "kiro", name: "Kiro", alias: "AWS Kiro IDE", type: "AI IDE", region: "intl", mac: "full", win: "full", linux: "scan" },
    { id: "kirocrew", name: "KiroCrew", alias: "KiroCrew Agent", type: "桌面 Agent", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "goose", name: "Goose", alias: "Block Goose", type: "桌面 / CLI", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "openclaw", name: "OpenClaw", alias: "Claw 本地 Agent 网关", type: "本地 Agent 网关", region: "intl", mac: "full", win: "scan", linux: "full" },
    { id: "aider", name: "Aider", alias: "Aider CLI", type: "CLI Agent", region: "intl", mac: "full", win: "scan", linux: "full" },
    { id: "warp", name: "Warp", alias: "Warp AI Terminal", type: "AI 终端", region: "intl", mac: "full", win: "full", linux: "scan" },
    { id: "msty", name: "Msty Studio", alias: "Msty", type: "本地模型桌面端", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "gpt4all", name: "GPT4All", alias: "Nomic GPT4All", type: "本地模型桌面端", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "lobehub", name: "LobeHub", alias: "LobeChat", type: "桌面端", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "continue", name: "Continue", alias: "Continue.dev", type: "IDE 插件", region: "intl", mac: "scan", win: "scan", linux: "scan" },
    { id: "amp", name: "Amp", alias: "Sourcegraph Amp", type: "CLI Agent", region: "intl", mac: "full", win: "scan", linux: "full" },
    { id: "copilot", name: "GitHub Copilot", alias: "Copilot CLI", type: "CLI Agent", region: "intl", mac: "full", win: "scan", linux: "full" },
    { id: "multica", name: "Multica", alias: "Multica Agent", type: "桌面 Agent", region: "intl", mac: "full", win: "full", linux: "scan" },
    { id: "cherry-studio", name: "Cherry Studio", alias: "Cherry", type: "桌面端", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "anythingllm", name: "AnythingLLM", alias: "Anything LLM", type: "本地模型桌面端", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "t3-code", name: "T3 Code", alias: "T3 IDE", type: "AI IDE", region: "intl", mac: "full", win: "full", linux: "scan" },
    { id: "ollama", name: "Ollama", alias: "Ollama Engine", type: "本地模型引擎", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "lm-studio", name: "LM Studio", alias: "LMStudio", type: "本地模型桌面端", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "chatbox", name: "Chatbox", alias: "Chatbox AI", type: "桌面端", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "jan", name: "Jan", alias: "Jan AI", type: "本地模型桌面端", region: "intl", mac: "full", win: "full", linux: "scan" },
    { id: "zed", name: "Zed", alias: "Zed Editor", type: "AI 编辑器", region: "intl", mac: "full", win: "full", linux: "full" },
  ];

  // Prioritize flagship popular clients when collapsed to 16 cards
  const FEATURED_ORDER = [
    "claude-code", "codex", "cursor", "windsurf", "doubao", "workbuddy",
    "trae", "ollama", "chatgpt-desktop", "claude-desktop", "opencode", "gemini-antigravity",
    "kiro", "deepseek", "kimi", "cherry-studio", "lm-studio", "zed",
  ];

  function initClientMatrix() {
    const grid = document.getElementById("clients-grid");
    const counter = document.getElementById("clients-counter");
    const searchInput = document.getElementById("client-search");
    const regionBtns = document.querySelectorAll("[data-filter-region]");
    const osBtns = document.querySelectorAll("[data-filter-os]");
    const expandWrap = document.getElementById("clients-expand-wrap");
    const expandBtn = document.getElementById("clients-expand-btn");
    if (!grid) return;

    const sortedClients = [...CLIENTS].sort((a, b) => {
      const ia = FEATURED_ORDER.indexOf(a.id);
      const ib = FEATURED_ORDER.indexOf(b.id);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return 0;
    });

    let region = "all";
    let osFilter = "all";
    let query = "";
    let expanded = false;

    const statusTitle = {
      full: "支持扫描清理与安全卸载",
      scan: "支持空间扫描清理",
      none: "该平台暂无规则",
    };

    function badgeHtml(label, state) {
      return `<span class="plat-badge plat-${state}" title="${label}：${statusTitle[state]}">${label}</span>`;
    }

    function render() {
      const q = query.trim().toLowerCase();
      const filtered = sortedClients.filter((c) => {
        if (region !== "all" && c.region !== region) return false;
        if (osFilter !== "all" && c[osFilter] === "none") return false;
        if (q) {
          const hay = `${c.name} ${c.alias} ${c.type} ${c.id}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      counter.textContent = `显示 ${filtered.length} / ${CLIENTS.length} 款`;

      if (!filtered.length) {
        grid.innerHTML = `<li class="clients-empty">没有匹配「${query.replace(/[<>&"]/g, "")}」的客户端，试试搜索 Cursor、豆包 或 CLI。</li>`;
        expandWrap.hidden = true;
        return;
      }

      const isFiltering = Boolean(q) || region !== "all" || osFilter !== "all";
      const limit = expanded || isFiltering ? filtered.length : 18;
      const visible = filtered.slice(0, limit);

      grid.innerHTML = visible
        .map((c) => {
          const logoInner = c.monogram
            ? `<span class="client-monogram" aria-hidden="true">${c.monogram}</span>`
            : `<img src="./assets/clients/${c.id}.webp" width="22" height="22" alt="" loading="lazy">`;

          return `
            <li class="client-card">
              <div class="client-card-main">
                <div class="client-logo-wrap">${logoInner}</div>
                <div class="client-info">
                  <span class="client-name">${c.name}</span>
                  <span class="client-type">${c.type}</span>
                </div>
              </div>
              <div class="client-platforms" aria-label="平台支持状态">
                ${badgeHtml("macOS", c.mac)}
                ${badgeHtml("Windows", c.win)}
                ${badgeHtml("Linux", c.linux)}
              </div>
            </li>`;
        })
        .join("");

      if (isFiltering || filtered.length <= 18) {
        expandWrap.hidden = true;
      } else {
        expandWrap.hidden = false;
        expandBtn.textContent = expanded ? "收起部分客户端" : `展开全部 ${filtered.length} 款客户端`;
      }
    }

    searchInput.addEventListener("input", () => {
      query = searchInput.value;
      render();
    });

    regionBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        region = btn.dataset.filterRegion;
        regionBtns.forEach((b) => b.classList.toggle("is-active", b === btn));
        render();
      });
    });

    osBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        osFilter = btn.dataset.filterOs;
        osBtns.forEach((b) => b.classList.toggle("is-active", b === btn));
        render();
      });
    });

    expandBtn.addEventListener("click", () => {
      expanded = !expanded;
      render();
    });

    render();
  }

  /* ========================================================================
     7. Cross-Platform OS Detection & GitHub Releases API Binding
     ======================================================================== */
  function detectOS() {
    const ua = (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || "").toLowerCase();
    if (ua.includes("win")) return "windows";
    if (ua.includes("linux") && !ua.includes("android")) return "linux";
    return "macos";
  }

  const OS_META = {
    macos: { heroLabel: "下载 macOS 通用版 (.dmg)", primaryAsset: "dmg" },
    windows: { heroLabel: "下载 Windows 安装包 (.exe)", primaryAsset: "nsis" },
    linux: { heroLabel: "下载 Linux AppImage", primaryAsset: "appimage" },
  };

  function initDownloads() {
    const heroBtn = document.querySelector("[data-hero-download]");
    const heroLabel = document.querySelector("[data-hero-download-label]");
    const osQuickBtns = document.querySelectorAll("[data-os-switch]");
    const installTabs = document.querySelectorAll("[data-install-tab]");
    const installPanels = document.querySelectorAll("[data-install-panel]");
    const statusNodes = document.querySelectorAll("[data-release-status]");
    const notesNodes = document.querySelectorAll("[data-release-notes]");
    const checksumNodes = document.querySelectorAll("[data-checksums-link]");
    const versionPill = document.querySelector("[data-version-pill]");

    let activeOS = detectOS();
    let releaseAssets = null;

    function syncOS(osKey) {
      activeOS = OS_META[osKey] ? osKey : "macos";

      osQuickBtns.forEach((btn) => btn.classList.toggle("is-active", btn.dataset.osSwitch === activeOS));
      installTabs.forEach((tab) => {
        const active = tab.dataset.installTab === activeOS;
        tab.classList.toggle("is-active", active);
        tab.setAttribute("aria-selected", String(active));
      });
      installPanels.forEach((panel) => {
        const active = panel.dataset.installPanel === activeOS;
        panel.hidden = !active;
        panel.classList.toggle("is-active", active);
      });

      const meta = OS_META[activeOS];
      if (heroLabel) heroLabel.textContent = meta.heroLabel;
      if (heroBtn) {
        const directUrl = releaseAssets?.[meta.primaryAsset];
        heroBtn.href = directUrl || "#install";
      }
    }

    osQuickBtns.forEach((btn) => btn.addEventListener("click", () => syncOS(btn.dataset.osSwitch)));
    installTabs.forEach((tab) => tab.addEventListener("click", () => syncOS(tab.dataset.installTab)));

    syncOS(activeOS);

    function setReleaseStatus(text) {
      statusNodes.forEach((el) => {
        el.textContent = text;
      });
    }

    function parseRelease(release) {
      const tag = release?.tag_name;
      if (
        release?.draft !== false ||
        release.prerelease !== false ||
        !release.published_at ||
        typeof tag !== "string" ||
        !/^v\d+\.\d+\.\d+$/.test(tag) ||
        !Array.isArray(release.assets)
      ) {
        return null;
      }

      const validAssets = release.assets.filter(
        (a) => a && a.state === "uploaded" && a.size > 0 && typeof a.browser_download_url === "string"
      );
      const findBy = (pred) => validAssets.find((a) => pred(a.name))?.browser_download_url || null;

      return {
        tag,
        notes: `${REPO_URL}/releases/tag/${tag}`,
        dmg: findBy((n) => n.endsWith(".dmg")),
        nsis: findBy((n) => n.endsWith("-setup.exe")) || findBy((n) => n.endsWith(".exe")),
        msi: findBy((n) => n.endsWith(".msi")),
        appimage: findBy((n) => n.endsWith(".AppImage")),
        deb: findBy((n) => n.endsWith(".deb")),
        rpm: findBy((n) => n.endsWith(".rpm")),
        checksums: findBy((n) => n === "SHA256SUMS.txt"),
      };
    }

    async function loadLatestRelease() {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(LATEST_RELEASE_API, {
          headers: { Accept: "application/vnd.github+json" },
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const parsed = parseRelease(await res.json());
        if (!parsed) {
          setReleaseStatus("正式安装包以 GitHub Releases 为准");
          return;
        }
        releaseAssets = parsed;

        if (versionPill) versionPill.textContent = parsed.tag;
        setReleaseStatus(`最新正式版 ${parsed.tag} · 三端安装包已就绪`);

        notesNodes.forEach((a) => {
          a.href = parsed.notes;
        });

        if (parsed.checksums) {
          checksumNodes.forEach((a) => {
            a.href = parsed.checksums;
          });
        }

        document.querySelectorAll("[data-asset-link]").forEach((a) => {
          const key = a.dataset.assetLink;
          if (parsed[key]) {
            a.href = parsed[key];
          } else {
            a.href = parsed.notes;
          }
        });

        syncOS(activeOS);
      } catch {
        setReleaseStatus("正式安装包请前往 GitHub Releases 获取");
      } finally {
        clearTimeout(timer);
      }
    }

    loadLatestRelease();
  }

  /* ========================================================================
     8. One-Click Copy Build Command
     ======================================================================== */
  function initCopyCommand() {
    const btn = document.getElementById("copy-command");
    const cmd = document.getElementById("install-command");
    const status = document.getElementById("copy-status");
    if (!btn || !cmd || !status) return;

    if (!navigator.clipboard) {
      btn.hidden = true;
      return;
    }

    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(cmd.textContent);
        btn.textContent = "已复制 ✓";
        status.textContent = "构建命令已复制到剪贴板。";
        setTimeout(() => {
          btn.textContent = "复制命令";
        }, 2000);
      } catch {
        status.textContent = "复制失败，请手动选中命令复制。";
      }
    });
  }

  /* ========================================================================
     Boot
     ======================================================================== */
  initAmbientCanvas();
  initHeaderScroll();
  initTelemetryRadar();
  initShowcaseTabs();
  initUninstallerPreview();
  initClientMatrix();
  initDownloads();
  initCopyCommand();
})();
