/* ==========================================================================
 * v0.16.31 · B2 · 「我的」页功能卡 → 全屏跳转式子页接入补丁
 * --------------------------------------------------------------------------
 * 依赖：static/zhz-subpage-v031.js（B1 框架，必须先加载）
 * 边界：不修改 script.js / 业务模块 / 模板卡片 DOM；只做全局事件拦截 + 借用 B1。
 *
 * 覆盖（手机 ≤768px）：
 *   Bootstrap modal 9 张卡：
 *     系统设置 / 导入导出 / 持仓总览 / 借贷管理 / 定存管理 /
 *     发票管理 / 通讯录 / 相册 / 回收站
 *   自定义面板 5 张卡：
 *     月度结单 / 投资收益 / 黄金 / 订阅管理 / 日程提醒
 *   外币卡由 foreign-currency-v028.js 自己管理，白名单里没有它，绝不接管。
 *
 * 做法：
 *   1) Bootstrap modal：捕获 show.bs.modal，白名单内 preventDefault()，
 *      再由 ZhzSubpage.open('#modalId') 把真实 .modal-dialog 搬进子页。
 *   2) 自定义面板：捕获阶段拦卡片 click/keydown，先调用模块自己的 open()
 *      初始化数据，再把真实面板节点搬进一个临时 .modal-dialog 壳，交给 B1。
 *      关闭时 onHide 调模块 close()，模块状态与 body overflow 都能复位。
 *   桌面 (>768px) 一行都不拦，全部回退原有 modal / 面板行为。
 * ========================================================================== */
