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
  var DEFAULT_TAB_ORDER = ["home", "calendar", "profile"];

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
      '<path d="M4 4v16h16M8 16l4-5 3 2 5-6"></path></svg>'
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
      /* 复用同一条搜索输入与结果链路 */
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
      if (action.key === "search") {
        b.setAttribute("aria-expanded", "false");
        b.setAttribute("aria-controls", "global-search");
      }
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
    var order = readTabOrder();
    var frag = document.createDocumentFragment();

    /* 首页固定第一 */
    if (items.home) {
      frag.appendChild(items.home);
      items.home.setAttribute("data-nav-key", "home");
    }
    /* 其余可配置项（默认：日历 / 我的）。中央记账键 #mtab-add-record 不再插入底栏，
       记账改由 FAB / 顶栏入口进入；其在手机端的隐藏由 mobile-pill-v036.css 负责。 */
    var rest = order.filter(function (k) {
      return k !== "home";
    });
    rest.forEach(function (key) {
      var item = items[key];
      if (!item) {
        return;
      }
      item.setAttribute("data-nav-key", key);
      frag.appendChild(item);
    });
    /* 未列入项（资产 / 图表）保留在 DOM 中并给出 data-nav-key，但由 CSS 在
       手机端隐藏；桌面端（无 .zhz-tabbar）自然恢复，零变化。 */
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

  function addAssetsShortcut() {
    var card = document.querySelector("#page-profile .profile-card");
    if (!card || byId("mobile-profile-assets")) return;
    var button = document.createElement("button");
    button.id = "mobile-profile-assets";
    button.type = "button";
    button.textContent = "账户与资产";
    button.addEventListener("click", function () { goPage("assets"); });
    card.after(button);
  }

  function install() {
    if (installed || !isPhone()) {
      return;
    }
    installed = true;
    buildTopPill();
    addAssetsShortcut();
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
    var assetsShortcut = byId("mobile-profile-assets");
    if (assetsShortcut) assetsShortcut.remove();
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
      var out = [];
      Array.prototype.forEach.call(tabbar.querySelectorAll(".mtab-item"), function (b) {
        var key = b.getAttribute("data-nav-key");
        var cs = window.getComputedStyle ? window.getComputedStyle(b) : null;
        if (key && (!cs || cs.display !== "none")) {
          out.push(key);
        }
      });
      return out;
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
