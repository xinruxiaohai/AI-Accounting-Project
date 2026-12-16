/* ==========================================================================
 * v0.16.31 · H1 · 手机端「账户详情页」竞品版式重做（布局层）
 *
 * 目标（用户原话「完全模仿」竞品账户界面）：
 *   顶部浅蓝渐变栏（返回圆钮 / 账户名 / 搜索 + 更多圆钮）
 *   → 余额大卡（余额(币种) + 大号白字金额 + 紧跟铅笔 + 右侧品牌水印）
 *   → 「账单列表 + ✂ 收起」小标题
 *   → 按月折叠白卡（月名 + 日期范围 + -支出 / +收入 + 结余 + 箭头，展开后是单笔流水）
 *   → 底部三入口浮动条（统计 / 分期 / 核对）
 *
 * 边界（与 H0 规格一致，红线）：
 *   1. 零改 static/script.js：只在 window.renderAccountRecords 上做「包装 + 桌面回落」，
 *      与 mobile-stack-v0152.js 包装 window.selectAccount 同一套路。
 *   2. 不新建第二个记账悬浮钮：右下角只能用 F1 交付的全局 #fab（fab-stack-v031.*
 *      已把它在账户全屏层提到 z=1061），本文件绝不创建 .acc-pen-fab。
 *   3. 三态显隐机制（mobile-stack-v0152.css:236-240 / js:185-293）一律不碰。
 *      本文件新增的 DOM 全部挂在既有节点上、由 CSS 以 #page-assets.is-account-open 门控。
 *   4. 数据口径：余额原值只读、不做汇率换算；汇总金额挂 .feed-month-sub（currency-v027
 *      既有口径），明细挂 .feed-amount + 行 data-id（按每条 record.currency 走）；
 *      投资账户直接跳过（isInvestmentAccount 守卫），投资看板逻辑不动。
 *   5. 桌面 / 平板（>1023.98px）整段回落原函数，行为零变化。
 * ========================================================================== */
