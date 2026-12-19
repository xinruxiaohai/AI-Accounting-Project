/* ==========================================================================
 * mobile-calendar-v036.js — 手机端日历页重构（仅 ≤768px）配套增量 JS
 * --------------------------------------------------------------------------
 * 与 static/mobile-calendar-v036.css 配套，不改 script.js / index.html：
 *   1) 往 #page-calendar 注入自定义顶栏 .mc-topbar（左圆头像 / 中年月+下拉 /
 *      右日历+饼图圆角按钮），body 加 .mc-calendar-page 让 CSS 接管全局顶栏；
 *   2) 下拉面板复用既有 #cal-prev / #cal-next / #cal-prev-year /
 *      #cal-next-year / #cal-year-btn 的 click（原按钮 DOM 保留、仅隐藏），
 *      因此切月 / 切年 / 年视图逻辑完全沿用 script.js，零重复实现；
 *   3) 周日列：月历格按 data-date 的真实 weekday 重排到「日一二三四五六」，
 *      并克隆星期表头顺序（日最左）；用重绘后的MutationObserver跟随；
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

    var avatar = document.createElement("button");
    avatar.type = "button";
    avatar.className = "mc-round mc-avatar";
    avatar.id = "mc-avatar-btn";
    avatar.setAttribute("aria-label", "我的");
    avatar.innerHTML = '<span class="mc-avatar-letter">我</span>';

    var titleWrap = document.createElement("button");
    titleWrap.type = "button";
    titleWrap.className = "mc-title-wrap";
    titleWrap.id = "mc-title-wrap";
    titleWrap.setAttribute("aria-expanded", "false");
    titleWrap.innerHTML =
      '<span class="mc-title-text" id="mc-title-text">2026年12月</span>' +
      svg('<path d="M6 9l6 6 6-6"></path>', "0 0 24 24").replace("<svg", '<svg class="mc-caret"');

    var actions = document.createElement("div");
    actions.className = "mc-actions";

    var calBtn = document.createElement("button");
    calBtn.type = "button";
    calBtn.className = "mc-round mc-act mc-cal-on";
    calBtn.id = "mc-cal-btn";
    calBtn.setAttribute("aria-label", "月历");
    calBtn.innerHTML = svg(
      '<rect x="3.4" y="5" width="17.2" height="15.6" rx="2.6"></rect>' +
      '<path d="M3.4 9.6h17.2M7.8 3.4v3.2M16.2 3.4v3.2"></path>');

    var pieBtn = document.createElement("button");
    pieBtn.type = "button";
    pieBtn.className = "mc-round mc-act";
    pieBtn.id = "mc-pie-btn";
    pieBtn.setAttribute("aria-label", "年视图");
    pieBtn.innerHTML = svg(
      '<path d="M12 3a9 9 0 1 0 9 9h-9V3z"></path>' +
      '<path d="M15 3.5A9 9 0 0 1 20.5 9H15V3.5z"></path>');

    actions.appendChild(calBtn);
    actions.appendChild(pieBtn);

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

    bar.appendChild(avatar);
    bar.appendChild(titleWrap);
    bar.appendChild(actions);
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
      syncTitle(); reorder(); polishDetail();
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
      if (btn.id === "mc-avatar-btn") {
        if (state.calMode === "year") setMode("month");
        else $id("topbar-avatar")?.click();
        return;
      }
      if (btn.id === "mc-title-wrap") {
        if (state.calMode === "year") toggleMenu();
        else setMode("year");
        return;
      }
      if (btn.id === "mc-cal-btn") { setMode("month"); return; }
      if (btn.id === "mc-pie-btn") { setMode("year"); return; }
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
    reorder();
    polishDetail();
  }

  function remove() {
    if (!injected) return;
    var bar = $id("mc-topbar");
    if (bar && bar.parentNode) bar.parentNode.removeChild(bar);
    document.body.classList.remove("mc-calendar-page");
    injected = false;
    menuOpen = false;
    // 恢复表头 / 月历 DOM 原顺序
    var week = document.querySelector("#calendar-week, .calendar-week");
    if (week) {
      [].slice.call(week.children).forEach(function (s) { s.style.removeProperty("order"); });
    }
    var grid = $id("calendar-grid");
    if (grid && grid.__mcOriginal) {
      grid.__mcOriginal.forEach(function (c) { grid.appendChild(c); });
      grid.__mcOriginal = null;
    }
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
    if (t) t.textContent = compact;
    if (m) m.textContent = compact;
    // 按钮高亮：月/年视图跟随 state
    var calBtn = $id("mc-cal-btn");
    var pieBtn = $id("mc-pie-btn");
    var isYear = false;
    try { isYear = (typeof state !== "undefined" && state.calMode === "year"); } catch (e) {}
    const avatar = $id("mc-avatar-btn");
    if (avatar && avatar.dataset.yearMode !== String(isYear)) {
      avatar.dataset.yearMode = String(isYear);
      avatar.setAttribute("aria-label", isYear ? "返回月历" : "编辑账号与头像");
      avatar.innerHTML = isYear
        ? svg('<path d="m15 5-7 7 7 7"></path>')
        : '<span class="mc-avatar-letter">我</span>';
      if (!isYear) {
        var user = $id("topbar-avatar-img");
        var letter = $id("topbar-avatar-letter");
        if (user && !user.hidden && user.getAttribute("src")) {
          var image = user.cloneNode();
          image.removeAttribute("id");
          avatar.replaceChildren(image);
        } else if (letter) avatar.firstElementChild.textContent = letter.textContent;
      }
    }
    if (calBtn) calBtn.classList.toggle("mc-cal-on", !isYear);
    if (pieBtn) pieBtn.classList.toggle("mc-cal-on", isYear);
    var modeBtn = document.querySelector('#mc-menu [data-mc="mode"]');
    if (modeBtn) modeBtn.textContent = isYear ? "回到月历" : "按年查看";
  }

  /* ---------- 周日列：按 data-date 真实 weekday 重排 ---------- */
  function reorder() {
    var grid = $id("calendar-grid");
    if (!grid || !isPhone()) return;
    // 记录原始 DOM 顺序（移除桌面时恢复）
    if (!grid.__mcOriginal) {
      grid.__mcOriginal = [].slice.call(grid.children);
    }
    var cells = [].slice.call(grid.children);
    // 前导空格：用第一个有 data-date 的格与表头对齐推算 lead
    var first = cells.find(function (c) { return c.getAttribute && c.getAttribute("data-date"); });
    var lead = 0;
    if (first) {
      var d = first.getAttribute("data-date");
      var wd = new Date(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)).getDay(); // 0=周日
      lead = wd; // 该月 1 号是周几 = 需要的前导空格数
    }
    // 目标槽位：索引 0..lead-1 为空白，随后按日期顺序填
    var empties = cells.filter(function (c) { return !c.getAttribute || !c.getAttribute("data-date"); });
    var dated = cells.filter(function (c) { return c.getAttribute && c.getAttribute("data-date"); });
    var ei = 0;
    for (var i = 0; i < lead && ei < empties.length; i++) {
      grid.appendChild(empties[ei++]);
    }
    dated.forEach(function (c) { grid.appendChild(c); });
    while (ei < empties.length) grid.appendChild(empties[ei++]);

    // 表头：日一二三四五六（CSS order 已在样式里固定，这里不改 DOM 顺序，避免与 CSS 冲突）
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
      if (hint && /没有账单/.test(hint.textContent || "")) {
        tile.textContent = "这天没有账单哦，赶紧记一笔吧~";
      } else if (/没有账单/.test(tile.textContent || "")) {
        tile.textContent = "这天没有账单哦，赶紧记一笔吧~";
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
        reorder();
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
      window.requestAnimationFrame(function () { syncTitle(); reorder(); polishDetail(); });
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
    if (typeof state !== "undefined" && state.calMode === "year" && typeof renderYearCells === "function") renderYearCells();
    sync();
  }
  if (mq && mq.addEventListener) mq.addEventListener("change", viewportChanged);
  else if (mq && mq.addListener) mq.addListener(sync);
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
