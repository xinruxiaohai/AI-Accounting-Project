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
    var adjust = $("account-balance-adjust");

    /* 金额 + 铅笔同一行：不改 renderAccountBalanceCard 的写入目标（仍是 #account-balance-value） */
    var row = card.querySelector(".acc-bal-amount-row");
    if (!row && value) {
      row = doc.createElement("span");
      row.className = "acc-bal-amount-row";
      value.parentNode.insertBefore(row, value);
      row.appendChild(value);
    }
    if (row && adjust && adjust.parentNode !== row) {
      row.appendChild(adjust);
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
    safeToast(action === "installment" ? "分期功能敬请期待" : "核对功能敬请期待");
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
      '<button type="button" data-acc-bar="installment">' + BAR_ICONS.installment + "<span>分期</span></button>" +
      '<button type="button" data-acc-bar="reconcile">' + BAR_ICONS.reconcile + "<span>核对</span></button>";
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

  /* 只给验收脚本读的诊断信息，业务代码不要依赖 */
  window.__zhzAccountPage = {
    isMobile: isMobile,
    installed: function () {
      return !!(window.renderAccountRecords &&
        window.renderAccountRecords.__zhzAccountPage === 1);
    },
    expandedKeys: function () {
      return Object.keys(expanded);
    }
  };
})();
