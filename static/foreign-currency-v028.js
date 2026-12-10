/* 智汇账 · v0.16.28（B2）·「我的」页外币入口 + 外币视图浮层
 * --------------------------------------------------------------------------
 * 边界：只改本文件与 static/foreign-currency-v028.css、templates/index.html 的一张卡；
 *      不碰 script.js / style.css / mobile-layout-v025.css / currency-v027.js。
 *
 * 职责：
 *   1. 启动读 GET /api/currency-pref；监听 currency-v027 派发的 currency:pref-changed。
 *      enabled=true 才显示 #foreign-currency-card，false 隐藏（默认 hidden）。
 *   2. 点入口 → 拉 GET /api/foreign-currencies，按 code 分组展示账户 / 流水的
 *      原币金额、折合主货币金额、汇率与汇率日期、stale / missing 标注。
 *   3. 手机页式全屏浮层（CSS 控制，z-index 低于底栏与记账键）、桌面居中弹窗；
 *      关闭后恢复焦点与页面滚动位置。
 *
 * 容错：pref 读不到（401/404/异常）时卡片保持隐藏，不 console.error、不影响既有页面。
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
    data: null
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
        if (els.primary) els.primary.textContent = primaryLabel(state.primary);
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
    els.primary = el("span", "fc-primary", primaryLabel(state.primary));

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
    overlay.addEventListener("click", function (e) {
      if (e.target === overlay) closeOverlay(); /* 点遮罩关闭（桌面）；手机上遮罩只露出底栏区域 */
    });
    document.addEventListener("keydown", function (e) {
      if (!state.open) return;
      if (e.key === "Escape" || e.key === "Esc") {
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
          if (els.primary) els.primary.textContent = primaryLabel(state.primary);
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

  function renderData(data) {
    var groups = Array.isArray(data.groups) ? data.groups : [];
    var pmeta = metaOf(state.primary);
    els.body.setAttribute("data-state", groups.length ? "ready" : "empty");
    els.body.textContent = "";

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
      state.loaded = true;
      state.enabled = !!d.enabled;
      if (d.primary) state.primary = String(d.primary).toUpperCase();
      if (Array.isArray(d.supported)) state.supported = d.supported;
      applyEnabled();
      if (els.primary) els.primary.textContent = primaryLabel(state.primary);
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
    close: closeOverlay
  };
})();
