/* ==========================================================================
 * mobile-pill-v036.js — 手机端顶栏 / 底栏「胶囊」DOM 与行为（仅 ≤768px）
 * 配套 CSS：static/mobile-pill-v036.css
 *
 * 只新增节点与事件，不改 index.html / script.js / 任何既有文件。
 * · 顶栏右侧胶囊：search / bills / charts 三按钮（data-nav-key 依次）
 * · 底栏：外圈胶囊 + data-nav-key（首页固定第一，其余可配置）
 * 桌面（>768px）不注入任何节点、不设任何属性，零变化。
 * ========================================================================== */
(function () {
  "use strict";

  var MQ = "(max-width: 768px)";
  var mq = window.matchMedia ? window.matchMedia(MQ) : null;
  var TAG = "[mobile-pill-v036]";

  /* 底栏显示顺序可配置：首页固定第一，其余可通过
     window.__zhzPillV036.setTabOrder([...]) 或 <html data-pill-tab-order="..."> 调整。 */
  var DEFAULT_TAB_ORDER = ["home", "calendar", "assets", "profile"];

  var ICONS = {
    search:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true">' +
      '<circle cx="11" cy="11" r="6.5"></circle><path d="m16 16 4.5 4.5"></path></svg>',
    bills:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M6 3.5h12a1.6 1.6 0 0 1 1.6 1.6v15.4l-2.4-1.6-2.4 1.6-2.4-1.6-2.4 1.6-2.4-1.6L4.4 20.5V5.1A1.6 1.6 0 0 1 6 3.5z"></path>' +
      '<path d="M8.4 8.4h7.2M8.4 12h7.2M8.4 15.6h4.4"></path></svg>',
    charts:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<rect x="3.4" y="5" width="17.2" height="15.6" rx="2.6"></rect>' +
      '<path d="M3.4 9.6h17.2M7.8 3.4v3.2M16.2 3.4v3.2"></path>' +
      '<path d="M7.6 13h2.2M14.2 13h2.2M7.6 16.6h2.2M14.2 16.6h2.2"></path></svg>'
  };

  var LABELS = { search: "搜索", bills: "全部账单", charts: "图表" };

  function isPhone() {
    return !!(mq && mq.matches);
  }

  function byId(id) {
    return document.getElementById(id);
  }

  function goPage(page) {
    if (typeof window.switchPage === "function") {
      window.switchPage(page);
    }
  }

  /* ======================= 1. 顶栏三按钮胶囊 ======================= */
  var topActions = [
    { key: "search", aria: "搜索账单" },
    { key: "bills", aria: "全部账单" },
    { key: "charts", aria: "图表" }
  ];

  function onTopAction(key, event) {
    event.preventDefault();
    event.stopPropagation();
    if (key === "search") {
      /* 复用既有浮层按钮：它会把 .topbar-search 挪到 body 并打开浮层并聚焦输入框 */
      var btn = byId("topbar-search-btn");
      if (btn) {
        btn.click();
      }
      return;
    }
    if (key === "bills") {
      var billsLink = byId("home-bills-link");
      if (billsLink) {
        billsLink.click();
      } else {
        goPage("bills");
      }
      return;
    }
    if (key === "charts") {
      goPage("charts");
    }
  }

  function buildTopPill() {
    var topbar = document.querySelector(".topbar");
    if (!topbar || byId("zhz-topbar-pill")) {
      return;
    }
    var pill = document.createElement("div");
    pill.className = "zhz-topbar-pill";
    pill.id = "zhz-topbar-pill";
    pill.setAttribute("role", "group");
    pill.setAttribute("aria-label", "快捷入口");

    topActions.forEach(function (action) {
      var b = document.createElement("button");
      b.type = "button";
      b.setAttribute("data-nav-key", action.key);
      b.setAttribute("aria-label", action.aria);
      b.title = LABELS[action.key];
      b.innerHTML = ICONS[action.key];
      b.addEventListener("click", function (event) {
        onTopAction(action.key, event);
      });
      pill.appendChild(b);
    });
    topbar.appendChild(pill);
  }

  /* ======================= 2. 底栏顺序可配置 ======================= */
  function readTabOrder() {
    var order = DEFAULT_TAB_ORDER.slice();
    try {
      var attr = document.documentElement.getAttribute("data-pill-tab-order");
      var raw = attr
        ? attr.split(",")
        : (window.__zhzPillV036 && window.__zhzPillV036.tabOrder) || null;
      if (raw && raw.length) {
        var valid = ["calendar", "assets", "charts", "profile"];
        var rest = raw
          .map(function (s) {
            return String(s).trim();
          })
          .filter(function (k, i, arr) {
            return k !== "home" && valid.indexOf(k) !== -1 && arr.indexOf(k) === i;
          });
        valid.forEach(function (k) {
          if (rest.indexOf(k) === -1) {
            rest.push(k);
          }
        });
        order = ["home"].concat(rest);
      }
    } catch (error) {
      /* 配置非法时回落默认顺序 */
    }
    return order;
  }

  function reorderTabbar() {
    var tabbar = byId("mobile-tabbar");
    if (!tabbar) {
      return;
    }
    /* 先清掉上一轮（含桌面）的旧标记，保证 data-nav-key 与当前顺序严格一致 */
    Array.prototype.forEach.call(tabbar.querySelectorAll("[data-nav-key]"), function (item) {
      item.removeAttribute("data-nav-key");
    });
    var items = {};
    var allItems = [];
    Array.prototype.forEach.call(
      tabbar.querySelectorAll(".mtab-item"),
      function (item) {
        var page = item.getAttribute("data-page");
        items[page] = item;
        allItems.push({ page: page, node: item });
      }
    );
    var add = byId("mtab-add-record");
    var order = readTabOrder();
    var frag = document.createDocumentFragment();

    /* 首页固定第一 */
    if (items.home) {
      frag.appendChild(items.home);
      items.home.setAttribute("data-nav-key", "home");
    }
    /* 前两个可配置项 + 中央记账键 + 其余 */
    var rest = order.filter(function (k) {
      return k !== "home";
    });
    rest.forEach(function (key, index) {
      var item = items[key];
      if (!item) {
        return;
      }
      item.setAttribute("data-nav-key", key);
      /* 记账键插在第 2 个可配置项之后，成为第 3 个可见网格子项
         （2 tab + 记账键 + 2 tab），正好落进 56px 中央列、圆心对齐视口 50%。 */
      if (index === 1 && add) {
        frag.appendChild(add);
      }
      frag.appendChild(item);
    });
    /* 兜底：若可配置项不足 4，仍保证记账键入列 */
    if (add && !frag.contains(add)) {
      frag.appendChild(add);
    }
    /* 图表 tab 由 mobile-struct-v036.css 隐藏（display:none），节点仍在、仍需
       data-nav-key 与确定性顺序。按「首页 / 可配置项 / 记账键 / 未列入项」排布，
       隐藏的图表 tab 不会占可见网格列。 */
    allItems.forEach(function (entry) {
      if (entry.node.parentNode !== frag && !frag.contains(entry.node)) {
        if (!entry.node.getAttribute("data-nav-key")) {
          entry.node.setAttribute("data-nav-key", entry.page);
        }
        frag.appendChild(entry.node);
      }
    });
    tabbar.appendChild(frag);
  }

  /* ======================= 3. 安装 / 卸载 ======================= */
  var installed = false;

  function install() {
    if (installed || !isPhone()) {
      return;
    }
    installed = true;
    buildTopPill();
    reorderTabbar();
    var tabbar = byId("mobile-tabbar");
    if (tabbar) {
      tabbar.classList.add("zhz-tabbar");
    }
  }

  function uninstall() {
    if (!installed) {
      return;
    }
    installed = false;
    var pill = byId("zhz-topbar-pill");
    if (pill && pill.parentNode) {
      pill.parentNode.removeChild(pill);
    }
    var tabbar = byId("mobile-tabbar");
    if (tabbar) {
      tabbar.classList.remove("zhz-tabbar");
    }
    /* 桌面要求：无 data-nav-key，移除注入的属性 */
    if (tabbar) {
      Array.prototype.forEach.call(tabbar.querySelectorAll("[data-nav-key]"), function (el) {
        el.removeAttribute("data-nav-key");
      });
    }
  }

  function sync() {
    if (isPhone()) {
      install();
    } else {
      uninstall();
    }
  }

  /* 供验收脚本读取胶囊状态（只读） */
  window.__zhzPillV036 = {
    isPhone: isPhone,
    installed: function () {
      return installed;
    },
    topKeys: function () {
      var pill = byId("zhz-topbar-pill");
      if (!pill) {
        return [];
      }
      return Array.prototype.map.call(pill.querySelectorAll("[data-nav-key]"), function (b) {
        return b.getAttribute("data-nav-key");
      });
    },
    tabKeys: function () {
      var tabbar = byId("mobile-tabbar");
      if (!tabbar) {
        return [];
      }
      return Array.prototype.map.call(tabbar.querySelectorAll(".mtab-item"), function (b) {
        return b.getAttribute("data-nav-key");
      });
    },
    setTabOrder: function (arr) {
      if (!Array.isArray(arr)) {
        return false;
      }
      DEFAULT_TAB_ORDER = ["home"].concat(
        arr.filter(function (k) {
          return k !== "home";
        })
      );
      if (installed) {
        reorderTabbar();
      }
      return true;
    },
    reapply: function () {
      uninstall();
      sync();
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", sync);
  } else {
    sync();
  }
  if (mq) {
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", sync);
    } else if (typeof mq.addListener === "function") {
      mq.addListener(sync);
    }
  }
  /* 登录后 script.js 可能重建顶栏/DOM，load 后再补一次（install 幂等） */
  window.addEventListener("load", sync);
})();
