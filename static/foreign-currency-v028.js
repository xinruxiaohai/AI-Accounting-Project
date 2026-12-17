/* 智汇账 · v0.16.28（B2）·「我的」页外币入口 + 外币视图浮层
 * --------------------------------------------------------------------------
 * 边界：只改本文件与 static/foreign-currency-v028.css；
 *      不碰 script.js / style.css / mobile-layout-v025.css / currency-v027.js。
 *
 * 职责：
 *   1. 启动读 GET /api/currency-pref；监听 currency-v027 派发的 currency:pref-changed。
 *      enabled=true 才显示 #foreign-currency-card，false 隐藏（默认 hidden）。
 *   2. 点入口 → 拉 GET /api/foreign-currencies，按 code 分组展示账户 / 流水的
 *      原币金额、折合主货币金额、汇率与汇率日期、stale / missing 标注。
 *   3. 手机页式全屏浮层（CSS 控制，z-index 低于底栏与记账键）、桌面居中弹窗；
 *      关闭后恢复焦点与页面滚动位置。
 *   4. （C1 增强）顶部「当前币种构成」：主货币 + 各币种原币合计 / 折合主货币 /
 *      占比；每行「设为主货币」按钮 → 二次确认 → POST /api/currency-pref →
 *      调 __curV028.applyPref 让全站刷新（并派发 currency:pref-changed）→ 即时重绘本页。
 *
 * 容错：pref 读不到（401/404/异常）时卡片保持隐藏，不 console.error、不影响既有页面；
 *      切换失败只出错误提示，不改写任何状态、不崩界面。
 */
