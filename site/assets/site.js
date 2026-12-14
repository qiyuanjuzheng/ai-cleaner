(() => {
  "use strict";

  const REPO_URL = "https://github.com/qiyuanjuzheng/ai-cleaner";
  const LATEST_RELEASE_API = "https://api.github.com/repos/qiyuanjuzheng/ai-cleaner/releases/latest";
  const PLUGIN_REGISTRY_SOURCES = [
    {
      registryUrl: "https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/registry.json",
      pluginsBaseUrl: "https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/plugins/",
    },
    {
      registryUrl: "https://cdn.jsdelivr.net/gh/qiyuanjuzheng/ai-cleaner-plugins@main/registry.json",
      pluginsBaseUrl: "https://cdn.jsdelivr.net/gh/qiyuanjuzheng/ai-cleaner-plugins@main/plugins/",
    },
  ];
  const SAFE_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
  const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
  const REDUCED_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const THEME_STORAGE_KEY = "ai-cleaner-site-theme";

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  const i18n = window.AICleanerI18n;
  const t = (key, params) => (i18n ? i18n.t(key, params) : key);

  /* ========================================================================
     0. Theme Controller (Follow System / Frosted Light / Aurora Dark)
     ======================================================================== */
  const THEME_ICONS = {
    system:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/></svg>',
    light:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>',
    dark:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
  };

  function createThemeController() {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    let pref = document.documentElement.dataset.themePref || "system";
    const listeners = new Set();

    function resolve(p) {
      if (p === "light" || p === "dark") return p;
      return media.matches ? "dark" : "light";
    }

    function apply(nextPref, persist) {
      pref = nextPref === "light" || nextPref === "dark" || nextPref === "system" ? nextPref : "system";
      const resolved = resolve(pref);
      document.documentElement.dataset.theme = resolved;
      document.documentElement.dataset.themePref = pref;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute("content", resolved === "dark" ? "#0b0d12" : "#ffffff");
      if (persist) {
        try {
          window.localStorage.setItem(THEME_STORAGE_KEY, pref);
        } catch {
          // Ignore storage restrictions
        }
      }
      listeners.forEach((fn) => fn(resolved, pref));
    }

    media.addEventListener("change", () => {
      if (pref === "system") apply("system", false);
    });

    return {
      getPref: () => pref,
      getResolved: () => resolve(pref),
      setPref: (next) => apply(next, true),
      onChange: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
  }

  const themeCtrl = createThemeController();

  /* ========================================================================
     Header Popover Menus (Language & Theme)
     ======================================================================== */
  function initControlMenus() {
    const menus = Array.from(document.querySelectorAll("[data-control-menu]"));
    function closeAll(except) {
      menus.forEach((menu) => {
        if (menu === except) return;
        const trigger = menu.querySelector(".icon-pill");
        const popover = menu.querySelector(".popover-panel");
        if (trigger) trigger.setAttribute("aria-expanded", "false");
        if (popover) popover.hidden = true;
      });
    }

    menus.forEach((menu) => {
      const trigger = menu.querySelector(".icon-pill");
      const popover = menu.querySelector(".popover-panel");
      if (!trigger || !popover) return;
      trigger.addEventListener("click", (event) => {
        event.stopPropagation();
        const opening = popover.hidden;
        closeAll(menu);
        popover.hidden = !opening;
        trigger.setAttribute("aria-expanded", String(opening));
      });
    });

    document.addEventListener("click", (event) => {
      if (!menus.some((m) => m.contains(event.target))) closeAll(null);
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeAll(null);
    });

    // Language switcher bindings
    const langLabel = document.getElementById("lang-trigger-label");
    const langOptions = document.querySelectorAll("[data-lang-choice]");

    function syncLangUI() {
      if (!i18n) return;
      const loc = i18n.getLocale();
      const pref = i18n.getPreference();
      if (langLabel) langLabel.textContent = t(`lang.short.${loc}`);
      langOptions.forEach((btn) => {
        const active = btn.dataset.langChoice === pref;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-checked", String(active));
      });
    }

    langOptions.forEach((btn) => {
      btn.addEventListener("click", () => {
        if (i18n) i18n.setPreference(btn.dataset.langChoice);
        closeAll(null);
      });
    });

    // Theme switcher bindings
    const themeIcon = document.getElementById("theme-trigger-icon");
    const themeLabel = document.getElementById("theme-trigger-label");
    const themeOptions = document.querySelectorAll("[data-theme-choice]");
    const swatchButtons = document.querySelectorAll("[data-theme-preview]");

    function syncThemeUI() {
      const pref = themeCtrl.getPref();
      const resolved = themeCtrl.getResolved();
      if (themeIcon) themeIcon.innerHTML = THEME_ICONS[pref] || THEME_ICONS.system;
      if (themeLabel) themeLabel.textContent = t(`theme.${pref}`);
      themeOptions.forEach((btn) => {
        const active = btn.dataset.themeChoice === pref;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-checked", String(active));
      });
      swatchButtons.forEach((btn) => {
        btn.classList.toggle("is-active-theme", btn.dataset.themePreview === resolved);
      });
    }

    themeOptions.forEach((btn) => {
      btn.addEventListener("click", () => {
        themeCtrl.setPref(btn.dataset.themeChoice);
        closeAll(null);
      });
    });

    swatchButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        themeCtrl.setPref(btn.dataset.themePreview);
      });
    });

    themeCtrl.onChange(syncThemeUI);
    if (i18n) {
      i18n.onChange(() => {
        syncLangUI();
        syncThemeUI();
      });
    }

    syncLangUI();
    syncThemeUI();
  }

  /* ========================================================================
     1b. Live Embedded Desktop Demo Bridge (Theme & Language Real-Time Sync)
     ======================================================================== */
  function initLiveDemoBridge() {
    const frame = document.getElementById("live-demo-frame");
    const resetBtn = document.getElementById("demo-reset-btn");
    const popoutLink = document.getElementById("demo-popout-link");
    if (!frame) return;

    const desktopMedia = window.matchMedia("(min-width: 881px)");
    let loaded = false;
    let demoReady = false;

    function buildDemoUrl() {
      const theme = themeCtrl.getResolved();
      const lang = i18n ? i18n.getLocale() : "en";
      return `./demo/?theme=${encodeURIComponent(theme)}&lang=${encodeURIComponent(lang)}`;
    }

    function updatePopoutHref() {
      if (popoutLink) popoutLink.href = buildDemoUrl();
    }

    function ensureLoaded() {
      updatePopoutHref();
      if (loaded || !desktopMedia.matches) return;
      loaded = true;
      frame.src = buildDemoUrl();
    }

    function postSync(payload) {
      updatePopoutHref();
      if (!loaded || !demoReady || !frame.contentWindow) return;
      try {
        frame.contentWindow.postMessage(
          { type: "aicleaner-demo-sync", ...payload },
          window.location.origin
        );
      } catch {
        // Ignore cross-origin / detached iframe errors
      }
    }

    window.addEventListener("message", (event) => {
      if (event.origin !== window.location.origin) return;
      if (event.data && event.data.type === "aicleaner-demo-ready") {
        demoReady = true;
        postSync({
          theme: themeCtrl.getResolved(),
          locale: i18n ? i18n.getLocale() : "en",
        });
      }
    });

    themeCtrl.onChange((resolved) => {
      postSync({ theme: resolved });
    });

    if (i18n) {
      i18n.onChange((locale) => {
        postSync({ locale });
      });
    }

    if (resetBtn) {
      resetBtn.addEventListener("click", () => {
        if (!loaded) {
          ensureLoaded();
          return;
        }
        postSync({ action: "reset" });
      });
    }

    desktopMedia.addEventListener("change", ensureLoaded);
    ensureLoaded();
  }

  /* ========================================================================
     1. Sticky Header Scroll State
     ======================================================================== */
  function initHeaderScroll() {
    const header = document.querySelector(".site-header");
    if (!header) return;
    const sync = () => header.classList.toggle("is-scrolled", window.scrollY > 12);
    sync();
    window.addEventListener("scroll", sync, { passive: true });
  }

  /* ========================================================================
     3. Interactive Orbital Telemetry Radar
     ======================================================================== */
  const MONO_LIGHT_ICONS = new Set([
    "chatgpt-desktop", "copilot", "cursor", "goose", "kimi",
    "multica", "ollama", "opencode", "pi", "windsurf", "zed",
  ]);

  function logoClassForPath(logoPath) {
    const id = String(logoPath).split("/").pop().replace(/\.webp$/, "");
    return MONO_LIGHT_ICONS.has(id) ? ' class="is-mono-logo"' : "";
  }

  function getTelemetryTiers() {
    return {
      recommended: {
        label: t("radar.tier.recommended.label"),
        value: "2.46 GB",
        sub: t("radar.tier.recommended.sub"),
        note: t("radar.tier.recommended.note"),
        canTrash: true,
        flagClass: "flag-mint",
        items: [
          {
            logo: "./assets/clients/claude-code.webp",
            title: t("radar.tier.recommended.i1.title"),
            path: "~/Library/Caches/claude-cli-nodejs",
            size: "902 MB",
            flag: t("radar.tier.recommended.i1.flag"),
          },
          {
            logo: "./assets/clients/opencode.webp",
            title: t("radar.tier.recommended.i2.title"),
            path: "~/.cache/uv · target/debug",
            size: "814 MB",
            flag: t("radar.tier.recommended.i2.flag"),
          },
          {
            logo: "./assets/clients/cursor.webp",
            title: t("radar.tier.recommended.i3.title"),
            path: "~/Library/Caches/Cursor/CachedData",
            size: "744 MB",
            flag: t("radar.tier.recommended.i3.flag"),
          },
        ],
      },
      review: {
        label: t("radar.tier.review.label"),
        value: "346 MB",
        sub: t("radar.tier.review.sub"),
        note: t("radar.tier.review.note"),
        canTrash: true,
        flagClass: "flag-amber",
        items: [
          {
            logo: "./assets/clients/cursor.webp",
            title: t("radar.tier.review.i1.title"),
            path: "~/Library/Application Support/Cursor/workspaceStorage",
            size: "178 MB",
            flag: t("radar.tier.review.i1.flag"),
          },
          {
            logo: "./assets/clients/codex.webp",
            title: t("radar.tier.review.i2.title"),
            path: t("radar.tier.review.i2.path"),
            size: "112 MB",
            flag: t("radar.tier.review.i2.flag"),
          },
          {
            logo: "./assets/clients/claude-code.webp",
            title: t("radar.tier.review.i3.title"),
            path: t("radar.tier.review.i3.path"),
            size: "56 MB",
            flag: t("radar.tier.review.i3.flag"),
          },
        ],
      },
      protected: {
        label: t("radar.tier.protected.label"),
        value: "833 MB",
        sub: t("radar.tier.protected.sub"),
        note: t("radar.tier.protected.note"),
        canTrash: false,
        flagClass: "flag-rose",
        items: [
          {
            logo: "./assets/clients/codex.webp",
            title: t("radar.tier.protected.i1.title"),
            path: "~/.codex/auth.json · state.sqlite-wal",
            size: "14.2 MB",
            flag: t("radar.tier.protected.i1.flag"),
          },
          {
            logo: "./assets/clients/opencode.webp",
            title: t("radar.tier.protected.i2.title"),
            path: "~/.local/share/opencode/opencode.db",
            size: "68.8 MB",
            flag: t("radar.tier.protected.i2.flag"),
          },
          {
            logo: "./assets/clients/ollama.webp",
            title: t("radar.tier.protected.i3.title"),
            path: "~/.ollama/models/blobs/sha256-9a3f…",
            size: "750 MB",
            flag: t("radar.tier.protected.i3.flag"),
          },
        ],
      },
    };
  }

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
    let showHeroSummary = true;
    let trashedTiers = new Set();
    let isScanning = false;

    function renderTier(tierKey, keepSummary) {
      activeTier = tierKey;
      showHeroSummary = Boolean(keepSummary);
      const tiers = getTelemetryTiers();
      const data = tiers[tierKey];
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

      if (showHeroSummary && !isTrashed) {
        labelEl.textContent = t("radar.readoutLabel");
        valueEl.textContent = "2.81 GB";
        subEl.textContent = t("radar.readoutSub");
        noteEl.textContent = data.note;
        trashBtn.textContent = t("radar.trashBtn");
        trashBtn.disabled = false;
      } else if (isTrashed) {
        labelEl.textContent = t("radar.trashedLabel");
        valueEl.textContent = "0 B";
        subEl.textContent = t("radar.trashedSub", { size: data.value });
        noteEl.textContent = t("radar.trashedNote");
        trashBtn.textContent = t("radar.restoreBtn");
        trashBtn.disabled = false;
      } else {
        labelEl.textContent = data.label;
        valueEl.textContent = data.value;
        subEl.textContent = data.sub;
        noteEl.textContent = data.note;
        if (data.canTrash) {
          trashBtn.textContent = t("radar.trashBtn");
          trashBtn.disabled = false;
        } else {
          trashBtn.textContent = t("radar.lockedBtn");
          trashBtn.disabled = true;
        }
      }

      listEl.innerHTML = data.items
        .map(
          (item) => `
          <li class="telemetry-item${isTrashed ? " is-trashed" : ""}">
            <div class="telemetry-item-left">
              <img src="${item.logo}"${logoClassForPath(item.logo)} width="22" height="22" alt="">
              <div class="telemetry-item-text">
                <span class="telemetry-item-title">${item.title}</span>
                <span class="telemetry-item-path mono">${item.path}</span>
              </div>
            </div>
            <div class="telemetry-item-right">
              <span class="telemetry-size mono">${item.size}</span>
              <span class="telemetry-flag mono ${data.flagClass}">${isTrashed ? t("radar.trashedFlag") : item.flag}</span>
            </div>
          </li>`
        )
        .join("");
    }

    tabs.forEach((tab) => {
      tab.addEventListener("click", () => {
        if (isScanning) return;
        renderTier(tab.dataset.tier, false);
      });
    });

    arcs.forEach((arc) => {
      arc.addEventListener("click", () => {
        if (isScanning) return;
        renderTier(arc.dataset.arc, false);
      });
    });

    trashBtn.addEventListener("click", () => {
      if (isScanning) return;
      if (!getTelemetryTiers()[activeTier].canTrash) return;
      if (trashedTiers.has(activeTier)) {
        trashedTiers.delete(activeTier);
      } else {
        trashedTiers.add(activeTier);
      }
      renderTier(activeTier, false);
    });

    scanBtn.addEventListener("click", () => {
      if (isScanning) return;
      isScanning = true;
      trashedTiers.clear();
      stage.classList.add("is-scanning");
      scanBtn.classList.add("is-spinning");
      badgeEl.textContent = "SCANNING";
      badgeEl.classList.add("is-scanning");
      labelEl.textContent = t("radar.scanningLabel");
      subEl.textContent = t("radar.scanningSub");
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
          renderTier("recommended", true);
        }
      }
      requestAnimationFrame(step);
    });

    if (i18n) {
      i18n.onChange(() => {
        if (!isScanning) renderTier(activeTier, showHeroSummary);
      });
    }

    renderTier("recommended", true);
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

    let activeShot = "scan";
    const shotMeta = {
      scan: { src: "./assets/scan-results.webp", width: 1180, height: 760 },
      trash: { src: "./assets/trash-confirmation.webp", width: 580, height: 524 },
      trends: { src: "./assets/cleanup-trends.webp", width: 1180, height: 760 },
    };

    function syncShotText() {
      img.alt = t(`preview.shot.${activeShot}.alt`);
      if (caption) caption.textContent = t(`preview.shot.${activeShot}.caption`);
    }

    tabs.forEach((tab) => {
      tab.addEventListener("click", () => {
        const key = tab.dataset.shot;
        const shot = shotMeta[key];
        if (!shot) return;
        activeShot = key;

        tabs.forEach((el) => {
          const active = el === tab;
          el.classList.toggle("is-active", active);
          el.setAttribute("aria-selected", String(active));
        });

        img.style.opacity = "0.25";
        setTimeout(() => {
          img.src = shot.src;
          img.width = shot.width;
          img.height = shot.height;
          syncShotText();
          if (rawLink) rawLink.href = shot.src;
          img.style.opacity = "1";
        }, REDUCED_MOTION ? 0 : 120);
      });
    });

    if (i18n) i18n.onChange(syncShotText);
    syncShotText();
  }

  /* ========================================================================
     5. Interactive Tiered Uninstaller Preview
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
      if (state.app) actions.push(t("uninstall.sum.app"));
      if (state.cache) actions.push(t("uninstall.sum.cache"));
      if (state.creds) actions.push(t("uninstall.sum.creds"));

      if (!actions.length) {
        summary.classList.remove("is-danger");
        summary.innerHTML = t("uninstall.sum.none");
        return;
      }

      if (state.creds) {
        summary.classList.add("is-danger");
        summary.innerHTML = t("uninstall.sum.danger", { actions: actions.join(" + ") });
      } else {
        summary.classList.remove("is-danger");
        summary.innerHTML = t("uninstall.sum.safe", { actions: actions.join(" + ") });
      }
    }

    checks.forEach((input) => input.addEventListener("change", sync));
    if (i18n) i18n.onChange(sync);
    sync();
  }

  /* ========================================================================
     6. Built-in AI Clients Interactive Matrix
     ======================================================================== */
  const CLIENTS = [
    // China-market clients (11)
    { id: "workbuddy", name: "WorkBuddy", alias: "腾讯 WorkBuddy CodeBuddy Tencent", type: "桌面 Agent", region: "cn", mac: "full", win: "full", linux: "scan" },
    { id: "doubao", name: "豆包 / 豆包工作伙伴", alias: "Doubao DoubaoWork", type: "桌面 Agent", region: "cn", mac: "full", win: "full", linux: "none" },
    { id: "deepseek", name: "DeepSeek Harness", alias: "深度求索 DeepSeek", type: "桌面 / CLI", region: "cn", mac: "full", win: "full", linux: "scan" },
    { id: "trae", name: "Trae / Trae CN", alias: "字节 Trae ByteDance", type: "AI IDE", region: "cn", mac: "full", win: "full", linux: "none" },
    { id: "qoder", name: "Qoder", alias: "阿里 Qoder Alibaba", type: "AI IDE", region: "cn", mac: "full", win: "full", linux: "none" },
    { id: "lingma", name: "通义灵码", alias: "Lingma Tongyi Alibaba", type: "IDE 插件", region: "cn", mac: "scan", win: "scan", linux: "scan" },
    { id: "qwen-code", name: "Qwen Code", alias: "通义千问 Qwen CLI", type: "CLI Agent", region: "cn", mac: "full", win: "scan", linux: "full" },
    { id: "zcode", name: "ZCode / 智谱清言", alias: "ChatGLM Zhipu", type: "AI IDE / 桌面", region: "cn", mac: "full", win: "full", linux: "scan" },
    { id: "stepfun", name: "阶跃星辰", alias: "StepFun", type: "桌面端", region: "cn", mac: "full", win: "full", linux: "none" },
    { id: "kimi", name: "Kimi", alias: "月之暗面 Moonshot", type: "桌面端", region: "cn", mac: "full", win: "full", linux: "none" },
    { id: "yuanbao", name: "腾讯元宝", alias: "Yuanbao Tencent", type: "桌面端", region: "cn", mac: "full", win: "full", linux: "none" },

    // Global & open-source clients (30)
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
    { id: "openclaw", name: "OpenClaw", alias: "Claw Local Agent Gateway", type: "本地 Agent 网关", region: "intl", mac: "full", win: "scan", linux: "full" },
    { id: "aider", name: "Aider", alias: "Aider CLI", type: "CLI Agent", region: "intl", mac: "full", win: "scan", linux: "full" },
    { id: "warp", name: "Warp", alias: "Warp AI Terminal", type: "AI 终端", region: "intl", mac: "full", win: "full", linux: "scan" },
    { id: "msty", name: "Msty Studio", alias: "Msty Local Model", type: "本地模型桌面端", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "gpt4all", name: "GPT4All", alias: "Nomic GPT4All Local Model", type: "本地模型桌面端", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "lobehub", name: "LobeHub", alias: "LobeChat", type: "桌面端", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "continue", name: "Continue", alias: "Continue.dev IDE Plugin", type: "IDE 插件", region: "intl", mac: "scan", win: "scan", linux: "scan" },
    { id: "amp", name: "Amp", alias: "Sourcegraph Amp", type: "CLI Agent", region: "intl", mac: "full", win: "scan", linux: "full" },
    { id: "copilot", name: "GitHub Copilot", alias: "Copilot CLI", type: "CLI Agent", region: "intl", mac: "full", win: "scan", linux: "full" },
    { id: "multica", name: "Multica", alias: "Multica Agent", type: "桌面 Agent", region: "intl", mac: "full", win: "full", linux: "scan" },
    { id: "cherry-studio", name: "Cherry Studio", alias: "Cherry", type: "桌面端", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "anythingllm", name: "AnythingLLM", alias: "Anything LLM Local Model", type: "本地模型桌面端", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "t3-code", name: "T3 Code", alias: "T3 IDE", type: "AI IDE", region: "intl", mac: "full", win: "full", linux: "scan" },
    { id: "ollama", name: "Ollama", alias: "Ollama Engine Local Model", type: "本地模型引擎", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "lm-studio", name: "LM Studio", alias: "LMStudio Local Model", type: "本地模型桌面端", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "chatbox", name: "Chatbox", alias: "Chatbox AI", type: "桌面端", region: "intl", mac: "full", win: "full", linux: "full" },
    { id: "jan", name: "Jan", alias: "Jan AI Local Model", type: "本地模型桌面端", region: "intl", mac: "full", win: "full", linux: "scan" },
    { id: "zed", name: "Zed", alias: "Zed Editor", type: "AI 编辑器", region: "intl", mac: "full", win: "full", linux: "full" },
  ];

  const FEATURED_ORDER = [
    "claude-code", "codex", "cursor", "windsurf", "doubao", "workbuddy",
    "trae", "ollama", "chatgpt-desktop", "claude-desktop", "opencode", "gemini-antigravity",
    "kiro", "deepseek", "kimi", "cherry-studio", "lm-studio", "zed",
  ];

  function initClientMatrix() {
    const grid = document.getElementById("clients-grid");
    const counter = document.getElementById("clients-counter");
    const searchInput = document.getElementById("client-search");
    const osBtns = document.querySelectorAll("[data-filter-os]");
    const expandWrap = document.getElementById("clients-expand-wrap");
    const expandBtn = document.getElementById("clients-expand-btn");
    if (!grid) return;

    const builtInIds = new Set(CLIENTS.map((c) => c.id));
    let dynamicPlugins = [];
    let pluginLoadState = "loading";

    function getAllClients() {
      const sortedBuiltIn = [...CLIENTS].sort((a, b) => {
        const ia = FEATURED_ORDER.indexOf(a.id);
        const ib = FEATURED_ORDER.indexOf(b.id);
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        return 0;
      });
      return [...sortedBuiltIn, ...dynamicPlugins];
    }

    let osFilter = "all";
    let query = "";
    let expanded = false;

    function badgeHtml(label, state) {
      const tip = escapeHtml(t(`clients.status.${state}`));
      return `<span class="plat-badge plat-${state}" title="${escapeHtml(label)}: ${tip}">${escapeHtml(label)}</span>`;
    }

    function resolvePluginLogo(c) {
      if (!c.logoBase || !c.logoFiles) return null;
      const theme = themeCtrl.getResolved();
      const themedFile = theme === "dark" ? "logo-dark.png" : "logo-light.png";
      const fallbackThemed = theme === "dark" ? "logo-light.png" : "logo-dark.png";
      if (c.logoFiles[themedFile]) return `${c.logoBase}${themedFile}`;
      if (c.logoFiles["logo.png"]) return `${c.logoBase}logo.png`;
      if (c.logoFiles[fallbackThemed]) return `${c.logoBase}${fallbackThemed}`;
      return null;
    }

    function render() {
      const allClients = getAllClients();
      const q = query.trim().toLowerCase();
      const filtered = allClients.filter((c) => {
        if (osFilter !== "all" && c[osFilter] === "none") return false;
        if (q) {
          const displayName = c.isPlugin ? c.name : (i18n ? i18n.clientName(c) : c.name);
          const displayType = c.isPlugin ? t("clients.pluginBadge") : (i18n ? i18n.clientType(c.type) : c.type);
          const hay = `${c.name} ${displayName} ${c.alias || ""} ${c.type || ""} ${displayType} ${c.id}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      if (counter) {
        if (dynamicPlugins.length > 0) {
          counter.textContent = t("clients.counterWithPlugins", {
            shown: filtered.length,
            builtIn: CLIENTS.length,
            plugins: dynamicPlugins.length,
          });
        } else if (pluginLoadState === "loading") {
          counter.textContent = t("clients.counterLoading", { shown: filtered.length, total: CLIENTS.length });
        } else {
          counter.textContent = t("clients.counter", { shown: filtered.length, total: CLIENTS.length });
        }
      }

      if (!filtered.length) {
        const safeQ = escapeHtml(query);
        grid.innerHTML = `<li class="clients-empty">${t("clients.empty", { query: safeQ })}</li>`;
        expandWrap.hidden = true;
        return;
      }

      const isFiltering = Boolean(q) || osFilter !== "all";
      const limit = expanded || isFiltering ? filtered.length : 18;
      const visible = filtered.slice(0, limit);

      grid.innerHTML = visible
        .map((c) => {
          const displayName = escapeHtml(c.isPlugin ? c.name : (i18n ? i18n.clientName(c) : c.name));
          const displayType = escapeHtml(c.isPlugin ? t("clients.pluginType") : (i18n ? i18n.clientType(c.type) : c.type));
          const pluginPill = c.isPlugin
            ? `<span class="client-plugin-tag">${escapeHtml(t("clients.pluginBadge"))}</span>`
            : "";

          let logoInner;
          if (c.isPlugin) {
            const pluginLogoUrl = resolvePluginLogo(c);
            if (pluginLogoUrl) {
              logoInner = `<img src="${escapeHtml(pluginLogoUrl)}" width="22" height="22" alt="" loading="lazy">`;
            } else {
              const initials = escapeHtml((c.name || c.id).slice(0, 2).toUpperCase());
              const styleAttr = c.accentColor ? ` style="color:${c.accentColor}"` : "";
              logoInner = `<span class="client-monogram" aria-hidden="true"${styleAttr}>${initials}</span>`;
            }
          } else {
            const monoClass = MONO_LIGHT_ICONS.has(c.id) ? ' class="is-mono-logo"' : "";
            logoInner = c.monogram
              ? `<span class="client-monogram" aria-hidden="true">${escapeHtml(c.monogram)}</span>`
              : `<img src="./assets/clients/${c.id}.webp"${monoClass} width="22" height="22" alt="" loading="lazy">`;
          }

          return `
            <li class="client-card">
              <div class="client-card-main">
                <div class="client-logo-wrap">${logoInner}</div>
                <div class="client-info">
                  <div class="client-name-row">
                    <span class="client-name">${displayName}</span>
                    ${pluginPill}
                  </div>
                  <span class="client-type">${displayType}</span>
                </div>
              </div>
              <div class="client-platforms">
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
        expandBtn.textContent = expanded
          ? t("clients.collapse")
          : t("clients.expand", { count: filtered.length });
      }
    }

    async function loadCommunityPlugins() {
      for (const source of PLUGIN_REGISTRY_SOURCES) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        try {
          const res = await fetch(source.registryUrl, { signal: controller.signal });
          clearTimeout(timer);
          if (!res.ok) continue;
          const data = await res.json();
          if (!data || !Array.isArray(data.plugins)) continue;

          const parsed = [];
          for (const p of data.plugins) {
            if (!p || p.kind !== "client") continue;
            if (typeof p.id !== "string" || !SAFE_PLUGIN_ID_RE.test(p.id)) continue;
            if (builtInIds.has(p.id)) continue;
            const platforms = Array.isArray(p.platforms) ? p.platforms : [];
            const mode = p.hasUninstall ? "full" : "scan";
            const files = p.files && typeof p.files === "object" ? p.files : {};
            parsed.push({
              id: p.id,
              name: typeof p.name === "string" && p.name.trim() ? p.name.trim() : p.id,
              alias: `${p.id} ${p.description || ""} ${p.descriptionEn || ""} plugin 插件`,
              isPlugin: true,
              mac: platforms.includes("macos") ? mode : "none",
              win: platforms.includes("windows") ? mode : "none",
              linux: platforms.includes("linux") ? mode : "none",
              accentColor:
                typeof p.accentColor === "string" && SAFE_HEX_COLOR_RE.test(p.accentColor)
                  ? p.accentColor
                  : null,
              logoBase: `${source.pluginsBaseUrl}${p.id}/`,
              logoFiles: {
                "logo.png": Boolean(files["logo.png"]),
                "logo-light.png": Boolean(files["logo-light.png"]),
                "logo-dark.png": Boolean(files["logo-dark.png"]),
              },
            });
          }

          parsed.sort((a, b) => a.name.localeCompare(b.name));
          dynamicPlugins = parsed;
          pluginLoadState = "ready";
          render();
          return;
        } catch {
          clearTimeout(timer);
        }
      }
      pluginLoadState = "offline";
      render();
    }

    searchInput.addEventListener("input", () => {
      query = searchInput.value;
      render();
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

    themeCtrl.onChange(render);
    if (i18n) i18n.onChange(render);
    render();
    loadCommunityPlugins();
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

  const OS_ASSETS = {
    macos: "dmg",
    windows: "nsis",
    linux: "appimage",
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
    let releaseState = { kind: "loading", tag: "" };

    function renderReleaseStatus() {
      let text = t("install.loading");
      if (releaseState.kind === "ready") {
        text = t("install.ready", { tag: releaseState.tag });
      } else if (releaseState.kind === "fallback") {
        text = t("install.fallback");
      }
      statusNodes.forEach((el) => {
        el.textContent = text;
      });
    }

    function syncOS(osKey) {
      activeOS = OS_ASSETS[osKey] ? osKey : "macos";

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

      if (heroLabel) heroLabel.textContent = t(`os.hero.${activeOS}`);
      if (heroBtn) {
        const directUrl = releaseAssets?.[OS_ASSETS[activeOS]];
        heroBtn.href = directUrl || "#install";
      }
    }

    osQuickBtns.forEach((btn) => btn.addEventListener("click", () => syncOS(btn.dataset.osSwitch)));
    installTabs.forEach((tab) => tab.addEventListener("click", () => syncOS(tab.dataset.installTab)));

    if (i18n) {
      i18n.onChange(() => {
        syncOS(activeOS);
        renderReleaseStatus();
      });
    }

    syncOS(activeOS);
    renderReleaseStatus();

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
          releaseState = { kind: "fallback", tag: "" };
          renderReleaseStatus();
          return;
        }
        releaseAssets = parsed;

        if (versionPill) {
          versionPill.textContent = parsed.tag;
          versionPill.hidden = false;
        }
        releaseState = { kind: "ready", tag: parsed.tag };
        renderReleaseStatus();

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
          a.href = parsed[key] || parsed.notes;
        });

        syncOS(activeOS);
      } catch {
        releaseState = { kind: "fallback", tag: "" };
        renderReleaseStatus();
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
        btn.textContent = t("install.copied");
        status.textContent = t("install.copyOk");
        setTimeout(() => {
          btn.textContent = t("install.copy");
        }, 2000);
      } catch {
        status.textContent = t("install.copyErr");
      }
    });
  }

  /* ========================================================================
     Boot
     ======================================================================== */
  if (i18n) i18n.applyDom();
  initControlMenus();
  initLiveDemoBridge();
  initHeaderScroll();
  initTelemetryRadar();
  initShowcaseTabs();
  initUninstallerPreview();
  initClientMatrix();
  initDownloads();
  initCopyCommand();
})();
