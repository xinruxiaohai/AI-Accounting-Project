/* ============================================================================
 * 智汇账 · v0.16.34.14 · 「我的」页重构辅助脚本（profile-redesign-v036.js）
 * ----------------------------------------------------------------------------
 * 只做两件纯展示的增量（不改任何既有业务脚本 / DOM 结构 / 点击行为）：
 *   1) 在功能卡之间注入 3 个分组小标题（常用功能 / 系统与数据 / 更多工具），
 *      节点为 .prd-group，grid-column:1/-1，纯展示（pointer-events:none）。
 *   2) 「投资收益」卡本身没有操作按钮：补一个纯展示胶囊 .prd-pill（aria-hidden），
 *      让 16 张卡的右侧视觉保持一致（整卡点击行为不变）。
 * 结构变化由 MutationObserver 跟随（黄金 / 订阅 / 日程 / 投资收益等卡是
 * 其它脚本异步注入的），幂等、可重入。
 * ========================================================================== */
(function () {
  "use strict";

  var GRID_SEL = "#page-profile .profile-grid";
  var HINT = "aria-hidden";
  var GROUPS = [
    { label: "常用功能", anchor: ".panel.import-export-card" },
    { label: "系统与数据", anchor: "#settings-card" },
    { label: "更多工具", anchor: "#gold-entry-card" }
  ];
  var scheduled = false;

  function grid() {
    return document.querySelector(GRID_SEL);
  }

  function owns(el, selector) {
    try { return !!(el && el.matches && el.matches(selector)); } catch (e) { return false; }
  }

  /* 找 grid 的直接子元素（不依赖 :scope，老引擎也稳） */
  function directChild(g, selector) {
    var kids = g.children;
    for (var i = 0; i < kids.length; i++) {
      if (owns(kids[i], selector)) { return kids[i]; }
    }
    return null;
  }

  function ensureGroup(g, label, anchorSelector) {
    var anchor = directChild(g, anchorSelector);
    if (!anchor) { return; }
    var prev = anchor.previousElementSibling;
    var ok = prev && prev.classList && prev.classList.contains("prd-group") &&
      prev.getAttribute("data-prd-group") === label;
    if (ok) { return; }
    /* 清掉可能残留的同名分组节点（锚点换了位置时） */
    var stale = g.querySelectorAll(":scope > .prd-group");
    for (var i = 0; i < stale.length; i++) {
      if (stale[i].getAttribute("data-prd-group") === label) { stale[i].remove(); }
    }
    var head = document.createElement("div");
    head.className = "prd-group";
    head.setAttribute("data-prd-group", label);
    head.setAttribute("aria-hidden", "true");
    head.appendChild(document.createElement("span"));
    head.firstChild.textContent = label;
    anchor.parentNode.insertBefore(head, anchor);
  }

  function ensurePill(g) {
    var ir = directChild(g, "#invest-return-card");
    if (!ir || ir.querySelector(".prd-pill")) { return; }
    var pill = document.createElement("span");
    pill.className = "prd-pill";
    pill.setAttribute(HINT, "true");
    pill.textContent = "查看";
    ir.appendChild(pill);
  }

  function run() {
    var g = grid();
    if (!g) { return; }
    for (var i = 0; i < GROUPS.length; i++) {
      ensureGroup(g, GROUPS[i].label, GROUPS[i].anchor);
    }
    ensurePill(g);
  }

  function schedule() {
    if (scheduled) { return; }
    scheduled = true;
    var fire = function () {
      scheduled = false;
      try { run(); } catch (e) { /* 纯展示，失败静默 */ }
    };
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(fire);
    } else {
      window.setTimeout(fire, 16);
    }
  }

  function observe() {
    var g = grid();
    if (!g || typeof window.MutationObserver !== "function") { return; }
    if (g.__prdObserved) { return; }
    g.__prdObserved = true;
    new MutationObserver(function (mutations) {
      /* 只关心直接子节点增删；自己插入的分组节点也会触发一次，run() 幂等 */
      for (var i = 0; i < mutations.length; i++) {
        var m = mutations[i];
        if (m.addedNodes.length || m.removedNodes.length) { schedule(); return; }
      }
    }).observe(g, { childList: true });
  }

  function boot() {
    observe();
    run();
    schedule();
    window.setTimeout(run, 800);
    window.setTimeout(run, 2000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
  window.addEventListener("load", schedule, { once: true });
})();