(function () {
  "use strict";

  if (window.__fcV028Installed) return;
  window.__fcV028Installed = true;

  var CARD_ID = "foreign-currency-card";
  var BTN_ID = "open-foreign-currencies";

  var state = {
    loaded: false,      /* pref 是否读到过 */
    enabled: false,     /* 多币种开关 */
    primary: "CNY",
    supported: [],
    open: false,
    busy: false,
    data: null,
    switching: false,    /* 正在切换主货币（防重复提交） */
    confirmCode: "",     /* 二次确认待切换的币种 */
    prefChangeCount: 0   /* 本模块收到 currency:pref-changed 的次数（验收用） */
  };

  /* 常用币种兜底元数据（pref.supported 缺失时用；与 currency-v027 的符号口径一致） */
  var FALLBACK = {
    CNY: ["¥", 2], USD: ["$", 2], EUR: ["€", 2], JPY: ["¥", 0], KRW: ["₩", 0],
    GBP: ["£", 2], HKD: ["HK$", 2], TWD: ["NT$", 2], SGD: ["S$", 2], AUD: ["A$", 2],
    CAD: ["C$", 2], CHF: ["CHF ", 2], RUB: ["₽", 2], THB: ["฿", 2], INR: ["₹", 2]
  };

  var overlay = null;
  var els = {};
  var lastFocus = null;
  var savedScroll = 0;
  var closeTimer = 0;

  /* ==================== 一、工具 ==================== */

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  }

  function getJSON(url) {
    return fetch(url, { headers: { Accept: "application/json" }, credentials: "same-origin" })
      .then(function (res) {
        if (!res || !res.ok) throw new Error("HTTP " + (res && res.status));
        return res.json();
      });
  }

  function postJSON(url, body) {
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(body)
    }).then(function (res) {
      if (!res || !res.ok) throw new Error("HTTP " + (res && res.status));
      return res.json();
    }).then(function (d) {
      if (!d || d.ok === false) throw new Error((d && d.error) || "保存失败");
      return d;
    });
  }

  function metaOf(code) {
    var c = String(code || state.primary || "CNY").toUpperCase();
    var hit = null;
    (state.supported || []).some(function (m) {
      if (m && String(m.code).toUpperCase() === c) { hit = m; return true; }
      return false;
    });
    if (hit) {
      return { code: c, symbol: hit.symbol || (FALLBACK[c] ? FALLBACK[c][0] : c + " "),
        decimals: typeof hit.decimals === "number" ? hit.decimals : (FALLBACK[c] ? FALLBACK[c][1] : 2) };
    }
    return { code: c, symbol: FALLBACK[c] ? FALLBACK[c][0] : c + " ",
      decimals: FALLBACK[c] ? FALLBACK[c][1] : 2 };
  }

  function fmtNum(v, decimals) {
    var n = Number(v);
    if (v == null || v === "" || !isFinite(n)) return "—";
    var d = typeof decimals === "number" ? decimals : 2;
    try {
      return n.toLocaleString("zh-CN", { minimumFractionDigits: d, maximumFractionDigits: d });
    } catch (e) {
      return n.toFixed(d);
    }
  }

  function money(v, meta) {
    return meta.symbol + fmtNum(v, meta.decimals);
  }

  function convertedText(v, pmeta) {
    var n = Number(v);
    if (v == null || v === "" || !isFinite(n)) return "未折算";
    return "≈ " + money(n, pmeta);
  }

  /* 组/构成使用的币种元数据：符号优先取接口，小数位与既有分组明细保持 2 位口径 */
  function currencyMetaOf(code, apiSymbol) {
    var m = metaOf(code);
    if (apiSymbol) m.symbol = String(apiSymbol);
    m.decimals = 2;
    return m;
  }

  var CODE_NAMES = {
    CNY: "人民币", USD: "美元", EUR: "欧元", JPY: "日元", KRW: "韩元",
    GBP: "英镑", HKD: "港币", TWD: "新台币", SGD: "新加坡元", AUD: "澳元",
    CAD: "加元", CHF: "瑞士法郎", RUB: "卢布", THB: "泰铢", INR: "印度卢比"
  };

  function currencyName(code) {
    var upper = String(code || "").toUpperCase();
    var hit = null;
    (state.supported || []).some(function (m) {
      if (m && String(m.code).toUpperCase() === upper) { hit = m; return true; }
      return false;
    });
    if (hit && hit.name) return String(hit.name);
    return CODE_NAMES[upper] || upper;
  }

  /* 浮层内 Toast：不碰全局 #toast-stack，深色主题下也保证可读 */
  function notify(text, kind) {
    if (!overlay) return;
    var t = overlay.querySelector(".fc-toast");
    if (!t) {
      t = el("div", "fc-toast");
      t.setAttribute("role", "status");
      t.setAttribute("aria-live", "polite");
      overlay.appendChild(t);
    }
    t.textContent = String(text || "");
    t.className = "fc-toast is-visible" + (kind === "error" ? " is-error" : "");
    if (t._timer) clearTimeout(t._timer);
    t._timer = setTimeout(function () {
      t.classList.remove("is-visible");
    }, 2800);
  }

  /* ==================== 二、卡片显隐 ==================== */

  function card() {
    return document.getElementById(CARD_ID);
  }

  function applyEnabled() {
    var c = card();
    if (!c) return;
    if (state.enabled) {
      c.hidden = false;
      c.removeAttribute("aria-hidden");
    } else {
      c.hidden = true;
      c.setAttribute("aria-hidden", "true");
      if (state.open) closeOverlay();
    }
  }

  function fetchPref() {
    return getJSON("/api/currency-pref")
      .then(function (pref) {
        state.loaded = true;
        state.enabled = !!(pref && pref.ok !== false && pref.enabled);
        state.primary = (pref && pref.primary) ? String(pref.primary).toUpperCase() : "CNY";
        state.supported = (pref && Array.isArray(pref.supported)) ? pref.supported : [];
        applyEnabled();
        setPrimaryLabel(state.primary);
        return pref;
      })
      .catch(function () {
        /* 未登录 / 接口未就绪：保持隐藏，不打扰用户 */
        state.loaded = true;
        state.enabled = false;
        applyEnabled();
        return null;
      });
  }

  function primaryLabel(code) {
    var m = metaOf(code);
    return "主货币 " + m.symbol + " " + m.code;
  }

  /* C2：主货币按钮的可见文字放在内层 span，按钮本体承担 44px 触控热区但不放大胶囊视觉 */
  function setPrimaryLabel(code) {
    if (els.primaryLabel) els.primaryLabel.textContent = primaryLabel(code);
  }

  /* ==================== 三、浮层骨架 ==================== */

  function buildOverlay() {
    if (overlay) return;
    overlay = el("div", "fc-overlay");
    overlay.id = "fc-overlay";
    overlay.hidden = true;

    var sheet = el("div", "fc-sheet");
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    sheet.setAttribute("aria-labelledby", "fc-title");
    sheet.setAttribute("data-cur-skip", "1"); /* 让 currency-v027 别再改写这里的金额文本 */

    var head = el("header", "fc-head");
    var back = el("button", "fc-back");
    back.type = "button";
    back.setAttribute("aria-label", "关闭外币视图");
    back.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 5 7.5 12l7 7"/></svg>' +
      "<span>返回</span>";
    els.title = el("h2", "fc-title", "外币");
    els.title.id = "fc-title";
    els.primary = el("button", "fc-primary");
    els.primary.type = "button";
    els.primary.id = "fc-primary";
    els.primary.setAttribute("aria-label", "点击切换主货币");
    els.primary.setAttribute("aria-haspopup", "dialog");
    els.primaryLabel = el("span", "fc-primary-label", primaryLabel(state.primary));
    els.primary.appendChild(els.primaryLabel);

    var close = el("button", "fc-close");
    close.type = "button";
    close.id = "fc-close";
    close.setAttribute("aria-label", "关闭外币视图");
    close.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

    head.appendChild(back);
    head.appendChild(els.title);
    head.appendChild(els.primary);
    head.appendChild(close);

    els.body = el("div", "fc-body");
    els.body.id = "fc-body";
    els.body.setAttribute("aria-busy", "false");
    els.body.setAttribute("data-state", "idle");

    sheet.appendChild(head);
    sheet.appendChild(els.body);
    overlay.appendChild(sheet);
    document.body.appendChild(overlay);

    back.addEventListener("click", closeOverlay);
    close.addEventListener("click", closeOverlay);
    els.primary.addEventListener("click", openPicker);
    overlay.addEventListener("click", function (e) {
      if (e.target === overlay) closeOverlay(); /* 点遮罩关闭（桌面）；手机上遮罩只露出底栏区域 */
    });
    document.addEventListener("keydown", function (e) {
      if (!state.open) return;
      if (e.key === "Escape" || e.key === "Esc") {
        /* C2：Esc 先关币种选择列表，再关二次确认，最后才关主浮层 */
        if (pickerIsOpen()) { e.preventDefault(); closePicker(); return; }
        if (els.confirm && !els.confirm.hidden) { e.preventDefault(); closeConfirm(); return; }
        e.preventDefault();
        closeOverlay();
      }
    });
  }

  /* ==================== 四、开 / 关 + 焦点 / 滚动恢复 ==================== */

  function openOverlay() {
    if (!state.enabled || state.open) return;
    buildOverlay();
    state.open = true;
    lastFocus = document.activeElement;
    savedScroll = window.pageYOffset || document.documentElement.scrollTop || 0;

    var c = card();
    if (c) c.setAttribute("aria-expanded", "true");
    clearTimeout(closeTimer);
    /* 顶部让位：全局跑马灯是 fixed 贴顶（z-index 7000），页头必须按它实测高度下移 */
    try {
      var mq = document.getElementById("global-marquee");
      var extra = (mq && !mq.hidden && getComputedStyle(mq).display !== "none")
        ? mq.getBoundingClientRect().height : 0;
      document.documentElement.style.setProperty("--fc-top-extra", extra + "px");
    } catch (e2) { /* ignore */ }
    overlay.hidden = false;
    overlay.classList.add("is-visible");
    document.documentElement.classList.add("fc-open");
    renderLoading();
    var focusTarget = els.body;
    try {
      /* 桌面聚焦关闭叉，手机聚焦返回；键盘用户可立刻 Esc 退出 */
      var f = window.matchMedia && window.matchMedia("(max-width: 768px)").matches
        ? overlay.querySelector(".fc-back") : overlay.querySelector(".fc-close");
      focusTarget = f || els.body;
      focusTarget.focus({ preventScroll: true });
    } catch (e) { /* 老浏览器忽略 */ }
    loadData();
  }

  function closeOverlay() {
    if (!state.open) return;
    closeConfirm();
    closePicker();
    state.open = false;
    overlay.classList.remove("is-visible");
    document.documentElement.classList.remove("fc-open");
    var c = card();
    if (c) c.setAttribute("aria-expanded", "false");
    closeTimer = window.setTimeout(function () {
      if (!state.open && overlay) overlay.hidden = true;
    }, 180);

    /* 恢复滚动位置：桌面若被 overflow:hidden 夹住，这里补一次 */
    try {
      var y = savedScroll;
      if (Math.abs((window.pageYOffset || 0) - y) > 1) window.scrollTo(0, y);
    } catch (e) { /* ignore */ }

    /* 恢复焦点：优先回到打开前的元素，否则回到入口按钮 */
    var target = lastFocus;
    if (!target || !target.isConnected || target === document.body) {
      target = document.getElementById(BTN_ID);
    }
    if (target && typeof target.focus === "function") {
      try { target.focus({ preventScroll: true }); } catch (e) { try { target.focus(); } catch (e2) {} }
    }
  }

  /* ==================== 五、数据与渲染 ==================== */

  function loadData() {
    if (state.busy) return;
    state.busy = true;
    els.body.setAttribute("aria-busy", "true");
    renderLoading();
    getJSON("/api/foreign-currencies")
      .then(function (data) {
        state.busy = false;
        els.body.setAttribute("aria-busy", "false");
        if (!data || data.ok === false) throw new Error("bad payload");
        if (data.enabled === false) {
          /* 打开期间开关被关掉：同步关掉浮层与入口 */
          state.enabled = false;
          applyEnabled();
          return;
        }
        state.data = data;
        if (data.primary) {
          state.primary = String(data.primary).toUpperCase();
          setPrimaryLabel(state.primary);
        }
        renderData(data);
      })
      .catch(function () {
        state.busy = false;
        els.body.setAttribute("aria-busy", "false");
        renderError();
      });
  }

  function renderLoading() {
    els.body.setAttribute("data-state", "loading");
    els.body.textContent = "";
    els.body.appendChild(el("div", "fc-loading", "正在读取外币数据…"));
  }

  function renderError() {
    els.body.setAttribute("data-state", "error");
    els.body.textContent = "";
    var box = el("div", "fc-error");
    box.appendChild(el("span", "fc-error-title", "外币数据读取失败"));
    box.appendChild(el("div", null, "请检查网络后重试，或稍后再打开。"));
    var retry = el("button", "fc-retry", "重新加载");
    retry.type = "button";
    retry.addEventListener("click", loadData);
    box.appendChild(retry);
    els.body.appendChild(box);
  }

  function emptyBox() {
    var box = el("div", "fc-empty");
    box.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      "<circle cx='12' cy='12' r='8.2'/><path d='M12 7.6v8.8M9.2 10.3h5.6M9.2 12.8h5.6'/></svg>";
    box.appendChild(el("span", "fc-empty-title", "还没有外币账户或流水"));
    box.appendChild(el("div", null,
      "在「" + metaOf(state.primary).code + "」之外新增账户，或记一笔外币账单后，这里会按币种汇总。"));
    return box;
  }

  /* ==================== 五·B、当前币种构成一览（C1） ==================== */

  function setPrimaryButton(code, name) {
    var b = el("button", "fc-comp-set", "设为主货币");
    b.type = "button";
    b.setAttribute("data-code", code);
    b.setAttribute("aria-label", "将主货币切换为 " + (name || code));
    b.addEventListener("click", function () { askSwitchPrimary(code); });
    return b;
  }

  function compRow(code, name, rawText, subText, flagText, isPrimary, isMissing) {
    var row = el("div", "fc-comp-row" +
      (isPrimary ? " is-primary" : "") + (isMissing ? " is-missing" : ""));
    row.setAttribute("data-code", code);

    var id = el("div", "fc-comp-id");
    id.appendChild(el("span", "fc-comp-code", code));
    id.appendChild(el("span", "fc-comp-name", name));
    row.appendChild(id);

    var val = el("div", "fc-comp-val");
    val.appendChild(el("b", null, rawText));
    if (subText) val.appendChild(el("small", null, subText));
    row.appendChild(val);

    if (isPrimary) row.appendChild(el("span", "fc-comp-flag", "当前主货币"));
    else row.appendChild(setPrimaryButton(code, name));
    return row;
  }

  function compositionSection(data) {
    var groups = Array.isArray(data.groups) ? data.groups : [];
    var missing = Array.isArray(data.missing) ? data.missing : [];
    var pmeta = metaOf(state.primary);
    var primaryCode = pmeta.code;

    var sec = el("section", "fc-composition");
    sec.id = "fc-composition";
    sec.setAttribute("data-primary", primaryCode);

    var head = el("div", "fc-comp-head");
    var heading = el("div", "fc-comp-heading");
    heading.appendChild(el("h3", "fc-comp-title", "当前币种构成"));
    var codes = groups.map(function (g) {
      return g && g.code ? String(g.code).toUpperCase() : "";
    }).concat(missing.map(function (m) {
      return m ? String(m.code || m.currency || "").toUpperCase() : "";
    })).filter(function (c) { return c && c !== primaryCode; });
    heading.appendChild(el("p", "fc-comp-sub",
      "主货币 " + pmeta.symbol + " " + primaryCode + " · 共 " +
      (codes.length + 1) + " 种币种 · 按账户余额折算"));
    head.appendChild(heading);
    head.appendChild(el("span", "fc-comp-live", "实时"));
    sec.appendChild(head);

    /* 折合合计只累加有可用汇率的账户合计，与后端 missing 不按 0 混入的口径一致 */
    var totalConverted = 0;
    groups.forEach(function (g) {
      var v = Number(g && g.accountConverted);
      if (g && isFinite(v)) totalConverted += v;
    });

    var list = el("div", "fc-comp-list");
    list.appendChild(compRow(primaryCode, currencyName(primaryCode) + " · 基准币种",
      "—", "折算基准", "", true, false));

    groups.forEach(function (g) {
      if (!g || !g.code) return;
      var code = String(g.code).toUpperCase();
      var gm = currencyMetaOf(code, g.symbol);
      var conv = Number(g.accountConverted);
      var pct = (isFinite(conv) && totalConverted > 0) ? (conv / totalConverted * 100) : null;
      var sub = convertedText(g.accountConverted, pmeta) +
        (pct != null ? " · " + fmtNum(pct, 1) + "%" : "");
      list.appendChild(compRow(code, g.name || code, money(g.accountRaw, gm), sub, "", false, false));
    });

    missing.forEach(function (m) {
      if (!m) return;
      var code = String(m.code || m.currency || "").toUpperCase();
      if (!code) return;
      var gm = currencyMetaOf(code, m.symbol);
      list.appendChild(compRow(code, m.name || code,
        money(m.accountRaw, gm), "未折算 · 缺可用汇率", "", false, true));
    });

    sec.appendChild(list);

    var foot = el("div", "fc-comp-foot");
    foot.appendChild(el("span", null, "折合 " + primaryCode + " 合计（账户余额）"));
    foot.appendChild(el("b", null, totalConverted > 0 ? money(totalConverted, pmeta) : "—"));
    sec.appendChild(foot);
    sec.appendChild(el("p", "fc-comp-hint",
      "点币种右侧「设为主货币」即可切换，切换前会再确认一次。"));
    return sec;
  }

  function renderData(data) {
    var groups = Array.isArray(data.groups) ? data.groups : [];
    var pmeta = metaOf(state.primary);
    els.body.setAttribute("data-state", groups.length ? "ready" : "empty");
    els.body.textContent = "";

    /* 顶部固定展示「当前币种构成」，即使暂无明细也看得见主货币 */
    els.body.appendChild(compositionSection(data));

    if (!groups.length) {
      els.body.appendChild(emptyBox());
      return;
    }

    /* 汇率缺失 / 全局 stale 提示 */
    var missing = Array.isArray(data.missing) ? data.missing : [];
    if (missing.length) {
      var names = missing.map(function (m) {
        if (m && typeof m === "object") return String(m.code || m.currency || m.name || "");
        return String(m || "");
      }).filter(Boolean);
      var warn = el("p", "fc-note is-warn",
        "以下币种缺少可用汇率，只显示原币金额，未计入折算：" + (names.join("、") || "—"));
      els.body.appendChild(warn);
    } else if (data.stale) {
      els.body.appendChild(el("p", "fc-note is-warn",
        "部分汇率已过期，折算结果为按最近可用汇率估算。"));
    }

    groups.forEach(function (g) {
      if (!g || !g.code) return;
      els.body.appendChild(renderGroup(g, pmeta));
    });
  }

  function renderGroup(g, pmeta) {
    var code = String(g.code).toUpperCase();
    var gmeta = { code: code, symbol: g.symbol || (FALLBACK[code] ? FALLBACK[code][0] : code + " "), decimals: 2 };
    var box = el("section", "fc-group");
    box.setAttribute("data-code", code);

    var head = el("div", "fc-group-head");
    head.appendChild(el("span", "fc-code", code));
    head.appendChild(el("span", "fc-gname", g.name || code));

    var meta = el("div", "fc-gmeta");
    var rate = Number(g.rate);
    if (g.rate == null || !isFinite(rate)) {
      meta.appendChild(el("span", "fc-tag is-missing", "缺汇率"));
    } else {
      meta.appendChild(el("span", null,
        "1 " + code + " = " + fmtNum(rate, 4) + " " + pmeta.code));
      if (g.rateDate) meta.appendChild(el("span", null, "汇率日 " + g.rateDate));
      if (g.stale) meta.appendChild(el("span", "fc-tag is-stale", "汇率过期"));
    }
    head.appendChild(meta);
    box.appendChild(head);

    var rows = el("div", "fc-rows");
    var accounts = Array.isArray(g.accounts) ? g.accounts : [];
    if (accounts.length) {
      accounts.forEach(function (a) {
        var row = el("div", "fc-row");
        row.appendChild(el("span", "fc-label", (a && a.name) || "未命名账户"));
        row.appendChild(el("span", "fc-raw", money(a ? a.raw : null, gmeta)));
        row.appendChild(el("span", "fc-conv", convertedText(a ? a.converted : null, pmeta)));
        rows.appendChild(row);
      });
    } else if (g.accountRaw != null || g.accountConverted != null) {
      var sumRow = el("div", "fc-row");
      sumRow.appendChild(el("span", "fc-label", "账户合计"));
      sumRow.appendChild(el("span", "fc-raw", money(g.accountRaw, gmeta)));
      sumRow.appendChild(el("span", "fc-conv", convertedText(g.accountConverted, pmeta)));
      rows.appendChild(sumRow);
    }

    var n = Number(g.recordCount) || 0;
    if (n > 0) {
      var recRow = el("div", "fc-row");
      recRow.appendChild(el("span", "fc-label", "流水 " + n + " 笔"));
      recRow.appendChild(el("span", "fc-raw", ""));
      recRow.appendChild(el("span", "fc-conv", ""));
      rows.appendChild(recRow);

      if (Number(g.recordIncomeRaw)) {
        var inc = el("div", "fc-row is-sub");
        inc.appendChild(el("span", "fc-label", "收入"));
        inc.appendChild(el("span", "fc-raw", money(g.recordIncomeRaw, gmeta)));
        inc.appendChild(el("span", "fc-conv", convertedText(g.recordIncomeConverted, pmeta)));
        rows.appendChild(inc);
      }
      if (Number(g.recordExpenseRaw)) {
        var exp = el("div", "fc-row is-sub");
        exp.appendChild(el("span", "fc-label", "支出"));
        exp.appendChild(el("span", "fc-raw", money(g.recordExpenseRaw, gmeta)));
        exp.appendChild(el("span", "fc-conv", convertedText(g.recordExpenseConverted, pmeta)));
        rows.appendChild(exp);
      }
    }

    if (!rows.childNodes.length) {
      rows.appendChild(el("div", "fc-row", "暂无账户与流水"));
    }
    box.appendChild(rows);
    return box;
  }

  /* ==================== 五·C、切换主货币：二次确认 + POST（C1） ==================== */

  function ensureConfirm() {
    if (els.confirm) return els.confirm;

    var box = el("div", "fc-confirm");
    box.hidden = true;
    var dlg = el("div", "fc-confirm-box");
    dlg.setAttribute("role", "alertdialog");
    dlg.setAttribute("aria-modal", "true");
    dlg.setAttribute("aria-labelledby", "fc-confirm-title");
    dlg.setAttribute("aria-describedby", "fc-confirm-desc");

    var title = el("h3", "fc-confirm-title", "切换主货币");
    title.id = "fc-confirm-title";
    els.confirmDesc = el("div", "fc-confirm-desc");
    els.confirmDesc.id = "fc-confirm-desc";
    var note = el("p", "fc-confirm-note",
      "切换后全站金额按新主货币重新折算显示；账户原币金额不会被改写。");

    var actions = el("div", "fc-confirm-actions");
    var cancel = el("button", "fc-confirm-cancel", "取消");
    cancel.type = "button";
    cancel.addEventListener("click", closeConfirm);
    var ok = el("button", "fc-confirm-ok", "确认切换");
    ok.type = "button";
    ok.addEventListener("click", function () {
      var code = state.confirmCode;
      closeConfirm();
      if (code) doSwitchPrimary(code);
    });
    actions.appendChild(cancel);
    actions.appendChild(ok);

    dlg.appendChild(title);
    dlg.appendChild(els.confirmDesc);
    dlg.appendChild(note);
    dlg.appendChild(actions);
    box.appendChild(dlg);
    box.addEventListener("click", function (e) { if (e.target === box) closeConfirm(); });

    overlay.appendChild(box);
    els.confirm = box;
    els.confirmOk = ok;
    return box;
  }

  function askSwitchPrimary(code) {
    var target = String(code || "").toUpperCase();
    if (!target || target === state.primary || state.switching) return;
    ensureConfirm();
    state.confirmCode = target;
    els.confirmDesc.textContent = "";
    els.confirmDesc.appendChild(el("span", null, "确定把主货币从 "));
    els.confirmDesc.appendChild(el("b", null, state.primary));
    els.confirmDesc.appendChild(el("span", null, " 切换为 "));
    els.confirmDesc.appendChild(el("b", null, target));
    els.confirmDesc.appendChild(el("span", null, "（" + currencyName(target) + "）吗？"));
    els.confirm.hidden = false;
    els.confirm.classList.add("is-visible");
    try { els.confirmOk.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
  }

  function closeConfirm() {
    if (!els.confirm) return;
    els.confirm.hidden = true;
    els.confirm.classList.remove("is-visible");
    state.confirmCode = "";
  }

  /* ==================== 五·D、主货币按钮：币种搜索选择列表（C2） ====================
   * 点页头「主货币 ¥ CNY」弹出，列出 state.supported 全部币种；输入实时按
   * 代码 / 中文名 / 符号过滤；点选后先关列表，再复用 askSwitchPrimary 走既有
   * 二次确认与 POST 流程。遮罩 / 关闭按钮 / Esc 关闭，不碰主浮层开关。
   */

  function pickerIsOpen() {
    return !!(els.picker && !els.picker.hidden);
  }

  function ensurePicker() {
    if (els.picker) return els.picker;

    var box = el("div", "fc-picker");
    box.id = "fc-picker";
    box.hidden = true;
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-labelledby", "fc-picker-title");

    var dlg = el("div", "fc-picker-box");
    var head = el("div", "fc-picker-head");
    var heading = el("h3", "fc-picker-title", "切换主货币");
    heading.id = "fc-picker-title";
    head.appendChild(heading);
    var close = el("button", "fc-picker-close");
    close.type = "button";
    close.setAttribute("aria-label", "关闭币种选择");
    close.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    close.addEventListener("click", closePicker);
    head.appendChild(close);
    dlg.appendChild(head);

    var searchWrap = el("div", "fc-picker-search");
    var search = el("input", "fc-picker-input");
    search.type = "search";
    search.placeholder = "搜索代码 / 名称 / 符号";
    search.setAttribute("aria-label", "搜索币种");
    search.autocomplete = "off";
    search.setAttribute("data-cur-skip", "1");
    search.addEventListener("input", function () { renderPickerList(search.value); });
    searchWrap.appendChild(search);
    dlg.appendChild(searchWrap);

    els.pickerList = el("div", "fc-picker-list");
    els.pickerList.setAttribute("role", "listbox");
    els.pickerList.setAttribute("aria-label", "币种列表");
    dlg.appendChild(els.pickerList);

    els.pickerEmpty = el("div", "fc-picker-empty", "没有匹配的币种");
    els.pickerEmpty.hidden = true;
    dlg.appendChild(els.pickerEmpty);

    box.appendChild(dlg);
    /* 点遮罩（sheet 之外的区域）关闭，不冒泡去关主浮层 */
    box.addEventListener("click", function (e) { if (e.target === box) closePicker(); });
    overlay.appendChild(box);
    els.picker = box;
    els.pickerSearch = search;
    return box;
  }

  function pickItem(m, isCurrent) {
    var code = String(m && m.code || "").toUpperCase();
    var sym = (m && m.symbol) || (FALLBACK[code] ? FALLBACK[code][0] : code + " ");
    var name = currencyName(code);
    var row = el("button", "fc-pick-item" + (isCurrent ? " is-current" : ""));
    row.type = "button";
    row.setAttribute("role", "option");
    row.setAttribute("data-code", code);
    row.setAttribute("aria-selected", isCurrent ? "true" : "false");
    row.appendChild(el("span", "fc-pick-code", code));
    var mid = el("span", "fc-pick-mid");
    mid.appendChild(el("span", "fc-pick-name", name));
    mid.appendChild(el("span", "fc-pick-symbol", sym));
    row.appendChild(mid);
    row.appendChild(el("span", "fc-pick-flag", isCurrent ? "当前" : "切换"));
    if (!isCurrent) {
      row.addEventListener("click", function () {
        closePicker();
        askSwitchPrimary(code);
      });
    }
    return row;
  }

  function renderPickerList(query) {
    if (!els.pickerList) return;
    var q = String(query || "").trim().toLowerCase();
    var current = String(state.primary || "CNY").toUpperCase();
    var list = (state.supported || []).slice().sort(function (a, b) {
      var ac = String(a && a.code || ""), bc = String(b && b.code || "");
      /* 常用币种置顶，其余按代码字母序 */
      var af = CODE_NAMES[ac] ? 0 : 1, bf = CODE_NAMES[bc] ? 0 : 1;
      if (af !== bf) return af - bf;
      return ac.localeCompare(bc, "en");
    });
    var shown = list.filter(function (m) {
      if (!m || !m.code) return false;
      if (!q) return true;
      var code = String(m.code).toLowerCase();
      var name = currencyName(m.code).toLowerCase();
      var sym = String(m.symbol || "").toLowerCase();
      return code.indexOf(q) >= 0 || name.indexOf(q) >= 0 || sym.indexOf(q) >= 0;
    });
    els.pickerList.textContent = "";
    shown.forEach(function (m) {
      els.pickerList.appendChild(pickItem(m, String(m.code).toUpperCase() === current));
    });
    if (els.pickerEmpty) els.pickerEmpty.hidden = shown.length > 0;
  }

  function openPicker() {
    if (!overlay || !state.open) return;
    ensurePicker();
    if (pickerIsOpen()) return;
    renderPickerList("");
    if (els.pickerSearch) { els.pickerSearch.value = ""; }
    els.picker.hidden = false;
    els.picker.classList.add("is-visible");
    try { if (els.pickerSearch) els.pickerSearch.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
  }

  function closePicker() {
    if (!els.picker) return;
    els.picker.hidden = true;
    els.picker.classList.remove("is-visible");
    state.confirmCode = "";
    if (state.open && els.primary) {
      try { els.primary.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }
  }

  function dispatchPrefChanged(pref) {
    var detail = {
      ok: true,
      enabled: pref && typeof pref.enabled === "boolean" ? pref.enabled : state.enabled,
      primary: (pref && pref.primary) || state.primary,
      supported: (pref && Array.isArray(pref.supported)) ? pref.supported : state.supported
    };
    try {
      window.dispatchEvent(new CustomEvent("currency:pref-changed", { detail: detail }));
    } catch (e) {
      try {
        var ev = document.createEvent("CustomEvent");
        ev.initCustomEvent("currency:pref-changed", false, false, detail);
        window.dispatchEvent(ev);
      } catch (e2) { /* 老浏览器忽略 */ }
    }
  }

  function doSwitchPrimary(code) {
    var target = String(code || "").toUpperCase();
    if (!target || target === state.primary || state.switching) return;
    state.switching = true;
    notify("正在切换主货币为 " + target + "…", "info");

    postJSON("/api/currency-pref", { enabled: true, primary: target })
      .then(function (pref) {
        state.switching = false;
        state.enabled = !!(pref && pref.enabled);
        state.primary = (pref && pref.primary) ? String(pref.primary).toUpperCase() : target;
        if (Array.isArray(pref && pref.supported)) state.supported = pref.supported;
        applyEnabled();

        /* 借 currency-v027 的公开出口让全站金额/符号跟随；applyPref 内部会派发事件 */
        var applied = false;
        try {
          if (window.__curV028 && typeof window.__curV028.applyPref === "function") {
            window.__curV028.applyPref(pref, { from: "api" });
            applied = true;
          }
        } catch (e) { applied = false; }
        if (!applied) dispatchPrefChanged(pref);

        setPrimaryLabel(state.primary);
        notify("已切换主货币为 " + state.primary, "success");
        if (state.open && state.enabled) loadData();
      })
      .catch(function (err) {
        state.switching = false;
        /* 只提示，不改本地状态、不关浮层，界面保持可用 */
        notify("切换失败：" + ((err && err.message) || "请稍后重试"), "error");
      });
  }

  /* ==================== 六、启动 ==================== */

  function boot() {
    var c = card();
    var btn = document.getElementById(BTN_ID);
    if (!c || !btn) return;

    buildOverlay();
    if (c) c.setAttribute("aria-expanded", "false");

    /* 动态入口（投资收益 / 黄金 / 订阅 / 日程）由各自脚本 append 到网格末尾，
       会把本卡挤到中间。契约要求本卡是「末尾追加的一张」且不改变其余卡顺序，
       所以这里把自己移到网格最后；用 MutationObserver 兜住后到的动态卡片。 */
    var grid = c.parentNode;
    function toEnd() {
      if (grid && grid.lastElementChild !== c) grid.appendChild(c);
    }
    toEnd();
    if (grid && window.MutationObserver) {
      var mo = new MutationObserver(function () {
        if (grid.lastElementChild !== c) {
          mo.disconnect();
          grid.appendChild(c);
          mo.observe(grid, { childList: true });
        }
      });
      mo.observe(grid, { childList: true });
    }

    btn.addEventListener("click", function (e) {
      e.preventDefault();
      openOverlay();
    });

    window.addEventListener("currency:pref-changed", function (e) {
      var d = (e && e.detail) || {};
      state.prefChangeCount++;
      state.loaded = true;
      state.enabled = !!d.enabled;
      if (d.primary) state.primary = String(d.primary).toUpperCase();
      if (Array.isArray(d.supported)) state.supported = d.supported;
      applyEnabled();
      setPrimaryLabel(state.primary);
      if (state.open && state.enabled) loadData();
    });

    fetchPref();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  /* 只读调试出口（供验收断言，不参与业务逻辑） */
  window.__fcV028 = {
    state: state,
    refresh: fetchPref,
    open: openOverlay,
    close: closeOverlay,
    /* 以下仅用于自动化验收：受控触发二次确认，不绕过 POST 与状态更新 */
    askSwitch: askSwitchPrimary,
    confirmSwitch: function () {
      if (els.confirm && !els.confirm.hidden && els.confirmOk) els.confirmOk.click();
    },
    cancelSwitch: closeConfirm,
    /* C2：币种选择列表的受控开关，供自动化验收 */
    openPicker: openPicker,
    closePicker: closePicker,
    pickerIsOpen: pickerIsOpen,
    composition: function () { return document.getElementById("fc-composition"); }
  };
})();