(function () {
  "use strict";

  var doc = document;
  var window_ = window;
  var MOBILE_QUERY = "(max-width: 1023.98px)";
  var mq = window.matchMedia ? window.matchMedia(MOBILE_QUERY) : null;
  var BAR_ID = "acc-bottom-bar";

  /* 原 renderAccountRecords（script.js:4869）—— 桌面回落用 */
  var ORIGINAL = null;
  var installed = false;
  /* 展开中的月份（会话内存态，不落 localStorage，避免污染老折叠键 LS_FEED_COLLAPSE） */
  var expanded = Object.create(null);
  var lastAccount = null;
  var pageObserver = null;
  var bootTimer = 0;

  function $(id) {
    return doc.getElementById(id);
  }

  function isMobile() {
    return !!(mq && mq.matches);
  }

  function recordsBox() {
    return $("account-records");
  }

  function detailPanel() {
    return doc.querySelector("#page-assets .assets-right");
  }

  function appState() {
    try {
      return typeof state !== "undefined" && state ? state : null;
    } catch (error) {
      return null;
    }
  }

  function esc(value) {
    if (typeof escapeHtml === "function") {
      return escapeHtml(value == null ? "" : value);
    }
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }

  function moneyText(value) {
    if (typeof money === "function") {
      try {
        return money(value);
      } catch (error) {
        /* 落到兜底格式化 */
      }
    }
    var n = Number(value || 0);
    return (n < 0 ? "-¥" : "¥") + Math.abs(n).toFixed(2);
  }

  function safeToast(message) {
    if (typeof window.toast === "function") {
      window.toast(message, "info");
    }
  }

  /* ---------- 日期 / 聚合（只读，全部走既有全局函数） ---------- */

  function monthKeyOf(record) {
    var raw = "";
    try {
      raw = typeof dateKeyOf === "function" ? dateKeyOf(record) : String(record.date || "");
    } catch (error) {
      raw = String(record.date || "");
    }
    raw = String(raw || "").slice(0, 7);
    return /^\d{4}-\d{2}$/.test(raw) ? raw : "";
  }

  function daysInMonth(year, month) {
    return new Date(Number(year), Number(month), 0).getDate();
  }

  /** 按月聚合：transfer 不进收也不进支（与 feedGroupsHtml 口径一致），倒序（最新在上） */
  function groupByMonth(records) {
    var map = Object.create(null);
    var order = [];
    records.forEach(function (record) {
      var key = monthKeyOf(record) || "0000-00";
      var group = map[key];
      if (!group) {
        group = { key: key, records: [], income: 0, expense: 0, count: 0 };
        map[key] = group;
        order.push(key);
      }
      group.records.push(record);
      group.count += 1;
      var amount = Math.abs(Number(record.amount || 0));
      if (record.type === "income") {
        group.income += amount;
      } else if (record.type === "expense") {
        group.expense += amount;
      }
    });
    order.sort(function (a, b) {
      return a < b ? 1 : a > b ? -1 : 0;
    });
    return order.map(function (key) {
      return map[key];
    });
  }

  /* ---------- 行模板 ---------- */

  function txnRowHtml(record, snapshots) {
    var accountName = record.account || (appState() ? appState().detailAccount : "");
    var key = "";
    try {
      key = typeof dateKeyOf === "function" ? dateKeyOf(record) : String(record.date || "");
    } catch (error) {
      key = String(record.date || "");
    }
    key = String(key);
    var day = Number(key.slice(8, 10));
    if (!day) {
      day = new Date(record.date).getDate() || 1;
    }
    var monthNo = Number(key.slice(5, 7)) || new Date(record.date).getMonth() + 1;
    var time = "";
    try {
      time = typeof timeOf === "function" ? timeOf(record) : "";
    } catch (error) {
      time = "";
    }
    var cat = "";
    try {
      cat = typeof categoryLabel === "function" ? categoryLabel(record) : record.category || "";
    } catch (error) {
      cat = record.category || "";
    }
    var icon = "";
    try {
      icon = typeof entityIconHtml === "function"
        ? entityIconHtml("account", accountName, 30, "solid")
        : "";
    } catch (error) {
      icon = "";
    }
    var amount = "";
    try {
      amount = typeof feedAmountHtml === "function" ? feedAmountHtml(record) : moneyText(record.amount);
    } catch (error) {
      amount = moneyText(record.amount);
    }
    var meta = [time, record.note || ""].filter(Boolean).join(" · ");
    var snapshot = snapshots ? snapshots[record.id] : undefined;
    return (
      '<div class="feed-row acc-txn" role="button" tabindex="0" data-id="' + esc(record.id) + '">' +
      '<span class="acc-date-block"><b>' + day + "</b><i>" + monthNo + "月</i></span>" +
      '<span class="acc-txn-icon">' + icon + "</span>" +
      '<span class="acc-txn-main">' +
      '<span class="acc-txn-cat">' + esc(cat) + "</span>" +
      '<span class="acc-txn-meta">' + esc(meta) + "</span>" +
      "</span>" +
      '<span class="acc-txn-right">' +
      '<span class="feed-amount">' + amount + "</span>" +
      (snapshot === undefined ? "" : '<span class="acc-txn-bal">' + esc(moneyText(snapshot)) + "</span>") +
      "</span></div>"
    );
  }

  /** 单月白卡：月名 + 日期范围 + (-支出)(+收入) + 结余 + 折叠箭头；展开后是单笔流水 */
  function monthCardHtml(group, snapshots) {
    var year = group.key.slice(0, 4);
    var month = Number(group.key.slice(5, 7)) || 1;
    var lastDay = daysInMonth(year, month);
    var range = month + "月1日~" + month + "月" + lastDay + "日";
    var open = !!expanded[group.key];
    var rows = group.records
      .map(function (record) {
        return txnRowHtml(record, snapshots);
      })
      .join("");
    return (
      '<section class="acc-month' + (open ? " is-open" : "") + '" data-acc-month="' + esc(group.key) + '">' +
      '<header class="acc-month-head" role="button" tabindex="0" aria-expanded="' +
      (open ? "true" : "false") + '">' +
      '<span class="acc-month-title">' +
      '<span class="acc-month-name">' + esc(year) + "年" + month + "月</span>" +
      '<span class="acc-month-range">' + esc(range) + "</span>" +
      "</span>" +
      '<span class="acc-month-sums">' +
      '<span class="amt-expense feed-month-sub">-' + moneyText(group.expense) + "</span>" +
      '<span class="amt-income feed-month-sub">+' + moneyText(group.income) + "</span>" +
      '<span class="acc-month-net">结余 ' + moneyText(group.income - group.expense) + "</span>" +
      "</span>" +
      '<span class="acc-month-chev" aria-hidden="true"></span>' +
      "</header>" +
      '<div class="acc-month-body">' + rows + "</div>" +
      "</section>"
    );
  }

  /* ---------- 折叠交互 ---------- */

  function setMonthOpen(section, open) {
    if (!section) {
      return;
    }
    var key = section.getAttribute("data-acc-month");
    if (open) {
      expanded[key] = true;
    } else {
      delete expanded[key];
    }
    section.classList.toggle("is-open", !!open);
    var head = section.querySelector(".acc-month-head");
    if (head) {
      head.setAttribute("aria-expanded", open ? "true" : "false");
    }
  }

  function toggleMonth(section) {
    if (!section) {
      return;
    }
    setMonthOpen(section, !section.classList.contains("is-open"));
    syncBillsButton();
  }

  function toggleAllMonths() {
    var box = recordsBox();
    if (!box) {
      return;
    }
    var sections = Array.prototype.slice.call(box.querySelectorAll(".acc-month"));
    var anyOpen = sections.some(function (section) {
      return section.classList.contains("is-open");
    });
    sections.forEach(function (section) {
      setMonthOpen(section, !anyOpen);
    });
    syncBillsButton();
  }

  function syncBillsButton() {
    var button = doc.querySelector(".acc-bills-head .acc-bills-collapse");
    var box = recordsBox();
    if (!button || !box) {
      return;
    }
    var openCount = box.querySelectorAll(".acc-month.is-open").length;
    button.textContent = openCount ? "✂ 收起" : "展开全部";
    button.setAttribute("aria-expanded", openCount ? "true" : "false");
  }

  function bindBox(box) {
    if (!box || box.__zhzAccBound) {
      return;
    }
    box.__zhzAccBound = true;
    box.addEventListener("click", function (event) {
      var head = event.target.closest ? event.target.closest(".acc-month-head") : null;
      if (!head) {
        return;
      }
      event.preventDefault();
      toggleMonth(head.closest(".acc-month"));
    });
    box.addEventListener("keydown", function (event) {
      if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") {
        return;
      }
      var head = event.target.closest ? event.target.closest(".acc-month-head") : null;
      if (!head || event.target !== head) {
        return;
      }
      event.preventDefault();
      toggleMonth(head.closest(".acc-month"));
    });
  }

  /* ---------- 「账单列表 + 收起」 ---------- */

  function ensureBillsHead() {
    var existing = doc.querySelector(".acc-bills-head");
    if (existing) {
      return existing;
    }
    var box = recordsBox();
    if (!box || !box.parentNode) {
      return null;
    }
    var head = doc.createElement("div");
    head.className = "acc-bills-head";
    head.innerHTML =
      '<span class="acc-bills-title">账单列表</span>' +
      '<button class="acc-bills-collapse" type="button" aria-expanded="true">✂ 收起</button>';
    var button = head.querySelector(".acc-bills-collapse");
    if (button) {
      button.addEventListener("click", function (event) {
        event.preventDefault();
        toggleAllMonths();
      });
    }
    box.parentNode.insertBefore(head, box);
    return head;
  }

  /* ---------- 栈头：搜索圆钮 ---------- */

  function ensureStackSearch() {
    var head = doc.querySelector("#page-assets .stack-head");
    if (!head || head.querySelector(".stack-search")) {
      return;
    }
    var more = head.querySelector(".stack-more");
    var button = doc.createElement("button");
    button.className = "stack-btn stack-search";
    button.type = "button";
    button.setAttribute("aria-label", "搜索");
    button.innerHTML = '<span class="stack-search-icon" aria-hidden="true"></span>';
    button.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      var globalSearch = $("topbar-search-btn");
      if (globalSearch) {
        try {
          globalSearch.click();
          return;
        } catch (error) {
          /* 落占位提示 */
        }
      }
      safeToast("搜索敬请期待");
    });
    head.insertBefore(button, more || null);
  }

  /* ---------- 余额大卡：币种标注 + 铅笔跟金额 ---------- */

  function detailAccountObject() {
    var current = appState();
    if (!current || !current.detailAccount) {
      return null;
    }
    try {
      return typeof findAccount === "function" ? findAccount(current.detailAccount) : null;
    } catch (error) {
      return null;
    }
  }

  function ensureBalanceChrome() {
    var card = $("account-balance-card");
    if (!card) {
      return;
    }
    var value = $("account-balance-value");

    /* 金额 + 铅笔同一行：不改 renderAccountBalanceCard 的写入目标（仍是 #account-balance-value） */
    var row = card.querySelector(".acc-bal-amount-row");
    if (!row && value) {
      row = doc.createElement("span");
      row.className = "acc-bal-amount-row";
      value.parentNode.insertBefore(row, value);
      row.appendChild(value);
    }

    var label = card.querySelector(".account-balance-label");
    if (label) {
      if (String(label.textContent || "").trim() !== "余额") {
        label.textContent = "余额";
      }
      /* 币种只读账户原生 currency（state.accounts），不解析金额文本、不做换算。
         括号内容由 CSS ::after + attr(data-cur) 输出，伪元素不进文本树，
         currency-v027 的 TreeWalker 扫不到，不会二次改写。
         多币种开启且主币≠账户原币时才补 →主币；关闭或相同则只显示原币。 */
      var account = detailAccountObject();
      var rawCode = account && account.currency
        ? String(account.currency).toUpperCase()
        : label.getAttribute("data-cur") || "CNY";
      var code = String(rawCode).split("→")[0].toUpperCase() || "CNY";
      try {
        var curApi = window_.__curV028 || window_.__curV027;
        if (curApi && typeof curApi.prefs === "function") {
          var pref = curApi.prefs();
          var primary = pref && pref.primary ? String(pref.primary).toUpperCase() : "";
          if (pref && pref.enabled && primary && primary !== code) {
            code = code + "→" + primary;
          }
        }
      } catch (error) {
        /* 偏好读取失败时维持原币口径，不影响余额卡渲染 */
      }
      label.setAttribute("data-cur", code);
      label.setAttribute("data-cur-skip", "1");
    }
  }

  /* ---------- 底部三入口 ---------- */

  var BAR_ICONS = {
    stats:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>',
    installment:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<rect x="2.5" y="5" width="19" height="14" rx="3"/><path d="M2.5 10h19M7 15h4"/></svg>',
    reconcile:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M9 3h6l1 3H8z"/><path d="M6 6h12v15H6z"/><path d="M9 12l2 2 4-4"/></svg>'
  };

  function goCharts() {
    var run = function () {
      if (typeof window.switchPage === "function") {
        window.switchPage("charts");
      }
    };
    var stack = window.__zhzMobileStack;
    if (stack && typeof stack.isOpen === "function" && stack.isOpen()) {
      /* 先按三态规矩退出全屏层（走 history.back），再切页，避免返回栈错乱 */
      if (typeof stack.close === "function") {
        stack.close();
      }
      window.setTimeout(run, 340);
      return;
    }
    run();
  }

  function onBarClick(event) {
    var button = event.target.closest ? event.target.closest("[data-acc-bar]") : null;
    if (!button) {
      return;
    }
    event.preventDefault();
    var action = button.getAttribute("data-acc-bar");
    if (action === "stats") {
      goCharts();
      return;
    }
    if (action === "installment" || action === "reconcile") {
      openSheet(action);
      return;
    }
    safeToast("暂不支持该入口");
  }

  function ensureBottomBar() {
    var nav = doc.getElementById(BAR_ID);
    if (nav) {
      return nav;
    }
    nav = doc.createElement("nav");
    nav.id = BAR_ID;
    nav.className = "acc-bottom-bar";
    nav.setAttribute("aria-label", "账户快捷入口");
    nav.innerHTML =
      '<button type="button" data-acc-bar="stats">' + BAR_ICONS.stats + "<span>统计</span></button>" +
      '<button type="button" data-acc-bar="installment" aria-haspopup="dialog">' + BAR_ICONS.installment + "<span>分期</span></button>" +
      '<button type="button" data-acc-bar="reconcile" aria-haspopup="dialog">' + BAR_ICONS.reconcile + "<span>核对</span></button>";
    nav.addEventListener("click", onBarClick);
    doc.body.appendChild(nav);
    return nav;
  }

  function syncBarVisibility() {
    var page = $("page-assets");
    var nav = doc.getElementById(BAR_ID);
    if (!page || !nav) {
      return;
    }
    var on = isMobile() && page.classList.contains("is-account-open");
    nav.classList.toggle("is-visible", on);
  }

  /* ======================================================================
   * 底部抽屉：「分期计划」/「余额核对」（v0.16.31 · B1）
   *
   * 只在手机端账户详情全屏层可用；抽屉挂 body（避开 .assets-right 的
   * transform 包含块），z-index 2000 高于底栏 1053 / fab 1061 / 气泡 1080。
   * 数据：
   *   分期 GET  /api/accounts/<name>/installments
   *   还款 POST /api/records/<id>/installment {total_periods, paid_periods, monthly_amount}
   *   核对 GET  /api/accounts/<name>/reconcile
   *   调账 POST /api/accounts/<name>/adjust_balance {balance, generate_record, note, category_id}
   * 写操作成功后一律重新 GET 刷新；不重建既有月份 DOM，不动三态显隐。
   * 全部用 toast 提示，不调用 alert()/confirm()。
   * ====================================================================== */

  var SHEET_ID = "acc-sheet-root";
  var SHEET_CLOSE_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" ' +
    'stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  var SHEET_EMPTY_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="2.5" y="5" width="19" height="14" rx="3"/><path d="M2.5 10h19M7 15h4"/></svg>';
  var SHEET_ALERT_ICON =
    '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="10" cy="10" r="8"/><path d="M10 5.8v5.4"/>' +
    '<circle cx="10" cy="14.4" r="1.1" fill="currentColor" stroke="none"/></svg>';

  var sheet = {
    open: false,
    kind: "",
    account: "",
    trigger: null,
    loading: false,
    error: "",
    actionError: "",
    data: null,
    recon: null,
    busyId: "",
    busyAct: "",
    submitting: false,
    closeTimer: 0,
    savedScroll: 0
  };

  function sheetRoot() {
    return doc.getElementById(SHEET_ID);
  }

  function notify(message, type) {
    if (typeof window.toast === "function") {
      try {
        window.toast(message, type || "success");
        return;
      } catch (error) {
        /* 落到兜底提示 */
      }
    }
    safeToast(message);
  }

  function requestJson(path, options) {
    if (typeof window.api !== "function") {
      return Promise.reject(new Error("页面脚本尚未就绪，请刷新后重试"));
    }
    return window.api(path, options);
  }

  function postOptions(body) {
    if (typeof window.jsonOptions === "function") {
      return window.jsonOptions("POST", body);
    }
    return {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    };
  }

  function friendlyError(error) {
    var msg = error && error.message ? String(error.message) : "操作失败，请稍后重试";
    var status = error && error.status ? Number(error.status) : 0;
    if (status === 401) {
      return "登录已过期，请重新登录后再试";
    }
    if (status === 404) {
      if (/账户不存在/.test(msg)) {
        return "账户不存在或已被删除";
      }
      return "服务暂不可用（HTTP 404），请稍后重试";
    }
    if (status >= 500) {
      return "服务暂时不可用（HTTP " + status + "），请稍后重试";
    }
    return msg;
  }

  function signedMoney(value) {
    var n = Number(value || 0);
    if (Math.abs(n) < 0.005) {
      return moneyText(0);
    }
    return (n > 0 ? "+" : "") + moneyText(n);
  }

  function dateLabel(value) {
    var raw = String(value == null ? "" : value).trim();
    if (!raw) {
      return "";
    }
    var match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) {
      return match[1] + "-" + match[2] + "-" + match[3];
    }
    return raw.slice(0, 10);
  }

  function accountIconHtml(name) {
    try {
      if (typeof entityIconHtml === "function") {
        var html = entityIconHtml("account", name, 24, "solid");
        if (html) {
          return html;
        }
      }
    } catch (error) {
      /* 图标取不到时落到首字圆徽 */
    }
    return '<span class="acc-sheet-account-letter">' + esc(String(name || "账").slice(0, 1)) + "</span>";
  }

  /* ---------- 通用状态模板 ---------- */

  function sheetLoadingHtml(label) {
    return (
      '<div class="acc-sheet-loading" role="status" aria-live="polite">' +
      '<span class="acc-sheet-spinner" aria-hidden="true"></span><span>' + esc(label) + "</span>" +
      "</div>" +
      '<div aria-hidden="true">' +
      '<div class="acc-skel-card"><span class="acc-skel-line" style="width:46%"></span>' +
      '<span class="acc-skel-line" style="width:72%"></span>' +
      '<span class="acc-skel-line" style="width:58%"></span></div>' +
      '<div class="acc-skel-card"><span class="acc-skel-line" style="width:38%"></span>' +
      '<span class="acc-skel-line" style="width:66%"></span>' +
      '<span class="acc-skel-line" style="width:52%"></span></div>' +
      "</div>"
    );
  }

  function sheetEmptyHtml(title, text) {
    return (
      '<div class="acc-sheet-state">' +
      '<span class="acc-state-mark" aria-hidden="true">' + SHEET_EMPTY_ICON + "</span>" +
      '<h3 class="acc-state-title">' + esc(title) + "</h3>" +
      '<p class="acc-state-text">' + esc(text) + "</p>" +
      "</div>"
    );
  }

  function sheetErrorHtml(title, detail) {
    return (
      '<div class="acc-sheet-state acc-sheet-error" role="alert">' +
      '<span class="acc-state-mark is-error" aria-hidden="true">!</span>' +
      '<h3 class="acc-state-title">' + esc(title) + "</h3>" +
      '<p class="acc-state-text">' + esc(detail || "请稍后重试") + "</p>" +
      '<button type="button" class="acc-state-btn" data-sheet-retry>重新加载</button>' +
      "</div>"
    );
  }

  /* ---------- 分期计划 ---------- */

  function planStatus(item) {
    var total = Math.round(Number(item.total_periods || 0));
    var paid = Math.round(Number(item.paid_periods || 0));
    if (total > 0 && paid >= total) {
      return { key: "done", label: "已结清" };
    }
    if (paid <= 0) {
      return { key: "pending", label: "待还" };
    }
    return { key: "active", label: "还款中" };
  }

  function planCardHtml(item) {
    var id = String(item.record_id == null ? "" : item.record_id);
    var total = Math.max(0, Math.round(Number(item.total_periods || 0)));
    var paid = Math.max(0, Math.round(Number(item.paid_periods || 0)));
    if (total > 0) {
      paid = Math.min(paid, total);
    }
    var remaining = Math.max(total - paid, 0);
    var amount = Number(item.amount || 0);
    var monthly = Number(item.monthly_amount || 0);
    var remainAmount = item.remaining_amount != null && isFinite(Number(item.remaining_amount))
      ? Number(item.remaining_amount)
      : Math.round(remaining * monthly * 100) / 100;
    var pct = Number(item.progress_pct);
    if (!isFinite(pct)) {
      pct = total > 0 ? (paid / total) * 100 : 0;
    }
    pct = Math.max(0, Math.min(100, pct));
    var status = planStatus({ total_periods: total, paid_periods: paid });
    var busy = !!sheet.busyId && sheet.busyId === id;
    var busyAct = busy ? sheet.busyAct : "";
    var cat = item.category ? String(item.category) : "未分类";
    var meta = [item.note ? String(item.note) : "", dateLabel(item.date)]
      .filter(Boolean)
      .join(" · ");

    var rail = "";
    if (total > 0 && total <= 24) {
      var segs = "";
      for (var i = 0; i < total; i++) {
        segs += '<i class="acc-plan-seg' + (i < paid ? " is-paid" : "") + '"></i>';
      }
      rail =
        '<div class="acc-plan-rail" role="img" aria-label="已还 ' + paid +
        " 期，共 " + total + ' 期">' + segs + "</div>";
    } else {
      rail =
        '<div class="acc-plan-rail is-bar" role="img" aria-label="已还 ' + paid +
        " 期，共 " + total + ' 期"><i style="width:' + pct.toFixed(1) + '%"></i></div>';
    }

    var payDisabled = busy || paid >= total;
    var payLabel = busy && busyAct === "pay"
      ? "处理中…"
      : paid >= total
        ? "已结清"
        : "还一期";
    var payCls = "acc-plan-btn is-primary" +
      (busy && busyAct === "pay" ? " is-busy" : "") +
      (paid >= total && !busy ? " is-done" : "");
    var undo = "";
    if (paid > 0) {
      undo =
        '<button type="button" class="acc-plan-btn is-ghost" data-plan-act="undo"' +
        (busy ? " disabled" : "") + ">" +
        (busy && busyAct === "undo" ? "处理中…" : "撤销一期") +
        "</button>";
    }

    return (
      '<article class="acc-plan" data-plan-id="' + esc(id) + '">' +
      '<header class="acc-plan-head">' +
      '<div class="acc-plan-title-wrap">' +
      '<h3 class="acc-plan-title">' + esc(cat) + "</h3>" +
      (meta ? '<p class="acc-plan-meta">' + esc(meta) + "</p>" : "") +
      "</div>" +
      '<span class="acc-plan-status is-' + status.key + '">' + status.label + "</span>" +
      "</header>" +
      '<div class="acc-plan-figures">' +
      '<div class="acc-plan-fig"><span>账单金额</span><b>' + esc(moneyText(amount)) + "</b></div>" +
      '<div class="acc-plan-fig"><span>每期金额</span><b>' + esc(moneyText(monthly)) + "</b></div>" +
      "</div>" +
      '<div class="acc-plan-progress">' + rail +
      '<div class="acc-plan-progress-text">' +
      "<span>已还 <b>" + paid + "</b>/共 <b>" + total + "</b> 期</span>" +
      "<span>剩余 <b>" + remaining + "</b> 期 · " + esc(moneyText(remainAmount)) + "</span>" +
      "</div>" +
      "</div>" +
      '<div class="acc-plan-actions">' + undo +
      '<button type="button" class="' + payCls + '" data-plan-act="pay"' +
      (payDisabled ? " disabled" : "") + ">" + payLabel + "</button>" +
      "</div>" +
      "</article>"
    );
  }

  function renderInstallments() {
    var root = sheetRoot();
    var body = root ? root.querySelector("[data-sheet-body]") : null;
    if (!body || !sheet.open || sheet.kind !== "installment") {
      return;
    }
    if (sheet.loading && !sheet.data) {
      body.setAttribute("aria-busy", "true");
      body.innerHTML = sheetLoadingHtml("正在读取分期计划…");
      return;
    }
    body.removeAttribute("aria-busy");
    if (sheet.error) {
      body.innerHTML = sheetErrorHtml("没能读到分期计划", sheet.error);
      return;
    }
    var data = sheet.data || {};
    var list = Array.isArray(data.installments) ? data.installments : [];
    var summary = data.summary || {};
    var activeCount = Number(summary.active_count || 0);
    var totalRemain = Number(summary.total_remaining_amount || 0);
    var totalMonthly = Number(summary.total_monthly_amount || 0);
    var count = Number(summary.count || list.length || 0);
    var html = "";
    if (sheet.actionError) {
      html +=
        '<div class="acc-inline-error" role="alert">' + SHEET_ALERT_ICON +
        "<span>操作未完成：" + esc(sheet.actionError) + "</span></div>";
    }
    if (!list.length) {
      body.innerHTML =
        html + sheetEmptyHtml("这个账户还没有分期计划", "在账单上设置分期后，每期还款进度会汇总在这里。");
      return;
    }
    html +=
      '<div class="acc-plan-summary">' +
      '<div class="acc-plan-summary-line">' +
      '<span class="acc-plan-summary-count">进行中 <b>' + activeCount + "</b> 笔</span>" +
      '<span class="acc-plan-summary-sep" aria-hidden="true">·</span>' +
      '<span class="acc-plan-summary-remain">剩余待还 <strong>' +
      esc(moneyText(totalRemain)) + "</strong></span>" +
      "</div>" +
      '<div class="acc-plan-summary-meta">共 ' + count + " 笔分期" +
      (totalMonthly > 0 ? " · 每期合计 " + esc(moneyText(totalMonthly)) : "") +
      "</div>" +
      "</div>" +
      '<div class="acc-plan-list">' +
      list
        .map(function (item) {
          return planCardHtml(item || {});
        })
        .join("") +
      "</div>";
    body.innerHTML = html;
  }

  function loadInstallments(opts) {
    var silent = !!(opts && opts.silent);
    if (!silent) {
      sheet.data = null;
      sheet.error = "";
      sheet.actionError = "";
      sheet.loading = true;
      renderSheetBody();
    } else {
      sheet.loading = true;
      renderInstallments();
    }
    return requestJson("/api/accounts/" + encodeURIComponent(sheet.account) + "/installments")
      .then(function (data) {
        sheet.data = data || {};
        sheet.error = "";
        sheet.actionError = "";
        return true;
      })
      .catch(function (error) {
        if (silent && sheet.data) {
          sheet.actionError = friendlyError(error);
        } else {
          sheet.error = friendlyError(error);
        }
        return false;
      })
      .then(function (ok) {
        sheet.loading = false;
        sheet.busyId = "";
        sheet.busyAct = "";
        if (sheet.open && sheet.kind === "installment") {
          renderInstallments();
        }
        return ok;
      });
  }

  function handlePlanAction(recordId, act) {
    if (!sheet.open || sheet.kind !== "installment" || sheet.busyId || sheet.loading) {
      return;
    }
    var data = sheet.data || {};
    var list = Array.isArray(data.installments) ? data.installments : [];
    var item = null;
    for (var i = 0; i < list.length; i++) {
      if (String(list[i] && list[i].record_id) === String(recordId)) {
        item = list[i];
        break;
      }
    }
    if (!item) {
      return;
    }
    var total = Math.round(Number(item.total_periods || 0));
    var paid = Math.round(Number(item.paid_periods || 0));
    var monthly = Number(item.monthly_amount || 0);
    if (total <= 0) {
      return;
    }
    var nextPaid = paid + (act === "pay" ? 1 : -1);
    if (nextPaid < 0 || nextPaid > total) {
      return;
    }
    sheet.busyId = String(recordId);
    sheet.busyAct = act;
    sheet.actionError = "";
    renderInstallments();
    requestJson(
      "/api/records/" + encodeURIComponent(String(recordId)) + "/installment",
      postOptions({ total_periods: total, paid_periods: nextPaid, monthly_amount: monthly })
    )
      .then(function () {
        /* 写成功后重新 GET：列表与汇总一律以服务端返回为准 */
        return loadInstallments({ silent: true });
      })
      .then(function (ok) {
        if (ok) {
          if (act === "pay") {
            notify("已还 1 期，剩余 " + Math.max(total - nextPaid, 0) + " 期", "success");
          } else {
            notify("已撤销 1 期，已还 " + nextPaid + " 期", "success");
          }
        } else {
          notify("操作已保存，但刷新列表失败，请点重新加载", "warn");
        }
      })
      .catch(function (error) {
        sheet.busyId = "";
        sheet.busyAct = "";
        sheet.actionError = friendlyError(error);
        if (sheet.open && sheet.kind === "installment") {
          renderInstallments();
        }
        notify("操作失败：" + friendlyError(error), "error");
      });
  }

  /* ---------- 余额核对 ---------- */

  function reconcileLedgerHtml(data) {
    var s = data.summary || {};
    var acc = data.account || {};
    var book = Number(s.balance != null ? s.balance : acc.balance || 0);
    var net = Number(s.net_flow || 0);
    var opening = Number(s.opening_balance != null ? s.opening_balance : book - net);
    var count = Number(s.count || 0);
    var income = Number(s.income || 0);
    var expense = Number(s.expense || 0);
    var fee = Number(s.fee || 0);
    var tIn = Number(s.transfer_in || 0);
    var tOut = Number(s.transfer_out || 0);
    var month = s.month ? String(s.month) : "";
    var mIn = Number(s.month_income || 0);
    var mOut = Number(s.month_expense || 0);
    var mNet = Number(s.month_net_flow != null ? s.month_net_flow : mIn - mOut);
    var asOf = data.as_of ? String(data.as_of).replace("T", " ").slice(0, 16) : "";
    var netCls = net < 0 ? "is-neg" : net > 0 ? "is-pos" : "";
    var netSub = "收 " + moneyText(income) + " · 支 " + moneyText(expense);
    if (Math.abs(fee) >= 0.005) {
      netSub += " · 手续费 " + moneyText(fee);
    }
    if (Math.abs(tIn) >= 0.005 || Math.abs(tOut) >= 0.005) {
      netSub += " · 转入 " + moneyText(tIn) + " / 转出 " + moneyText(tOut);
    }
    var note = "共 " + count + " 笔流水" + (asOf ? " · 数据截至 " + asOf : "");
    return (
      '<section class="acc-ledger" aria-label="账面核对">' +
      '<div class="acc-ledger-hero">' +
      '<span class="acc-ledger-kicker">账面余额</span>' +
      '<strong class="acc-ledger-balance" data-recon-book>' + esc(moneyText(book)) + "</strong>" +
      '<span class="acc-ledger-note">' + esc(note) + "</span>" +
      "</div>" +
      '<dl class="acc-ledger-list">' +
      '<div class="acc-ledger-row"><dt>流水净额<small>' + esc(netSub) + "</small></dt>" +
      '<dd class="' + netCls + '" data-recon-net>' + esc(signedMoney(net)) + "</dd></div>" +
      '<div class="acc-ledger-row"><dt>推算期初<small>账面余额 − 流水净额</small></dt>' +
      "<dd>" + esc(moneyText(opening)) + "</dd></div>" +
      '<div class="acc-ledger-row"><dt>本月收支<small>' + esc(month || "本月") + "</small></dt>" +
      '<dd><span class="acc-flow-pair"><span class="is-pos">收 ' + esc(moneyText(mIn)) +
      '</span><span class="acc-flow-sep">·</span><span class="is-neg">支 ' + esc(moneyText(mOut)) +
      "</span></span><small>本月净额 " + esc(signedMoney(mNet)) + "</small></dd></div>" +
      "</dl>" +
      "</section>"
    );
  }

  function reconcileFormHtml(book) {
    var actual = Number(book || 0);
    var actualText = isFinite(actual) ? actual.toFixed(2) : "0.00";
    return (
      '<form class="acc-recon-form" id="acc-recon-form" novalidate autocomplete="off">' +
      '<label class="acc-field" for="acc-recon-actual">' +
      '<span class="acc-field-head"><span class="acc-field-label">实际余额</span>' +
      '<span class="acc-field-hint">填你看到的真实余额（元）</span></span>' +
      '<span class="acc-money-input"><span aria-hidden="true">¥</span>' +
      '<input id="acc-recon-actual" name="actual" type="number" inputmode="decimal" step="0.01" ' +
      'value="' + esc(actualText) + '" placeholder="0.00" aria-describedby="acc-recon-diff-note">' +
      "</span>" +
      "</label>" +
      '<div class="acc-diff" data-diff-state="zero">' +
      '<div class="acc-diff-head"><span class="acc-diff-label">差额</span>' +
      '<span class="acc-diff-formula">实际 − 账面</span></div>' +
      '<strong class="acc-diff-value" data-recon-diff>' + esc(moneyText(0)) + "</strong>" +
      '<p class="acc-diff-note" id="acc-recon-diff-note" data-recon-diff-note aria-live="polite">账实一致，无需调整</p>' +
      "</div>" +
      '<label class="acc-check" for="acc-recon-record">' +
      '<input type="checkbox" id="acc-recon-record" checked>' +
      '<span class="acc-check-text"><b>按差额生成调整流水</b>' +
      "<small>实际比账面多记收入、少记支出，差额有据可查</small></span>" +
      "</label>" +
      '<label class="acc-field" for="acc-recon-note">' +
      '<span class="acc-field-head"><span class="acc-field-label">备注</span>' +
      '<span class="acc-field-hint">会写进调整流水，最多 60 字</span></span>' +
      '<input class="acc-text-input" id="acc-recon-note" name="note" type="text" maxlength="60" ' +
      'value="账户余额核对调整" placeholder="账户余额核对调整">' +
      "</label>" +
      "</form>"
    );
  }

  /* 底部固定操作区：提交按钮与内联错误始终可见，内容再长也不用滚到底找按钮 */
  function reconcileFootHtml() {
    return (
      '<p class="acc-form-error" data-recon-error role="alert" hidden></p>' +
      '<button type="submit" form="acc-recon-form" class="acc-submit" data-recon-submit>保存核对结果</button>'
    );
  }

  function setSheetFoot(html) {
    var root = sheetRoot();
    var foot = root ? root.querySelector("[data-sheet-foot]") : null;
    if (!foot) {
      return;
    }
    if (html) {
      foot.innerHTML = html;
      foot.hidden = false;
    } else {
      foot.innerHTML = "";
      foot.hidden = true;
    }
  }

  function renderReconcile() {
    var root = sheetRoot();
    var body = root ? root.querySelector("[data-sheet-body]") : null;
    if (!body || !sheet.open || sheet.kind !== "reconcile") {
      return;
    }
    body.removeAttribute("aria-busy");
    var data = sheet.data || {};
    var s = data.summary || {};
    var acc = data.account || {};
    var book = Number(s.balance != null ? s.balance : acc.balance || 0);
    if (!isFinite(book)) {
      book = 0;
    }
    sheet.recon = { book: Math.round(book * 100) / 100 };
    body.innerHTML = reconcileLedgerHtml(data) + reconcileFormHtml(sheet.recon.book);
    setSheetFoot(reconcileFootHtml());
    updateReconcileDiff();
  }

  function loadReconcile() {
    sheet.data = null;
    sheet.error = "";
    sheet.actionError = "";
    sheet.recon = null;
    sheet.submitting = false;
    sheet.loading = true;
    renderSheetBody();
    return requestJson("/api/accounts/" + encodeURIComponent(sheet.account) + "/reconcile")
      .then(function (data) {
        sheet.data = data || {};
        sheet.error = "";
        sheet.loading = false;
        if (sheet.open && sheet.kind === "reconcile") {
          renderReconcile();
        }
      })
      .catch(function (error) {
        sheet.loading = false;
        sheet.error = friendlyError(error);
        if (sheet.open && sheet.kind === "reconcile") {
          renderSheetBody();
        }
      });
  }

  function readReconInputs() {
    var root = sheetRoot();
    var input = root ? root.querySelector("#acc-recon-actual") : null;
    var cb = root ? root.querySelector("#acc-recon-record") : null;
    return {
      raw: input ? String(input.value == null ? "" : input.value).trim() : "",
      generate: !!(cb && cb.checked),
      input: input
    };
  }

  function computeReconDiff(raw, book, generate) {
    var text = String(raw == null ? "" : raw).trim();
    if (text === "") {
      return { state: "invalid", diff: null, text: "—", note: "请输入实际余额" };
    }
    var n = Number(text);
    if (!isFinite(n)) {
      return { state: "invalid", diff: null, text: "—", note: "请输入有效的数字金额，例如 520.00" };
    }
    var diff = Math.round((n - book) * 100) / 100;
    if (Math.abs(diff) < 0.005) {
      return { state: "zero", diff: 0, text: moneyText(0), note: "账实一致，无需调整" };
    }
    if (diff > 0) {
      return {
        state: "surplus",
        diff: diff,
        text: "+" + moneyText(diff),
        note: "实际比账面多 " + moneyText(diff) + (generate ? "，将记为收入调整" : "，仅更新余额、不生成流水")
      };
    }
    return {
      state: "shortage",
      diff: diff,
      text: moneyText(diff),
      note: "实际比账面少 " + moneyText(Math.abs(diff)) + (generate ? "，将记为支出调整" : "，仅更新余额、不生成流水")
    };
  }

  function updateReconcileDiff() {
    var root = sheetRoot();
    if (!root || !sheet.recon) {
      return;
    }
    var box = root.querySelector(".acc-diff");
    var valueEl = root.querySelector("[data-recon-diff]");
    var noteEl = root.querySelector("[data-recon-diff-note]");
    if (!box || !valueEl || !noteEl) {
      return;
    }
    var got = readReconInputs();
    var st = computeReconDiff(got.raw, sheet.recon.book, got.generate);
    box.setAttribute("data-diff-state", st.state);
    valueEl.textContent = st.text;
    noteEl.textContent = st.note;
  }

  function setReconError(message) {
    var root = sheetRoot();
    var el = root ? root.querySelector("[data-recon-error]") : null;
    if (!el) {
      return;
    }
    if (message) {
      el.innerHTML = SHEET_ALERT_ICON + "<span>" + esc(message) + "</span>";
      el.hidden = false;
    } else {
      el.innerHTML = "";
      el.hidden = true;
    }
  }

  function clearReconError() {
    setReconError("");
  }

  /* 同步 state.accounts / state.accountGroups，并刷新资产页各处数字。
     与 script.js 里 adjust_account_balance 的既有做法一致：用后端回带的
     account_detail 原地替换，随后重绘列表 / 资产总览 / 余额卡，再重拉详情。 */
  function syncAccountAfterAdjust(name, result) {
    var fresh = result && result.account_detail ? result.account_detail : null;
    var fallbackBalance = result && result.balance != null ? result.balance : null;
    var st = appState();
    if (st) {
      st.accounts = (st.accounts || []).map(function (item) {
        if (item.name !== name) {
          return item;
        }
        if (fresh) {
          return Object.assign({}, item, fresh);
        }
        return fallbackBalance == null ? item : Object.assign({}, item, { balance: fallbackBalance });
      });
      st.accountGroups = (st.accountGroups || []).map(function (group) {
        return Object.assign({}, group, {
          accounts: (group.accounts || []).map(function (item) {
            if (item.name !== name) {
              return item;
            }
            if (fresh) {
              return Object.assign({}, item, fresh);
            }
            return fallbackBalance == null ? item : Object.assign({}, item, { balance: fallbackBalance });
          })
        });
      });
    }
    if (typeof window.renderAccountGroups === "function") {
      try {
        window.renderAccountGroups();
      } catch (error) {
        /* 列表重绘失败不影响余额已更新 */
      }
    }
    if (typeof window.renderAssetsHero === "function") {
      try {
        window.renderAssetsHero();
      } catch (error) {
        /* 同上 */
      }
    }
    if (typeof window.renderAccountBalanceCard === "function") {
      try {
        window.renderAccountBalanceCard();
      } catch (error) {
        /* 同上 */
      }
    }
    if (typeof window.selectAccount === "function") {
      return Promise.resolve()
        .then(function () {
          return window.selectAccount(name);
        })
        .catch(function () {
          /* 详情重拉失败不回滚已保存的余额，关闭抽屉后用户可手动刷新 */
        });
    }
    return Promise.resolve();
  }

  function submitReconcile() {
    if (!sheet.open || sheet.kind !== "reconcile" || sheet.submitting || !sheet.recon) {
      return;
    }
    clearReconError();
    var got = readReconInputs();
    var input = got.input;
    if (got.raw === "") {
      setReconError("请输入实际余额后再保存");
      if (input) {
        input.focus();
      }
      return;
    }
    var n = Number(got.raw);
    if (!isFinite(n)) {
      setReconError("请输入有效的数字金额，例如 520.00");
      if (input) {
        input.focus();
      }
      return;
    }
    var actual = Math.round(n * 100) / 100;
    var book = sheet.recon.book;
    var diff = Math.round((actual - book) * 100) / 100;
    if (Math.abs(diff) < 0.005) {
      /* 差额为 0：只提示账实一致，绝不调用 adjust_balance、不写流水 */
      updateReconcileDiff();
      notify("账实一致，无需生成调整流水", "info");
      return;
    }
    var root = sheetRoot();
    var noteInput = root ? root.querySelector("#acc-recon-note") : null;
    var note = noteInput ? String(noteInput.value || "").trim() : "";
    if (!note) {
      note = "账户余额核对调整";
    }
    var generate = !!got.generate;
    var name = sheet.account;
    var submitBtn = root ? root.querySelector("[data-recon-submit]") : null;
    sheet.submitting = true;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "正在保存…";
    }
    requestJson(
      "/api/accounts/" + encodeURIComponent(name) + "/adjust_balance",
      postOptions({ balance: actual, generate_record: generate, note: note, category_id: null })
    )
      .then(function (result) {
        return syncAccountAfterAdjust(name, result).then(function () {
          sheet.submitting = false;
          closeSheet("done");
          var recordId = result && result.record_id;
          if (recordId) {
            notify("余额已更新为 " + moneyText(actual) + "，并生成调整流水", "success");
          } else {
            notify("余额已更新为 " + moneyText(actual), "success");
          }
        });
      })
      .catch(function (error) {
        sheet.submitting = false;
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "保存核对结果";
        }
        var message = friendlyError(error);
        setReconError("保存失败：" + message + "。输入已保留，可修改后重试。");
        notify("保存失败：" + message, "error");
      });
  }

  /* ---------- 抽屉外壳 / 开关 / 事件 ---------- */

  function renderSheetBody() {
    var root = sheetRoot();
    var body = root ? root.querySelector("[data-sheet-body]") : null;
    if (!body || !sheet.open) {
      return;
    }
    if (sheet.loading) {
      setSheetFoot(null);
      body.setAttribute("aria-busy", "true");
      body.innerHTML = sheetLoadingHtml(sheet.kind === "reconcile" ? "正在核对账面…" : "正在读取分期计划…");
      return;
    }
    if (sheet.error) {
      setSheetFoot(null);
      body.removeAttribute("aria-busy");
      body.innerHTML = sheetErrorHtml(
        sheet.kind === "reconcile" ? "没能读到账面数据" : "没能读到分期计划",
        sheet.error
      );
      return;
    }
    if (sheet.kind === "installment") {
      setSheetFoot(null);
      renderInstallments();
      return;
    }
    if (sheet.kind === "reconcile") {
      renderReconcile();
    }
  }

  function ensureSheet() {
    var root = sheetRoot();
    if (root) {
      return root;
    }
    root = doc.createElement("div");
    root.id = SHEET_ID;
    root.className = "acc-sheet-root";
    root.setAttribute("aria-hidden", "true");
    root.setAttribute("inert", "");
    root.innerHTML =
      '<div class="acc-sheet-scrim" data-acc-sheet-close></div>' +
      '<section class="acc-sheet" role="dialog" aria-modal="true" aria-labelledby="acc-sheet-title" tabindex="-1">' +
      '<div class="acc-sheet-grab" aria-hidden="true"><span></span></div>' +
      '<header class="acc-sheet-head">' +
      '<div class="acc-sheet-heading">' +
      '<h2 class="acc-sheet-title" id="acc-sheet-title" data-sheet-title>分期计划</h2>' +
      '<p class="acc-sheet-account"><span class="acc-sheet-account-icon" data-sheet-account-icon aria-hidden="true"></span>' +
      "<span data-sheet-account></span></p>" +
      "</div>" +
      '<button type="button" class="acc-sheet-close" data-acc-sheet-close aria-label="关闭">' +
      SHEET_CLOSE_ICON + "</button>" +
      "</header>" +
      '<div class="acc-sheet-body" data-sheet-body></div>' +
      '<div class="acc-sheet-foot" data-sheet-foot hidden></div>' +
      "</section>";
    doc.body.appendChild(root);
    root.addEventListener("click", onSheetClick);
    root.addEventListener("submit", onSheetSubmit);
    root.addEventListener("input", onSheetInput);
    root.addEventListener("change", onSheetChange);
    return root;
  }

  function lockPageScroll() {
    var page = $("page-assets");
    sheet.savedScroll = page ? page.scrollTop : 0;
    doc.body.classList.add("acc-sheet-open");
  }

  function unlockPageScroll() {
    doc.body.classList.remove("acc-sheet-open");
    var page = $("page-assets");
    if (page && sheet.savedScroll) {
      page.scrollTop = sheet.savedScroll;
    }
    sheet.savedScroll = 0;
  }

  function openSheet(kind) {
    if (kind !== "installment" && kind !== "reconcile") {
      return;
    }
    if (!isMobile()) {
      return;
    }
    var page = $("page-assets");
    if (!page || !page.classList.contains("is-account-open")) {
      return;
    }
    var current = appState();
    var account = current && current.detailAccount ? String(current.detailAccount) : "";
    if (!account) {
      safeToast("请先选择账户");
      return;
    }
    var root = ensureSheet();
    if (!root) {
      return;
    }
    if (sheet.open && sheet.kind === kind && sheet.account === account) {
      return;
    }
    window.clearTimeout(sheet.closeTimer);
    sheet.closeTimer = 0;
    sheet.open = true;
    sheet.kind = kind;
    sheet.account = account;
    sheet.data = null;
    sheet.error = "";
    sheet.actionError = "";
    sheet.busyId = "";
    sheet.busyAct = "";
    sheet.submitting = false;
    sheet.loading = true;
    sheet.recon = null;
    sheet.trigger = doc.querySelector('#acc-bottom-bar [data-acc-bar="' + kind + '"]');

    root.setAttribute("data-sheet-kind", kind);
    root.setAttribute("aria-hidden", "false");
    root.removeAttribute("inert");
    var titleEl = root.querySelector("[data-sheet-title]");
    if (titleEl) {
      titleEl.textContent = kind === "installment" ? "分期计划" : "余额核对";
    }
    var accEl = root.querySelector("[data-sheet-account]");
    if (accEl) {
      accEl.textContent = account;
    }
    var iconEl = root.querySelector("[data-sheet-account-icon]");
    if (iconEl) {
      iconEl.innerHTML = accountIconHtml(account);
    }
    lockPageScroll();
    root.classList.add("is-open");
    renderSheetBody();
    window.setTimeout(function () {
      if (!sheet.open || sheetRoot() !== root) {
        return;
      }
      var closeBtn = root.querySelector(".acc-sheet-close");
      if (closeBtn && typeof closeBtn.focus === "function") {
        try {
          closeBtn.focus({ preventScroll: true });
        } catch (error) {
          closeBtn.focus();
        }
      }
    }, 80);
    if (kind === "installment") {
      loadInstallments();
    } else {
      loadReconcile();
    }
  }

  function closeSheet(reason) {
    if (!sheet.open) {
      return;
    }
    sheet.open = false;
    var root = sheetRoot();
    window.clearTimeout(sheet.closeTimer);
    if (root) {
      root.classList.remove("is-open");
      root.setAttribute("aria-hidden", "true");
    }
    var finish = function () {
      sheet.closeTimer = 0;
      if (sheet.open) {
        return;
      }
      if (root) {
        root.setAttribute("inert", "");
        var body = root.querySelector("[data-sheet-body]");
        if (body) {
          body.innerHTML = "";
          body.removeAttribute("aria-busy");
        }
        setSheetFoot(null);
      }
      unlockPageScroll();
      sheet.data = null;
      sheet.error = "";
      sheet.actionError = "";
      sheet.busyId = "";
      sheet.busyAct = "";
      sheet.submitting = false;
      sheet.loading = false;
      sheet.recon = null;
      var trigger = sheet.trigger;
      sheet.trigger = null;
      if (trigger && doc.body.contains(trigger) && typeof trigger.focus === "function") {
        try {
          trigger.focus({ preventScroll: true });
        } catch (error) {
          /* 焦点归还不影响关闭 */
        }
      }
    };
    var reduced = false;
    try {
      reduced = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch (error) {
      reduced = false;
    }
    if (reduced) {
      finish();
      return;
    }
    sheet.closeTimer = window.setTimeout(finish, 240);
  }

  /* 切页 / 退出账户全屏 / 切账户 / 视口变桌面时自动关闭抽屉 */
  function syncSheetWithPage() {
    if (!sheet.open) {
      return;
    }
    var page = $("page-assets");
    var current = appState();
    var stillOpen = !!(
      isMobile() &&
      page &&
      page.classList.contains("is-account-open") &&
      page.classList.contains("active") &&
      current &&
      String(current.detailAccount || "") === sheet.account
    );
    if (!stillOpen) {
      closeSheet("page");
    }
  }

  function onSheetClick(event) {
    if (!sheet.open) {
      return;
    }
    var target = event.target;
    if (!target || !target.closest) {
      return;
    }
    if (target.closest("[data-acc-sheet-close]")) {
      event.preventDefault();
      closeSheet("dismiss");
      return;
    }
    var retry = target.closest("[data-sheet-retry]");
    if (retry) {
      event.preventDefault();
      if (sheet.kind === "installment") {
        loadInstallments();
      } else {
        loadReconcile();
      }
      return;
    }
    var actBtn = target.closest("[data-plan-act]");
    if (actBtn) {
      event.preventDefault();
      if (actBtn.disabled) {
        return;
      }
      var card = actBtn.closest(".acc-plan");
      if (!card) {
        return;
      }
      handlePlanAction(card.getAttribute("data-plan-id"), actBtn.getAttribute("data-plan-act"));
    }
  }

  function onSheetSubmit(event) {
    var form = event.target;
    if (!form || !form.classList || !form.classList.contains("acc-recon-form")) {
      return;
    }
    event.preventDefault();
    submitReconcile();
  }

  function onSheetInput(event) {
    if (!sheet.open || sheet.kind !== "reconcile") {
      return;
    }
    var target = event.target;
    if (!target) {
      return;
    }
    if (target.id === "acc-recon-actual") {
      clearReconError();
      updateReconcileDiff();
    } else if (target.id === "acc-recon-note") {
      clearReconError();
    }
  }

  function onSheetChange(event) {
    if (!sheet.open || sheet.kind !== "reconcile") {
      return;
    }
    if (event.target && event.target.id === "acc-recon-record") {
      updateReconcileDiff();
    }
  }

  /* ---------- 渲染（手机） ---------- */

  function renderMonthCards() {
    var box = recordsBox();
    var current = appState();
    if (!box || !current) {
      return;
    }

    var head = ensureBillsHead();
    var account = null;
    try {
      account = typeof findAccount === "function" ? findAccount(current.detailAccount) : null;
    } catch (error) {
      account = null;
    }
    var invest = false;
    try {
      invest = !!(typeof window.isInvestmentAccount === "function" &&
        window.isInvestmentAccount(account));
    } catch (error) {
      invest = false;
    }
    /* 投资账户交给 invest-v0133 看板，这里既不渲染月卡也不留「账单列表」标题 */
    if (invest) {
      if (head) {
        head.hidden = true;
      }
      return;
    }
    if (head) {
      head.hidden = false;
    }

    ensureStackSearch();
    ensureBalanceChrome();
    syncBarVisibility();

    var records = Array.isArray(current.detailRecords) ? current.detailRecords.slice() : [];
    if (!records.length) {
      box.innerHTML = typeof feedEmptyHtml === "function"
        ? feedEmptyHtml("这个账户还没有流水")
        : '<div class="feed-empty">这个账户还没有流水</div>';
      syncBillsButton();
      return;
    }

    var groups = groupByMonth(records);
    /* 切账户才重置展开态：默认只展开最新一月，其余折叠（不落 localStorage） */
    if (current.detailAccount !== lastAccount) {
      lastAccount = current.detailAccount;
      expanded = Object.create(null);
      if (groups.length) {
        expanded[groups[0].key] = true;
      }
    }

    var snapshots = Object.create(null);
    if (typeof balanceSnapshots === "function") {
      try {
        snapshots = balanceSnapshots(records) || snapshots;
      } catch (error) {
        snapshots = Object.create(null);
      }
    }

    box.innerHTML = groups
      .map(function (group) {
        return monthCardHtml(group, snapshots);
      })
      .join("");
    bindBox(box);
    syncBillsButton();
  }

  function installRenderer() {
    var current = window.renderAccountRecords;
    if (typeof current !== "function") {
      return false;
    }
    if (current.__zhzAccountPage === 1) {
      installed = true;
      return true;
    }
    ORIGINAL = current;
    var wrapper = function () {
      if (!isMobile()) {
        return ORIGINAL.apply(this, arguments);
      }
      try {
        renderMonthCards();
        return undefined;
      } catch (error) {
        /* 任何异常都回落到原渲染，绝不让账户页白屏 */
        return ORIGINAL.apply(this, arguments);
      }
    };
    wrapper.__zhzAccountPage = 1;
    window.renderAccountRecords = wrapper;
    installed = true;
    return true;
  }

  /* 投资账户由 selectAccount 直接走看板、不会调 renderAccountRecords，
     这里包一层 toggleInvestBoard，把「账单列表」标题跟着一起收起。 */
  function hookInvestToggle() {
    var original = window.toggleInvestBoard;
    if (typeof original !== "function" || original.__zhzAccountHook === 1) {
      return;
    }
    var wrapped = function (show) {
      var result = original.apply(this, arguments);
      var head = doc.querySelector(".acc-bills-head");
      if (head) {
        head.hidden = !!show;
      }
      return result;
    };
    wrapped.__zhzAccountHook = 1;
    window.toggleInvestBoard = wrapped;
  }

  function observePage() {
    var page = $("page-assets");
    if (!page || pageObserver) {
      return;
    }
    pageObserver = new MutationObserver(function () {
      syncBarVisibility();
      syncSheetWithPage();
    });
    pageObserver.observe(page, { attributes: true, attributeFilter: ["class"] });
  }

  function boot() {
    ensureStackSearch();
    ensureBillsHead();
    ensureBalanceChrome();
    ensureBottomBar();
    observePage();
    syncBarVisibility();
    installRenderer();
    hookInvestToggle();
  }

  function scheduleBoot(delay) {
    window.clearTimeout(bootTimer);
    bootTimer = window.setTimeout(function () {
      bootTimer = 0;
      boot();
    }, delay || 0);
  }

  if (doc.readyState === "loading") {
    doc.addEventListener("DOMContentLoaded", function () {
      scheduleBoot(0);
    });
  } else {
    scheduleBoot(0);
  }

  /* 登录后 script.js 会重建界面：load 与切账户时再兜一次（全部幂等） */
  window.addEventListener("load", function () {
    scheduleBoot(0);
    window.setTimeout(function () {
      if (installed && window.renderAccountRecords &&
          window.renderAccountRecords.__zhzAccountPage !== 1) {
        installRenderer();
      }
      hookInvestToggle();
      syncBarVisibility();
    }, 900);
  });

  doc.addEventListener("pointerdown", function (event) {
    var row = event.target.closest ? event.target.closest("#account-groups .account-row") : null;
    if (!row) {
      return;
    }
    /* selectAccount 是异步的，等它读完流水后补一次余额卡 chrome / 底栏显隐 */
    window.setTimeout(function () {
      ensureBalanceChrome();
      syncBarVisibility();
    }, 420);
    window.setTimeout(syncBarVisibility, 900);
  }, true);

  if (mq && typeof mq.addEventListener === "function") {
    mq.addEventListener("change", function () {
      syncBarVisibility();
      if (!isMobile()) {
        closeSheet("viewport");
      }
      if (isMobile() && window.renderAccountRecords &&
          window.renderAccountRecords.__zhzAccountPage === 1) {
        try {
          window.renderAccountRecords();
        } catch (error) {
          /* 视口切换失败只影响本次重排，不影响既有内容 */
        }
      }
    });
  }

  /* Esc 关闭抽屉（捕获阶段，先于其它快捷键处理） */
  doc.addEventListener("keydown", function (event) {
    if (!sheet.open) {
      return;
    }
    if (event.key === "Escape" || event.key === "Esc") {
      event.preventDefault();
      event.stopPropagation();
      closeSheet("escape");
    }
  }, true);

  /* 系统返回键 / 浏览器后退：先收起抽屉，账户全屏层自身的 popstate 逻辑不变 */
  window.addEventListener("popstate", function () {
    if (sheet.open) {
      closeSheet("history");
    }
  });

  /* 点到底栏 / 侧栏 / 顶栏导航时自动收起抽屉（兜底，正常被遮罩挡住点不到） */
  doc.addEventListener("click", function (event) {
    if (!sheet.open || !event.target || !event.target.closest) {
      return;
    }
    if (event.target.closest("#mobile-tabbar, .sidebar, .topbar, .nav-item, .mtab-item")) {
      closeSheet("nav");
    }
  }, true);

  /* 只给验收脚本读的诊断信息，业务代码不要依赖 */
  window.__zhzAccountPage = {
    isMobile: isMobile,
    installed: function () {
      return !!(window.renderAccountRecords &&
        window.renderAccountRecords.__zhzAccountPage === 1);
    },
    expandedKeys: function () {
      return Object.keys(expanded);
    },
    sheet: function () {
      return {
        open: sheet.open,
        kind: sheet.kind,
        account: sheet.account,
        loading: sheet.loading,
        error: sheet.error,
        actionError: sheet.actionError,
        busyId: sheet.busyId
      };
    }
  };
})();
