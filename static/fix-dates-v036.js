/* v0.16.34.14（日期统一滚轮选择器 + 中文日期显示 + undefined 兜底）
   只新增覆盖，不改 eff-wheel-v036.* / script.js / style.css / schedule-v024.js。
   复用 window.__effWheelV036.open(id)：确认后它会把 YYYY-MM-DD 写回原 input 并派发 change。 */
(function () {
  "use strict";
  var V = "0.16.34.14";
  var PLACE = "年 / 月 / 日";
  var wrapped = [];

  function fmtView(v) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ""));
    if (!m) return "";
    return (+m[1]) + "年" + (+m[2]) + "月" + (+m[3]) + "日";
  }

  function wrap(input) {
    if (!input || input.dataset.fixDateWrapped === "1") return;
    if (input.classList.contains("date-native")) return;
    if (!input.id) input.id = "fix-date-" + Math.random().toString(36).slice(2, 9);
    input.dataset.fixDateWrapped = "1";

    var box = document.createElement("div");
    box.className = "fix-date-wrap";
    box.dataset.fixDateFor = input.id;

    var view = document.createElement("input");
    view.type = "text";
    view.className = "fix-date-view";
    view.readOnly = true;
    view.autocomplete = "off";
    view.placeholder = PLACE;
    view.setAttribute("aria-label", input.getAttribute("aria-label") || input.labels && input.labels[0] && input.labels[0].textContent.trim() || "选择日期");
    view.dataset.fixDateView = input.id;
    view.value = fmtView(input.value);

    input.parentNode.insertBefore(box, input);
    box.appendChild(view);
    box.appendChild(input);

    var open = function (e) {
      e.preventDefault();
      if (typeof window.__effWheelV036 === "object" && window.__effWheelV036) {
        window.__effWheelV036.open(input.id);
        var cap = document.querySelector(".eff-wheel-layer .wh-cap");
        if (cap) cap.textContent = "选择日期";
      } else {
        try { input.showPicker && input.showPicker(); } catch (_) { input.focus(); }
      }
    };
    view.addEventListener("click", open);
    input.addEventListener("click", function (e) { e.preventDefault(); open(e); });

    var sync = function () { view.value = fmtView(input.value); };
    input.addEventListener("change", sync);
    input.addEventListener("input", sync);
    wrapped.push({ input: input, view: view });
    sync();
  }

  function scan() {
    var list = document.querySelectorAll('input[type="date"]:not(.date-native):not([data-fix-date-wrapped="1"])');
    for (var i = 0; i < list.length; i++) wrap(list[i]);
  }

  function scrubFields(root) {
    if (!root || !root.querySelectorAll) return;
    var fields = root.querySelectorAll("input,textarea");
    for (var i = 0; i < fields.length; i++) {
      var el = fields[i];
      if (el.value === "undefined") el.value = "";
      if (el.getAttribute && el.getAttribute("value") === "undefined") el.setAttribute("value", "");
    }
  }

  // undefined 兜底：文本节点恰好为 undefined 的清空；input/textarea 的 undefined 值清空。
  // v0.16.62：去掉中间数组，改为 TreeWalker 边走边改（原实现每次把全文档 2 万+ 文本节点
  // 收集进数组再 forEach，桌面账单页渲染后每次切页/点击都白扫一遍，是切页卡顿来源之一）。
  function scrub(root) {
    root = root || document.body;
    if (!root) return;
    if (root.nodeType === 3) {
      if (root.nodeValue && root.nodeValue.trim() === "undefined") root.nodeValue = "";
      return;
    }
    if (root.nodeType === 1 || root.nodeType === 9 || root.nodeType === 11) {
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
      while (walker.nextNode()) {
        var n = walker.currentNode;
        if (n.nodeValue && n.nodeValue.trim() === "undefined") n.nodeValue = "";
      }
    }
    scrubFields(root);
  }

  function scrubNode(node) {
    if (!node) return;
    if (node.nodeType === 3) {
      if (node.nodeValue && node.nodeValue.trim() === "undefined") node.nodeValue = "";
      return;
    }
    if (node.nodeType !== 1) return;
    // 新插入的节点本身就是输入框时 querySelectorAll 选不到自己，单独判一次
    if (node.tagName === "INPUT" || node.tagName === "TEXTAREA") {
      if (node.value === "undefined") node.value = "";
      if (node.getAttribute && node.getAttribute("value") === "undefined") node.setAttribute("value", "");
    }
    // 只扫新插入的子树（通常只有几个节点），不再触发全文档 TreeWalker
    scrub(node);
  }

  function wrapDateInputsIn(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.matches && root.matches('input[type="date"]:not(.date-native):not([data-fix-date-wrapped="1"])')) {
      wrap(root);
      return;
    }
    if (!root.querySelectorAll) return;
    var list = root.querySelectorAll('input[type="date"]:not(.date-native):not([data-fix-date-wrapped="1"])');
    for (var i = 0; i < list.length; i++) wrap(list[i]);
  }

  var obs = new MutationObserver(function (records) {
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      if (r.type === "characterData") {
        var v = r.target.nodeValue;
        if (v && v.indexOf("undefined") >= 0) scrubNode(r.target);
      } else if (r.type === "childList" && r.addedNodes && r.addedNodes.length) {
        for (var j = 0; j < r.addedNodes.length; j++) {
          var node = r.addedNodes[j];
          if (node.nodeType === 1) {
            scrubNode(node);
            wrapDateInputsIn(node);
          } else if (node.nodeType === 3) {
            scrubNode(node);
          }
        }
      }
    }
  });

  function init() {
    scan();
    scrub(document.body);
    if (document.body) obs.observe(document.body, { childList: true, subtree: true, characterData: true });
    // 点击后只补扫日期输入框与输入框的 undefined 值；文本节点的兜底交给 MutationObserver，
    // 不再每次点击都对全文档做一次 TreeWalker。
    document.addEventListener("click", function () {
      setTimeout(function () { scan(); scrubFields(document.body); }, 0);
    }, true);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();

  window.__fixDatesV036 = {
    version: V,
    wrap: scan,
    scrub: function () { scrub(document.body); },
    fields: function () { return wrapped.map(function (w) { return w.input.id; }); },
    states: function () {
      return {
        version: V,
        css: !!document.querySelector('link[href*="fix-dates-v036"]'),
        script: !!document.querySelector('script[src*="fix-dates-v036"]'),
        wheelApi: !!(window.__effWheelV036 && window.__effWheelV036.open),
        wrappedCount: wrapped.length,
        unwrapped: document.querySelectorAll('input[type="date"]:not(.date-native):not([data-fix-date-wrapped="1"])').length,
        placeholders: wrapped.every(function (w) { return w.view.placeholder === PLACE; }),
        noYyyy: !Array.prototype.some.call(document.querySelectorAll("input.fix-date-view"), function (v) { return /yyyy|mm\/日/i.test(v.placeholder); }),
        chineseValues: wrapped.every(function (w) { return !w.view.value || /^\d{4}年\d{1,2}月\d{1,2}日$/.test(w.view.value); }),
        noUndefined: !Array.prototype.some.call(document.querySelectorAll("input,textarea"), function (el) { return el.value === "undefined"; }) &&
          !Array.prototype.some.call(document.querySelectorAll("#zhz-sched-modal, .zhz-sched"), function (el) { return (el.textContent || "").indexOf("undefined") >= 0; }),
        noHorizontalOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth <= 0
      };
    }
  };
})();
