/* 智汇账 · v0.16.31（L1）：日历格「农历 / 节日」叠加层
 * ------------------------------------------------------------------
 * 用户反馈：「日历上显示的信息太少了，还必须看下面才可以知道是什么内容」。
 * 本文件是**独立增量文件**：不改 script.js / style.css / 模板里的日历 DOM，
 * 只往 #calendar-grid 的每个 .cal-cell[data-date] 里 append 一个
 * position:absolute 的小字节点，并用 MutationObserver 跟随 script.js 的重绘。
 *
 * 铁律（照 C2/C3 的做法）：
 *   1. 叠加节点一律 position:absolute，绝不参与 flex 布局 → .cal-cell 高度不变；
 *   2. 只读 data-date，不碰记账 / 结余 / 热力底色 / 点选逻辑；
 *   3. 依赖本地 static/vendor/lunar-calendar.min.js（lunar-javascript 1.7.8，
 *      暴露 Solar / Lunar）。库缺失时静默降级：什么都不画，不抛异常。
 *
 * 显示优先级：法定节假日 > 其它节日 > 二十四节气 > 农历日（初一显示月份）。
 */
(function () {
  "use strict";

  var TAG = "zhz-lunar";
  var GRID_ID = "calendar-grid";

  /* 农历月名：lunar-javascript 的 getMonthInChinese() 把十一月叫「冬」，
     这里统一用「十一月」，与竞品 / 用户预期一致；闰月前缀「闰」。 */
  var LUNAR_MONTHS = ["正月", "二月", "三月", "四月", "五月", "六月",
    "七月", "八月", "九月", "十月", "十一月", "腊月"];

  /* 公历节日（key = M-D） */
  var SOLAR_FEST = {
    "1-1": "元旦",
    "2-14": "情人节",
    "3-8": "妇女节",
    "5-1": "劳动节",
    "6-1": "儿童节",
    "9-10": "教师节",
    "10-1": "国庆节",
    "12-25": "圣诞节"
  };

  /* 农历节日（key = 农历月-日） */
  var LUNAR_FEST = {
    "1-1": "春节",
    "1-15": "元宵节",
    "5-5": "端午节",
    "7-7": "七夕",
    "8-15": "中秋节",
    "9-9": "重阳节",
    "12-8": "腊八节"
  };

  /* 法定节假日优先（清明走节气表，单独在 pick() 里按节日处理） */
  var STATUTORY = {
    "元旦": 1, "春节": 1, "清明": 1, "劳动节": 1,
    "端午节": 1, "中秋节": 1, "国庆节": 1
  };

  function lib() {
    return (window.Solar && window.Lunar) ? { Solar: window.Solar, Lunar: window.Lunar } : null;
  }

  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  function parseDate(key) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ""));
    if (!m) return null;
    return { y: +m[1], m: +m[2], d: +m[3] };
  }

  /** 除夕：公历当天的下一天是农历正月初一 */
  function isChuxi(solar, lunar) {
    try {
      var next = solar.next(1).getLunar();
      return Math.abs(next.getMonth()) === 1 && next.getDay() === 1;
    } catch (e) {
      return false;
    }
  }

  /**
   * 取某天要显示的小字。
   * @returns {{text:string, kind:string}|null} kind ∈ fest | jieqi | month | day
   */
  function pick(key) {
    var L = lib();
    var p = parseDate(key);
    if (!L || !p) return null;
    var solar, lunar;
    try {
      solar = L.Solar.fromYmd(p.y, p.m, p.d);
      lunar = solar.getLunar();
    } catch (e) {
      return null;
    }
    var jieqi = "";
    try { jieqi = lunar.getJieQi() || ""; } catch (e) { jieqi = ""; }

    var solarFest = SOLAR_FEST[p.m + "-" + p.d] || "";
    var lm = lunar.getMonth();               // 闰月为负数
    var ld = lunar.getDay();
    var lunarFest = LUNAR_FEST[Math.abs(lm) + "-" + ld] || "";
    var chuxi = isChuxi(solar, lunar);

    var name = "";
    var kind = "day";

    if (solarFest && STATUTORY[solarFest]) { name = solarFest; kind = "fest"; }
    else if (lunarFest && STATUTORY[lunarFest]) { name = lunarFest; kind = "fest"; }
    else if (jieqi === "清明") { name = "清明"; kind = "fest"; }
    else if (chuxi) { name = "除夕"; kind = "fest"; }
    else if (solarFest) { name = solarFest; kind = "fest"; }
    else if (lunarFest) { name = lunarFest; kind = "fest"; }
    else if (jieqi) { name = jieqi; kind = "jieqi"; }
    else if (ld === 1) {
      name = (lm < 0 ? "闰" : "") + (LUNAR_MONTHS[Math.abs(lm) - 1] || "");
      kind = "month";
    } else {
      try { name = lunar.getDayInChinese() || ""; } catch (e) { name = ""; }
      kind = "day";
    }

    if (!name) return null;
    return { text: name, kind: kind };
  }

  /* ---------- 量字宽（按当前视口下的真实字号） ---------- */
  var probe = null;
  var probeCache = {};

  function measure(text) {
    var ck = text + "@" + window.innerWidth;
    if (probeCache[ck]) return probeCache[ck];
    if (!probe) {
      probe = document.createElement("span");
      probe.className = TAG;
      probe.setAttribute("aria-hidden", "true");
      probe.style.cssText =
        "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;";
      document.body.appendChild(probe);
    }
    probe.textContent = text;
    var w = probe.offsetWidth || 0;
    probeCache[ck] = w;
    return w;
  }

  /* ---------- 手机判定（v0.16.28.4） ----------
   * 用户真机截图：密度 3x / 系统字体放大时，`avail = clientWidth - dayRight - 3`
   * 会高估剩余宽度，农历小字被判成「放得下」，于是贴到日期数字右侧直接压住数字。
   * 结论：手机端**不再做**右侧同排试算，一律另起一行（is-below）。
   * 桌面 > 768px 保留原「够宽同排 / 不够宽换行」。 */
  var MQ_MOBILE = (typeof window.matchMedia === "function")
    ? window.matchMedia("(max-width: 767.98px)")
    : null;

  function isMobile() {
    return !!(MQ_MOBILE && MQ_MOBILE.matches);
  }

  function below(cell, span, dayEl) {
    span.classList.remove("is-side");
    span.classList.add("is-below");
    span.style.left = "2px";
    span.style.right = "2px";
    span.style.lineHeight = "";
    var mobile = isMobile();
    var gap = mobile ? 2 : 1;
    var top = (!dayEl ? 2 : dayEl.offsetTop + dayEl.offsetHeight + gap);
    if (mobile && dayEl) {
      /* 2026-12-12 裁切修复：手机格真实高度可能是 44px（touch-target-v031.css
         的 #calendar-grid button.cal-cell{min-height:44px} 压过 style.css 的 56px）。
         不能沿用桌面量出的 top，否则 10px 行盒会越过格底被 overflow:hidden 裁掉。
         先保证不压数字（>= 数字底），再按 44px 格 + 10px 行盒收紧上限；
         两者冲突时优先不压数字。桌面分支完全不变。 */
      var floor = dayEl.offsetTop + dayEl.offsetHeight;
      var ceil = (cell.clientHeight || 44) - 10;
      if (ceil < floor) ceil = floor;
      if (top > ceil) top = ceil;
      if (top < floor) top = floor;
    }
    span.style.top = top + "px";
    /* L1：把真实「数字下方」坐标同步给 CSS 手机兜底（!important top 读此变量）。
       旧 JS 残留不会写这个变量，CSS 会用 33px 的安全回落值。 */
    span.style.setProperty("--zhz-lunar-mobile-top", top + "px");
  }

  /* 格子还在 display:none（手机日历页未激活）时，offsetTop / offsetHeight 全是 0，
   * 这时下任何定位都是错的（会落到 top:2px 压住日期数字）。先把这次定位记为待办，
   * 等格子真正可见（IntersectionObserver / 下一次装饰）再摆。 */
  function measurable(cell, dayEl) {
    if (cell.clientWidth < 12) return false;
    return dayEl ? dayEl.offsetHeight > 0 : cell.clientHeight > 0;
  }

  function markPending(cell) {
    cell.setAttribute("data-zhz-lunar-pending", "1");
  }

  function clearPending(cell) {
    if (cell.getAttribute("data-zhz-lunar-pending")) {
      cell.removeAttribute("data-zhz-lunar-pending");
    }
  }

  /* ---------- 定位 ---------- */
  function place(cell, span, text) {
    var dayEl = cell.querySelector(".cal-day");
    span.classList.remove("is-side", "is-below");
    span.style.left = "";
    span.style.right = "";
    span.style.top = "";
    span.style.lineHeight = "";
    span.style.removeProperty("--zhz-lunar-mobile-top");

    if (!measurable(cell, dayEl)) {
      // 不可测量：占位但不定位，避免压在日期数字上；decorate 里会安排补摆
      span.classList.add("is-below");
      span.style.visibility = "hidden";
      span.style.setProperty("--zhz-lunar-mobile-top", "33px");
      markPending(cell);
      return;
    }
    clearPending(cell);
    span.style.visibility = "";

    if (!dayEl) {
      below(cell, span, null);
      return;
    }

    // 手机：跳过宽度试算，直接另起一行（请见上方 isMobile 注释）
    if (isMobile()) {
      below(cell, span, dayEl);
      return;
    }

    var dayRight = dayEl.offsetLeft + dayEl.offsetWidth;
    var avail = cell.clientWidth - dayRight - 3;
    var need = measure(text);

    if (avail >= need && need > 0) {
      // 放得下：贴在日期数字右侧，同一行
      span.classList.add("is-side");
      span.style.left = (dayRight + 3) + "px";
      span.style.right = "2px";
      span.style.top = dayEl.offsetTop + "px";
      span.style.lineHeight = dayEl.offsetHeight + "px";
    } else {
      // 窄格放不下：另起一行，贴着日期数字下方
      span.classList.add("is-below");
      span.style.left = "2px";
      span.style.right = "2px";
      span.style.top = (dayEl.offsetTop + dayEl.offsetHeight + 1) + "px";
    }
  }

  /**
   * C3（schedule-v024.js）把日程摘要放在「日期数字下方」，我们另起一行时会撞上。
   * 这里只在窄格（is-below）时把它的 top / maxHeight 往下让一行，
   * 不改它的节点结构、不改它的 DOM 顺序，C3 自己重绘后我们再量一次。
   */
  function makeRoomForSched(cell, span) {
    var wrap = cell.querySelector(".zhz-sched-celllabels");
    if (!wrap) return;
    if (!wrap.getAttribute("data-zhz-lunar-base")) {
      wrap.setAttribute("data-zhz-lunar-base", wrap.style.top || "0");
      wrap.setAttribute("data-zhz-lunar-max", wrap.style.maxHeight || "");
    }
    var baseTop = parseFloat(wrap.getAttribute("data-zhz-lunar-base")) || 0;
    var baseMax = parseFloat(wrap.getAttribute("data-zhz-lunar-max")) || 0;
    if (span.classList.contains("is-below")) {
      var h = (span.offsetHeight || 11) + 1;
      wrap.style.top = (baseTop + h) + "px";
      wrap.style.maxHeight = Math.max(0, baseMax - h) + "px";
    } else {
      wrap.style.top = wrap.getAttribute("data-zhz-lunar-base");
      wrap.style.maxHeight = wrap.getAttribute("data-zhz-lunar-max");
    }
  }

  /* ---------- 注入 ---------- */
  function decorate() {
    var grid = document.getElementById(GRID_ID);
    if (!grid) return;
    var cells = grid.querySelectorAll(".cal-cell[data-date]");
    var pending = 0;
    for (var i = 0; i < cells.length; i += 1) {
      var cell = cells[i];
      var key = cell.getAttribute("data-date");
      var info = pick(key);
      var span = cell.querySelector("." + TAG);

      if (!info) {
        if (span && span.parentNode) span.parentNode.removeChild(span);
        continue;
      }

      if (!span) {
        span = document.createElement("span");
        span.className = TAG;
        span.setAttribute("aria-hidden", "true");
        // 铁律兜底：即使 calendar-lunar-v026.css 没能加载（SW 缓存未命中 / 样式被禁用），
        // 这个节点也必须是 position:absolute —— 否则它会回到 flex 流里把日历格撑高。
        span.style.position = "absolute";
        span.style.pointerEvents = "none";
        span.style.overflow = "hidden";
        span.style.whiteSpace = "nowrap";
        span.style.zIndex = "1";
        cell.appendChild(span);
      }

      var cls = TAG + " is-" + info.kind;
      if (span.className !== cls) span.className = cls;
      if (span.textContent !== info.text) span.textContent = info.text;
      span.setAttribute("data-lunar", info.text);

      place(cell, span, info.text);
      if (cell.getAttribute("data-zhz-lunar-pending")) pending += 1;
      makeRoomForSched(cell, span);
    }
    // 有「不可测量」的格子（切页瞬间 / 页面刚从 display:none 变可见）→ 限次补摆，
    // 不用 rAF 自激，避免隐藏时死循环空转。
    if (pending > 0) {
      if (pendingRetries < 20 && !pendingTimer) {
        pendingRetries += 1;
        pendingTimer = window.setTimeout(function () {
          pendingTimer = null;
          schedule();
        }, 200);
      }
    } else {
      pendingRetries = 0;
    }
  }

  var pendingRetries = 0;
  var pendingTimer = null;

  var scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    var run = function () {
      scheduled = false;
      try { decorate(); } catch (e) { /* 叠加层失败不影响记账 */ }
    };
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(run);
    } else {
      window.setTimeout(run, 16);
    }
  }

  function watch() {
    var grid = document.getElementById(GRID_ID);
    if (grid && !grid.__zhzLunarWatched && window.MutationObserver) {
      grid.__zhzLunarWatched = true;
      new MutationObserver(schedule).observe(grid, { childList: true, subtree: true });
      // 手机日历页切回来时整页从 display:none 变可见，offset 全是 0 → 必须重新摆一次
      if (window.IntersectionObserver) {
        grid.__zhzLunarIO = new IntersectionObserver(function () { schedule(); }, { threshold: 0 });
        grid.__zhzLunarIO.observe(grid);
      }
    }
    // 切页 / 年月视图切换会整体换掉格子以外的节点，补一个低频兜底
    if (!window.__zhzLunarTimer) {
      window.__zhzLunarTimer = window.setInterval(function () {
        var g = document.getElementById(GRID_ID);
        if (!g) return;
        var n = g.querySelectorAll(".cal-cell[data-date]").length;
        var marked = g.querySelectorAll(".cal-cell[data-date] ." + TAG).length;
        var pendingN = g.querySelectorAll(".cal-cell[data-date][data-zhz-lunar-pending]").length;
        if (n !== marked || pendingN > 0) schedule();
      }, 900);
    }
  }

  function boot() {
    watch();
    schedule();
    // 视口变化（横竖屏 / 手机↔桌面）要重新判定：否则手机会残留桌面算出来的 is-side。
    function onViewportChange() {
      probeCache = {};
      schedule();
    }
    window.addEventListener("resize", onViewportChange);
    if (MQ_MOBILE && typeof MQ_MOBILE.addEventListener === "function") {
      MQ_MOBILE.addEventListener("change", onViewportChange);
    } else if (MQ_MOBILE && typeof MQ_MOBILE.addListener === "function") {
      MQ_MOBILE.addListener(onViewportChange);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  window.__zhzLunar = {
    version: "v026",
    pick: pick,
    decorate: schedule
  };
})();