(function () {
  "use strict";

  if (window.__zhzB2CardsReady) return;
  window.__zhzB2CardsReady = true;

  var MOBILE_QUERY = "(max-width: 768px)";
  var mq = window.matchMedia ? window.matchMedia(MOBILE_QUERY) : null;
  function isMobile() { return !!(mq && mq.matches); }
  function hasFramework() { return !!(window.ZhzSubpage && typeof window.ZhzSubpage.open === "function"); }

  /* 只拦这 9 个 Bootstrap modal；记账 / 账户 / 确认框等一律不在白名单 */
  var BOOTSTRAP_WHITELIST = {
    "settings-modal": "系统设置",
    "import-modal": "导入导出",
    "invest-overview-modal": "持仓总览",
    "debt-manager-modal": "借贷管理",
    "fixed-deposit-modal": "定存管理",
    "invoice-modal": "发票管理",
    "contacts-modal": "通讯录",
    "album-modal": "相册",
    "trash-modal": "回收站"
  };

  /* JS 动态注入的 5 张卡：卡片选择器 + 面板 id + 模块全局对象 */
  var CUSTOM_CARDS = [
    {
      key: "monthly",
      title: "月度结单",
      card: "#monthly-report-entry-card",
      panelId: "zhz-monthly-report",
      shellId: "b2-subpage-shell-monthly",
      globalName: "__zhzMonthlyReport"
    },
    {
      key: "invest-return",
      title: "投资收益",
      card: "#invest-return-card",
      panelId: "invest-return-v024-modal",
      shellId: "b2-subpage-shell-invest-return",
      globalName: "ZhzInvestReturn"
    },
    {
      key: "gold",
      title: "黄金",
      card: "#gold-entry-card",
      panelId: "gold-v024-modal",
      shellId: "b2-subpage-shell-gold",
      globalName: "ZhzGold"
    },
    {
      key: "subscription",
      title: "订阅管理",
      card: "#sub-entry-card",
      panelId: "zhz-sub",
      shellId: "b2-subpage-shell-subscription",
      globalName: "ZhzSub"
    },
    {
      key: "schedule",
      title: "日程提醒",
      card: "#zhz-sched-entry-card, [data-card-action='open-schedule-btn']",
      panelId: "zhz-sched-modal",
      shellId: "b2-subpage-shell-schedule",
      globalName: "__zhzSchedule"
    }
  ];

  var diagnostics = {
    version: "0.16.31",
    bootstrap: Object.keys(BOOTSTRAP_WHITELIST),
    custom: CUSTOM_CARDS.map(function (d) { return d.key; }),
    excluded: ["foreign-currency-card"],
    lastOpened: "",
    openCount: 0,
    skippedSecondary: 0,
    skippedForeign: 0
  };
  window.__zhzB2Cards = diagnostics;

  function markOpened(key) {
    diagnostics.lastOpened = key;
    diagnostics.openCount += 1;
  }

  function isSecondaryTarget(target) {
    return !!(target && target.closest &&
      target.closest("[data-cover-card], .zhz-cover-trigger, [data-card-secondary]"));
  }

  function findCustomDef(target) {
    if (!target || !target.closest || isSecondaryTarget(target)) return null;
    for (var i = 0; i < CUSTOM_CARDS.length; i += 1) {
      var def = CUSTOM_CARDS[i];
      if (target.closest(def.card)) return def;
    }
    return null;
  }

  function ensureShell(def) {
    var shell = document.getElementById(def.shellId);
    if (shell) return shell;
    shell = document.createElement("div");
    shell.className = "modal fade b2-subpage-shell";
    shell.id = def.shellId;
    shell.tabIndex = -1;
    shell.setAttribute("aria-hidden", "true");
    shell.innerHTML =
      '<div class="modal-dialog b2-subpage-shell__dialog" role="document">' +
        '<div class="modal-content b2-subpage-shell__content"></div>' +
      "</div>";
    document.body.appendChild(shell);
    return shell;
  }

  /* 自定义面板：让业务模块自己初始化，再把真实节点搬进 B1 子页壳 */
  function openCustom(def) {
    if (!hasFramework() || !isMobile()) return false;
    var api = window[def.globalName];
    if (!api || typeof api.open !== "function") return false;
    try {
      api.open();
    } catch (error) {
      return false;
    }
    var panel = document.getElementById(def.panelId);
    if (!panel) {
      try { if (typeof api.close === "function") api.close(); } catch (error) { /* 忽略 */ }
      return false;
    }
    panel.classList.add("b2-custom-panel");
    var shell = ensureShell(def);
    var content = shell.querySelector(".b2-subpage-shell__content");
    if (!content) return false;
    if (panel.parentNode !== content) content.appendChild(panel);

    var opened = window.ZhzSubpage.open("#" + def.shellId, {
      title: def.title,
      onHide: function () {
        try { if (typeof api.close === "function") api.close(); } catch (error) { /* 忽略 */ }
      }
    });
    if (!opened) {
      /* 理论不可达（已判手机端），保底把节点还给业务模块，不让界面白屏 */
      document.body.appendChild(panel);
      panel.classList.remove("b2-custom-panel");
      try { if (typeof api.close === "function") api.close(); } catch (error) { /* 忽略 */ }
      return false;
    }
    markOpened(def.key);
    return true;
  }

  /* ---------------- 1. Bootstrap modal 捕获（show.bs.modal） ---------------- */
  document.addEventListener("show.bs.modal", function (event) {
    if (!isMobile() || !hasFramework() || window.ZhzSubpage.isOpen()) return;
    var modal = event.target;
    var id = modal && modal.id;
    var title = BOOTSTRAP_WHITELIST[id];
    if (!title || !modal.querySelector(".modal-dialog")) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    if (window.ZhzSubpage.open("#" + id, { title: title })) {
      markOpened(id);
    }
  }, true);

  /* ---------------- 2. 自定义注入卡的捕获委托 ---------------- */
  document.addEventListener("click", function (event) {
    if (!isMobile() || !hasFramework()) return;
    var target = event.target;
    if (!target || !target.closest) return;
    if (target.closest("#zhz-subpage-root")) return;

    if (target.closest("#foreign-currency-card, #open-foreign-currencies")) {
      diagnostics.skippedForeign += 1;
      return; // C1 自己的全屏 sheet，B2 不碰
    }

    var def = findCustomDef(target);
    if (!def) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    openCustom(def);
  }, true);

  document.addEventListener("keydown", function (event) {
    if (!isMobile() || !hasFramework()) return;
    if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") return;
    var target = event.target;
    if (!target || !target.closest || target.closest("#zhz-subpage-root")) return;
    var def = findCustomDef(target);
    if (!def) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    openCustom(def);
  }, true);
})();
