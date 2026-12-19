/* v0.16.34.14（日期统一滚轮选择器 + 中文日期显示 + undefined 兜底）
   只新增覆盖，不改 eff-wheel-v036.* / script.js / style.css / schedule-v024.js。
   复用 window.__effWheelV036.open(id)：确认后它会把 YYYY-MM-DD 写回原 input 并派发 change。 */
(function () {
  "use strict";
  var V = "0.16.34.14";
  var PLACE = "年 / 月 / 日";
  var wrapped = [];
  var scrubTimer = 0;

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

  // undefined 兜底：文本节点恰好为 undefined 的清空；input/textarea 的 undefined 值清空
  function scrub(root) {
    root = root || document.body;
    if (!root) return;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
    var nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(function (n) {
      if (n.nodeValue && n.nodeValue.trim() === "undefined") n.nodeValue = "";
    });
    var fields = root.querySelectorAll && root.querySelectorAll("input,textarea");
    if (fields) Array.prototype.forEach.call(fields, function (el) {
      if (el.value === "undefined") el.value = "";
      if (el.getAttribute && el.getAttribute("value") === "undefined") el.setAttribute("value", "");
    });
  }

  function scheduleScrub() {
    if (scrubTimer) return;
    scrubTimer = setTimeout(function () { scrubTimer = 0; scrub(document.body); }, 0);
  }

  var obs = new MutationObserver(function (records) {
    var needScan = false;
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      if (r.type === "childList" && (r.addedNodes.length || r.removedNodes.length)) needScan = true;
      if (r.type === "characterData" && r.target.nodeValue && r.target.nodeValue.indexOf("undefined") >= 0) scheduleScrub();
    }
    if (needScan) { scan(); scheduleScrub(); }
  });

  function init() {
    scan();
    scrub(document.body);
    if (document.body) obs.observe(document.body, { childList: true, subtree: true, characterData: true });
    document.addEventListener("click", function () { setTimeout(function () { scan(); scrub(document.body); }, 0); }, true);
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
