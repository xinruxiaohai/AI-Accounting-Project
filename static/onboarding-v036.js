/* ==========================================================================
 * onboarding-v036.js — 首次启动引导（颜色 / 流光 / 布局）
 * --------------------------------------------------------------------------
 * · 首次进入网页时显示一次：localStorage `zhz_onboarding_v1_done`
 * · 颜色：直接改 <html data-skin>，复用设置页同一套主题控制器
 *   （window.__zhzTheme.apply 只读入口，不改 script.js）
 * · 流光：给 <html> 加/去 data-glass="liquid"（CSS 在 onboarding-v036.css）
 * · 布局：给 <html> 加 data-layout="compact|standard"（CSS 同上）
 * · 「开始记账 →」写 localStorage 并关层进首页；「跳过」回滚本次预览并记完成
 * ========================================================================== */
(function () {
  "use strict";

  var KEY_DONE = "zhz_onboarding_v1_done";
  var KEY_GLASS = "zhz_glass_v1";
  var KEY_LAYOUT = "zhz_layout_v1";
  var KEY_SKIN = "ai-accounting-v0151-theme";
  var KEY_TOKEN = "ai_accounting_token";
  var KEY_PENDING_SKIN = "zhz_onboarding_pending_skin";

  var root = document.documentElement;
  var SKIN_IDS = ["classic", "amber", "mint", "violet", "midnight"];
  var SKIN_META = [
    { id: "amber", name: "默认橘", desc: "明亮温暖", c1: "#fff1d7", c2: "#f3a338" },
    { id: "mint", name: "青苔绿", desc: "清新自然", c1: "#e3efe5", c2: "#699d85" },
    { id: "classic", name: "晴空蓝", desc: "清爽开阔", c1: "#e3efff", c2: "#75a7ef" },
    { id: "violet", name: "紫藤", desc: "柔和清雅", c1: "#f0e7fd", c2: "#9b78d2" },
    { id: "midnight", name: "午夜", desc: "深邃沉静", c1: "#b0b6eb", c2: "#33387f" }
  ];

  var state = { open: false, tab: "color", skin: "classic", glass: "classic", layout: "standard" };
  var snapshot = null;
  var overlay = null;
  var lastFocus = null;
  var loginGate = null;
  var welcomeGuest = false;
  var gateObserver = null;
  var loginWatchObserver = null;

  /* ---------------- 小工具 ---------------- */
  function lsGet(key) {
    try { return localStorage.getItem(key); } catch (error) { return null; }
  }
  function lsSet(key, value) {
    try { localStorage.setItem(key, value); } catch (error) { /* 隐私模式忽略 */ }
  }
  function hasSkin(id) {
    return SKIN_IDS.indexOf(id) >= 0;
  }
  function skinName(id) {
    for (var i = 0; i < SKIN_META.length; i += 1) {
      if (SKIN_META[i].id === id) { return SKIN_META[i].name; }
    }
    return "经典";
  }
  function svg(paths) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + "</svg>";
  }

  /* ---------------- 读取当前值 ---------------- */
  function readSkin() {
    var attr = root.getAttribute("data-skin");
    if (hasSkin(attr)) { return attr; }
    var raw = lsGet(KEY_SKIN);
    if (hasSkin(raw)) { return raw; }
    return "classic";
  }
  function readGlass() {
    if (root.getAttribute("data-glass") === "liquid") { return "liquid"; }
    return lsGet(KEY_GLASS) === "liquid" ? "liquid" : "classic";
  }
  function readLayout() {
    if (root.getAttribute("data-layout") === "compact") { return "compact"; }
    return lsGet(KEY_LAYOUT) === "compact" ? "compact" : "standard";
  }

  /* 回访用户：进页先把上次保存的流光 / 布局打回 <html>（颜色由主题控制器负责） */
  (function applyStoredLook() {
    try {
      if (lsGet(KEY_GLASS) === "liquid") { root.setAttribute("data-glass", "liquid"); }
      if (lsGet(KEY_LAYOUT) === "compact") { root.setAttribute("data-layout", "compact"); }
    } catch (error) { /* ignore */ }
  })();

  /* ---------------- 应用选择 ---------------- */
  function applySkin(skin, persist) {
    if (!hasSkin(skin)) { skin = "classic"; }
    state.skin = skin;
    var mode = root.getAttribute("data-mode") === "dark" ? "dark" : "light";
    var ctl = window.__zhzTheme;
    if (ctl && typeof ctl.apply === "function") {
      ctl.apply(skin, mode, persist);
    } else {
      root.setAttribute("data-skin", skin);
      if (persist) lsSet(KEY_SKIN, skin);
    }
  }

  function applyGlass(mode) {
    state.glass = mode === "liquid" ? "liquid" : "classic";
    if (state.glass === "liquid") { root.setAttribute("data-glass", "liquid"); }
    else { root.removeAttribute("data-glass"); }
    if (overlay) { overlay.setAttribute("data-glass", state.glass); }
    syncControls();
  }

  function applyLayout(mode) {
    state.layout = mode === "compact" ? "compact" : "standard";
    root.setAttribute("data-layout", state.layout);
    if (overlay) { overlay.setAttribute("data-layout", state.layout); }
    syncControls();
  }

  /* ---------------- DOM ---------------- */
  function glassCard(value, title, desc, visualClass, barClass) {
    return (
      '<button type="button" class="ob-opt" role="radio" data-glass-choice="' + value + '" aria-checked="false">' +
        '<span class="ob-opt-visual ' + visualClass + '">' +
          '<span class="ob-vis-bar ' + barClass + '"><i></i><i></i><i></i></span>' +
        "</span>" +
        '<span class="ob-opt-copy"><strong>' + title + "</strong><em>" + desc + "</em></span>" +
      "</button>"
    );
  }

  function layoutCard(value, title, desc, compact) {
    return (
      '<button type="button" class="ob-opt" role="radio" data-layout-choice="' + value + '" aria-checked="false">' +
        '<span class="ob-opt-visual ob-vis-layout' + (compact ? " is-compact" : "") + '">' +
          '<span class="ob-vb is-hero"></span><span class="ob-vb"></span>' +
          '<span class="ob-vb"></span><span class="ob-vb"></span>' +
        "</span>" +
        '<span class="ob-opt-copy"><strong>' + title + "</strong><em>" + desc + "</em></span>" +
      "</button>"
    );
  }

  function tabButton(id, label) {
    return (
      '<button class="ob-tab" type="button" role="tab" id="ob-tab-' + id + '" ' +
      'data-ob-tab="' + id + '" aria-controls="ob-panel-' + id + '" aria-selected="false">' + label + "</button>"
    );
  }

  function skinCardsHtml() {
    return SKIN_META.map(function (item) {
      return (
        '<button type="button" class="ob-color" role="radio" data-skin-choice="' + item.id + '" aria-checked="false">' +
          '<span class="ob-color-chip" style="--c1:' + item.c1 + ";--c2:" + item.c2 + '">' +
            '<span class="ob-color-tick" aria-hidden="true">✓</span>' +
          "</span>" +
          '<span class="ob-color-name">' + item.name + "</span>" +
          '<span class="ob-color-desc">' + item.desc + "</span>" +
        "</button>"
      );
    }).join("");
  }

  var ICON_MOON = '<path d="M20 14.5A8.2 8.2 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z"></path>';
  var ICON_HOME = '<path d="M3.2 10.8 12 3.6l8.8 7.2"></path><path d="M5.6 9.4V20.4h12.8V9.4"></path><path d="M9.8 20.4v-5.4h4.4v5.4"></path>';
  var ICON_CAL = '<rect x="3.4" y="5" width="17.2" height="15.6" rx="2.6"></rect><path d="M3.4 9.6h17.2M7.8 3.4v3.2M16.2 3.4v3.2"></path>';
  var ICON_USER = '<circle cx="12" cy="8.6" r="3.9"></circle><path d="M4.6 20.6c1.5-3.5 4.2-5.2 7.4-5.2s5.9 1.7 7.4 5.2"></path>';

  function build() {
    overlay = document.createElement("div");
    overlay.className = "ob-overlay";
    overlay.id = "zhz-onboarding";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-labelledby", "ob-title");
    overlay.setAttribute("data-glass", state.glass);
    overlay.setAttribute("data-layout", state.layout);
    overlay.innerHTML =
      '<div class="ob-wash" aria-hidden="true"></div>' +
      '<div class="ob-sheet">' +
        '<div class="ob-head">' +
          '<div class="ob-head-copy">' +
            '<h2 class="ob-title" id="ob-title">今天，从喜欢开始</h2>' +
            '<p class="ob-sub">选一种合眼缘的样子，开启往后的每一天</p>' +
          "</div>" +
          '<button class="ob-skip" type="button" id="ob-skip">跳过</button>' +
        "</div>" +
        '<div class="ob-preview" aria-hidden="true">' +
          '<div class="ob-phone"><div class="ob-phone-screen">' +
            '<div class="ob-ptop">' +
              '<span class="ob-pavatar"></span>' +
              '<span class="ob-ptitle">首页</span>' +
              '<span class="ob-pspace"></span>' +
              '<span class="ob-picon">' + svg(ICON_MOON) + "</span>" +
              '<span class="ob-padd">+ 记一笔</span>' +
            "</div>" +
            '<div class="ob-pbody">' +
              '<div class="ob-phero">' +
                '<div class="ob-pcap">本月支出</div>' +
                '<div class="ob-pamount"><span class="cur">¥</span>163.50</div>' +
                '<div class="ob-pmeta"><span>收入 ¥8,800.00</span><span>结余 ¥8,636.50</span></div>' +
              "</div>" +
              '<div class="ob-plist">' +
                '<div class="ob-prow"><span class="ob-pdot"></span><span class="ob-pname">工资薪酬</span><span class="ob-pval is-in">+8,800.00</span></div>' +
                '<div class="ob-prow"><span class="ob-pdot"></span><span class="ob-pname">餐饮</span><span class="ob-pval is-out">-128.00</span></div>' +
                '<div class="ob-prow"><span class="ob-pdot"></span><span class="ob-pname">餐饮</span><span class="ob-pval is-out">-35.50</span></div>' +
              "</div>" +
              '<div class="ob-pbudget">' +
                '<div class="ob-pbudget-head"><span>本月预算</span><strong>4%</strong></div>' +
                '<span class="ob-pbar"><i></i></span>' +
              "</div>" +
            "</div>" +
            '<div class="ob-ptab">' +
              '<span class="is-on">' + svg(ICON_HOME) + "<em>首页</em></span>" +
              "<span>" + svg(ICON_CAL) + "<em>日历</em></span>" +
              "<span>" + svg(ICON_USER) + "<em>我的</em></span>" +
            "</div>" +
          "</div></div>" +
          '<p class="ob-preview-hint" id="ob-preview-hint"></p>' +
        "</div>" +
        '<div class="ob-panels">' +
          '<div class="ob-panel" id="ob-panel-color" data-ob-panel="color" role="tabpanel" aria-labelledby="ob-tab-color">' +
            '<div class="ob-colors" role="radiogroup" aria-label="主题色">' + skinCardsHtml() + "</div>" +
          "</div>" +
          '<div class="ob-panel" id="ob-panel-glass" data-ob-panel="glass" role="tabpanel" aria-labelledby="ob-tab-glass" hidden>' +
            '<div class="ob-opts" role="radiogroup" aria-label="流光效果">' +
              glassCard("liquid", "液态玻璃", "顶栏底栏半透明，透出下面的内容", "ob-vis-glass", "is-liquid") +
              glassCard("classic", "普通经典", "保持现在的不透明样式，干净利落", "ob-vis-solid", "is-solid") +
            "</div>" +
          "</div>" +
          '<div class="ob-panel" id="ob-panel-layout" data-ob-panel="layout" role="tabpanel" aria-labelledby="ob-tab-layout" hidden>' +
            '<div class="ob-opts" role="radiogroup" aria-label="首页布局">' +
              layoutCard("compact", "紧凑", "只留核心卡片，一屏看完", true) +
              layoutCard("standard", "标准", "全部卡片，信息更全", false) +
            "</div>" +
          "</div>" +
        "</div>" +
        '<div class="ob-foot">' +
          '<div class="ob-tabs" role="tablist" aria-label="选择设置分类">' +
            tabButton("color", "颜色") + tabButton("glass", "流光") + tabButton("layout", "布局") +
          "</div>" +
          '<button class="ob-cta" type="button" id="ob-start">' + (welcomeGuest ? '继续登录' : '开始记账') + ' <span aria-hidden="true">→</span></button>' +
        "</div>" +
      "</div>";
    document.body.appendChild(overlay);
  }

  /* ---------------- 同步选中态 / 面板 / 预览说明 ---------------- */
  function syncControls() {
    if (!overlay) { return; }
    var i;
    var nodes = overlay.querySelectorAll("[data-skin-choice]");
    for (i = 0; i < nodes.length; i += 1) {
      var onSkin = nodes[i].getAttribute("data-skin-choice") === state.skin;
      nodes[i].setAttribute("aria-checked", onSkin ? "true" : "false");
      nodes[i].tabIndex = onSkin ? 0 : -1;
    }
    nodes = overlay.querySelectorAll("[data-glass-choice]");
    for (i = 0; i < nodes.length; i += 1) {
      var onGlass = nodes[i].getAttribute("data-glass-choice") === state.glass;
      nodes[i].setAttribute("aria-checked", onGlass ? "true" : "false");
      nodes[i].tabIndex = onGlass ? 0 : -1;
    }
    nodes = overlay.querySelectorAll("[data-layout-choice]");
    for (i = 0; i < nodes.length; i += 1) {
      var onLayout = nodes[i].getAttribute("data-layout-choice") === state.layout;
      nodes[i].setAttribute("aria-checked", onLayout ? "true" : "false");
      nodes[i].tabIndex = onLayout ? 0 : -1;
    }
    nodes = overlay.querySelectorAll("[data-ob-tab]");
    for (i = 0; i < nodes.length; i += 1) {
      var onTab = nodes[i].getAttribute("data-ob-tab") === state.tab;
      nodes[i].setAttribute("aria-selected", onTab ? "true" : "false");
      nodes[i].tabIndex = onTab ? 0 : -1;
    }
    nodes = overlay.querySelectorAll("[data-ob-panel]");
    for (i = 0; i < nodes.length; i += 1) {
      nodes[i].hidden = nodes[i].getAttribute("data-ob-panel") !== state.tab;
    }
    var hint = overlay.querySelector("#ob-preview-hint");
    if (hint) {
      hint.textContent =
        skinName(state.skin) + " · " +
        (state.glass === "liquid" ? "液态玻璃" : "普通经典") + " · " +
        (state.layout === "compact" ? "紧凑" : "标准");
    }
  }

  function setTab(tab) {
    if (tab !== "color" && tab !== "glass" && tab !== "layout") { return; }
    state.tab = tab;
    syncControls();
  }

  /* ---------------- 键盘 ---------------- */
  function trapFocus(event) {
    var all = overlay.querySelectorAll("button");
    var items = [];
    for (var i = 0; i < all.length; i += 1) {
      if (all[i].offsetParent !== null && !all[i].disabled && all[i].tabIndex >= 0) {
        items.push(all[i]);
      }
    }
    if (!items.length) { return; }
    var first = items[0];
    var last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function onKeydown(event) {
    var key = event.key;
    if (key === "Escape") {
      event.preventDefault();
      skip();
      return;
    }
    var target = event.target;
    if (!target || !target.closest) { return; }

    var tab = target.closest("[data-ob-tab]");
    if (tab && (key === "ArrowLeft" || key === "ArrowRight" || key === "Home" || key === "End")) {
      var order = ["color", "glass", "layout"];
      var idx = order.indexOf(tab.getAttribute("data-ob-tab"));
      var next = idx;
      if (key === "ArrowLeft") { next = (idx + order.length - 1) % order.length; }
      else if (key === "ArrowRight") { next = (idx + 1) % order.length; }
      else if (key === "Home") { next = 0; }
      else if (key === "End") { next = order.length - 1; }
      event.preventDefault();
      setTab(order[next]);
      var targetTab = overlay.querySelector('[data-ob-tab="' + order[next] + '"]');
      if (targetTab) { targetTab.focus(); }
      return;
    }

    var radio = target.closest("[data-skin-choice],[data-glass-choice],[data-layout-choice]");
    if (radio && (key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown")) {
      var attr = radio.hasAttribute("data-skin-choice")
        ? "data-skin-choice"
        : (radio.hasAttribute("data-glass-choice") ? "data-glass-choice" : "data-layout-choice");
      var list = Array.prototype.slice.call(overlay.querySelectorAll("[" + attr + "]"));
      var at = list.indexOf(radio);
      var step = (key === "ArrowRight" || key === "ArrowDown") ? 1 : -1;
      var pick = list[(at + step + list.length) % list.length];
      if (pick) {
        event.preventDefault();
        if (attr === "data-skin-choice") { applySkin(pick.getAttribute(attr), false); syncControls(); }
        else if (attr === "data-glass-choice") { applyGlass(pick.getAttribute(attr)); }
        else { applyLayout(pick.getAttribute(attr)); }
        pick.focus();
      }
      return;
    }

    if (key === "Tab") { trapFocus(event); }
  }

  /* ---------------- 交互 ---------------- */
  function bind() {
    overlay.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || !target.closest) { return; }
      var el;
      el = target.closest("[data-skin-choice]");
      if (el) { applySkin(el.getAttribute("data-skin-choice"), false); syncControls(); return; }
      el = target.closest("[data-glass-choice]");
      if (el) { applyGlass(el.getAttribute("data-glass-choice")); return; }
      el = target.closest("[data-layout-choice]");
      if (el) { applyLayout(el.getAttribute("data-layout-choice")); return; }
      el = target.closest("[data-ob-tab]");
      if (el) { setTab(el.getAttribute("data-ob-tab")); return; }
      if (target.closest("#ob-start")) { finish(); return; }
      if (target.closest("#ob-skip")) { skip(); return; }
    });
    overlay.addEventListener("keydown", onKeydown);
  }

  function restoreSnapshot() {
    if (!snapshot) { return; }
    applySkin(snapshot.skin, false);
    if (snapshot.glass === "liquid") { root.setAttribute("data-glass", "liquid"); }
    else { root.removeAttribute("data-glass"); }
    if (snapshot.layout === "compact") { root.setAttribute("data-layout", "compact"); }
    else { root.setAttribute("data-layout", "standard"); }
    state.glass = snapshot.glass;
    state.layout = snapshot.layout;
  }

  function close() {
    if (!state.open) { return; }
    state.open = false;
    if (gateObserver) {
      gateObserver.disconnect();
      gateObserver = null;
    }
    document.body.classList.remove("ob-locked");
    if (overlay && overlay.parentNode) { overlay.parentNode.removeChild(overlay); }
    overlay = null;
    if (welcomeGuest) loginGate = document.getElementById("auth-gate");
    if (loginGate) {
      loginGate.inert = false;
      if (welcomeGuest && !loginGate.hidden) lastFocus = loginGate.querySelector("#auth-email");
      loginGate = null;
    }
    if (lastFocus && typeof lastFocus.focus === "function") {
      try { lastFocus.focus({ preventScroll: true }); } catch (error) { /* ignore */ }
    }
    lastFocus = null;
  }

  function skip() {
    restoreSnapshot();
    lsSet(KEY_DONE, "1");
    close();
  }

  function finish() {
    lsSet(KEY_DONE, "1");
    lsSet(KEY_GLASS, state.glass);
    lsSet(KEY_LAYOUT, state.layout);
    applySkin(state.skin, true);
    /* 兜底：applySkin 已写 localStorage，这里再同步写一次，
       确保即使控制器把写入延后，磁盘上也是用户手选的 skin。 */
    lsSet(KEY_SKIN, state.skin);
    if (welcomeGuest) lsSet(KEY_PENDING_SKIN, state.skin);
    if (state.glass === "liquid") { root.setAttribute("data-glass", "liquid"); }
    else { root.removeAttribute("data-glass"); }
    root.setAttribute("data-layout", state.layout);
    close();
    if (welcomeGuest) return;
    try {
      if (typeof window.switchPage === "function") { window.switchPage("home"); }
      else {
        var home = document.querySelector('.sidebar .nav-item[data-page="home"]');
        if (home) { home.click(); }
      }
      var main = document.querySelector(".main");
      if (main) { main.scrollTop = 0; }
      window.scrollTo(0, 0);
    } catch (error) { /* ignore */ }
  }

  function isGateVisible() {
    var gate = document.getElementById("auth-gate");
    return !!(gate && !gate.hidden);
  }

  function open(guest) {
    if (state.open) { return; }
    snapshot = { skin: readSkin(), glass: readGlass(), layout: readLayout() };
    state.skin = snapshot.skin;
    state.glass = snapshot.glass;
    state.layout = snapshot.layout;
    state.tab = "color";
    state.open = true;
    welcomeGuest = guest;
    loginGate = guest ? document.getElementById("auth-gate") : null;
    if (loginGate) loginGate.inert = true;
    lastFocus = document.activeElement;
    build();
    bind();
    if (state.glass === "liquid") { root.setAttribute("data-glass", "liquid"); }
    else { root.removeAttribute("data-glass"); }
    root.setAttribute("data-layout", state.layout);
    syncControls();
    document.body.classList.add("ob-locked");
    window.setTimeout(function () {
      if (!overlay) { return; }
      var first = overlay.querySelector("#ob-tab-color");
      if (first) {
        try { first.focus({ preventScroll: true }); } catch (error) { /* ignore */ }
      }
    }, 80);
    /* 若期间弹出登录遮罩（401 登录过期），立即撤掉引导且不记完成 */
    if (window.MutationObserver) {
      gateObserver = new MutationObserver(function () {
        if (welcomeGuest && !loginGate) {
          loginGate = document.getElementById("auth-gate");
          if (loginGate) loginGate.inert = true;
        } else if (!welcomeGuest && isGateVisible()) {
          restoreSnapshot();
          close();
        }
      });
      gateObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["hidden"]
      });
    }
  }

  function bindGlassSettings() {
    var options = Array.from(document.querySelectorAll("[data-settings-glass]"));
    function sync() {
      var current = readGlass();
      options.forEach(function (button) {
        button.setAttribute("aria-pressed", String(button.dataset.settingsGlass === current));
      });
    }
    options.forEach(function (button) {
      button.addEventListener("click", function () {
        var glass = button.dataset.settingsGlass;
        if (glass === "liquid") root.setAttribute("data-glass", glass);
        else root.removeAttribute("data-glass");
        lsSet(KEY_GLASS, glass);
        sync();
      });
    });
    new MutationObserver(sync).observe(root, { attributes: true, attributeFilter: ["data-glass"] });
    sync();
  }

  function start() {
    bindGlassSettings();
    var token = lsGet(KEY_TOKEN);
    var pendingSkin = lsGet(KEY_PENDING_SKIN);
    if (token && hasSkin(pendingSkin) && !isGateVisible()) {
      applySkin(pendingSkin, true);
      try { localStorage.removeItem(KEY_PENDING_SKIN); } catch (error) { /* ignore */ }
    }
    if (lsGet(KEY_DONE) === "1") return;
    // 交互顺序（用户 2026-12-19 明确）：先登录 → 判断该设备是否新用户 → 才显示主题引导。
    // 未登录（含登录遮罩可见）时一律不显示引导；登录成功后由 auth-gate 的隐藏观察触发 open(false)。
    if (!token || isGateVisible()) {
      watchLoginThenGuide();
      return;
    }
    // 已登录且本设备未完成过引导：显示一次
    open(false);
  }

  /* 未登录时挂一个轻量观察器：等登录成功（auth-gate 由可见变隐藏、且 token 出现）后再判定首次并引导。
     只观察 #auth-gate 的 class/style/hidden 变化，不干扰登录逻辑。 */
  function watchLoginThenGuide() {
    if (loginWatchObserver) return;
    var gate = document.getElementById("auth-gate");
    var check = function () {
      if (lsGet(KEY_DONE) === "1") { stopLoginWatch(); return; }
      var t = lsGet(KEY_TOKEN);
      if (!t || isGateVisible()) return;
      stopLoginWatch();
      window.setTimeout(function () {
        if (lsGet(KEY_DONE) !== "1" && lsGet(KEY_TOKEN) && !isGateVisible()) open(false);
      }, 360);
    };
    if (window.MutationObserver && gate) {
      loginWatchObserver = new MutationObserver(check);
      loginWatchObserver.observe(gate, { attributes: true, attributeFilter: ["class", "style", "hidden"] });
    }
    // 兜底：轮询几次覆盖「token 先写、gate 后隐藏」或 DOM 替换的情况
    var tries = 0;
    var poll = function () {
      tries += 1;
      check();
      if (!loginWatchObserver && tries < 40) window.setTimeout(poll, 150);
    };
    window.setTimeout(poll, 150);
  }
  function stopLoginWatch() {
    if (loginWatchObserver) { loginWatchObserver.disconnect(); loginWatchObserver = null; }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
