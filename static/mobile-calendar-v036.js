/* ==========================================================================
 * mobile-calendar-v036.js — 手机端日历页重构（仅 ≤768px）配套增量 JS
 * --------------------------------------------------------------------------
 * 与 static/mobile-calendar-v036.css 配套，不改 script.js / index.html：
 *   1) 全局顶栏下只注入年月选择器 .mc-topbar；
 *   2) 下拉面板复用既有 #cal-prev / #cal-next / #cal-prev-year /
 *      #cal-next-year / #cal-year-btn 的 click（原按钮 DOM 保留、仅隐藏），
 *      因此切月 / 切年 / 年视图逻辑完全沿用 script.js，零重复实现；
 *   3) 月历由主渲染器按手机周日起始顺序生成；
 *   4) 当日明细标题改成「今天 12月18日 周五」；空态文案改成
 *      「这天没有账单哦，赶紧记一笔吧~」。
 *
 * 铁律：只在手机端生效；桌面宽度一切复原（移除注入节点/body类/order/文案）。
 *       只读 state / 调用既有按钮 click，不改任何记账/结余/热力/选中逻辑。
 * ========================================================================== */
(function () {
  "use strict";

  var MQ = "(max-width: 768px)";
  var mq = window.matchMedia ? window.matchMedia(MQ) : null;
  var WEEK = ["日", "一", "二", "三", "四", "五", "六"];

  function isPhone() { return !!(mq && mq.matches); }
  function $id(id) { return document.getElementById(id); }

  var injected = false;
  var menuOpen = false;

  function svg(paths, vb) {
    return '<svg viewBox="' + (vb || "0 0 24 24") +
      '" fill="none" stroke="currentColor" stroke-width="1.9" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      paths + "</svg>";
  }

  /* ---------- 顶栏 ---------- */
  function buildTopbar() {
    var bar = document.createElement("div");
    bar.className = "mc-topbar";
    bar.id = "mc-topbar";

    var titleWrap = document.createElement("button");
    titleWrap.type = "button";
    titleWrap.className = "mc-title-wrap";
    titleWrap.id = "mc-title-wrap";
    titleWrap.setAttribute("aria-expanded", "false");
    titleWrap.innerHTML =
      '<span class="mc-title-text" id="mc-title-text">2026年12月</span>' +
      svg('<path d="M6 9l6 6 6-6"></path>', "0 0 24 24").replace("<svg", '<svg class="mc-caret"');

    var menu = document.createElement("div");
    menu.className = "mc-menu";
    menu.id = "mc-menu";
    menu.hidden = true;
    menu.innerHTML =
      '<div class="mc-menu-row">' +
      '<button type="button" class="mc-menu-btn" data-mc="prev-y" aria-label="上一年">«</button>' +
      '<button type="button" class="mc-menu-btn" data-mc="prev" aria-label="上一月">‹</button>' +
      '<span class="mc-menu-label" id="mc-menu-label">2026年12月</span>' +
      '<button type="button" class="mc-menu-btn" data-mc="next" aria-label="下一月">›</button>' +
      '<button type="button" class="mc-menu-btn" data-mc="next-y" aria-label="下一年">»</button>' +
      "</div>" +
      '<button type="button" class="mc-menu-toggle" data-mc="mode">按年查看 / 回到月历</button>';

    bar.appendChild(titleWrap);
    bar.appendChild(menu);
    return bar;
  }

  function inject() {
    if (injected) return;
    var page = $id("page-calendar");
    if (!page) return;
    // 防止重复注入（例如主控也在模板里加了 link/script）
    if (page.querySelector(".mc-topbar")) {
      injected = true;
      document.body.classList.add("mc-calendar-page");
      syncTitle(); polishDetail();
      return;
    }
    var bar = buildTopbar();
    page.insertBefore(bar, page.firstChild);
    injected = true;
    document.body.classList.add("mc-calendar-page");

    // 事件委托
    bar.addEventListener("click", function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      var btn = t.closest("button");
      if (!btn) {
        if (t.closest(".mc-menu")) return;
        toggleMenu();
        return;
      }
      if (btn.id === "mc-title-wrap") {
        if (state.calMode === "year") toggleMenu();
        else setMode("year");
        return;
      }
      var act = btn.getAttribute("data-mc");
      if (!act) return;
      if (act === "prev") clickBtn("cal-prev");
      else if (act === "next") clickBtn("cal-next");
      else if (act === "prev-y") clickBtn("cal-prev-year");
      else if (act === "next-y") clickBtn("cal-next-year");
      else if (act === "mode") clickBtn("cal-year-btn");
      window.setTimeout(syncTitle, 0);
    });

    document.addEventListener("click", function (e) {
      if (!menuOpen) return;
      if (!e.target.closest || !e.target.closest("#mc-topbar")) closeMenu();
    });

    syncTitle();
    polishDetail();
  }

  function remove() {
    if (!injected) return;
    var bar = $id("mc-topbar");
    if (bar && bar.parentNode) bar.parentNode.removeChild(bar);
    document.body.classList.remove("mc-calendar-page");
    injected = false;
    menuOpen = false;
  }

  function clickBtn(id) {
    var b = $id(id);
    if (b) b.click();
  }

  function gotoPage(page) {
    if (typeof window.switchPage === "function") window.switchPage(page);
  }

  function toggleMenu() {
    if (menuOpen) { closeMenu(); return; }
    var menu = $id("mc-menu");
    var wrap = $id("mc-title-wrap");
    if (!menu || !wrap) return;
    menuOpen = true;
    menu.hidden = false;
    wrap.setAttribute("aria-expanded", "true");
    syncTitle();
  }

  function closeMenu() {
    menuOpen = false;
    var menu = $id("mc-menu");
    var wrap = $id("mc-title-wrap");
    if (menu) menu.hidden = true;
    if (wrap) wrap.setAttribute("aria-expanded", "false");
  }

  function setMode(mode) {
    // script.js: state.calMode 的权威在按钮 click 里切换；这里只按目标调一次
    var isYear = false;
    try { isYear = (typeof state !== "undefined" && state.calMode === "year"); } catch (e) {}
    if (mode === "year" && !isYear) clickBtn("cal-year-btn");
    else if (mode === "month" && isYear) clickBtn("cal-year-btn");
    syncTitle();
  }

  function syncTitle() {
    var title = $id("calendar-title");
    var text = title ? (title.textContent || "") : "2026年12月";
    var compact = text
      .replace(/\s+/g, "")
      .replace("年", "年")
      .replace("月", "月");
    var t = $id("mc-title-text");
    var m = $id("mc-menu-label");
    if (t && t.textContent !== compact) t.textContent = compact;
    if (m && m.textContent !== compact) m.textContent = compact;
    var isYear = state.calMode === "year";
    var modeBtn = document.querySelector('#mc-menu [data-mc="mode"]');
    if (modeBtn) modeBtn.textContent = isYear ? "回到月历" : "按年查看";
  }

  /* ---------- 当日明细文案 ---------- */
  function polishDetail() {
    var title = $id("day-title");
    if (!title) return;
    var t = (title.textContent || "").trim();
    var m = t.match(/^(\d{4})[-年](\d{1,2})[-月](\d{1,2})日?\s*的账单$/);
    if (m) {
      var dt = new Date(+m[1], +m[2] - 1, +m[3]);
      var today = new Date();
      var prefix = dt.toDateString() === today.toDateString() ? "今天 " : "";
      title.textContent = prefix + (+m[2]) + "月" + (+m[3]) + "日 周" + WEEK[dt.getDay()];
    }
    // 空态文案：脚本把 hint 放在 .empty-text，标题放在 .empty-title；
    // 统一成「插画 + 引导语」——把引导语塞进标题，隐藏 hint 行（CSS 已隐藏 .empty-text）
    var box = $id("day-records");
    if (!box) return;
    var tile = box.querySelector(".empty-title");
    var hint = box.querySelector(".empty-text");
    if (tile) {
      var emptyMessage = "这天没有账单哦，赶紧记一笔吧~";
      if (tile.textContent !== emptyMessage && /没有账单/.test((hint || tile).textContent || "")) {
        tile.textContent = emptyMessage;
      }
    }
  }

  /* 跟随 script.js 的重绘：标题 / 空态 / 格子顺序 */
  var mo = null;
  function watch() {
    if (mo) return;
    mo = new MutationObserver(function () {
      if (!isPhone()) return;
      window.requestAnimationFrame(function () {
        syncTitle();
        polishDetail();
      });
    });
    var targets = [$id("calendar-grid"), $id("day-records"), $id("calendar-title")].filter(Boolean);
    targets.forEach(function (t) {
      mo.observe(t, { childList: true, subtree: true, characterData: true });
    });
  }

  function sync() {
    // 只在「手机 + 当前日历页」注入自定义顶栏；离开日历页立刻恢复全局 topbar。
    var calPage = $id("page-calendar");
    var onCalendar = !!(calPage && calPage.classList.contains("active"));
    if (isPhone() && onCalendar) {
      inject();
      watch();
      window.requestAnimationFrame(function () { syncTitle(); polishDetail(); });
    } else {
      remove();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", sync);
  } else {
    sync();
  }
  function viewportChanged() {
    if (typeof renderCalendar === "function") renderCalendar();
    sync();
  }
  if (mq && mq.addEventListener) mq.addEventListener("change", viewportChanged);
  else if (mq && mq.addListener) mq.addListener(viewportChanged);
  // 切页后重新判定：监听所有 .page 的 active class 变化（script.js 的 switchPage 不触发 resize）
  var _mcObs = new MutationObserver(function () {
    var calPage = $id("page-calendar");
    var onCalendar = !!(calPage && calPage.classList.contains("active"));
    if (onCalendar !== !!document.body.classList.contains("mc-calendar-page")) {
      window.requestAnimationFrame(sync);
    }
  });
  document.querySelectorAll(".page").forEach(function (page) {
    _mcObs.observe(page, { attributes: true, attributeFilter: ["class"] });
  });
  window.addEventListener("resize", function () {
    window.requestAnimationFrame(function () { if (isPhone()) syncTitle(); });
  });
})();
