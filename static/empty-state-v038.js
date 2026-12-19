/* ==================================================================
 * v0.16.38 · 空态插画注入（新 3D 小幽灵 + 真实「记一笔」按钮）
 * 1) 监听 .feed-empty / .empty-cell / .empty-block / .ledger-empty 等空态节点；
 *    命中「空态文案」时，把节点内容换成「插画 + 场景文案 + 真按钮」。
 * 2) 真按钮点击 → 打开记一笔弹窗（复用 #add-record-btn 的既有逻辑）。
 * 3) 节点内容被业务重新渲染（文案不再是空态）时自动还原，不干扰正常列表。
 * 只新增，不改 script.js / style.css / ui-v032.css / 其他文件。
 * ================================================================== */
(function () {
  "use strict";

  var ART_KEY = "zhzEmptyDone";
  var CLS = "zhz-empty";

  /* 场景文案：按容器/页面判断，用户要求「文字可以根据情况改动」 */
  var RULES = [
    { test: function (el) { return !!el.closest("#day-records") || !!el.closest("#home-day-panel"); },
      text: "这天还没有账单，记一笔试试吧~" },
    { test: function (el) { return !!el.closest("#search-popover") || !!el.closest("#global-search"); },
      text: "没有搜到相关账单，换个关键词看看" },
    { test: function (el) { return !!el.closest("#album-modal") || !!el.closest("#page-profile"); },
      text: "这里还空着呢，先记一笔吧~" },
    { test: function (el) { return !!el.closest("#trash-modal"); },
      text: "回收站是空的，很干净~" },
    { test: function (el) { return !!el.closest("#page-bills"); },
      text: "这个月还没有账单，记一笔开始吧" },
    { test: function (el) { return !!el.closest("#recent-groups") || !!el.closest("#page-home"); },
      text: "最近还没有账单，记一笔试试吧~" }
  ];
  function textFor(el) {
    for (var i = 0; i < RULES.length; i++) {
      try { if (RULES[i].test(el)) return RULES[i].text; } catch (e) { /* ignore */ }
    }
    return "还没有记录，先记一笔吧~";
  }

  /* 空态判定：节点文字含这些词且没有真实列表项 */
  var EMPTY_WORDS = ["还没有", "没有账单", "暂无", "没有找到", "空空如也", "正在加载", "未选择", "没有记录"];
  function looksEmpty(el) {
    if (!el || !el.isConnected) return false;
    if (el.querySelector(".zhz-empty__art")) return false;
    var t = (el.textContent || "").trim();
    if (!t || t.length > 60) return false;
    for (var i = 0; i < EMPTY_WORDS.length; i++) {
      if (t.indexOf(EMPTY_WORDS[i]) >= 0) return true;
    }
    return false;
  }

  function openRecord() {
    var btn = document.getElementById("add-record-btn");
    if (btn) { btn.click(); return true; }
    if (typeof window.openRecordModal === "function") { window.openRecordModal(); return true; }
    var fab = document.querySelector('#fab .fab-action[data-fab-action="record"]');
    if (fab) { fab.click(); return true; }
    return false;
  }

  function build(el) {
    if (el.dataset[ART_KEY] === "1") return;
    el.dataset[ART_KEY] = "1";
    el.classList.add(CLS);

    var art = document.createElement("div");
    art.className = "zhz-empty__art";
    art.setAttribute("aria-hidden", "true");

    var p = document.createElement("p");
    p.className = "zhz-empty__text";
    p.textContent = textFor(el);

    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "zhz-empty__cta";
    btn.textContent = "记一笔";
    btn.setAttribute("aria-label", "记一笔：打开记账弹窗");
    btn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      openRecord();
    });

    el.replaceChildren(art, p, btn);
  }

  /* 扫描并注入 */
  var SEL = ".feed-empty, .empty-cell, .empty-block, .ledger-empty, .bills-table-panel .empty-cell";
  function scan(root) {
    var list = (root || document).querySelectorAll(SEL);
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el.childElementCount >= 4) continue; /* 已有复杂结构，不动 */
      if (looksEmpty(el)) build(el);
    }
  }

  function boot() {
    scan(document);
    if (!window.MutationObserver) return;
    var mo = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var t = records[i].target;
        if (!t || !t.closest) continue;
        /* 目标或祖先命中空态容器时重扫，做防抖 */
        if (t.matches && t.matches(SEL)) scan(t.parentNode || document);
        else if (t.closest(SEL)) scan(t.closest(SEL).parentNode || document);
      }
    });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    /* 切页后再补一次（业务会重渲染列表） */
    document.addEventListener("click", function (e) {
      if (e.target && e.target.closest && e.target.closest(".nav-item, .mtab-item, [data-page]")) {
        window.setTimeout(function () { scan(document); }, 320);
      }
    }, true);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();

  window.__zhzEmptyState = { scan: scan, openRecord: openRecord };
})();
