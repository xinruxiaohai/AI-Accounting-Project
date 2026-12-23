/**
 * v0.13.0 图表看板（独立脚本，依赖 script.js 暴露的 state / api / money / escapeHtml）
 *
 * 布局：左侧二级子菜单（收支总览 / 极值趋势 / 汇总表）
 *      顶部 年 / 季 / 月 / 周 + 左右切换
 *      三段内容：三列大数字、带极值辅助线的渐变折线、日期汇总表
 *
 * 只读 /api/records 的本地缓存，不新增后端接口；深浅色都从 chartPalette() 取色。
 */
(function () {
  "use strict";

  var PERIOD_UNITS = {
    year: "年",
    quarter: "季",
    month: "月",
    week: "周",
  };

  var SERIES_META = {
    expense: { key: "expense", label: "支出", net: false },
    income: { key: "income", label: "收入", net: false },
    net: { key: "net", label: "结余", net: true },
  };

  // v0.13.1：语义色兜底值。真实值来自 CSS 变量，见 seriesColor()
  var SERIES_COLOR_FALLBACK = {
    expense: "#dc2626",
    income: "#047857",
    net: "#64748b",
  };

  /* ============ B3-01：子菜单高亮 + 记住上次选择（样式在本文件注入，不改 style.css） ============ */

  var SECTION_STORAGE_KEY = "zhz_chart_section";
  var SECTION_CARD_MAP = {
    overview: "chart-overview",
    trend: "chart-trend-card",
    compare: "chart-compare-card",
    category: "chart-category-card",
    // v0.16.20（F9）：桑基卡没有独立子菜单项（不越界改导航），但保留映射以便高亮 / 定位复用
    sankey: "chart-sankey-card",
    cumulative: "chart-cumulative-card",
    summary: "chart-summary-card",
  };
  var SECTION_LIST = ["overview", "trend", "compare", "category", "cumulative", "summary"];
  // 高亮类名带 v013 前缀，注入的 @keyframes / 规则也都挂在这一个类上，避免污染全站样式
  var FLASH_CLASS = "charts-v013-flash";
  var FLASH_MS = 900;

  /** 注入一次性的短暂高亮样式（带 id 幂等，二次调用直接返回） */
  function ensureFlashStyle() {
    if (document.getElementById("charts-v013-flash-style")) {
      return;
    }
    var style = document.createElement("style");
    style.id = "charts-v013-flash-style";
    style.textContent =
      "@keyframes chartsV013FlashRing{" +
      "0%{box-shadow:0 0 0 0 rgba(37,99,235,0),0 0 0 0 rgba(37,99,235,0);}" +
      "10%{box-shadow:0 0 0 3px rgba(37,99,235,.6),0 14px 30px -14px rgba(37,99,235,.55);}" +
      "62%{box-shadow:0 0 0 3px rgba(37,99,235,.32),0 10px 22px -16px rgba(37,99,235,.3);}" +
      "100%{box-shadow:0 0 0 0 rgba(37,99,235,0),0 0 0 0 rgba(37,99,235,0);}}" +
      ".charts-v013-flash{animation:chartsV013FlashRing " +
      FLASH_MS +
      "ms ease-out 1;}" +
      "@media (prefers-reduced-motion: reduce){.charts-v013-flash{animation:none;outline:2px solid rgba(37,99,235,.55);outline-offset:2px;}}";
    (document.head || document.documentElement).appendChild(style);
  }

  /** 给目标卡片打一次 900ms 的高亮，重复点击同一项会重置计时器 */
  function flashCard(element) {
    if (!element) {
      return;
    }
    ensureFlashStyle();
    element.classList.remove(FLASH_CLASS);
    // 强制重排，保证连续点击同一张卡也能重放动画
    void element.offsetWidth;
    element.classList.add(FLASH_CLASS);
    if (element.__zhzFlashTimer) {
      window.clearTimeout(element.__zhzFlashTimer);
    }
    element.__zhzFlashTimer = window.setTimeout(function () {
      element.classList.remove(FLASH_CLASS);
      element.__zhzFlashTimer = null;
    }, FLASH_MS);
  }

  /** 读上次选中的子菜单，非法值 / 读不到一律回落 overview */
  function readStoredSection() {
    try {
      var saved = window.localStorage.getItem(SECTION_STORAGE_KEY);
      if (saved && SECTION_LIST.indexOf(saved) >= 0) {
        return saved;
      }
    } catch (error) {
      /* 隐私模式 / 配额异常 → 用默认值 */
    }
    return "overview";
  }

  function storeSection(section) {
    if (SECTION_LIST.indexOf(section) < 0) {
      return;
    }
    try {
      window.localStorage.setItem(SECTION_STORAGE_KEY, section);
    } catch (error) {
      /* 写不进去不影响当前交互 */
    }
  }

  /** 把 active 态同步到某个子菜单项（不滚动，供进入页面 / 重绘时温和恢复） */
  function syncSectionButtons(section) {
    var buttons = document.querySelectorAll("[data-chart-section]");
    Array.prototype.forEach.call(buttons, function (button) {
      button.classList.toggle("active", button.getAttribute("data-chart-section") === section);
    });
  }

  /* ============ v0.17：滚动联动子菜单高亮（scroll spy） ============ */
  var spyBound = false;
  var spyRaf = 0;
  var spySettleTimer = 0;
  var spyProgrammatic = false;
  var spyCurrent = "";

  function spyScrollContainer() {
    var main = document.querySelector("#page-charts .chart-main");
    if (main && main.scrollHeight > main.clientHeight + 4) {
      return main;
    }
    var outer = document.querySelector(".main");
    if (outer && outer.scrollHeight > outer.clientHeight + 4) {
      return outer;
    }
    return main || outer;
  }

  function spyLine(container) {
    var rect = container.getBoundingClientRect();
    if (window.matchMedia && window.matchMedia("(max-width: 768px)").matches) {
      var subnav = document.querySelector("#page-charts .chart-subnav");
      var navRect = subnav ? subnav.getBoundingClientRect() : null;
      if (navRect && navRect.height > 0 && navRect.bottom > rect.top) {
        return Math.max(rect.top, navRect.bottom) + 16;
      }
    }
    return rect.top + Math.min(120, rect.height * 0.22);
  }

  function computeSectionFromScroll() {
    var page = $("page-charts");
    if (!page || !page.classList.contains("active")) {
      return "";
    }
    var container = spyScrollContainer();
    if (!container) {
      return "";
    }
    if (container.scrollTop + container.clientHeight >= container.scrollHeight - 6) {
      return SECTION_LIST[SECTION_LIST.length - 1];
    }
    var line = spyLine(container);
    var active = SECTION_LIST[0];
    for (var i = 0; i < SECTION_LIST.length; i++) {
      var card = cardOfSection(SECTION_LIST[i]);
      if (!card) {
        continue;
      }
      if (card.getBoundingClientRect().top <= line) {
        active = SECTION_LIST[i];
      }
    }
    return active;
  }

  function syncSectionFromScroll(force) {
    var section = computeSectionFromScroll();
    if (!section) {
      return false;
    }
    if (!force && section === spyCurrent) {
      return true;
    }
    spyCurrent = section;
    syncSectionButtons(section);
    storeSection(section);
    return true;
  }

  function scheduleSpySync(force) {
    if (spyRaf) {
      return;
    }
    spyRaf = window.requestAnimationFrame(function () {
      spyRaf = 0;
      syncSectionFromScroll(!!force);
    });
  }

  function onChartScroll() {
    if (!spyBound) {
      return;
    }
    if (spyProgrammatic) {
      window.clearTimeout(spySettleTimer);
      spySettleTimer = window.setTimeout(function () {
        spyProgrammatic = false;
        scheduleSpySync(true);
      }, 140);
      return;
    }
    scheduleSpySync(false);
  }

  function bindScrollSpy() {
    if (spyBound) {
      return;
    }
    spyBound = true;
    [
      document.querySelector("#page-charts .chart-main"),
      document.querySelector(".main"),
    ].forEach(function (el) {
      if (el && typeof el.addEventListener === "function") {
        el.addEventListener("scroll", onChartScroll, { passive: true });
      }
    });
    window.addEventListener(
      "resize",
      function () {
        scheduleSpySync(false);
      },
      { passive: true }
    );
  }

  /**
   * 取当前主题下的语义色：支出红 / 收入绿 / 结余灰。
   * 必须在每次渲染时调用（不能在本 IIFE 顶层读死），否则切主题后颜色不跟着变。
   */
  function seriesColor(key) {
    var colors = null;
    if (typeof window.__chartColors === "function") {
      colors = window.__chartColors();
    }
    if (colors) {
      if (key === "income") {
        return colors.income || SERIES_COLOR_FALLBACK.income;
      }
      if (key === "net") {
        return colors.transfer || SERIES_COLOR_FALLBACK.net;
      }
      return colors.expense || SERIES_COLOR_FALLBACK.expense;
    }
    return SERIES_COLOR_FALLBACK[key] || SERIES_COLOR_FALLBACK.expense;
  }

  var pageState = {
    period: "month",
    anchor: new Date(),
    series: "expense",
    chart: null,
    // v0.15.5：收支对比柱状图 / 累计结余折线，各自一个 ECharts 实例
    compareChart: null,
    cumulativeChart: null,
    // A2（2026-12-13）：总资产变化折线（资产维度：账户余额 + 持仓市值随时间）
    assetTrendChart: null,
    // v0.15.4：分类占比图实例（v0.16.20+U3：饼图 / 环形图共用，形态见 categoryMode）
    categoryChart: null,
    // U3（2026-12-08）：分类占比图形态。"pie"=标准实心饼图（默认，带分类标签+占比）；
    // "donut"=原始环形图（中心显示本期合计）。用户疑问「饼图没实装」即指此卡，默认给真饼图。
    categoryMode: "pie",
    // v0.16.20（F9）：资金流向桑基图 / 降级雷达图，共用同一个画布与实例
    sankeyChart: null,
    // X1（2026-12-09）：资金流向卡的形态切换。"auto"=数据够走桑基、不够走雷达（默认，与旧行为一致）；
    // "sankey" / "radar"=用户手动强制。**不持久化**，刷新回 auto —— 与 U3「饼图 / 环形」的约定一致。
    flowMode: "auto",
    records: null,
    loading: false,
    // v0.16.20（F9）：正在补拉哪个月份的洞察数据（防重复请求 / 防翻页竞态）
    insightFetchingKey: null,
    // v0.16.25（U10）：洞察请求代际。快速连切月份时，只有最后一次请求允许写缓存，
    // 避免旧月份的响应后到、把新月份的数据覆盖掉（表现就是「切月不刷新」）
    insightGeneration: 0,
    // v0.16.20（F9）：当前渲染用的断点档位（窄屏 / 宽屏），用于识别「跨档需要重算 option」
    narrow: null,
    // A3（2026-12-13）：财富构成卡——实例 / 持仓明细 / 拉取状态 / 汇率补拉记录
    wealthChart: null,
    // null=还没拉到（卡面走「账户市值合计」降级口径）；[]=拉到了但没有持仓
    wealthHoldings: null,
    wealthFetching: false,
    wealthHoldTries: 0,
    wealthRateTried: {},
    wealthRetries: 0,
    wealthRetryTimer: null,
    wealthResizeBound: false,
  };
  var chartsDirty = false;

  function $(id) {
    return document.getElementById(id);
  }

  function pad2(value) {
    return String(value).padStart(2, "0");
  }

  function isoDate(date) {
    return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate());
  }

  function hexToRgba(hex, alpha) {
    var value = String(hex || "").replace("#", "");
    if (value.length === 3) {
      value = value[0] + value[0] + value[1] + value[1] + value[2] + value[2];
    }
    if (value.length !== 6) {
      return "rgba(37, 99, 235, " + alpha + ")";
    }
    var r = parseInt(value.slice(0, 2), 16);
    var g = parseInt(value.slice(2, 4), 16);
    var b = parseInt(value.slice(4, 6), 16);
    return "rgba(" + r + ", " + g + ", " + b + ", " + alpha + ")";
  }

  function moneySafe(value) {
    if (typeof window.money === "function") {
      return window.money(value);
    }
    return "¥" + Number(value || 0).toFixed(2);
  }

  function startOfWeek(date) {
    var copy = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    var day = copy.getDay() === 0 ? 7 : copy.getDay();
    copy.setDate(copy.getDate() - (day - 1));
    return copy;
  }

  /** 当前周期范围：返回 {start, end, label, buckets:[{key,label,monthIndex?,date?}]} */
  function periodRange(period, anchor) {
    var buckets = [];
    var start;
    var end;
    var label;
    var i;

    if (period === "year") {
      start = new Date(anchor.getFullYear(), 0, 1);
      end = new Date(anchor.getFullYear(), 11, 31);
      for (i = 0; i < 12; i += 1) {
        buckets.push({ key: "m" + (i + 1), label: i + 1 + "月", monthIndex: i });
      }
      label = anchor.getFullYear() + " 年";
    } else if (period === "quarter") {
      var quarter = Math.floor(anchor.getMonth() / 3);
      start = new Date(anchor.getFullYear(), quarter * 3, 1);
      end = new Date(anchor.getFullYear(), quarter * 3 + 3, 0);
      for (i = 0; i < 3; i += 1) {
        var monthIndex = quarter * 3 + i;
        buckets.push({
          key: "m" + (monthIndex + 1),
          label: monthIndex + 1 + "月",
          monthIndex: monthIndex,
        });
      }
      label = anchor.getFullYear() + " 年第 " + (quarter + 1) + " 季度";
    } else if (period === "week") {
      start = startOfWeek(anchor);
      end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
      var weekdays = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
      for (i = 0; i < 7; i += 1) {
        var day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
        buckets.push({ key: isoDate(day), label: weekdays[i], date: day });
      }
      label =
        pad2(start.getMonth() + 1) +
        "-" +
        pad2(start.getDate()) +
        " ~ " +
        pad2(end.getMonth() + 1) +
        "-" +
        pad2(end.getDate()) +
        " 周";
    } else {
      start = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
      end = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0);
      for (i = 1; i <= end.getDate(); i += 1) {
        buckets.push({
          key: anchor.getFullYear() + "-" + pad2(anchor.getMonth() + 1) + "-" + pad2(i),
          label: String(i),
          date: new Date(anchor.getFullYear(), anchor.getMonth(), i),
        });
      }
      label = anchor.getFullYear() + " 年 " + (anchor.getMonth() + 1) + " 月";
    }
    return { start: start, end: end, label: label, buckets: buckets };
  }

  /**
   * 按月平移并「夹住」日期：Date.setMonth 会把 10-31 减 1 个月溢出成 10-01
   * （9 月没有 31 号），导致点「上一期」标签原地不动。这里先算目标月的最后一天再取 min。
   */
  function shiftMonthClamped(date, delta) {
    var year = date.getFullYear();
    var month = date.getMonth() + delta;
    var lastDay = new Date(year, month + 1, 0).getDate();
    return new Date(year, month, Math.min(date.getDate(), lastDay));
  }

  function shiftAnchor(period, anchor, step) {
    var next = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
    if (period === "year") {
      next.setFullYear(next.getFullYear() + step);
    } else if (period === "quarter") {
      // v0.13.1 X2-e：季度同样按「夹住日期」平移，10-31 减 3 个月不能溢出成 11-01
      next = shiftMonthClamped(next, step * 3);
    } else if (period === "week") {
      next.setDate(next.getDate() + step * 7);
    } else {
      next = shiftMonthClamped(next, step);
    }
    return next;
  }

  function recordDateText(record) {
    var raw = String(record.date || record.created_at || "");
    return raw.slice(0, 10);
  }

  /**
   * v0.16.21（X1 收口）：全站收支统计统一口径。
   * 「不计入收支统计」（exclude_from_stats = 1）的账仍然留在账单明细里、也仍然动账户余额，
   * 但不参与任何金额聚合：趋势 / 分类占比 / 汇总表 / 资金流向 / 近 6 个月对比 / 日均预测。
   * 与后端口径同式（exclude_from_stats IS NULL OR exclude_from_stats = 0），
   * 保证「账单页 · 首页 hero · 图表页 · 统计 API」四处一致。
   * 注意：明细类渲染（账单列表、账单流水）不走这里，否则用户会以为账单丢了。
   */
  function countedRecords(records) {
    return (records || []).filter(function (record) {
      return Number((record && record.exclude_from_stats) || 0) !== 1;
    });
  }

  /** 把账目按当前周期分桶汇总（只算计入统计的账，见 countedRecords） */
  function aggregate(records, range) {
    var buckets = range.buckets.map(function (bucket) {
      return {
        key: bucket.key,
        label: bucket.label,
        monthIndex: bucket.monthIndex,
        date: bucket.date,
        expense: 0,
        income: 0,
      };
    });
    var startIso = isoDate(range.start);
    var endIso = isoDate(range.end);

    countedRecords(records).forEach(function (record) {
      if (!record || (record.type !== "expense" && record.type !== "income")) {
        return;
      }
      var dateText = recordDateText(record);
      if (!dateText || dateText < startIso || dateText > endIso) {
        return;
      }
      var amount = Number(record.amount || 0);
      var target = null;
      if (pageState.period === "year" || pageState.period === "quarter") {
        var month = Number(dateText.slice(5, 7)) - 1;
        target = buckets.find(function (bucket) {
          return bucket.monthIndex === month;
        });
      } else {
        target = buckets.find(function (bucket) {
          return bucket.key === dateText;
        });
      }
      if (!target) {
        return;
      }
      if (record.type === "income") {
        target.income += amount;
      } else {
        target.expense += amount;
      }
    });

    buckets.forEach(function (bucket) {
      bucket.net = Number((bucket.income - bucket.expense).toFixed(2));
    });
    return buckets;
  }

  function totalsOf(buckets) {
    var expense = 0;
    var income = 0;
    buckets.forEach(function (bucket) {
      expense += bucket.expense;
      income += bucket.income;
    });
    return {
      expense: Number(expense.toFixed(2)),
      income: Number(income.toFixed(2)),
      net: Number((income - expense).toFixed(2)),
    };
  }

  function seriesValuesOf(buckets, key) {
    return buckets.map(function (bucket) {
      return key === "net" ? bucket.net : key === "income" ? bucket.income : bucket.expense;
    });
  }

  function renderOverview(totals) {
    var expenseEl = $("chart-total-expense");
    var incomeEl = $("chart-total-income");
    var netEl = $("chart-total-net");
    if (expenseEl) {
      expenseEl.textContent = moneySafe(totals.expense);
    }
    if (incomeEl) {
      incomeEl.textContent = moneySafe(totals.income);
    }
    if (netEl) {
      netEl.textContent = moneySafe(totals.net);
      netEl.classList.toggle("is-negative", totals.net < 0);
    }
  }

  /* ============ B3-03：统计卡「较上期」对比文案（全部本算，不发新请求） ============ */

  /** 中性 muted 色：优先取当前主题的 --text-muted，取不到退回 palette.text */
  function mutedColor() {
    var value = "";
    try {
      value = window.getComputedStyle(document.documentElement).getPropertyValue("--text-muted");
    } catch (error) {
      value = "";
    }
    value = String(value || "").trim();
    if (value) {
      return value;
    }
    var tokens = chartTokens();
    return tokens.text || "#64748b";
  }

  /**
   * 上一周期合计：复用 periodRange / shiftAnchor / aggregate / totalsOf，
   * 只把本地已取到的 records 再分一次桶，不触发任何后端请求。
   */
  function previousTotals(records) {
    var prevAnchor = shiftAnchor(pageState.period, pageState.anchor, -1);
    var prevRange = periodRange(pageState.period, prevAnchor);
    return totalsOf(aggregate(records || [], prevRange));
  }

  /**
   * 对比文案：本期没有正数合计（空周期 / 负结余）→ 直接留白，避免空月三卡齐刷「↓ 100%」；
   * 本期有数但上期没有正数基数 → 「较上期 —」；其余给 ↑ / ↓ + 整数百分比，
   * 不足 0.5% 说「持平」，不显示 0% 与 NaN。
   */
  function deltaText(current, previous) {
    var cur = Number(current || 0);
    var prev = Number(previous || 0);
    if (!(cur > 0)) {
      return "";
    }
    if (!(prev > 0)) {
      return "较上期 —";
    }
    var pct = ((cur - prev) / prev) * 100;
    var rounded = Math.round(Math.abs(pct));
    if (rounded === 0) {
      return "较上期 持平";
    }
    return "较上期 " + (pct > 0 ? "↑ " : "↓ ") + rounded + "%";
  }

  /** 把文案挂进统计卡所在的 .chart-metric（复用同一节点，避免每次重绘堆 span） */
  function renderMetricDelta(targetId, current, previous, color) {
    var valueEl = $(targetId);
    if (!valueEl || !valueEl.parentNode) {
      return;
    }
    var host = valueEl.parentNode;
    var node = host.querySelector(".chart-metric-delta");
    var text = deltaText(current, previous);
    if (!text) {
      // 无数据一律留白，并把节点收起来，避免多出一行空白撑高卡片
      if (node) {
        node.textContent = "";
        node.style.display = "none";
      }
      return;
    }
    if (!node) {
      node = document.createElement("span");
      node.className = "chart-metric-delta";
      host.appendChild(node);
    }
    node.textContent = text;
    node.style.display = "";
    // 内联样式：本文件无权改 style.css，且 .chart-metric 是 flex + gap:8px，负 margin 收一下行距
    node.style.marginTop = "-4px";
    node.style.fontSize = "11px";
    node.style.lineHeight = "1.25";
    node.style.fontWeight = "500";
    node.style.letterSpacing = "0.01em";
    node.style.whiteSpace = "nowrap";
    node.style.textAlign = "center";
    node.style.fontVariantNumeric = "tabular-nums";
    // 统一中性色 + 箭头：对比百分比不代表收支好坏，刻意不用红绿
    node.style.color = color || "";
  }

  function renderOverviewDeltas(totals, records) {
    var prev = previousTotals(records);
    var color = mutedColor();
    renderMetricDelta("chart-total-expense", totals.expense, prev.expense, color);
    renderMetricDelta("chart-total-income", totals.income, prev.income, color);
    renderMetricDelta("chart-total-net", totals.net, prev.net, color);
  }

  function trendOption(buckets, seriesKey, forecast) {
    // 优先走 __chartColors()（含 dark 布尔），退回 chartPalette() 以兼容旧加载顺序
    var palette =
      typeof window.__chartColors === "function"
        ? window.__chartColors()
        : typeof chartPalette === "function"
          ? chartPalette()
          : {};
    var meta = SERIES_META[seriesKey] || SERIES_META.expense;
    var labels = buckets.map(function (bucket) {
      return bucket.label;
    });
    var values = seriesValuesOf(buckets, seriesKey);
    var nonZero = values.filter(function (value) {
      return value !== null && value !== undefined;
    });
    var max = nonZero.length ? Math.max.apply(null, nonZero) : 0;
    var min = nonZero.length ? Math.min.apply(null, nonZero) : 0;
    var sum = nonZero.reduce(function (acc, value) {
      return acc + value;
    }, 0);
    var avg = nonZero.length ? sum / nonZero.length : 0;
    var textColor = palette.text || "#475569";
    var strongColor = palette.strong || "#1e293b";
    var gridLine = palette.line || "#e6ebf2";
    var narrow = isNarrowScreen();

    // v0.16.20（F9）：只有「支出 + 月 + 当前自然月」三条件齐了才画预测，
    // 收入 / 结余 / 历史月份给「预测」没有业务意义，反而误导。
    var showForecast = !!(forecast && forecast.enabled && seriesKey === "expense");
    // 警戒线：有预测时用「日均」，否则沿用原「均值」（每桶平均）
    var guideValue = showForecast ? forecast.dailyAvg : avg;
    var guideName = showForecast ? "日均" : "均值";

    // 折线：渐变填充 + 圆点；颜色跟随当前选中系列的语义色
    var seriesColorValue = seriesColor(seriesKey);
    // 面积填充透明度跟随主题（palette.dark 由 __chartColors() 真实判定，不再靠 hex 反推）
    var chartDark = palette.dark === true;
    var areaTop = hexToRgba(seriesColorValue, chartDark ? 0.14 : 0.22);
    var areaBottom = hexToRgba(seriesColorValue, chartDark ? 0.01 : 0.02);
    // markLine 三条辅助线也走语义色，保持全站「红 / 绿 / 灰」三色体系
    var maxColor = palette.expense || "#dc2626";
    var minColor = palette.income || "#047857";
    var avgColor = palette.transfer || "#64748b";

    // 预测虚线数据：今天之前全 null，今天 = 已发生累计，月底 = 预测总额。
    // 用「累计」而非「日均」是为了和上面按日金额的折线共用一张图时量级不打架 → 单独挂右轴。
    // 这样虚线真的是「从今天这一步延伸出去、落到月底预测值」的一条趋势，而不是凭空一段斜坡。
    var forecastData = null;
    if (showForecast) {
      forecastData = buckets.map(function () {
        return null;
      });
      if (forecast.todayIndex >= 0 && forecast.todayIndex < forecastData.length) {
        forecastData[forecast.todayIndex] = forecast.seen;
      }
      forecastData[forecastData.length - 1] = forecast.projectedTotal;
    }

    var yAxisList = [
      {
        type: "value",
        // 主轴（每日金额）：有预测时右轴已经被累计占走，主轴的虚线网格就不必再画
        splitLine: { show: !showForecast, lineStyle: { color: gridLine, type: "dashed" } },
        axisLabel: {
          color: textColor,
          fontSize: 11,
          formatter: function (value) {
            return Math.abs(value) >= 10000 ? value / 10000 + "w" : String(value);
          },
        },
      },
    ];
    if (showForecast) {
      yAxisList.push({
        type: "value",
        position: "right",
        // 窄屏不显示右轴标题与刻度：390px 下它们会和折线末端的「预计 ¥X」标签叠在一起，
        // 而那个金额本来就写在卡片洞察行和 tooltip 里，不缺这一处
        name: narrow ? "" : "累计",
        nameTextStyle: { color: textColor, fontSize: 10, padding: [0, 0, 0, -4] },
        splitLine: { show: false },
        splitNumber: 3,
        axisLabel: {
          show: !narrow,
          color: textColor,
          fontSize: 10,
          formatter: function (value) {
            return Math.abs(value) >= 10000 ? (value / 10000).toFixed(1) + "w" : String(Math.round(value));
          },
        },
      });
    }

    var seriesList = [
      {
        name: meta.label,
        type: "line",
        smooth: 0.32,
        showSymbol: false,
        symbolSize: 7,
        yAxisIndex: 0,
        data: values,
        lineStyle: { width: 2.4, color: seriesColorValue },
        itemStyle: {
          color: seriesColorValue,
          borderColor: palette.surface || "#fff",
          borderWidth: 2,
        },
        emphasis: { focus: "series", scale: 1.4 },
        areaStyle: {
          color: {
            type: "linear",
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: areaTop },
              { offset: 1, color: areaBottom },
            ],
          },
        },
        markLine: {
          silent: true,
          symbol: "none",
          lineStyle: { type: "dashed", width: 1.2 },
          label: {
            color: textColor,
            fontSize: 10,
            // 「日均 ¥X」：警戒线语义——超过这条线说明今天花得比本月日均狠，
            // 同时叠加在图上直接给出「月底会花到多少」的对照
            formatter: function (params) {
              return params.name + " " + moneySafe(params.value);
            },
          },
          data: [
            {
              type: "max",
              name: "最高",
              lineStyle: { color: maxColor },
              label: { color: maxColor, position: "insideEndTop" },
            },
            {
              type: "min",
              name: "最低",
              lineStyle: { color: minColor },
              // v0.13.1：最低线通常就贴在 y=0 上，insideEndBottom 会把标签画到绘图区外，
              // 和 x 轴最后几个日期刻度叠在一起。改成画在线之上（未改线的位置与颜色）。
              label: { color: minColor, position: "insideEndTop" },
            },
            {
              yAxis: Number(guideValue.toFixed(2)),
              name: guideName,
              lineStyle: { color: avgColor, width: 1.4 },
              label: { color: avgColor, position: "insideEndTop" },
            },
          ],
        },
      },
    ];

    if (showForecast) {
      seriesList.push({
        name: "月底预测",
        type: "line",
        yAxisIndex: 1,
        smooth: false,
        symbol: "circle",
        symbolSize: 6,
        // 必须 connectNulls: true —— 这条线的数据是「今天之前全 null + 今天 + 月底」两个点，
        // 关掉连线的话 ECharts 只会画出两个孤立圆点，用户看不到任何「延伸」的趋势
        //（实测踩过：窄屏只剩右侧一个小圆点）。开连线后正好是从今天连到月底的一条虚线。
        connectNulls: true,
        data: forecastData,
        lineStyle: { type: "dashed", width: 2, color: avgColor },
        itemStyle: { color: avgColor, borderColor: palette.surface || "#fff", borderWidth: 1.5 },
        // 图内不再标任何文字：末端金额会压住右轴「2000」刻度（1920 实测重叠），
        // 起点的「预测」又会和日均虚线糊在一起。识别改由顶部图例承担（见 legend），
        // 金额由卡片洞察行承担 —— 图上只留一条干净的虚线。
        label: { show: false },
        emphasis: { focus: "series" },
        z: 4,
      });
    }

    return {
      animationDuration: 520,
      // 预测虚线的图例：只在有预测时出现，悬停/点击可直接开关系列，比图内贴标签干净
      legend: showForecast
        ? {
            data: ["月底预测"],
            top: 0,
            // 靠右一点点，别压住左侧 y 轴刻度列
            left: 6,
            itemWidth: 18,
            itemHeight: 8,
            itemGap: 8,
            icon: "line",
            textStyle: { color: textColor, fontSize: narrow ? 10 : 11 },
          }
        : { show: false },
      // 契约模块四：窄屏 grid 收到 8，宽屏保留右侧余量给 markLine
      grid: {
        left: narrow ? 6 : 12,
        right: showForecast ? (narrow ? 34 : 56) : narrow ? 12 : 22,
        // 有预测图例时给顶部多留 10px，图例与最高 y 轴刻度不打架
        top: showForecast ? 34 : 24,
        bottom: 8,
        containLabel: true,
      },
      tooltip: {
        trigger: "axis",
        backgroundColor: palette.surface || "#ffffff",
        borderColor: gridLine,
        borderWidth: 1,
        textStyle: { color: strongColor, fontSize: 12 },
        axisPointer: { type: "line", lineStyle: { color: gridLine, type: "dashed" } },
        // 预测 series 在 tooltip 里单独叫「月底预测」，不能混进「支出」那一行
        formatter: function (params) {
          if (!params || !params.length) {
            return "";
          }
          var head =
            "<div style='font-weight:600;margin-bottom:4px'>" + params[0].axisValue + "</div>";
          var lines = [];
          var forecastLine = "";
          params.forEach(function (point) {
            if (point.seriesName === "月底预测") {
              return;
            }
            lines.push(point.marker + meta.label + "：" + moneySafe(point.value));
          });
          if (showForecast && forecast) {
            forecastLine =
              "<div style='margin-top:2px;color:" +
              avgColor +
              "'>日均 " +
              moneySafe(forecast.dailyAvg) +
              " · 月底预计 " +
              moneySafe(forecast.projectedTotal) +
              "</div>";
          }
          return head + lines.join("") + forecastLine;
        },
      },
      xAxis: {
        type: "category",
        data: labels,
        boundaryGap: false,
        axisLine: { lineStyle: { color: gridLine } },
        axisTick: { show: false },
        axisLabel: {
          color: textColor,
          // 契约模块四：轴字号 ≤ 11
          fontSize: narrow ? 10 : 11,
          hideOverlap: true,
          interval: "auto",
        },
      },
      yAxis: yAxisList,
      series: seriesList,
      graphic: nonZero.length
        ? []
        : [
            {
              type: "text",
              left: "center",
              top: "middle",
              style: { text: "这段时间还没有收支记录", fill: textColor, fontSize: 12 },
            },
          ],
    };
  }

  function renderTrend(buckets, range) {
    var element = $("chart-trend-main");
    var title = $("chart-trend-title");
    var note = $("chart-trend-note");
    var forecast = monthForecast();
    if (title) {
      title.textContent =
        pageState.period === "month" && forecast ? "本月支出趋势与预测" : "极值趋势";
    }
    if (note) {
      if (forecast && forecast.enabled) {
        // 洞察一句话：已花 / 日均 / 月底预测 / 剩余天数，正文不依赖 hover 就能读懂
        // basis=recent7 说明后端用的是「近 7 个有账日均」且它比已发生日均更低（更稳的口径），
        // 不标出来用户会把「日均」读成「已花 ÷ 已过天数」，对不上账
        var basisNote = forecast.basis === "recent7" ? "（近 7 个有账日均）" : "";
        note.textContent =
          "已花 " +
          moneySafe(forecast.seen) +
          " · 日均" +
          basisNote +
          " " +
          moneySafe(forecast.dailyAvg) +
          " · 按当前节奏月底约 " +
          moneySafe(forecast.projectedTotal) +
          "（还剩 " +
          forecast.remaining +
          " 天）";
        note.classList.add("is-visible");
      } else if (forecast) {
        note.textContent =
          "本月已花 " + moneySafe(forecast.seen) + " · 日均 " + moneySafe(forecast.dailyAvg);
        note.classList.add("is-visible");
      } else {
        note.textContent = (range && range.label) || "";
        note.classList.toggle("is-visible", !!(range && range.label));
      }
    }
    if (!element || typeof window.echarts === "undefined") {
      return;
    }
    if (!pageState.chart) {
      pageState.chart = window.echarts.init(element, null, { renderer: "canvas" });
    }
    pageState.chart.resize();
    pageState.chart.setOption(trendOption(buckets, pageState.series, forecast), true);
  }

  /* ===================== v0.15.5：收支对比 / 累计结余 ===================== */

  /** 统一取色出口：优先 __chartColors()（含 dark 布尔），退回 chartPalette() */
  function chartTokens() {
    if (typeof window.__chartColors === "function") {
      return window.__chartColors() || {};
    }
    if (typeof chartPalette === "function") {
      return chartPalette() || {};
    }
    return {};
  }

  /* =====================================================================
   * v0.16.20（F9）商业级财务洞察层
   * ---------------------------------------------------------------------
   * 数据来源顺序（契约模块二 · 第 5 条）：
   *   1) 优先 B4 新聚合 API：/api/insights/month-trend · month-compare · sankey · category-rank
   *   2) 任一接口 404 / 超时 / 5xx / 结构异常 → 静默回退「本地聚合」。
   *      本地聚合读的是 pageState.records（/api/records 已加载进内存），
   *      与 /api/statistics 同源同口径（同一张 records 表、同样按 uid 过滤、同样排除软删），
   *      但不必再发一次网络请求，所以兜底走本地而不是 /api/statistics。
   *   ⚠️ 待联调：B4 上线后核对本地口径与后端是否逐位一致；不一致以后端为准
   *      （趋势卡的日均 / 月底预测已按「后端有值就用后端值」写好）。
   * ===================================================================== */

  var INSIGHT_URLS = {
    monthTrend: "/api/insights/month-trend",
    monthCompare: "/api/insights/month-compare",
    sankey: "/api/insights/sankey",
    categoryRank: "/api/insights/category-rank",
  };

  var insights = {
    pending: null,
    pendingKey: null,
    // 缓存归属的月份键：翻页 / 换周期后键变了就重新拉，避免「图翻到 11 月、数据还是 12 月」
    key: null,
    monthTrend: null,
    monthCompare: null,
    sankey: null,
    categoryRank: null,
  };

  /** 洞察接口统一口径：全部按「图表当前锚点月」请求（B4 四个端点都支持 ?month=YYYY-MM） */
  function insightMonthKey() {
    return anchorMonthInfo().key;
  }

  /** 窄屏判定：ECharts 的 grid / 字号 / 图例策略跟着它走（契约模块四） */
  function isNarrowScreen() {
    return window.innerWidth <= 768;
  }

  /** 读 CSS 变量（主题令牌唯一真相源），读不到用兜底值 */
  function cssVarSafe(name, fallback) {
    var value = "";
    try {
      value = window.getComputedStyle(document.documentElement).getPropertyValue(name);
    } catch (error) {
      value = "";
    }
    value = String(value || "").trim();
    return value || fallback;
  }

  function round2(value) {
    return Number(Number(value || 0).toFixed(2));
  }

  /** 单个洞察接口：任何失败都返回 null（不 throw，绝不让一张卡拖崩整页） */
  /**
   * 单个洞察接口：任何失败都返回 null（不 throw，绝不让一张卡拖崩整页）。
   * B4 的失败语义（已联调确认）：**HTTP 200 + {ok:false, error, code}**，
   * 不是 500、不是 404 —— 所以判断必须看响应体里的 ok，不能只看 HTTP 状态；
   * 非法参数（如 month=2026-13）也是这条路径，回 null 走本地兜底即可。
   */
  function insightGet(url) {
    var request = typeof window.api === "function" ? window.api : null;
    if (!request) {
      return Promise.resolve(null);
    }
    return request(url)
      .then(function (data) {
        if (!data || data.ok === false || data.error) {
          return null;
        }
        // insufficient 是「数据太少，请前端降级」的正常语义，原样带回去
        return data;
      })
      .catch(function () {
        // 404（旧后端）/ 超时 / 5xx：静默降级
        return null;
      });
  }

  /**
   * 一次拉齐 4 个洞察接口并按锚点月缓存。
   * 每个请求都带 ?month=YYYY-MM —— 少带这个参数会让「翻到 11 月」的页面拿到 12 月的数据
   * （首轮联调就踩到了：卡片标题是 11 月、桑基里却是 12 月的账户）。
   *
   * v0.16.25（U10）：加「请求代际」。
   * 快速连点 10→11→12 时会同时存在多个在途请求，先发的 10 月响应可能后落地，
   * 把 12 月的缓存整个覆盖掉 —— 之后任何一次重绘都会拿 10 月的数据画 12 月的卡片
   * （用户看到的就是「切了月份，数字一直不变」）。
   * 现在只有「最后一次发起的请求」允许写缓存，过期响应一律丢弃。
   */
  function loadInsights(force) {
    var key = insightMonthKey();
    if (!force && insights.key === key) {
      return Promise.resolve(insights);
    }
    if (insights.pending && insights.pendingKey === key) {
      return insights.pending;
    }
    pageState.insightGeneration = (pageState.insightGeneration || 0) + 1;
    var generation = pageState.insightGeneration;
    insights.pendingKey = key;
    insights.pending = Promise.all([
      insightGet(INSIGHT_URLS.monthTrend + "?month=" + key),
      insightGet(INSIGHT_URLS.monthCompare + "?month=" + key),
      insightGet(INSIGHT_URLS.sankey + "?month=" + key),
      insightGet(INSIGHT_URLS.categoryRank + "?month=" + key),
    ])
      .then(function (results) {
        // 过期响应（已经有更新的请求发出去了）直接丢掉，不覆盖缓存
        if (generation !== pageState.insightGeneration) {
          return insights;
        }
        insights.monthTrend = results[0];
        insights.monthCompare = results[1];
        insights.sankey = results[2];
        insights.categoryRank = results[3];
        insights.key = key;
        insights.pending = null;
        insights.pendingKey = null;
        return insights;
      })
      .catch(function () {
        if (generation === pageState.insightGeneration) {
          insights.key = key;
          insights.pending = null;
          insights.pendingKey = null;
        }
        return insights;
      });
    return insights.pending;
  }

  /**
   * 渲染前确保「当前锚点月」的洞察数据已就位：
   * 已经对上了就同步返回（正常重绘零开销）；没对上就异步补一次，回来再整体重绘一次。
   * 不在同步渲染路径里 await，避免翻页时整页卡住。
   *
   * v0.16.25（U10）：回写后必须两个条件同时成立才重绘 ——
   * ① 页面仍停在发起请求的那个月（否则是过期响应）；② 缓存确实已经是这个月的
   * （否则被代际保护丢掉过，重绘等于用旧数据再画一遍，会永远卡住）。
   */
  function ensureInsights() {
    var key = insightMonthKey();
    if (insights.key === key || pageState.insightFetchingKey === key) {
      return;
    }
    pageState.insightFetchingKey = key;
    loadInsights(false).then(function () {
      if (pageState.insightFetchingKey === key) {
        pageState.insightFetchingKey = null;
      }
      if (insightMonthKey() === key && insights.key === key) {
        renderAll();
      }
    });
  }

  /** 当前锚点所在月：{year, month(0-11), key("YYYY-MM"), days, elapsed, prefix} */
  function anchorMonthInfo() {
    var anchor = pageState.anchor || new Date();
    var year = anchor.getFullYear();
    var month = anchor.getMonth();
    var now = new Date();
    var isCurrent = year === now.getFullYear() && month === now.getMonth();
    return {
      year: year,
      month: month,
      key: year + "-" + pad2(month + 1),
      prefix: year + "-" + pad2(month + 1) + "-",
      label: year + " 年 " + (month + 1) + " 月",
      days: new Date(year, month + 1, 0).getDate(),
      elapsed: isCurrent ? now.getDate() : new Date(year, month + 1, 0).getDate(),
      isCurrent: isCurrent,
    };
  }

  /**
   * 本月每日支出（本地兜底口径）。返回逐日序列 + 已发生合计 + 日均 + 月底预测。
   * 预测公式：已发生日均 × 本月天数 —— 与 B4 /api/insights/month-trend 的 projectedTotal 同式，
   * 保证「后端接上 / 没接上」两种状态下列训练出来的虚线终点不会打架。
   */
  function monthTrendLocal(info) {
    var meta = info || anchorMonthInfo();
    var perDay = [];
    var i;
    for (i = 1; i <= meta.days; i += 1) {
      perDay.push({ day: i, amount: 0 });
    }
    countedRecords(pageState.records).forEach(function (record) {
      if (!record || record.type !== "expense") {
        return;
      }
      var text = recordDateText(record);
      if (!text || text.slice(0, 7) !== meta.key.slice(0, 7)) {
        return;
      }
      var day = Number(text.slice(8, 10));
      var slot = perDay[day - 1];
      if (slot) {
        slot.amount += Math.abs(Number(record.amount || 0));
      }
    });
    var elapsed = Math.max(1, Math.min(meta.elapsed, meta.days));
    var seen = 0;
    for (i = 0; i < elapsed; i += 1) {
      seen += perDay[i].amount;
    }
    perDay.forEach(function (item) {
      item.amount = round2(item.amount);
    });
    var elapsedAvg = seen / elapsed;
    // 与 B4 /api/insights/month-trend 的口径对拍（2026-12-08 联调确认）：
    // 当月 dailyAvg 取 min(已发生日均, 近 7 个「有账日」日均)，近 7 样本 >=3 天才启用；
    // 网络不通时本地兜底也按同一规则算，否则同一页面「接口在线 / 离线」两个数字会不一样。
    var recentSum = 0;
    var recentDays = 0;
    for (i = Math.max(0, elapsed - 7); i < elapsed; i += 1) {
      if (perDay[i].amount > 0) {
        recentSum += perDay[i].amount;
        recentDays += 1;
      }
    }
    var recent7Avg = recentDays >= 3 ? recentSum / recentDays : 0;
    var dailyAvg = elapsedAvg;
    var basis = "elapsed";
    if (recent7Avg > 0 && recent7Avg < elapsedAvg) {
      dailyAvg = recent7Avg;
      basis = "recent7";
    }
    return {
      series: perDay,
      days: meta.days,
      elapsed: elapsed,
      seen: round2(seen),
      recent7Avg: round2(recent7Avg),
      basis: basis,
      dailyAvg: round2(dailyAvg),
      projectedTotal: round2(dailyAvg * meta.days),
    };
  }

  /**
   * 趋势卡的预测上下文。只在「月」维度 + 当前自然月启用：
   * 历史月份是完整数据，标一条「预测」反而误导。
   * 日均 / 月底总额优先用后端值（B4 就绪即自动切换），缺失时用本地兜底。
   */
  function monthForecast() {
    if (pageState.period !== "month") {
      return null;
    }
    var meta = anchorMonthInfo();
    if (!meta.isCurrent) {
      return null;
    }
    var local = monthTrendLocal(meta);
    var remote = insights.monthTrend || {};
    var remoteAvg = Number(remote.dailyAvg);
    var remoteProjected = Number(remote.projectedTotal);
    var dailyAvg = isFinite(remoteAvg) && remoteAvg > 0 ? remoteAvg : local.dailyAvg;
    var projectedTotal =
      isFinite(remoteProjected) && remoteProjected > 0 ? remoteProjected : local.projectedTotal;
    var remaining = local.days - local.elapsed;
    return {
      source: isFinite(remoteAvg) && remoteAvg > 0 ? "api" : "local",
      // 预测依据：后端会明确告诉用了哪个口径（elapsed / recent7 / empty），没有就用本地判定的
      basis: remote.forecastBasis || local.basis,
      dailyAvg: round2(dailyAvg),
      projectedTotal: round2(projectedTotal),
      seen: local.seen,
      days: local.days,
      elapsed: local.elapsed,
      remaining: remaining,
      todayIndex: local.elapsed - 1,
      // 月底倒数 >= 1 天才画得出「从今天延伸出去」的虚线；最后一天只剩单点，直接不画
      enabled: remaining >= 1,
    };
  }

  /* v0.16.20（F9）：compareBarWidth 随「柱数 == 周期桶数」一起下线。
     对比卡固定 6 个月，柱宽直接在 compareOption 里按 6 桶算（18px） */

  function amountAxisLabel(value) {
    return Math.abs(value) >= 10000 ? value / 10000 + "w" : String(value);
  }

  function emptyGraphic(text, color) {
    return [
      {
        type: "text",
        left: "center",
        top: "middle",
        style: { text: text, fill: color, fontSize: 12 },
      },
    ];
  }

  /* ================= v0.16.20（F9）：近 6 个月收支对比（同环比） ================= */

  /**
   * 后端 /api/insights/month-compare 结构尚未最终定稿（B4 并行开发），
   * 这里做宽松归一化：接受数组本体或 months / items / series / list 任一包裹，
   * 每项认 month / ym / label 作为年月键，income / expense 作为金额。
   * 归一化不出 6 个月就直接返回 null（→ 走本地聚合兜底）。
   */
  function normalizeMonthCompare(remote) {
    if (!remote || remote.insufficient === true) {
      return null;
    }
    var list = null;
    if (Array.isArray(remote)) {
      list = remote;
    } else if (remote && typeof remote === "object") {
      ["months", "items", "series", "list", "data"].some(function (key) {
        if (Array.isArray(remote[key])) {
          list = remote[key];
          return true;
        }
        return false;
      });
    }
    if (!Array.isArray(list) || list.length < 2) {
      return null;
    }
    var map = {};
    list.forEach(function (item) {
      if (!item) {
        return;
      }
      var raw = String(item.month || item.ym || item.label || item.date || "");
      var match = raw.match(/^(\d{4})-(\d{1,2})/);
      var key = match ? match[1] + "-" + pad2(Number(match[2])) : "";
      if (!key) {
        return;
      }
      map[key] = {
        income: Math.abs(Number(item.income || 0)),
        expense: Math.abs(Number(item.expense || 0)),
      };
    });
    return Object.keys(map).length >= 2 ? map : null;
  }

  /**
   * 近 6 个月桶（含当期，往前推 5 个月）：以图表当前锚点月为基准，
   * 这样「上一期 / 下一期」翻页时这张卡也跟着走，而不是永远钉在今天。
   */
  function sixMonthBuckets() {
    var anchor = pageState.anchor || new Date();
    var base = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
    var list = [];
    var i;
    for (i = 5; i >= 0; i -= 1) {
      var day = shiftMonthClamped(base, -i);
      list.push({
        key: day.getFullYear() + "-" + pad2(day.getMonth() + 1),
        label: day.getMonth() + 1 + "月",
        year: day.getFullYear(),
        // 跨年时把年份露出来，避免「12月 1月」看不出跨了年
        fullLabel: day.getFullYear() + "-" + pad2(day.getMonth() + 1),
        income: 0,
        expense: 0,
        net: 0,
      });
    }
    var lookup = {};
    list.forEach(function (bucket) {
      lookup[bucket.key] = bucket;
    });
    countedRecords(pageState.records).forEach(function (record) {
      if (!record || (record.type !== "expense" && record.type !== "income")) {
        return;
      }
      var text = recordDateText(record);
      if (!text) {
        return;
      }
      var bucket = lookup[text.slice(0, 7)];
      if (!bucket) {
        return;
      }
      var amount = Math.abs(Number(record.amount || 0));
      if (record.type === "income") {
        bucket.income += amount;
      } else {
        bucket.expense += amount;
      }
    });
    // 远端数据优先：接口已按 ?month=锚点月 请求，缓存键对得上就说明这批数据是这一页的
    var remote = insights.key === insightMonthKey() ? normalizeMonthCompare(insights.monthCompare) : null;
    if (remote) {
      list.forEach(function (bucket) {
        var hit = remote[bucket.key];
        if (hit) {
          bucket.income = hit.income;
          bucket.expense = hit.expense;
        }
      });
    }
    list.forEach(function (bucket) {
      bucket.income = round2(bucket.income);
      bucket.expense = round2(bucket.expense);
      bucket.net = round2(bucket.income - bucket.expense);
    });
    return { buckets: list, fromApi: !!remote };
  }

  /**
   * 近 6 个月 收入 vs 支出 双柱。
   * 超支月份（支出 > 收入）的支出柱换「警示红」：国内看涨用红，这里借「红=告警」的语感
   * 表达「这个月花超了」，同时柱顶标「超支」，不依赖颜色单通道传达信息（无障碍）。
   */
  function compareOption(buckets) {
    var palette = chartTokens();
    var textColor = palette.text || "#475569";
    var strongColor = palette.strong || "#1e293b";
    var gridLine = palette.line || "#e6ebf2";
    var incomeColor = seriesColor("income");
    var expenseColor = seriesColor("expense");
    // 警示色：走 --color-expense-strong（浅色 #b91c1c / 深色 #fca5a5），两档都与卡片底 ≥4.5:1
    var warnColor = cssVarSafe("--color-expense-strong", "#b91c1c");
    var narrow = isNarrowScreen();
    var barWidth = buckets.length <= 6 ? 18 : 12;

    var labels = buckets.map(function (bucket) {
      return bucket.label;
    });
    var overFlags = buckets.map(function (bucket) {
      return bucket.expense > 0 && bucket.expense > bucket.income;
    });
    var incomeValues = buckets.map(function (bucket) {
      return bucket.income;
    });
    var expenseValues = buckets.map(function (bucket) {
      return bucket.expense;
    });
    var hasData = buckets.some(function (bucket) {
      return bucket.income > 0 || bucket.expense > 0;
    });
    // 环比：本月支出 vs 上月支出（第一个月没有上月，给 null 不显示）
    var momValues = buckets.map(function (bucket, index) {
      if (index === 0) {
        return null;
      }
      var prev = buckets[index - 1];
      if (!(prev.expense > 0)) {
        return null;
      }
      return round2(((bucket.expense - prev.expense) / prev.expense) * 100);
    });

    return {
      animationDuration: 520,
      legend: {
        data: ["收入", "支出"],
        top: 0,
        right: narrow ? 0 : 4,
        itemWidth: 10,
        itemHeight: 10,
        itemGap: narrow ? 10 : 14,
        icon: "roundRect",
        // 图例贴顶右，和标题同一行；窄屏缩到 10px 防换行叠字
        textStyle: { color: textColor, fontSize: narrow ? 10 : 11 },
      },
      grid: {
        left: narrow ? 4 : 12,
        right: narrow ? 8 : 16,
        top: narrow ? 30 : 34,
        bottom: 4,
        containLabel: true,
      },
      tooltip: {
        trigger: "axis",
        backgroundColor: palette.surface || "#ffffff",
        borderColor: gridLine,
        borderWidth: 1,
        textStyle: { color: strongColor, fontSize: 12 },
        axisPointer: { type: "shadow" },
        formatter: function (params) {
          if (!params || !params.length) {
            return "";
          }
          var income = 0;
          var expense = 0;
          var lines = [
            "<div style='font-weight:600;margin-bottom:4px'>" + params[0].axisValue + "</div>",
          ];
          params.forEach(function (point) {
            var value = Number(point.value || 0);
            if (point.seriesName === "收入") {
              income = value;
            } else if (point.seriesName === "支出") {
              expense = value;
            }
            lines.push(point.marker + point.seriesName + "：" + moneySafe(value));
          });
          var index = params[0].dataIndex;
          var mom = momValues[index];
          lines.push(
            "<div style='margin-top:2px;color:" +
              textColor +
              "'>结余：" +
              moneySafe(round2(income - expense)) +
              (mom === null || mom === undefined
                ? ""
                : "　支出环比：" + (mom > 0 ? "↑ " : mom < 0 ? "↓ " : "") + Math.abs(mom) + "%") +
              "</div>"
          );
          return lines.join("");
        },
      },
      xAxis: {
        type: "category",
        data: labels,
        axisLine: { lineStyle: { color: gridLine } },
        axisTick: { show: false },
        axisLabel: {
          color: textColor,
          fontSize: narrow ? 10 : 11,
          hideOverlap: true,
          interval: 0,
        },
      },
      yAxis: {
        type: "value",
        splitLine: { lineStyle: { color: gridLine, type: "dashed" } },
        axisLabel: {
          color: textColor,
          fontSize: narrow ? 10 : 11,
          formatter: amountAxisLabel,
        },
      },
      series: [
        {
          name: "收入",
          type: "bar",
          data: incomeValues,
          barMaxWidth: barWidth,
          barGap: "18%",
          barCategoryGap: "34%",
          itemStyle: { color: incomeColor, borderRadius: [3, 3, 0, 0] },
          emphasis: { focus: "series" },
        },
        {
          name: "支出",
          type: "bar",
          data: expenseValues.map(function (value, index) {
            if (!overFlags[index]) {
              return value;
            }
            return {
              value: value,
              itemStyle: { color: warnColor, borderRadius: [3, 3, 0, 0] },
            };
          }),
          barMaxWidth: barWidth,
          itemStyle: { color: expenseColor, borderRadius: [3, 3, 0, 0] },
          // 超支月份在柱顶标「超支」：颜色之外再加一层文字信号
          label: {
            show: true,
            position: "top",
            distance: 2,
            fontSize: narrow ? 9 : 10,
            fontWeight: 600,
            color: warnColor,
            formatter: function (params) {
              return overFlags[params.dataIndex] ? "超支" : "";
            },
          },
          emphasis: { focus: "series" },
        },
      ],
      graphic: hasData ? [] : emptyGraphic("近 6 个月还没有收支记录", textColor),
    };
  }

  /**
   * 累计结余折线：周期内逐桶累加 (收入 - 支出)。
   * 末值恒等于「该周期收入合计 - 支出合计」，与顶部总览卡片的结余同源。
   */
  function cumulativeOption(buckets) {
    var palette = chartTokens();
    var textColor = palette.text || "#475569";
    var strongColor = palette.strong || "#1e293b";
    var gridLine = palette.line || "#e6ebf2";
    var netColor = seriesColor("net");
    var chartDark = palette.dark === true;

    var labels = [];
    var values = [];
    var running = 0;
    buckets.forEach(function (bucket) {
      labels.push(bucket.label);
      running += bucket.income - bucket.expense;
      // 每桶只对齐到分，不做中间截断：末值不会被逐步取整拉开
      values.push(Number(running.toFixed(2)));
    });
    var lastValue = values.length ? values[values.length - 1] : 0;
    var hasData = buckets.some(function (bucket) {
      return bucket.income > 0 || bucket.expense > 0;
    });

    return {
      animationDuration: 520,
      // 右侧留白给末点 endLabel，避免金额贴着画布边缘被裁掉
      grid: { left: 12, right: 74, top: 26, bottom: 6, containLabel: true },
      tooltip: {
        trigger: "axis",
        backgroundColor: palette.surface || "#ffffff",
        borderColor: gridLine,
        borderWidth: 1,
        textStyle: { color: strongColor, fontSize: 12 },
        axisPointer: { type: "line", lineStyle: { color: gridLine, type: "dashed" } },
        formatter: function (params) {
          if (!params || !params.length) {
            return "";
          }
          var point = params[0];
          var bucket = buckets[point.dataIndex] || { income: 0, expense: 0, net: 0 };
          return (
            "<div style='font-weight:600;margin-bottom:4px'>" +
            point.axisValue +
            "</div>" +
            "当期结余：" +
            moneySafe(bucket.net) +
            "<div style='margin-top:2px;color:" +
            textColor +
            "'>累计结余：" +
            moneySafe(point.value) +
            "</div>"
          );
        },
      },
      xAxis: {
        type: "category",
        data: labels,
        boundaryGap: false,
        axisLine: { lineStyle: { color: gridLine } },
        axisTick: { show: false },
        axisLabel: {
          color: textColor,
          fontSize: 11,
          hideOverlap: true,
          interval: "auto",
        },
      },
      yAxis: {
        type: "value",
        splitLine: { lineStyle: { color: gridLine, type: "dashed" } },
        axisLabel: {
          color: textColor,
          fontSize: 11,
          formatter: amountAxisLabel,
        },
      },
      series: [
        {
          name: "累计结余",
          type: "line",
          smooth: 0.28,
          showSymbol: true,
          symbol: "circle",
          symbolSize: 5,
          data: values,
          lineStyle: { width: 2.4, color: netColor },
          itemStyle: {
            color: netColor,
            borderColor: palette.surface || "#ffffff",
            borderWidth: 1.5,
          },
          areaStyle: {
            color: {
              type: "linear",
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: hexToRgba(netColor, chartDark ? 0.26 : 0.24) },
                { offset: 1, color: hexToRgba(netColor, chartDark ? 0.01 : 0.02) },
              ],
            },
          },
          markLine: {
            silent: true,
            symbol: "none",
            lineStyle: { type: "dashed", width: 1.2, color: gridLine },
            label: {
              show: true,
              position: "insideEndTop",
              color: textColor,
              fontSize: 10,
              formatter: "0",
            },
            data: [{ yAxis: 0 }],
          },
          // 末点直接标金额；负结余走支出红，正结余走收入绿
          endLabel: {
            show: true,
            distance: 6,
            fontSize: 10.5,
            fontWeight: 600,
            color: lastValue < 0 ? seriesColor("expense") : seriesColor("income"),
            formatter: function (params) {
              return moneySafe(params.value);
            },
          },
          emphasis: { focus: "series" },
        },
      ],
      graphic: hasData ? [] : emptyGraphic("这段时间还没有收支记录", textColor),
    };
  }

  function renderCompare() {
    var element = $("chart-compare-main");
    var sub = $("chart-compare-sub");
    var note = $("chart-compare-note");
    var result = sixMonthBuckets();
    var buckets = result.buckets;
    if (sub) {
      sub.textContent = "近 6 个月";
    }
    if (note) {
      var overCount = 0;
      var netSum = 0;
      buckets.forEach(function (bucket) {
        netSum += bucket.expense;
        if (bucket.expense > 0 && bucket.expense > bucket.income) {
          overCount += 1;
        }
      });
      if (netSum > 0) {
        note.textContent = overCount
          ? "其中 " + overCount + " 个月支出超过收入（红色柱）"
          : "近 6 个月都没有超支，节奏很稳";
        note.classList.add("is-visible");
      } else {
        note.textContent = "";
        note.classList.remove("is-visible");
      }
    }
    if (!element || typeof window.echarts === "undefined") {
      return;
    }
    if (!pageState.compareChart) {
      pageState.compareChart = window.echarts.init(element, null, { renderer: "canvas" });
    }
    pageState.compareChart.resize();
    pageState.compareChart.setOption(compareOption(buckets), true);
  }

  /* ===================== v0.15.4：分类占比环形图 ===================== */

  /**
   * 本期支出按一级分类（record.category）聚合：降序取前 8，其余并「其他」，
   * 最多 9 片。只认 date 落在 range 内的 expense，金额一律取正数的绝对值求和。
   */
  function categorySlices(records, range) {
    var startIso = isoDate(range.start);
    var endIso = isoDate(range.end);
    var groups = {};
    var total = 0;
    // X1 收口：分类占比同样只算「计入统计」的账（与汇总表 / 后端分类统计同口径）
    countedRecords(records).forEach(function (record) {
      if (!record || record.type !== "expense") { return; }
      var dateText = recordDateText(record);
      if (!dateText || dateText < startIso || dateText > endIso) { return; }
      var name = String(record.category || "未分类").trim() || "未分类";
      var amount = Math.abs(Number(record.amount || 0));
      groups[name] = (groups[name] || 0) + amount;
      total += amount;
    });
    var list = Object.keys(groups).map(function (name) {
      return { name: name, value: Number(groups[name].toFixed(2)) };
    });
    list.sort(function (a, b) { return b.value - a.value; });
    if (list.length > 8) {
      var head = list.slice(0, 7);
      var rest = list.slice(7).reduce(function (sum, item) { return sum + item.value; }, 0);
      // 前 7 名里可能本来就有一个真实分类叫「其他」，必须并进去，避免图例出现两个「其他」
      var existing = -1;
      for (var i = 0; i < head.length; i += 1) {
        if (head[i].name === "其他") { existing = i; break; }
      }
      if (existing >= 0) {
        head[existing] = { name: "其他", value: Number((head[existing].value + rest).toFixed(2)) };
        list = head;
      } else {
        list = head.concat([{ name: "其他", value: Number(rest.toFixed(2)) }]);
      }
    }
    return { list: list, total: Number(total.toFixed(2)) };
  }

  /** 分类色板：直接复用 script.js 的 pieColors()（内部走 __chartColors()），切主题会变。 */
  function categoryColors(count) {
    var palette = [];
    if (typeof window.pieColors === "function") {
      try { palette = window.pieColors() || []; } catch (error) { palette = []; }
    }
    if (!palette.length) {
      var tokens = chartTokens();
      palette = [tokens.expense, tokens.brand, tokens.transfer].filter(Boolean);
    }
    var result = [];
    for (var i = 0; i < count; i += 1) {
      result.push(palette[i % palette.length]);
    }
    return result;
  }

  /**
   * U3（2026-12-08）：分类占比 option。两种形态共用一个 ECharts 实例：
   *   - pageState.categoryMode === "pie"（默认）：标准实心饼图，扇区标签「分类 ¥金额 (占比%)」；
   *   - "donut"：原始环形图（中心「本期支出合计」），保留旧观感。
   * 数据链路不变：仍吃 categorySlices() 的本地聚合结果（B4 category-rank 只供一句话洞察）。
   * 窄屏（<=768）饼图隐藏扇区标签、改由底部滚动图例承接，避免长标签溢出画布。
   */
  function categoryOption(result) {
    var palette = chartTokens();
    var textColor = palette.text || "#475569";
    var strongColor = palette.strong || "#1e293b";
    var surfaceColor = palette.surface || "#ffffff";
    var hasData = result.list.length > 0 && result.total > 0;
    var isPie = pageState.categoryMode !== "donut";
    var narrow = isNarrowScreen();
    var colors = categoryColors(result.list.length);
    var data = result.list.map(function (item, index) {
      return { name: item.name, value: item.value, itemStyle: { color: colors[index] } };
    });
    // 扇区 / tooltip 文案：分类 + 金额 + 占比。params.percent 由 ECharts 给出，
    // 测试或极端场景可能只给 name/value —— 这里始终用 value/total 自己算，口径唯一。
    function slicePct(params) {
      if (result.total > 0) {
        return ((Number(params.value || 0) / result.total) * 100).toFixed(1);
      }
      return "0.0";
    }
    function labelText(params) {
      return params.name + " ¥" + moneySafe(params.value).replace(/^¥/, "") + " (" + slicePct(params) + "%)";
    }
    var series = [
      {
        type: "pie",
        name: "分类占比",
        radius: isPie ? (narrow ? "62%" : "66%") : ["42%", "66%"],
        center: ["50%", isPie ? "46%" : "50%"],
        avoidLabelOverlap: true,
        // 饼图（宽屏）显示「分类 ¥金额 (占比%)」；窄屏与环形图隐藏标签，靠图例 + tooltip
        label: isPie && !narrow
          ? { show: true, color: textColor, fontSize: 11, formatter: labelText }
          : { show: false },
        labelLine: isPie && !narrow ? { show: true, length: 10, length2: 8 } : { show: false },
        itemStyle: { borderColor: surfaceColor, borderWidth: 2 },
        emphasis: {
          scale: true,
          scaleSize: isPie ? 6 : 4,
          label: isPie && !narrow ? { show: true, fontWeight: 700 } : { show: false },
        },
        data: data,
      },
    ];
    return {
      backgroundColor: "transparent",
      color: colors,
      tooltip: {
        trigger: "item",
        formatter: function (params) {
          return params.name + " · " + moneySafe(params.value) + " · " + slicePct(params) + "%";
        },
      },
      // 图例移到底部、饼图居中：避免左右分栏时 graphic 文字定位偏移压到圆环
      legend: hasData
        ? {
            type: "scroll",
            orient: "horizontal",
            left: "center",
            bottom: 0,
            itemWidth: 10,
            itemHeight: 10,
            itemGap: 12,
            textStyle: { color: textColor, fontSize: 11 },
            data: result.list.map(function (item) { return item.name; }),
          }
        : { show: false },
      graphic: hasData
        ? isPie
          ? [
              // 实心饼图没有中心孔，合计放到图上方一行，信息不丢
              {
                type: "text", left: "center", top: 0,
                style: { text: "本期支出合计 " + moneySafe(result.total), fill: strongColor, fontSize: 12, fontWeight: 700, textAlign: "center" },
              },
            ]
          : [
              {
                type: "text", left: "center", top: "42%",
                style: { text: "本期支出合计", fill: textColor, fontSize: 11, textAlign: "center" },
              },
              {
                type: "text", left: "center", top: "51%",
                style: { text: moneySafe(result.total), fill: strongColor, fontSize: 16, fontWeight: 700, textAlign: "center" },
              },
            ]
        : emptyGraphic("这段时间还没有支出记录", textColor),
      series: series,
    };
  }

  /**
   * 分类卡的一句话洞察：TOP1 分类 + 前三合计占比。
   * 优先用 B4 /api/insights/category-rank（已联调，返回 {items:[{category,amount,percent,rank}]}），
   * 锚点月与接口月份不一致或接口失败时，用本地聚合结果（同一份 records，口径一致）。
   */
  function categoryInsight(result, range) {
    var meta = anchorMonthInfo();
    var remote = insights.categoryRank;
    var items = null;
    if (
      remote &&
      remote.insufficient !== true &&
      Array.isArray(remote.items) &&
      remote.items.length &&
      (!remote.month || remote.month === meta.key)
    ) {
      items = remote.items.map(function (item) {
        return {
          name: String(item.category || "未分类"),
          value: round2(item.amount),
          percent: Number(item.percent || 0),
        };
      });
    }
    if (!items) {
      if (!result.list.length || !(result.total > 0)) {
        return "";
      }
      items = result.list.map(function (item) {
        return {
          name: item.name,
          value: item.value,
          percent: round2((item.value / result.total) * 100),
        };
      });
    }
    if (!items.length) {
      return "";
    }
    var top = items[0];
    var headShare = items
      .slice(0, 3)
      .reduce(function (sum, item) {
        return sum + item.percent;
      }, 0);
    var text = "TOP1 " + top.name + " " + moneySafe(top.value) + "（" + top.percent + "%）";
    if (items.length > 1) {
      text += " · 前三类合计 " + Math.round(headShare) + "%";
    }
    return text;
  }

  function renderCategory(range) {
    var element = $("chart-category-main");
    var sub = $("chart-category-sub");
    var note = $("chart-category-note");
    if (sub) {
      sub.textContent = (range && range.label) || "";
    }
    var result = categorySlices(pageState.records || [], range);
    if (note) {
      var text = categoryInsight(result, range);
      note.textContent = text;
      note.classList.toggle("is-visible", !!text);
    }
    if (!element || typeof window.echarts === "undefined") {
      return;
    }
    if (!pageState.categoryChart) {
      pageState.categoryChart = window.echarts.init(element, null, { renderer: "canvas" });
    }
    pageState.categoryChart.resize();
    pageState.categoryChart.setOption(categoryOption(result), true);
  }

  function renderCumulative(buckets) {
    var element = $("chart-cumulative-main");
    var badge = $("chart-cumulative-end");
    var totals = totalsOf(buckets);
    if (badge) {
      badge.textContent = "期末累计 " + moneySafe(totals.net);
      badge.classList.toggle("is-negative", totals.net < 0);
      badge.classList.toggle("is-positive", totals.net > 0);
    }
    if (!element || typeof window.echarts === "undefined") {
      return;
    }
    if (!pageState.cumulativeChart) {
      pageState.cumulativeChart = window.echarts.init(element, null, { renderer: "canvas" });
    }
    pageState.cumulativeChart.resize();
    pageState.cumulativeChart.setOption(cumulativeOption(buckets), true);
  }

  /* ============ A2（2026-12-13）：总资产变化（资产维度，不是「累计结余」的收支累计） ============
   * 口径差别（别和上一张卡混用）：
   *   累计结余 = 周期内 (收入 - 支出) 的累计，末值 = 本期结余，只回答「这段时间赚了多少」；
   *   总资产   = 全部账户「可用资金 + 持仓市值」的合计，回答「账上现在有多少」。
   * 数据来源：**账单记录反推**（holdings_daily_snapshot 线上只存了最近 4 天，画不出曲线）：
   *   1) 从 state.accounts 的当前价值（accountTotalValue = 可用资金 + 持仓市值）出发；
   *   2) 记录按日期升序排好（同日按 id 升序 = 记账先后），再**倒序回放**；
   *   3) 每笔按与 script.js reverseBalanceEffects() 完全相同的规则把影响还原掉；
   *   4) 每条记录时刻的全部账户合计 = 该时点总资产。
   * 已知近似（与账单列表的「余额」同源同病，不算回归）：
   *   · 持仓市值无法反推，按「当前市值」恒定计入 → 历史段里不含浮盈浮亏；
   *   · 借贷 / 还款没有账单行，跨过借贷日期时会有小额误差。
   * 只读 state.accounts 与 pageState.records，**不改** script.js 的
   * balanceSnapshots / reverseBalanceEffects / accountTotalValue。
   */

  /** 主货币金额文案：多币种开着就用它的符号（formatWith），否则退回全站 money()（¥） */
  function assetMoney(value) {
    var cur = window.__curV028;
    if (cur && cur.P && cur.P.enabled && typeof cur.formatWith === "function") {
      return cur.formatWith(value, cur.P.primary);
    }
    return moneySafe(value);
  }

  /** 账户原币代码：空值 / 脏值一律按 CNY（与后端 _v027_clean_currency 的兜底一致） */
  function accountCurrencyCode(account) {
    var code = String((account && account.currency) || "CNY").toUpperCase();
    return /^[A-Z]{3}$/.test(code) ? code : "CNY";
  }

  /** 账户对外可见总额 = 可用资金 + 持仓市值；优先复用 script.js 的 accountTotalValue */
  function accountCurrentValue(account) {
    if (typeof window.accountTotalValue === "function") {
      return Number(window.accountTotalValue(account) || 0);
    }
    if (!account) {
      return 0;
    }
    return round2(Number(account.balance || 0) + Number(account.market_value || 0));
  }

  /** 原币 → 主货币折算率。rateFor 返回 null = 汇率拿不到：**跳过该账户、绝不按 1 硬算** */
  function accountRateTo(code) {
    var cur = window.__curV028;
    if (cur && typeof cur.rateFor === "function") {
      var rate = cur.rateFor(code);
      if (rate == null) {
        return null;
      }
      var value = Number(rate);
      return isFinite(value) && value > 0 ? value : null;
    }
    // 多币种模块没加载：只有 CNY 能确定是 1:1，其它币种一律不猜
    return code === "CNY" ? 1 : null;
  }

  /** 与 script.js reverseBalanceEffects() 同规则（本文件自带一份，不依赖 script.js 的实现） */
  function reverseAssetEffects(values, record) {
    if (!record) {
      return;
    }
    var own = Object.prototype.hasOwnProperty;
    var amount = Number(record.amount || 0);
    var account = record.account;
    if (record.type === "expense") {
      if (own.call(values, account)) {
        values[account] += amount;
      }
    } else if (record.type === "income") {
      if (own.call(values, account)) {
        values[account] -= amount;
      }
    } else if (record.type === "transfer") {
      if (own.call(values, account)) {
        values[account] += amount + Number(record.fee || 0);
      }
      if (record.to_account && own.call(values, record.to_account)) {
        values[record.to_account] -= amount;
      }
    }
  }

  /** 图表页的记录全集：与既有卡片同源（pageState.records），兜底 state.allRecords */
  function assetRecords() {
    if (Array.isArray(pageState.records) && pageState.records.length) {
      return pageState.records;
    }
    try {
      if (typeof state !== "undefined" && state && Array.isArray(state.allRecords)) {
        return state.allRecords;
      }
    } catch (error) {
      return [];
    }
    return [];
  }

  /**
   * 总资产时间序列。
   * 日期聚合口径：**同日多笔取「该日最后一笔之后」的总资产**（不是日均、也不是首笔）——
   * 用户看「今天资产多少」问的是当天过完账之后的余额。
   * 返回 { labels:["YYYY-MM-DD"], values:[number], missingCodes:["USD"], accountCount:n }
   */
  function assetTrendSeries() {
    var accounts = [];
    try {
      if (typeof state !== "undefined" && state && Array.isArray(state.accounts)) {
        accounts = state.accounts;
      }
    } catch (error) {
      accounts = [];
    }

    var values = {}; // 账户名 -> 当前「可用资金 + 持仓市值」（原币，随反推逐笔还原）
    var rates = {}; // 账户名 -> 折算率（原币 -> 主货币）
    var counted = 0;
    var missingCodes = [];
    var seenMissing = {};

    accounts.forEach(function (account) {
      if (!account || !account.name) {
        return;
      }
      var code = accountCurrencyCode(account);
      var rate = accountRateTo(code);
      if (rate == null) {
        if (!seenMissing[code]) {
          seenMissing[code] = true;
          missingCodes.push(code);
        }
        return;
      }
      values[account.name] = accountCurrentValue(account);
      rates[account.name] = rate;
      counted += 1;
    });

    var labels = [];
    var series = [];
    if (!counted) {
      return { labels: labels, values: series, missingCodes: missingCodes, accountCount: 0 };
    }

    var totalNow = function () {
      var sum = 0;
      Object.keys(values).forEach(function (name) {
        sum += values[name] * rates[name];
      });
      // 每次都收敛到分：账户多 + 汇率乘除，浮点误差会漂到末位
      return round2(sum);
    };

    var records = assetRecords().slice().sort(function (a, b) {
      var left = recordDateText(a);
      var right = recordDateText(b);
      if (left !== right) {
        return left < right ? -1 : 1;
      }
      return Number((a && a.id) || 0) - Number((b && b.id) || 0);
    });

    var lastDate = "";
    for (var index = records.length - 1; index >= 0; index -= 1) {
      var record = records[index];
      var day = recordDateText(record);
      if (day && day !== lastDate) {
        // 此刻 values 恰好是「该日最后一笔之后」的状态：先取值，再还原这一笔
        lastDate = day;
        labels.push(day);
        series.push(totalNow());
      }
      reverseAssetEffects(values, record);
    }

    // 回放是「从最新往最早」走的，这里翻成正序（x 轴时间从左到右递增）
    labels.reverse();
    series.reverse();

    return {
      labels: labels,
      values: series,
      missingCodes: missingCodes,
      accountCount: counted,
    };
  }

  /** 总资产折线：风格对齐 cumulativeOption（同 grid / 轴 / 渐变面积 / 末点金额） */
  function assetTrendOption(series) {
    var palette = chartTokens();
    var textColor = palette.text || "#475569";
    var strongColor = palette.strong || "#1e293b";
    var gridLine = palette.line || "#e6ebf2";
    var assetColor = palette.brand || "#2563eb";
    var chartDark = palette.dark === true;

    var labels = (series && series.labels) || [];
    var values = (series && series.values) || [];
    var hasData = values.length >= 2;
    var lastValue = values.length ? values[values.length - 1] : 0;
    // 跨年时轴标签补上年份，否则两年都是「12-13」分不清
    var crossYear =
      labels.length > 1 &&
      String(labels[0]).slice(0, 4) !== String(labels[labels.length - 1]).slice(0, 4);

    return {
      animationDuration: 520,
      // 右侧留白给末点 endLabel，避免金额贴着画布边缘被裁掉
      grid: { left: 12, right: 74, top: 26, bottom: 6, containLabel: true },
      tooltip: {
        trigger: "axis",
        backgroundColor: palette.surface || "#ffffff",
        borderColor: gridLine,
        borderWidth: 1,
        textStyle: { color: strongColor, fontSize: 12 },
        axisPointer: { type: "line", lineStyle: { color: gridLine, type: "dashed" } },
        formatter: function (params) {
          if (!params || !params.length) {
            return "";
          }
          var point = params[0];
          var dataIndex = point.dataIndex;
          var html =
            "<div style='font-weight:600;margin-bottom:4px'>" +
            String(point.axisValue || "") +
            "</div>总资产：" +
            assetMoney(point.value);
          if (dataIndex > 0) {
            var diff = round2(Number(point.value) - Number(values[dataIndex - 1]));
            html +=
              "<div style='margin-top:2px;color:" +
              (diff >= 0 ? seriesColor("income") : seriesColor("expense")) +
              "'>较上一记录 " +
              (diff >= 0 ? "+" : "") +
              assetMoney(diff) +
              "</div>";
          }
          return html;
        },
      },
      xAxis: {
        type: "category",
        data: labels,
        boundaryGap: false,
        axisLine: { lineStyle: { color: gridLine } },
        axisTick: { show: false },
        axisLabel: {
          color: textColor,
          fontSize: 11,
          hideOverlap: true,
          interval: "auto",
          formatter: function (value) {
            var text = String(value || "");
            if (text.length < 10) {
              return text;
            }
            // 默认只留「月-日」；跨年时补两位年份，避免同一天出现两次
            return crossYear ? text.slice(2) : text.slice(5);
          },
        },
      },
      yAxis: {
        type: "value",
        // 总资产曲线要能看出「涨跌的形状」，不必从 0 起（本卡没有 0 轴参照线）
        scale: true,
        splitLine: { lineStyle: { color: gridLine, type: "dashed" } },
        axisLabel: {
          color: textColor,
          fontSize: 11,
          formatter: amountAxisLabel,
        },
      },
      series: [
        {
          name: "总资产",
          type: "line",
          smooth: 0.28,
          // 点太多时符号会糊成一条线，只在点数可控时显示
          showSymbol: values.length <= 60,
          symbol: "circle",
          symbolSize: 5,
          data: values,
          lineStyle: { width: 2.4, color: assetColor },
          itemStyle: {
            color: assetColor,
            borderColor: palette.surface || "#ffffff",
            borderWidth: 1.5,
          },
          areaStyle: {
            color: {
              type: "linear",
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: hexToRgba(assetColor, chartDark ? 0.26 : 0.24) },
                { offset: 1, color: hexToRgba(assetColor, chartDark ? 0.01 : 0.02) },
              ],
            },
          },
          // 末点直接标金额；负数总资产（资不抵债）走支出红
          endLabel: {
            show: true,
            distance: 6,
            fontSize: 10.5,
            fontWeight: 600,
            color: lastValue < 0 ? seriesColor("expense") : assetColor,
            formatter: function (params) {
              return assetMoney(params.value);
            },
          },
          emphasis: { focus: "series" },
        },
      ],
      graphic: hasData
        ? []
        : emptyGraphic("至少 2 天的记账记录才能画出总资产曲线", textColor),
    };
  }

  function renderAssetTrend() {
    var element = $("chart-asset-trend");
    var badge = $("chart-asset-trend-end");
    var note = $("chart-asset-trend-note");
    var series = assetTrendSeries();
    var values = series.values || [];
    var enough = values.length >= 2;
    var lastValue = values.length ? values[values.length - 1] : 0;

    if (badge) {
      badge.textContent = enough ? "当前 " + assetMoney(lastValue) : "数据不足";
      badge.classList.toggle("is-negative", enough && lastValue < 0);
      badge.classList.toggle("is-positive", enough && lastValue > 0);
    }
    if (note) {
      var notes = [];
      var missing = series.missingCodes || [];
      if (missing.length) {
        notes.push(missing.join(" / ") + " 汇率取不到，这部分账户未计入总资产");
      }
      if (!enough) {
        notes.push("至少 2 天的记账记录才能画出总资产曲线");
      }
      var text = notes.join("；");
      note.textContent = text;
      note.classList.toggle("is-visible", !!text);
    }

    if (!element || typeof window.echarts === "undefined") {
      return;
    }
    if (!pageState.assetTrendChart) {
      pageState.assetTrendChart = window.echarts.init(element, null, { renderer: "canvas" });
    }
    pageState.assetTrendChart.resize();
    pageState.assetTrendChart.setOption(assetTrendOption(series), true);
  }

  /* ============ A3（2026-12-13）：财富构成 · 资产结构（以账户归类） ============
   * 口径（以真实数据为准，不写死基金/股票两种）：
   *   1) 现金 = 普通账户余额 + 投资账户可用资金（balance）——投资账户的 market_value 属于持仓，不重复计入；
   *   2) 持仓按 asset_type 细分：fund→基金 / stock→股票 / bond→债券 / gold→黄金 / 其他取值原样成桶；
   *   3) 亲情账户（account_kind/account_type = 'family'）排除：钱不是自己的；
   *   4) 信用账户（kind = 'credit'，余额是负的欠款）余额并进现金做扣减（与资产页净资产同口径，
   *      后端 net_asset_included 也只排除亲情账户），口径行写明扣了多少，避免饼图出现负值扇区；
   *   5) 多币种按 window.__curV028.rateFor(code) 折主货币，取不到汇率的账户跳过并注明。
   * 数据来源：
   *   - 账户：script.js 的全局 state.accounts（/api/accounts 已含 balance / currency / type / market_value）；
   *   - 持仓明细：GET /api/invest/overview（返回扁平的 holdings[{account, asset_type, market_value}]）。
   *     接口不可用 / 未登录时降级：投资账户按账户 market_value 合计成一个「投资持仓」桶（不假装细分）。
   */

  var WEALTH_URL = "/api/invest/overview";
  // 展示顺序即图例顺序；键是后端 asset_type 小写值
  var WEALTH_ASSET_ORDER = ["cash", "stock", "fund", "bond", "gold", "other"];
  var WEALTH_ASSET_LABELS = {
    cash: "现金",
    fund: "基金",
    stock: "股票",
    bond: "债券",
    gold: "黄金",
    other: "其他资产",
    // 仅降级路径会出现的合成桶
    invest: "投资持仓",
  };
  // 语义色（深浅色底上都能读）；未登记的类型回落到主题色板
  var WEALTH_ASSET_COLORS = {
    cash: "#3b82f6",
    stock: "#ef4444",
    fund: "#f59e0b",
    bond: "#10b981",
    gold: "#d4af37",
    other: "#94a3b8",
    invest: "#8b5cf6",
  };

  function escSafe(text) {
    if (typeof window.escapeHtml === "function") {
      return window.escapeHtml(text);
    }
    return String(text == null ? "" : text).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }

  /** state.accounts 是 script.js 的全局词法变量（const），只能按名字取 */
  function wealthAccounts() {
    try {
      if (typeof state !== "undefined" && state && Array.isArray(state.accounts)) {
        return state.accounts;
      }
    } catch (error) {
      return null;
    }
    return null;
  }

  function wealthPrimaryCode() {
    if (window.__curV028 && window.__curV028.P && window.__curV028.P.primary) {
      return String(window.__curV028.P.primary).toUpperCase();
    }
    return "CNY";
  }

  /** 某币种 → 主货币的汇率；主货币恒为 1，无汇率返回 null（调用方跳过该账户） */
  function wealthRateOf(code) {
    var key = String(code || "").trim().toUpperCase() || wealthPrimaryCode();
    if (key === wealthPrimaryCode()) {
      return 1;
    }
    var api = window.__curV028;
    if (api && typeof api.rateFor === "function") {
      var rate = api.rateFor(key);
      return rate == null || !isFinite(Number(rate)) ? null : Number(rate);
    }
    return null;
  }

  function wealthEmptyResult(extra) {
    var base = {
      list: [],
      total: 0,
      family: 0,
      credit: 0,
      creditDebt: 0,
      rateMissing: [],
      hasAccounts: false,
      detail: false,
    };
    if (extra) {
      Object.keys(extra).forEach(function (key) {
        base[key] = extra[key];
      });
    }
    return base;
  }

  /**
   * 资产结构聚合。返回 {list:[{key,name,value,pct,accounts:[{name,value}]}], total, family,
   * credit, creditDebt, rateMissing:[{name,code}], hasAccounts, detail}
   * detail=true 表示持仓已按 asset_type 细分；false 表示走的是「账户市值合计」降级口径。
   */
  function wealthComposition() {
    var accounts = wealthAccounts();
    if (!accounts || !accounts.length) {
      return wealthEmptyResult();
    }
    var buckets = {};
    var family = 0;
    var credit = 0;
    var creditDebt = 0;
    var rateMissing = [];

    function push(key, amount, accountName) {
      var value = Number(amount || 0);
      if (!isFinite(value) || value === 0) {
        return;
      }
      var bucketKey = String(key || "other");
      if (!buckets[bucketKey]) {
        // 未登记的 asset_type（后端将来扩展的 commodity 等）保留原名作桶键、中文标注成「其他（xxx）」，
        // 既不丢金额，也不凭空编一个中文类名
        var label =
          WEALTH_ASSET_LABELS[bucketKey] ||
          (bucketKey === "other" ? "其他资产" : "其他（" + bucketKey + "）");
        buckets[bucketKey] = {
          key: bucketKey,
          name: label,
          value: 0,
          accounts: [],
        };
      }
      buckets[bucketKey].value += value;
      if (accountName) {
        buckets[bucketKey].accounts.push({ name: String(accountName), value: value });
      }
    }

    // 能计入净资产、且汇率可用的账户（亲情账户单独排除）
    var counted = [];
    accounts.forEach(function (account) {
      if (!account) {
        return;
      }
      var kind = String(account.account_kind || account.account_type || "normal").toLowerCase();
      if (kind === "family") {
        family += 1;
        return;
      }
      var code = String(account.currency || wealthPrimaryCode()).toUpperCase();
      var rate = wealthRateOf(code);
      if (rate == null) {
        rateMissing.push({ name: String(account.name || ""), code: code });
        return;
      }
      if (kind === "credit") {
        // 信用账户余额是负的欠款：计入分母（与资产页「净资产」同口径，后端 net_asset_included 也只排除亲情账户），
        // 表现为从「现金」里扣减，并在口径行写明扣了多少，避免饼图出现负值扇区
        credit += 1;
        creditDebt += Math.abs(Number(account.balance || 0) * rate);
      }
      counted.push({ account: account, rate: rate });
      // 可用资金一律算现金（普通账户全额、投资账户只是「可用」那部分）；信用卡欠款为负值，天然抵扣
      push("cash", Number(account.balance || 0) * rate, account.name);
    });

    var holdings = Array.isArray(pageState.wealthHoldings) ? pageState.wealthHoldings : null;
    var detail = false;
    if (holdings) {
      detail = true;
      var perAccount = {};
      holdings.forEach(function (holding) {
        if (!holding) {
          return;
        }
        var mv = Number(holding.market_value);
        if (!isFinite(mv) || mv === 0) {
          var price = Number(holding.current_price) > 0 ? Number(holding.current_price) : Number(holding.cost_price);
          mv = Number(holding.shares || 0) * (isFinite(price) ? price : 0);
        }
        var type = String(holding.asset_type || "other").toLowerCase() || "other";
        var accountName = String(holding.account || holding.platform || "");
        push(type, mv, accountName);
        if (accountName) {
          perAccount[accountName] = (perAccount[accountName] || 0) + Number(mv || 0);
        }
      });
      // 兜底：账户 market_value 与持仓合计的差额（行情未同步 / 平台漏算）并进「其他资产」，
      // 保证 合计 = 资产页「总资产」，不会因为分桶把一部分钱算丢
      counted.forEach(function (entry) {
        var mv = Number(entry.account.market_value || 0) * entry.rate;
        if (!(mv > 0)) {
          return;
        }
        var residual = mv - Number(perAccount[entry.account.name] || 0);
        if (residual > 0.01) {
          push("other", residual, entry.account.name);
        }
      });
    } else {
      // 降级：拿不到持仓明细时，投资账户只按账户市值合计粗略成桶，不假装知道股/基/金
      counted.forEach(function (entry) {
        var mv = Number(entry.account.market_value || 0) * entry.rate;
        if (mv > 0) {
          push("invest", mv, entry.account.name);
        }
      });
    }

    var ordered = [];
    var seen = {};
    WEALTH_ASSET_ORDER.forEach(function (key) {
      if (buckets[key]) {
        ordered.push(buckets[key]);
        seen[key] = true;
      }
    });
    // 后端将来新增的 asset_type（如 commodity）按发现顺序补在后面，不丢弃
    Object.keys(buckets).forEach(function (key) {
      if (!seen[key]) {
        ordered.push(buckets[key]);
      }
    });

    var list = [];
    var total = 0;
    ordered.forEach(function (bucket) {
      var value = Math.round(bucket.value * 100) / 100;
      if (!(value > 0)) {
        return;
      }
      total += value;
      list.push({
        key: bucket.key,
        name: bucket.name,
        value: value,
        pct: 0,
        accounts: bucket.accounts,
      });
    });
    total = Math.round(total * 100) / 100;
    list.forEach(function (item) {
      item.pct = total > 0 ? round2((item.value / total) * 100) : 0;
    });

    return {
      list: list,
      total: total,
      family: family,
      credit: credit,
      creditDebt: Math.round(creditDebt * 100) / 100,
      rateMissing: rateMissing,
      hasAccounts: true,
      detail: detail,
    };
  }

  /** 图例小字：贡献最大的 3 个账户 + 其余账户数（「以账户归类」的可读入口） */
  function wealthAccountsText(item) {
    var accounts = (item.accounts || []).slice().sort(function (a, b) {
      return b.value - a.value;
    });
    // 同名账户合并（多币种拆分、持仓同账户多笔）
    var merged = [];
    accounts.forEach(function (entry) {
      for (var i = 0; i < merged.length; i += 1) {
        if (merged[i].name === entry.name) {
          merged[i].value += entry.value;
          return;
        }
      }
      merged.push({ name: entry.name, value: entry.value });
    });
    merged.sort(function (a, b) { return b.value - a.value; });
    var head = merged.slice(0, 3).map(function (entry) {
      return escSafe(entry.name) + " " + moneySafe(entry.value);
    });
    var text = head.join(" · ");
    if (merged.length > 3) {
      text += " 等 " + merged.length + " 个账户";
    }
    return text;
  }

  function wealthLegendRow(item, index) {
    var color =
      WEALTH_ASSET_COLORS[item.key] || categoryColors(index + 1)[index] || "#64748b";
    return (
      '<li class="chart-wealth-row" data-wealth-key="' + escSafe(item.key) + '">' +
        '<span class="chart-wealth-dot" style="background:' + color + '"></span>' +
        '<span class="chart-wealth-name">' + escSafe(item.name) + "</span>" +
        '<span class="chart-wealth-amount">' + moneySafe(item.value) + "</span>" +
        '<span class="chart-wealth-sub">' + wealthAccountsText(item) + "</span>" +
        '<span class="chart-wealth-pct">' + item.pct.toFixed(1) + "%</span>" +
      "</li>"
    );
  }

  function wealthColors(list) {
    var fallbackPalette = categoryColors(list.length || 1);
    return list.map(function (item, index) {
      return WEALTH_ASSET_COLORS[item.key] || fallbackPalette[index] || "#64748b";
    });
  }

  function wealthOption(result) {
    var palette = chartTokens();
    var textColor = palette.text || "#475569";
    var strongColor = palette.strong || "#1e293b";
    var surfaceColor = palette.surface || "#ffffff";
    var hasData = result.list.length > 0 && result.total > 0;
    var colors = wealthColors(result.list);
    var total = result.total;

    var data = result.list.map(function (item, index) {
      return { name: item.name, value: item.value, itemStyle: { color: colors[index] } };
    });

    return {
      backgroundColor: "transparent",
      color: colors,
      tooltip: hasData
        ? {
            trigger: "item",
            formatter: function (params) {
              var pct = total > 0 ? ((Number(params.value || 0) / total) * 100).toFixed(1) : "0.0";
              return params.name + " · " + moneySafe(params.value) + " · " + pct + "%";
            },
          }
        : { show: false },
      legend: { show: false },
      graphic: hasData
        ? [
            {
              type: "text", left: "center", top: "43%",
              style: { text: "财富合计", fill: textColor, fontSize: 11, textAlign: "center" },
            },
            {
              type: "text", left: "center", top: "52%",
              style: { text: moneySafe(total), fill: strongColor, fontSize: 15, fontWeight: 700, textAlign: "center" },
            },
          ]
        : emptyGraphic(
            result.hasAccounts ? "还没有可统计的资产" : "账户数据加载中…",
            textColor
          ),
      series: [
        {
          type: "pie",
          name: "财富构成",
          radius: ["48%", "72%"],
          center: ["50%", "50%"],
          avoidLabelOverlap: true,
          // 右侧图例列表已带金额与占比，扇区上不再重复堆文字
          label: { show: false },
          labelLine: { show: false },
          itemStyle: { borderColor: surfaceColor, borderWidth: 2 },
          emphasis: { scale: true, scaleSize: 5, label: { show: false } },
          data: data,
        },
      ],
    };
  }

  /** 口径说明：只写本次真的有影响的那几条，不糊一堆固定文案 */
  function wealthNoteText(result) {
    if (!result.hasAccounts) {
      return "";
    }
    var notes = ["现金＝普通账户余额＋投资账户可用资金"];
    notes.push(
      result.detail
        ? "股票 / 基金 / 黄金等按持仓资产类型细分"
        : "持仓明细暂时取不到，投资部分按账户市值合计（未细分）"
    );
    if (result.family > 0) {
      notes.push("已排除 " + result.family + " 个亲情账户");
    }
    if (result.credit > 0) {
      notes.push("已扣减 " + result.credit + " 个信用账户欠款 " + moneySafe(result.creditDebt));
    }
    if (result.rateMissing.length) {
      var names = result.rateMissing.slice(0, 2).map(function (item) {
        return item.name + "（" + item.code + "）";
      });
      notes.push(
        result.rateMissing.length +
          " 个账户缺汇率已跳过：" +
          names.join("、") +
          (result.rateMissing.length > 2 ? " 等" : "")
      );
    }
    return notes.join("；");
  }

  /** 拉一次持仓明细（每页会话最多 2 次）；成功/失败都会结束，避免反复请求打爆接口 */
  function loadWealthHoldings() {
    if (pageState.wealthFetching || pageState.wealthHoldTries >= 2) {
      return;
    }
    pageState.wealthFetching = true;
    pageState.wealthHoldTries += 1;
    var request;
    try {
      if (typeof window.api === "function") {
        request = window.api(WEALTH_URL);
      } else if (typeof window.fetch === "function") {
        request = window
          .fetch(WEALTH_URL, { headers: { Accept: "application/json" }, credentials: "same-origin" })
          .then(function (response) {
            if (!response.ok) {
              throw new Error("HTTP " + response.status);
            }
            return response.json();
          });
      } else {
        request = Promise.reject(new Error("no request api"));
      }
    } catch (error) {
      request = Promise.reject(error);
    }
    Promise.resolve(request)
      .then(function (data) {
        var list = data && Array.isArray(data.holdings) ? data.holdings : [];
        pageState.wealthHoldings = list;
        pageState.wealthFetching = false;
        if ($("page-charts") && $("page-charts").classList.contains("active")) {
          renderWealth();
        }
      })
      .catch(function () {
        // 保留 null → 卡面走「账户市值合计」降级口径，并在口径行说明
        pageState.wealthHoldings = null;
        pageState.wealthFetching = false;
      });
  }

  /** 缺汇率的账户只补拉一次汇率，拉回来再重绘一次（__curV028 内部会缓存失败，不会打爆） */
  function wealthEnsureRates(result) {
    var api = window.__curV028;
    if (!api || typeof api.ensureRate !== "function" || !result.rateMissing.length) {
      return;
    }
    var codes = {};
    result.rateMissing.forEach(function (item) {
      codes[item.code] = true;
    });
    var pending = false;
    Object.keys(codes).forEach(function (code) {
      if (pageState.wealthRateTried[code]) {
        return;
      }
      pageState.wealthRateTried[code] = true;
      pending = true;
      try {
        api.ensureRate(code);
      } catch (error) {
        /* 汇率服务不可用时静默：口径行已经写明跳过 */
      }
    });
    if (pending) {
      window.setTimeout(function () {
        if ($("page-charts") && $("page-charts").classList.contains("active")) {
          renderWealth();
        }
      }, 1200);
    }
  }

  function wealthBindResize() {
    if (pageState.wealthResizeBound) {
      return;
    }
    pageState.wealthResizeBound = true;
    window.addEventListener("resize", function () {
      if (pageState.wealthChart) {
        pageState.wealthChart.resize();
      }
    });
  }

  function renderWealth() {
    var element = $("chart-wealth-main");
    var legend = $("chart-wealth-legend");
    var note = $("chart-wealth-note");
    var badge = $("chart-wealth-end");
    var result = wealthComposition();

    if (badge) {
      badge.textContent = "合计 " + moneySafe(result.total);
    }
    if (legend) {
      legend.innerHTML = result.list.length
        ? result.list.map(wealthLegendRow).join("")
        : '<li class="chart-wealth-sub">' +
          (result.hasAccounts ? "还没有可统计的资产" : "账户数据加载中…") +
          "</li>";
    }
    if (note) {
      note.textContent = wealthNoteText(result);
    }

    if (element && typeof window.echarts === "undefined") {
      return;
    }
    if (element) {
      if (!pageState.wealthChart) {
        pageState.wealthChart = window.echarts.init(element, null, { renderer: "canvas" });
      }
      pageState.wealthChart.resize();
      pageState.wealthChart.setOption(wealthOption(result), true);
      wealthBindResize();
    }

    // 账户还没到（首屏早于 /api/accounts 返回）：稍后重试，最多 6 次
    if (!result.hasAccounts && pageState.wealthRetries < 6) {
      pageState.wealthRetries += 1;
      window.clearTimeout(pageState.wealthRetryTimer);
      pageState.wealthRetryTimer = window.setTimeout(function () {
        if ($("page-charts") && $("page-charts").classList.contains("active")) {
          renderWealth();
        }
      }, 800);
      return;
    }
    if (result.hasAccounts) {
      pageState.wealthRetries = 0;
    }
    if (pageState.wealthHoldings === null) {
      loadWealthHoldings();
    }
    wealthEnsureRates(result);
  }

  /* ============ v0.16.20（F9）：资金流向桑基图 · 消费均衡雷达（降级） ============ */

  // 桑基「看得出流向」的最低要求：少于这个量就是在画几个孤立方块，不如换雷达
  var SANKEY_MIN_NODES = 3;
  var SANKEY_MIN_LINKS = 2;

  /** 均衡雷达的 5 个维度与分类别名（分类名是用户可自定义的，做包含匹配而不是全等） */
  var BALANCE_DIMS = [
    { name: "餐饮", aliases: ["餐饮", "吃饭", "外卖", "食堂", "咖啡", "零食", "奶茶"] },
    { name: "交通", aliases: ["交通", "通勤", "打车", "地铁", "公交", "加油", "停车", "车费"] },
    { name: "娱乐", aliases: ["娱乐", "游戏", "电影", "旅游", "健身", "聚会", "演出"] },
    { name: "购物", aliases: ["购物", "网购", "服饰", "数码", "日用", "超市", "美妆"] },
    { name: "居住", aliases: ["居住", "房租", "物业", "水电", "家电", "家居", "燃气"] },
  ];

  /** 分类名归到哪一个雷达维度；归不进去返回 -1（不计入均衡度，避免虚增分母） */
  function balanceDimIndex(categoryName) {
    var name = String(categoryName || "");
    for (var i = 0; i < BALANCE_DIMS.length; i += 1) {
      var aliases = BALANCE_DIMS[i].aliases;
      for (var j = 0; j < aliases.length; j += 1) {
        if (name.indexOf(aliases[j]) >= 0) {
          return i;
        }
      }
    }
    return -1;
  }

  /** 锚点月的收入 / 支出分类聚合（桑基与雷达共用一份） */
  function monthFlowGroups(info) {
    var meta = info || anchorMonthInfo();
    var startIso = meta.key + "-01";
    var endIso = meta.key + "-" + pad2(meta.days);
    var income = {};
    var expense = {};
    var incomeTotal = 0;
    var expenseTotal = 0;
    countedRecords(pageState.records).forEach(function (record) {
      if (!record) {
        return;
      }
      var text = recordDateText(record);
      if (!text || text < startIso || text > endIso) {
        return;
      }
      if (record.type !== "income" && record.type !== "expense") {
        return;
      }
      var name = String(record.category || "未分类").trim() || "未分类";
      var amount = Math.abs(Number(record.amount || 0));
      if (!(amount > 0)) {
        return;
      }
      if (record.type === "income") {
        income[name] = (income[name] || 0) + amount;
        incomeTotal += amount;
      } else {
        expense[name] = (expense[name] || 0) + amount;
        expenseTotal += amount;
      }
    });
    return {
      income: income,
      expense: expense,
      incomeTotal: round2(incomeTotal),
      expenseTotal: round2(expenseTotal),
      meta: meta,
    };
  }

  /** 取金额降序前 N，并把剩余并进「其他」，返回 [{name, value}] */
  function topGroupsWithRest(groups, limit) {
    var list = Object.keys(groups).map(function (name) {
      return { name: name, value: round2(groups[name]) };
    });
    list.sort(function (a, b) {
      return b.value - a.value;
    });
    if (list.length <= limit) {
      return list;
    }
    var head = list.slice(0, limit);
    var rest = list.slice(limit).reduce(function (sum, item) {
      return sum + item.value;
    }, 0);
    if (rest > 0) {
      var existing = -1;
      for (var i = 0; i < head.length; i += 1) {
        if (head[i].name === "其他") {
          existing = i;
          break;
        }
      }
      if (existing >= 0) {
        head[existing] = {
          name: "其他",
          value: round2(head[existing].value + rest),
        };
      } else {
        head.push({ name: "其他", value: round2(rest) });
      }
    }
    return head;
  }

  /**
   * 桑基节点名去重（v0.16.25 U10 修复）。
   *
   * ECharts 5.5.1 的 sankey 要求节点名全局唯一：一旦出现两个同名节点，
   * `getInitialData()` 里会把 `nodesMap[name]` 解成 undefined，直接抛
   * `Cannot set properties of undefined (setting 'dataIndex')`。
   * 更糟的是抛错后实例会变成「没有 series 的空壳」，连 clear() 都救不回来
   * —— 标题 / 文案继续更新，画布却永远停在上一张图，这就是「切换页面数据一直不刷新」。
   *
   * 这里保证落进 option 的 name 唯一，展示用原名放 display 字段
   * （sankeyOption 的 label / tooltip 都优先读 display，所以用户看到的还是干净分类名）。
   */
  function uniqueSankeyName(rawName, used) {
    var base = String(rawName || "未分类");
    if (!used[base]) {
      used[base] = true;
      return base;
    }
    var index = 2;
    var candidate = base + "·" + index;
    while (used[candidate]) {
      index += 1;
      candidate = base + "·" + index;
    }
    used[candidate] = true;
    return candidate;
  }

  /**
   * 本地兜底桑基：收入分类 → 「本月可用资金」 → 支出分类。
   * 收支差额单独成一条「结余留存」边，保证三条腿的流量守恒（桑基图失衡会很难看）。
   */
  function localSankey(info) {
    var groups = monthFlowGroups(info);
    var meta = groups.meta;
    var narrow = isNarrowScreen();
    var incomeLimit = narrow ? 3 : 4;
    var expenseLimit = narrow ? 5 : 6;
    var incomeList = topGroupsWithRest(groups.income, incomeLimit);
    var expenseList = topGroupsWithRest(groups.expense, expenseLimit);
    if (!incomeList.length || !expenseList.length) {
      return { nodes: [], links: [], meta: meta, from: "local" };
    }
    // 中间层名称先占位，避免某个用户分类恰好叫「本月可用资金」时撞名
    var used = {};
    var poolLabel = "本月可用资金";
    var poolName = uniqueSankeyName(poolLabel, used);
    var nodes = [];
    var links = [];
    incomeList.forEach(function (item) {
      var nodeName = uniqueSankeyName(item.name, used);
      nodes.push({
        name: nodeName,
        display: item.name,
        kind: "income",
        depth: 0,
        value: item.value,
      });
      links.push({ source: nodeName, target: poolName, value: item.value });
    });
    nodes.push({
      name: poolName,
      display: poolLabel,
      kind: "pool",
      depth: 1,
      value: groups.incomeTotal,
    });
    expenseList.forEach(function (item) {
      var nodeName = uniqueSankeyName(item.name, used);
      nodes.push({
        name: nodeName,
        display: item.name,
        kind: "expense",
        depth: 2,
        value: item.value,
      });
      links.push({ source: poolName, target: nodeName, value: item.value });
    });
    var rest = round2(groups.incomeTotal - groups.expenseTotal);
    if (rest > 0) {
      // 有结余：池子 → 留存
      var restLabel = "结余留存";
      var restName = uniqueSankeyName(restLabel, used);
      nodes.push({
        name: restName,
        display: restLabel,
        kind: "rest",
        depth: 2,
        value: rest,
      });
      links.push({ source: poolName, target: restName, value: rest });
    } else if (rest < 0) {
      // 花超了：补一条「动用结余」流入，让桑基依然守恒
      var deficitLabel = "动用结余";
      var deficitName = uniqueSankeyName(deficitLabel, used);
      nodes.push({
        name: deficitName,
        display: deficitLabel,
        kind: "rest",
        depth: 0,
        value: Math.abs(rest),
      });
      links.push({ source: deficitName, target: poolName, value: Math.abs(rest) });
    }
    return { nodes: nodes, links: links, meta: meta, from: "local" };
  }

  /**
   * 归一化后端 /api/insights/sankey 的返回（已与 B4 联调对齐，2026-12-08）。
   *
   * ⚠️ 关于 depth 归一化：后端 depth 给的是「层索引」（收入 0 / 账户 1 / 支出 2），
   * 当月没有收入流水时只有 1、2 两层，直接画左半边整片空白。B4 已认可这是后端缺陷，
   * 但后端处于冻结期不改，因此**由本函数做归一化**（最小存在深度平移到 0）。
   * 后端若将来改成先归一化再返回，这里逻辑依然成立（minDepth 会是 0，不做位移）。
   *   {ok, month, insufficient, layers:["收入","账户","支出"],
   *    nodes:[{name, display, layer, depth, value}], links:[{source,target,value}],
   *    totalIncome, totalExpense, note}
   * 后端为避免 ECharts 同名节点报错，会给撞名的节点加「（支出）」这类后缀，
   * 干净原名在 display 字段里 → 这里带出来给 label.formatter 还原。
   * 同时兼容更早期的 {nodes:[{name}], links:[...]} 写法与字符串节点。
   */
  function normalizeRemoteSankey(remote) {
    if (!remote || remote.insufficient === true) {
      return null;
    }
    var nodes = remote.nodes || remote.data;
    var links = remote.links || remote.edges;
    if (!Array.isArray(nodes) || !Array.isArray(links) || !nodes.length || !links.length) {
      return null;
    }
    var cleanNodes = [];
    // U10 修复：节点名必须全局唯一，否则 ECharts sankey 会抛错并把实例打成空壳。
    // 后端已经会给撞名节点加后缀，这里再兜一层：同名节点只保留第一个，
    // 指向它的连线仍然能正确挂到唯一那个节点上（绝不把重名数据塞进 option）。
    var names = {};
    nodes.forEach(function (node) {
      if (!node) {
        return;
      }
      var name = typeof node === "string" ? node : String(node.name || node.id || "");
      if (!name || names[name]) {
        return;
      }
      names[name] = true;
      // layer → kind：收入=绿、账户=品牌色、支出=红，沿用全站语义色
      var layer = String(node.layer || "");
      var kind = node.kind || "auto";
      if (kind === "auto") {
        if (layer.indexOf("收入") >= 0) {
          kind = "income";
        } else if (layer.indexOf("账户") >= 0) {
          kind = "account";
        } else if (layer.indexOf("支出") >= 0) {
          kind = "expense";
        }
      }
      cleanNodes.push({
        name: name,
        kind: kind,
        layer: layer,
        display: String(node.display || name),
        depth: typeof node.depth === "number" ? node.depth : undefined,
      });
    });
    var cleanLinks = [];
    links.forEach(function (link) {
      if (!link) {
        return;
      }
      var source = String(link.source || link.from || "");
      var target = String(link.target || link.to || "");
      var value = Math.abs(Number(link.value || 0));
      if (!source || !target || !(value > 0) || !names[source] || !names[target]) {
        return;
      }
      cleanLinks.push({ source: source, target: target, value: round2(value) });
    });
    if (!cleanLinks.length) {
      return null;
    }
    // 深度归一化：本月没有收入流水时后端只给「账户(depth 1) → 支出(depth 2)」两层，
    // 直接画会让前半张卡整片空白。把最小深度平移到 0，两层就铺满宽度。
    var minDepth = null;
    cleanNodes.forEach(function (node) {
      if (typeof node.depth === "number" && (minDepth === null || node.depth < minDepth)) {
        minDepth = node.depth;
      }
    });
    if (minDepth !== null && minDepth > 0) {
      cleanNodes.forEach(function (node) {
        if (typeof node.depth === "number") {
          node.depth -= minDepth;
        }
      });
    }
    return {
      nodes: cleanNodes,
      links: cleanLinks,
      meta: anchorMonthInfo(),
      from: "api",
      totalIncome: round2(remote.totalIncome),
      totalExpense: round2(remote.totalExpense),
    };
  }

  /** 消费均衡得分：5 大类的归一化香农熵 ×100（只用 1 类=0 分极偏，5 类均分=100 分） */
  function balanceScores(info) {
    var groups = monthFlowGroups(info);
    var amounts = [0, 0, 0, 0, 0];
    Object.keys(groups.expense).forEach(function (name) {
      var index = balanceDimIndex(name);
      if (index >= 0) {
        amounts[index] += groups.expense[name];
      }
    });
    var tracked = 0;
    amounts.forEach(function (value) {
      tracked += value;
    });
    var scores = amounts.map(function (value) {
      return tracked > 0 ? Math.round((value / tracked) * 1000) / 10 : 0;
    });
    var entropy = 0;
    if (tracked > 0) {
      amounts.forEach(function (value) {
        if (value > 0) {
          var p = value / tracked;
          entropy -= p * Math.log(p);
        }
      });
    }
    var maxEntropy = Math.log(BALANCE_DIMS.length);
    var score = tracked > 0 ? Math.round((entropy / maxEntropy) * 100) : 0;
    return {
      amounts: amounts.map(round2),
      shares: scores,
      score: score,
      tracked: round2(tracked),
      expenseTotal: groups.expenseTotal,
      meta: groups.meta,
    };
  }

  function sankeyNodeColor(kind, palette) {
    var incomeColor = seriesColor("income");
    var expenseColor = seriesColor("expense");
    var brand = palette.brand || "#2563eb";
    if (kind === "income") {
      return incomeColor;
    }
    if (kind === "expense") {
      return expenseColor;
    }
    if (kind === "rest") {
      return palette.transfer || "#64748b";
    }
    // kind === "account" / "pool"：中间层统一用品牌蓝，与两侧红绿形成三段可辨的层次
    return brand;
  }

  function sankeyOption(data) {
    var palette = chartTokens();
    var textColor = palette.text || "#475569";
    var strongColor = palette.strong || "#1e293b";
    var gridLine = palette.line || "#e6ebf2";
    var narrow = isNarrowScreen();
    var displayMap = {};
    var maxDepth = 0;
    data.nodes.forEach(function (node) {
      if (typeof node.depth === "number" && node.depth > maxDepth) {
        maxDepth = node.depth;
      }
    });
    var nodes = data.nodes.map(function (node) {
      // 后端做重名消歧后可能叫「其他（支出）」，标签上还原成「其他」
      displayMap[node.name] = node.display || node.name;
      var item = {
        name: node.name,
        itemStyle: {
          color: sankeyNodeColor(node.kind, palette),
          borderWidth: 0,
          borderColor: "transparent",
        },
      };
      if (typeof node.depth === "number") {
        item.depth = node.depth;
        // 最右一层（支出）把标签放到节点左侧，否则会画到卡片外被裁掉
        if (node.depth === maxDepth && maxDepth > 0) {
          item.label = { position: "left", align: "right" };
        }
      }
      return item;
    });
    return {
      animationDuration: 520,
      tooltip: {
        trigger: "item",
        backgroundColor: palette.surface || "#ffffff",
        borderColor: gridLine,
        borderWidth: 1,
        textStyle: { color: strongColor, fontSize: 12 },
        formatter: function (params) {
          if (!params) {
            return "";
          }
          // 切月重绘的瞬间，ECharts 可能把上一张图的 params 传给新 formatter，
          // params.data 会短暂变 undefined —— 这里必须容错，否则每次悬停切月都会
          // 抛 "Cannot read properties of undefined (reading 'source')"。
          var data = params.data || {};
          if (params.dataType === "edge") {
            return (
              (displayMap[data.source] || data.source || "") +
              " → " +
              (displayMap[data.target] || data.target || "") +
              "<br/>" +
              moneySafe(data.value)
            );
          }
          return (displayMap[params.name] || params.name || "") + "<br/>" + moneySafe(params.value);
        },
      },
      series: [
        {
          type: "sankey",
          left: narrow ? 6 : 10,
          // 末层（支出）标签挂在节点左侧，右侧只需留一点呼吸空间
          right: narrow ? 10 : 18,
          top: 8,
          bottom: 6,
          // 窄屏把节点/间距压薄，保证 3 层节点都能塞进 220px 高度
          nodeWidth: narrow ? 9 : 12,
          nodeGap: narrow ? 8 : 12,
          draggable: false,
          emphasis: { focus: "adjacency" },
          // 曲线透明度压低，避免深色主题下压住文字
          lineStyle: { color: "gradient", opacity: palette.dark === true ? 0.24 : 0.3, curveness: 0.5 },
          label: {
            show: true,
            fontSize: narrow ? 9 : 10.5,
            color: textColor,
            formatter: function (params) {
              return displayMap[params.name] || params.name;
            },
          },
          itemStyle: { borderWidth: 0 },
          data: nodes,
          links: data.links,
        },
      ],
    };
  }

  function radarOption(result) {
    var palette = chartTokens();
    var textColor = palette.text || "#475569";
    var gridLine = palette.line || "#e6ebf2";
    var strongColor = palette.strong || "#1e293b";
    var brand = palette.brand || "#2563eb";
    var narrow = isNarrowScreen();
    var hasData = result.tracked > 0;
    return {
      animationDuration: 520,
      tooltip: {
        trigger: "item",
        backgroundColor: palette.surface || "#ffffff",
        borderColor: gridLine,
        borderWidth: 1,
        textStyle: { color: strongColor, fontSize: 12 },
        formatter: function () {
          var lines = ["<div style='font-weight:600;margin-bottom:4px'>消费均衡度</div>"];
          BALANCE_DIMS.forEach(function (dim, index) {
            lines.push(
              dim.name +
                "：" +
                moneySafe(result.amounts[index]) +
                "（" +
                result.shares[index] +
                "%）"
            );
          });
          return lines.join("<br/>");
        },
      },
      radar: {
        center: ["50%", narrow ? "52%" : "54%"],
        radius: narrow ? "62%" : "70%",
        indicator: BALANCE_DIMS.map(function (dim) {
          return { name: dim.name, max: 100 };
        }),
        axisName: { color: textColor, fontSize: narrow ? 10 : 11 },
        axisLine: { lineStyle: { color: gridLine } },
        splitLine: { lineStyle: { color: gridLine } },
        splitArea: {
          areaStyle: { color: [hexToRgba(brand, 0.04), "transparent"] },
        },
      },
      series: [
        {
          type: "radar",
          symbolSize: 5,
          data: [
            {
              value: result.shares,
              name: "支出占比",
              itemStyle: { color: brand },
              lineStyle: { color: brand, width: 2 },
              areaStyle: { color: hexToRgba(brand, palette.dark === true ? 0.2 : 0.16) },
            },
          ],
        },
      ],
      graphic: hasData
        ? []
        : emptyGraphic("本月还没有可归类的支出记录", textColor),
    };
  }

  /**
   * 资金流向卡的「视图计算」：纯计算，不碰 DOM、不碰 ECharts 实例。
   * 返回 {mode, title, noteText, noteVisible, source, month, option} —— 四要素同一份来源，
   * 保证标题 / 副标题 / 说明 / 画布永远同一个模式（v0.16.25 U10 修复的核心）。
   *
   * X1（2026-12-09）：形态由 pageState.flowMode 决定，不再只由「数据够不够」自动降级：
   *   - "auto"  ：数据够走桑基、不够走雷达（默认，与旧行为完全一致）
   *   - "sankey"：强制桑基。**数据不足时不出破图**，返回 mode="empty" 的引导态
   *   - "radar" ：强制雷达（不看数据够不够）
   *
   * @param {object} info  anchorMonthInfo()
   * @param {boolean} forceRadar 渲染兜底：桑基画不出来时强制走雷达（优先级最高）
   */
  function sankeyView(info, forceRadar) {
    var meta = info || anchorMonthInfo();
    var key = meta.key;
    // ① 只用「当前锚点月」的后端数据：切换月份的瞬间 insights 还停在上个月，
    //    直接拿来用会让 11 月的卡片里出现 10 月的账户 / 合计（异步回来之前一直是错的）。
    //    月份对不上就先走本地聚合，等异步数据回来再覆盖一次。
    var remote = insights.key === key ? insights.sankey : null;
    if (remote && remote.month && String(remote.month).indexOf(key) !== 0) {
      remote = null;
    }
    var data = normalizeRemoteSankey(remote) || localSankey(meta);
    var hasEnough =
      !!data &&
      data.nodes.length >= SANKEY_MIN_NODES &&
      data.links.length >= SANKEY_MIN_LINKS;
    // ② 形态决策：forceRadar（渲染兜底）> 用户手动选择 > 自动
    var want = forceRadar ? "radar" : pageState.flowMode || "auto";
    if (want === "sankey" && !hasEnough) {
      // ③ 强制桑基但数据不够：给引导，不画破图、不白屏（option 留 null，由 renderSankey 出引导层）
      return {
        mode: "empty",
        requested: "sankey",
        title: "资金流向",
        noteText: "本月数据太少，画不出资金流向",
        noteVisible: true,
        source: (data && data.from) || "local",
        month: key,
        option: null,
      };
    }
    var enough = !forceRadar && want !== "radar" && hasEnough;
    if (enough) {
      var counts = { income: 0, account: 0, pool: 0, expense: 0, rest: 0, auto: 0 };
      data.nodes.forEach(function (node) {
        counts[node.kind] = (counts[node.kind] || 0) + 1;
      });
      var parts = [];
      if (counts.income) {
        parts.push("收入 " + counts.income + " 类");
      }
      if (counts.account) {
        parts.push("账户 " + counts.account + " 个");
      }
      if (counts.pool) {
        parts.push("资金池 " + counts.pool + " 个");
      }
      if (counts.expense) {
        parts.push("支出 " + counts.expense + " 类");
      }
      if (counts.rest) {
        parts.push("结余 " + counts.rest + " 支");
      }
      var total = data.totalExpense || monthFlowGroups(meta).expenseTotal;
      return {
        mode: "sankey",
        requested: want,
        title: "资金流向",
        noteText: parts.join(" → ") + (total > 0 ? " · 合计 " + moneySafe(total) : ""),
        noteVisible: true,
        source: data.from || "local",
        month: key,
        option: sankeyOption(data),
      };
    }
    var result = balanceScores(meta);
    return {
      mode: "radar",
      requested: want,
      title: "消费均衡度",
      noteText: result.tracked > 0
        ? "均衡得分 " + result.score + " / 100 · 可归类支出 " + moneySafe(result.tracked)
        : "本月支出太少，还画不出资金流向",
      noteVisible: result.tracked > 0,
      source: "local",
      month: key,
      option: radarOption(result),
    };
  }

  /**
   * X1：资金流向卡头部的「自动 / 桑基 / 雷达」切换按钮。
   *
   * 模板 templates/index.html 不归本文件管（也不允许改），所以按钮由 JS 注入，
   * class 沿用 U3「饼图 / 环形」那一套（.chart-series-switch / .chart-series-btn），
   * 样式、响应式换行、深色模式全部自动对齐，视觉上与分类占比卡一致。
   * 幂等：已注入过就直接返回。
   */
  function ensureFlowButtons() {
    var card = $("chart-sankey-card");
    if (!card) {
      return;
    }
    var head = card.querySelector(".chart-card-head");
    if (!head || head.querySelector("[data-chart-flow-mode]")) {
      return;
    }
    var wrap = document.createElement("div");
    wrap.className = "chart-series-switch";
    wrap.setAttribute("role", "group");
    wrap.setAttribute("aria-label", "切换资金流向图表形态");
    [
      ["auto", "自动"],
      ["sankey", "桑基"],
      ["radar", "雷达"],
    ].forEach(function (item) {
      var button = document.createElement("button");
      button.type = "button";
      button.className = "chart-series-btn";
      button.setAttribute("data-chart-flow-mode", item[0]);
      button.setAttribute("aria-pressed", "false");
      button.textContent = item[1];
      wrap.appendChild(button);
    });
    // 插到标题后面：与分类占比卡的结构（h3 → switch → sub → 全屏按钮）保持一致
    var title = head.querySelector("h3");
    if (title && title.nextSibling) {
      head.insertBefore(wrap, title.nextSibling);
    } else {
      head.insertBefore(wrap, head.firstChild);
    }
  }

  /** X1：同步「自动 / 桑基 / 雷达」按钮的高亮与 aria-pressed（与 syncCategoryModeButtons 同约定） */
  function syncFlowModeButtons() {
    var buttons = document.querySelectorAll("[data-chart-flow-mode]");
    Array.prototype.forEach.call(buttons, function (button) {
      var active = button.getAttribute("data-chart-flow-mode") === pageState.flowMode;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  /** X1：清掉画布上的引导层（重绘成图之前必须清，否则会叠在图上面） */
  function clearFlowGuide(element) {
    if (!element) {
      return;
    }
    var old = element.querySelector("[data-flow-guide]");
    while (old) {
      old.parentNode.removeChild(old);
      old = element.querySelector("[data-flow-guide]");
    }
  }

  /**
   * X1：强制桑基但数据不足时的引导层。
   * 只在 mode === "empty" 时出现。**不渲染破图、不白屏**。
   * 文案「本月数据太少，画不出资金流向」已经由 #chart-sankey-note 那一行承载
   * （.chart-insight-line 只要有文字就一定显示），这里只放「切到雷达」这个动作，
   * 避免同一句话在卡上出现两次。
   * 引导按钮同样带 data-chart-flow-mode，走全局 click 委托，不需要单独绑定。
   */
  function paintFlowGuide(element) {
    if (!element) {
      return;
    }
    clearFlowGuide(element);
    var box = document.createElement("div");
    box.setAttribute("data-flow-guide", "1");
    box.style.cssText =
      "height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;" +
      "gap:12px;padding:16px;text-align:center;";
    var button = document.createElement("button");
    button.type = "button";
    button.className = "chart-series-btn active";
    button.setAttribute("data-chart-flow-mode", "radar");
    button.setAttribute("aria-pressed", "false");
    button.textContent = "切到雷达";
    box.appendChild(button);
    element.appendChild(box);
  }

  /**
   * 把「视图」一次性写到卡片上：文案 + data-* 属性 + 画布。
   * 顺序很关键 —— 先算完整体，再一次性落地，任何一步失败都不会留下
   * 「标题是桑基、画布还是雷达」的中间态。
   */
  function paintSankey(view, element, title, sub, note, info) {
    if (sub) {
      sub.textContent = (info || anchorMonthInfo()).month + 1 + " 月";
    }
    if (title) {
      title.textContent = view.title;
    }
    if (note) {
      note.textContent = view.noteText;
      note.classList.toggle("is-visible", view.noteVisible !== false);
    }
    if (element) {
      element.setAttribute("data-chart-mode", view.mode);
      element.setAttribute("data-chart-source", view.source || "local");
      element.setAttribute("data-chart-month", view.month || "");
      // X1：额外记一份「用户请求的形态」，验收脚本可直接断言三态（auto / sankey / radar）
      element.setAttribute("data-flow-mode", pageState.flowMode || "auto");
    }
  }

  /**
   * 安全地 setOption（每次重绘换一个干净实例）。
   *
   * 两个坑都必须堵住：
   *
   * ① **实例被打成空壳**：ECharts 5.5.1 的 sankey 遇到异常数据（典型：同名节点）会抛
   *    `Cannot set properties of undefined (setting 'dataIndex')`，之后实例变成「没有
   *    series 的空壳」——再 setOption 不报错也不画东西，连 clear() 都救不回来。
   *    这就是「切了页面数据一直不刷新」的物理原因。只能 dispose() 重建。
   *
   * ② **残留 tooltip 视图**：`setOption(option, true)`（notMerge）会在内部重建组件，
   *    而旧的 tooltip DOM 只有在 dispose 时才真正回收。鼠标停在卡片上切月份时，
   *    残留的 tooltip 视图会对着已销毁的节点写 innerHTML，抛出
   *    `Cannot set properties of null (setting 'innerHTML')`。
   *
   * 两者用同一个办法解决：**重绘前先 dispose，再 init 一个全新实例**。
   * 代价是一次 init（毫秒级），换来的是画布、tooltip、事件绑定全部干净，
   * 也顺带让「桑基 ↔ 雷达」切换时旧图元素彻底消失。
   *
   * 返回 true=已按该 option 渲染；false=渲染失败（调用方负责降级雷达）。
   */
  function applySankeyOption(element, option) {
    if (!element || typeof window.echarts === "undefined") {
      return false;
    }
    try {
      if (pageState.sankeyChart) {
        try {
          pageState.sankeyChart.dispose();
        } catch (disposeError) {
          // 已经是销毁态，忽略
        }
        pageState.sankeyChart = null;
      }
      // X1：引导层是纯 DOM，必须在 init 之前清掉，否则会叠在新图上面
      clearFlowGuide(element);
      var chart = window.echarts.init(element, null, { renderer: "canvas" });
      pageState.sankeyChart = chart;
      chart.resize();
      chart.setOption(option, true);
      var current = chart.getOption();
      if (!current || !current.series || !current.series.length) {
        throw new Error("sankey chart lost its series");
      }
      return true;
    } catch (error) {
      try {
        if (pageState.sankeyChart) {
          pageState.sankeyChart.dispose();
        }
      } catch (disposeError) {
        // 忽略
      }
      pageState.sankeyChart = null;
      return false;
    }
  }

  /**
   * 资金流向卡：桑基优先，节点/连线不足或后端 insufficient 时降级雷达。
   *
   * v0.16.25（U10）修复三件事：
   *   1. 四要素同步：title / note / option / data-chart-mode 全部来自同一个 sankeyView()，
   *      不再「先设标题、再算 option、最后 setOption」分三步落地。
   *   2. 切月立刻用本地数据出图，不等异步 insights；后端数据只在月份对得上时才参与计算。
   *   3. 画布渲染失败自动降级雷达并整卡重写，杜绝「标题桑基 / 图是雷达」的矛盾态。
   *
   * X1（2026-12-09）：接入「自动 / 桑基 / 雷达」手动切换。切换按钮、强制形态、
   * 数据不足时的引导态全部走同一条「先算 view，再一次性落地」的路径，
   * 所以手动切换与切月共用同一套四要素同步保证。
   */
  function renderSankey() {
    var element = $("chart-sankey-main");
    var title = $("chart-sankey-title");
    var sub = $("chart-sankey-sub");
    var note = $("chart-sankey-note");
    var info = anchorMonthInfo();
    ensureFlowButtons();
    if (!element || typeof window.echarts === "undefined") {
      if (sub) {
        sub.textContent = info.month + 1 + " 月";
      }
      return;
    }
    var view = sankeyView(info, false);
    if (view.mode === "empty") {
      // 强制桑基但本月数据不够：销毁实例、出引导层，绝不画破图 / 白屏
      if (pageState.sankeyChart) {
        try {
          pageState.sankeyChart.dispose();
        } catch (disposeError) {
          // 已经是销毁态，忽略
        }
        pageState.sankeyChart = null;
      }
      clearFlowGuide(element);
      paintFlowGuide(element);
      paintSankey(view, element, title, sub, note, info);
      syncFlowModeButtons();
      return;
    }
    var rendered = applySankeyOption(element, view.option);
    if (!rendered && view.mode === "sankey") {
      // 桑基画不出来（数据异常 / ECharts 内部报错）：连标题文案一起退回雷达，
      // 保证用户在卡上看到的永远是一个自洽的图，而不是「标题桑基、tooltip 雷达」。
      view = sankeyView(info, true);
      applySankeyOption(element, view.option);
    }
    paintSankey(view, element, title, sub, note, info);
    syncFlowModeButtons();
  }

  /* ============ v0.16.20（F9）：消费人格徽章卡（镜像 dashboard-v017.js 的源节点） ============ */

  // 每种人格一个线性图标（内联 SVG，不引外部资源；颜色继承 currentColor → 跟着徽章主题色走）
  var PERSONA_ICONS = {
    food: "M6 3v7a2.5 2.5 0 0 0 5 0V3M8.5 12v9M17 3c-1.2 1.6-1.6 3.4-1.6 5s.4 3 1.6 4v9",
    shopping: "M6 8h12l-1 12H7L6 8Zm3 0V6a3 3 0 0 1 6 0v2",
    commute: "M4 16V9l2-4h12l2 4v7M4 16h16M7 20v-4m10 4v-4M7 12h10",
    fun: "M8 8h8a4 4 0 0 1 4 4v3a3 3 0 0 1-5 2l-2-2h-2l-2 2a3 3 0 0 1-5-2v-3a4 4 0 0 1 4-4ZM9 12v2m-1-1h2m6 0h.01M15 14h.01",
    home: "M4 11 12 4l8 7M6 10v10h12V10M10 20v-5h4v5",
    thrifty: "M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16Zm0 4v1.5c1.4.2 2.5.9 2.5 2.2 0 1.6-1.7 2-3 2.4-1.2.3-2 .7-2 1.6 0 .8.8 1.3 2 1.4V18",
  };

  var PERSONA_KINDS = ["food", "shopping", "commute", "fun", "home", "thrifty"];

  function personaKindOf(element) {
    var className = " " + String((element && element.className) || "") + " ";
    for (var i = 0; i < PERSONA_KINDS.length; i += 1) {
      if (className.indexOf("v017-persona--" + PERSONA_KINDS[i] + " ") >= 0) {
        return PERSONA_KINDS[i];
      }
    }
    return "thrifty";
  }

  /** 源文案是「干饭王 🍚」，徽章左边已经有图标，去掉尾部 emoji 避免重复 */
  function personaLabelClean(text) {
    var parts = String(text || "").trim().split(/\s+/);
    if (parts.length > 1) {
      var tail = parts[parts.length - 1];
      if (!/[\u4e00-\u9fa5]/.test(tail)) {
        parts.pop();
      }
    }
    return parts.join(" ");
  }

  function personaIconSvg(kind) {
    var path = PERSONA_ICONS[kind] || PERSONA_ICONS.thrifty;
    return (
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' +
      path +
      '"></path></svg>'
    );
  }

  /**
   * 把 #v017-persona 的当前状态镜像到图表页的人格卡。
   * 只读源节点、只写本卡内的节点，dashboard-v017.js 一行不改，首页布局也不动。
   */
  function syncPersonaCard() {
    var card = $("chart-persona-card");
    if (!card) {
      return;
    }
    var source = $("v017-persona");
    var label = source ? String(source.textContent || "").trim() : "";
    if (!source || source.hasAttribute("hidden") || !label) {
      card.hidden = true;
      card.removeAttribute("data-persona-kind");
      return;
    }
    var kind = personaKindOf(source);
    var clean = personaLabelClean(label);
    var subText = String(source.getAttribute("title") || "").replace(/^本月支出占比最高[:：]\s*/, "");
    var labelEl = $("chart-persona-label");
    var subEl = $("chart-persona-sub");
    var iconEl = $("chart-persona-icon");
    var meterEl = $("chart-persona-meter");
    var percentEl = $("chart-persona-percent");
    var topNameEl = $("chart-persona-topname");
    if (labelEl && labelEl.textContent !== clean) {
      labelEl.textContent = clean;
    }
    if (subEl) {
      var nextSub = subText ? "本月支出最高：" + subText : "";
      if (subEl.textContent !== nextSub) {
        subEl.textContent = nextSub;
      }
      subEl.hidden = !nextSub;
    }
    // 右侧大字块：从「居住（38%）」里拆出分类名与百分比，做视觉重心
    if (meterEl && percentEl && topNameEl) {
      var parsed = subText.match(/^(.+?)[（(]\s*(\d+(?:\.\d+)?)\s*%\s*[)）]\s*$/);
      if (parsed) {
        if (percentEl.textContent !== parsed[2] + "%") {
          percentEl.textContent = parsed[2] + "%";
        }
        if (topNameEl.textContent !== parsed[1]) {
          topNameEl.textContent = parsed[1];
        }
        meterEl.hidden = false;
        // 右侧大字已经写了「居住 38%」，副标题只留分类名，避免同一句话读两遍
        if (subEl) {
          var dedup = "本月支出最高：" + parsed[1];
          if (subEl.textContent !== dedup) {
            subEl.textContent = dedup;
          }
          subEl.hidden = false;
        }
      } else {
        meterEl.hidden = true;
      }
    }
    if (iconEl && card.getAttribute("data-persona-kind") !== kind) {
      iconEl.innerHTML = personaIconSvg(kind);
    }
    card.setAttribute("data-persona-kind", kind);
    card.hidden = false;
  }

  var personaObserver = null;

  /** 源节点由 dashboard-v017.js 在数据到位后创建，所以这里做「懒挂 + 多次重试」 */
  function watchPersona() {
    var source = $("v017-persona");
    if (source && !personaObserver && window.MutationObserver) {
      personaObserver = new MutationObserver(function () {
        syncPersonaCard();
      });
      personaObserver.observe(source, {
        attributes: true,
        attributeFilter: ["hidden", "class", "title"],
        childList: true,
        characterData: true,
        subtree: true,
      });
    }
    syncPersonaCard();
  }

  var personaRetryTimers = [200, 700, 1600, 3000];
  var personaRetryDone = false;

  function schedulePersonaRetry() {
    if (personaRetryDone) {
      return;
    }
    personaRetryDone = true;
    personaRetryTimers.forEach(function (delay) {
      window.setTimeout(watchPersona, delay);
    });
  }

  function renderSummary(buckets, range) {
    var body = $("chart-summary-body");
    var sub = $("chart-summary-sub");
    if (!body) {
      return;
    }
    if (sub) {
      sub.textContent = range.label;
    }
    var rows = buckets;
    if (pageState.period === "month" || pageState.period === "week") {
      var filled = buckets.filter(function (bucket) {
        return bucket.expense || bucket.income;
      });
      rows = filled.length ? filled : buckets.slice(0, 0);
    }
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="4" class="empty-cell">这段时间还没有收支记录</td></tr>';
      return;
    }
    var totals = totalsOf(buckets);
    var html = rows
      .map(function (bucket) {
        var label = bucket.label;
        if (bucket.date && pageState.period !== "week") {
          label = pad2(bucket.date.getMonth() + 1) + "-" + pad2(bucket.date.getDate());
        }
        return (
          "<tr>" +
          "<td>" +
          label +
          "</td>" +
          "<td class=\"text-end is-income\">" +
          (bucket.income ? moneySafe(bucket.income) : "—") +
          "</td>" +
          "<td class=\"text-end is-expense\">" +
          (bucket.expense ? moneySafe(bucket.expense) : "—") +
          "</td>" +
          "<td class=\"text-end is-net " +
          (bucket.net < 0 ? "is-negative" : "") +
          '">' +
          moneySafe(bucket.net) +
          "</td>" +
          "</tr>"
        );
      })
      .join("");
    body.innerHTML =
      html +
      '<tr class="chart-summary-total">' +
      "<td>合计</td>" +
      '<td class="text-end is-income">' +
      moneySafe(totals.income) +
      "</td>" +
      '<td class="text-end is-expense">' +
      moneySafe(totals.expense) +
      "</td>" +
      '<td class="text-end is-net ' +
      (totals.net < 0 ? "is-negative" : "") +
      '">' +
      moneySafe(totals.net) +
      "</td>" +
      "</tr>";
  }

  function renderPeriodLabel(range) {
    var label = $("chart-period-label");
    if (label) {
      label.textContent = range.label;
    }
  }

  function syncPeriodButtons() {
    var buttons = document.querySelectorAll("[data-chart-period]");
    Array.prototype.forEach.call(buttons, function (button) {
      button.classList.toggle(
        "active",
        button.getAttribute("data-chart-period") === pageState.period
      );
    });
    /* v0.17.1：滑块位置改由容器 data-active-period 驱动，替代 CSS :has()，
       切年/季/月/周时不再触发 :has() 样式失效重算。 */
    var periods = document.querySelector("#page-charts .chart-periods");
    if (periods) {
      periods.setAttribute("data-active-period", pageState.period || "year");
    }
  }

  function syncSeriesButtons() {
    var buttons = document.querySelectorAll("[data-chart-series]");
    Array.prototype.forEach.call(buttons, function (button) {
      button.classList.toggle(
        "active",
        button.getAttribute("data-chart-series") === pageState.series
      );
    });
  }

  /** U3：同步分类占比「饼图 / 环形」切换按钮的高亮与 aria-pressed */
  function syncCategoryModeButtons() {
    var buttons = document.querySelectorAll("[data-chart-category-mode]");
    Array.prototype.forEach.call(buttons, function (button) {
      var active = button.getAttribute("data-chart-category-mode") === pageState.categoryMode;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  /** 单卡渲染隔离：一张卡炸了不能拖垮整页，也不能挡住后面的「补拉洞察再重绘」 */
  function safeCardRender(label, render) {
    try {
      render();
    } catch (error) {
      if (window.console && typeof window.console.warn === "function") {
        window.console.warn("[charts] " + label + " 渲染失败，已跳过该卡", error);
      }
    }
  }

  function renderAll() {
    var records = pageState.records || [];
    var range = periodRange(pageState.period, pageState.anchor);
    var buckets = aggregate(records, range);
    var totals = totalsOf(buckets);
    renderPeriodLabel(range);
    renderOverview(totals);
    // B3-03：三张统计卡下方补一句「较上期」对比（纯本地计算，上期无基数就留白/破折号）
    renderOverviewDeltas(totals, records);
    renderTrend(buckets, range);
    // v0.16.20（F9）：对比卡改为「近 6 个月 收入 vs 支出」，自带锚点月，不再吃当前周期桶
    renderCompare();
    renderCumulative(buckets);
    // A2（2026-12-13）：总资产变化（全部账户「可用资金 + 持仓市值」的历史合计）
    // 与上面「累计结余」不同源不同口径，且要读 state.accounts，单卡失败不许拖垮整页
    safeCardRender("总资产变化", renderAssetTrend);
    // v0.15.4：分类占比同样吃 range（start/end 过滤）+ palette（换肤重算）
    renderCategory(range);
    // v0.16.20（F9）：资金流向（桑基 / 降级雷达）
    // v0.16.25（U10）：这一卡曾经因为 ECharts 抛错把整个 renderAll 打断，
    // 结果连末尾的 ensureInsights() 都没跑到 → 异步数据永远不补 → 卡面永久停在旧数据。
    // 现在单卡失败只影响这一卡。
    safeCardRender("资金流向", renderSankey);
    // A3（2026-12-13）：财富构成（现金 / 股票 / 基金 / 黄金…，按账户归类）
    safeCardRender("财富构成", renderWealth);
    renderSummary(buckets, range);
    // v0.16.20（F9）：人格徽章卡跟着数据 / 主题一起刷新
    watchPersona();
    syncPeriodButtons();
    syncSeriesButtons();
    syncCategoryModeButtons();
    // X1：资金流向「自动 / 桑基 / 雷达」按钮高亮
    ensureFlowButtons();
    syncFlowModeButtons();
    // v0.17：滚动联动 —— 页面可见时按当前滚动位置高亮，与可见卡片保持一致
    spyCurrent = "";
    if (!syncSectionFromScroll(true)) {
      syncSectionButtons(readStoredSection());
    }
    // v0.16.20（F9）：记下本次渲染用的断点档位（resize 时据此判断要不要整页重绘）
    pageState.narrow = isNarrowScreen();
    // v0.16.20（F9）：翻页 / 换周期后若洞察数据还停在上一页，异步补拉再重绘一次
    ensureInsights();
    // v0.16.62：记录本次渲染签名，供 renderChartsPage 判断「切页回来是否需要重建 ECharts」
    pageState.renderSig = renderSignature(records);
  }

  /** script.js 的 state 是全局词法变量（const），只能按名字取，不在 window 上 */
  function cachedRecords() {
    try {
      if (typeof state !== "undefined" && state && Array.isArray(state.allRecords)) {
        return state.allRecords;
      }
    } catch (error) {
      return null;
    }
    return null;
  }

  async function loadRecords(force) {
    if (!force && Array.isArray(pageState.records)) {
      return pageState.records;
    }
    var cached = cachedRecords();
    if (cached && cached.length) {
      pageState.records = cached;
      return pageState.records;
    }
    if (typeof window.api === "function") {
      var data = await window.api("/api/records");
      pageState.records = (data && data.records) || [];
    } else {
      pageState.records = [];
    }
    return pageState.records;
  }

  function recordsReady() {
    return Array.isArray(pageState.records) && pageState.records.length > 0;
  }

  /* v0.16.62：切页免重绘签名。
     reloadChartsPage() 已经做到「数据没变不再请求」，但每次回到图表页仍会走 renderAll()
     把 6 个 ECharts 全部重建一遍（桌面实测单次 130–215ms 长任务，就是切页卡顿的来源）。
     这里给当前渲染状态算一个签名：周期 / 锚点 / 系列 / 分类模式 / 流向模式 / 断点档位 /
     洞察月份 / 记录条数 + 首尾 id。签名没变说明画面和数据完全一致，直接跳过重绘，
     只补一次 resize（页面从 display:none 回来时保证画布尺寸正确）。 */
  function renderSignature(records) {
    var recs = records || [];
    var first = recs.length ? (recs[0] && (recs[0].id || recs[0].record_id || "")) : "";
    var last = recs.length ? (recs[recs.length - 1] && (recs[recs.length - 1].id || recs[recs.length - 1].record_id || "")) : "";
    var anchor = pageState.anchor instanceof Date ? pageState.anchor.toISOString().slice(0, 10) : String(pageState.anchor || "");
    return [
      pageState.period || "",
      anchor,
      pageState.series || "",
      pageState.categoryMode || "",
      pageState.flowMode || "",
      isNarrowScreen() ? "n" : "w",
      insights.key || "",
      recs.length,
      first,
      last,
      typeof state !== "undefined" && state && state.accounts ? state.accounts.length : 0
    ].join("|");
  }

  function resizeChartsAll() {
    [
      pageState.chart,
      pageState.compareChart,
      pageState.cumulativeChart,
      pageState.assetTrendChart,
      pageState.categoryChart,
      pageState.sankeyChart,
    ].forEach(function (instance) {
      if (instance && typeof instance.resize === "function") {
        try { instance.resize(); } catch (error) { /* 容器隐藏时忽略 */ }
      }
    });
  }

  async function renderChartsPage(force) {
    if (pageState.loading) {
      return;
    }
    pageState.loading = true;
    var body = $("chart-summary-body");
    if (body && force && !recordsReady()) {
      body.innerHTML = '<tr><td colspan="4" class="empty-cell">正在加载…</td></tr>';
    }
    try {
      // v0.17.2（性能）：ECharts 改为按需加载（首页不再同步引入 1 MB 库），
      // 进入图表页先等库就绪；加载失败时下面各图表函数仍按原逻辑跳过，不阻塞摘要表
      if (!window.echarts && typeof window.ensureEcharts === "function") {
        try {
          await window.ensureEcharts();
        } catch (error) {
          /* 图表库加载失败：摘要与人格照常渲染 */
        }
      }
      var records = await loadRecords(force);
      if (!records.length) {
        pageState.records = records;
      }
      // v0.16.20（F9）：B4 四个洞察接口一次拉齐；全部失败也只会是 null，
      // 不抛错、不阻塞——每张卡各自回退本地聚合，页面照常渲染
      await loadInsights(force);
      var sig = renderSignature(records);
      if (!force && pageState.renderSig === sig && pageState.chart) {
        // 数据与视图状态都没变：不重建 ECharts，只校准画布尺寸
        resizeChartsAll();
      } else {
        renderAll();
      }
      // v0.17：渲染完成后按实际滚动位置校准子菜单高亮
      window.setTimeout(function () {
        spyCurrent = "";
        syncSectionFromScroll(true);
      }, 60);
      // 人格源节点由 dashboard-v017.js 异步写入，挂一次轮询重试兜住时序
      schedulePersonaRetry();
    } catch (error) {
      if (body) {
        body.innerHTML = '<tr><td colspan="4" class="empty-cell">图表加载失败，请稍后重试</td></tr>';
      }
      if (typeof window.toast === "function") {
        window.toast((error && error.message) || "图表加载失败", "error");
      }
    } finally {
      pageState.loading = false;
    }
  }

  function cardOfSection(section) {
    return $(SECTION_CARD_MAP[section] || "chart-overview");
  }

  function scrollToCard(section) {
    var target = cardOfSection(section);
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  /* ================= v0.16.3（N2）：图表卡全屏查看 =================
   * 对标木木记账 EchartLandscapePage：点卡片右上角 ⤢ 让该图表铺满视口，
   * 退出后必须对 ECharts 实例 resize()，否则画布仍停在旧尺寸上被拉伸。
   * 全屏只影响表现层，不改任何取数 / 聚合 / 统计逻辑。
   */
  var FULLSCREEN_INSTANCE_MAP = {
    "chart-trend-card": "chart",
    "chart-compare-card": "compareChart",
    "chart-category-card": "categoryChart",
    "chart-sankey-card": "sankeyChart",
    "chart-cumulative-card": "cumulativeChart",
    // A2（2026-12-13）：总资产变化卡的全屏按钮（本卡自带 ⤢，退出后必须 resize）
    "chart-asset-trend-card": "assetTrendChart",
  };
  var fsState = {
    cardId: null,
    mask: null,
    // 记住进入全屏前焦点，退出后还回去（键盘用户不至于丢失位置）
    lastFocus: null,
  };

  function fsInstance(cardId) {
    var key = FULLSCREEN_INSTANCE_MAP[cardId];
    if (!key) {
      return null;
    }
    return pageState[key] || null;
  }

  /** 全屏态切换后容器尺寸变了，必须让 ECharts 重算画布。
   *  立刻来一次（rAF 保证布局已生效）+ 260ms 后再来一次（兜住 CSS 过渡） */
  function fsResize(cardId) {
    var run = function () {
      var instance = fsInstance(cardId);
      if (instance && typeof instance.resize === "function") {
        instance.resize();
      }
    };
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(function () {
        window.setTimeout(run, 0);
      });
    } else {
      window.setTimeout(run, 0);
    }
    window.setTimeout(run, 300);
  }

  function fsSyncButton(card, active) {
    var button = card ? card.querySelector(".chart-fullscreen-btn") : null;
    if (!button) {
      return;
    }
    button.textContent = active ? "✕" : "⤢";
    button.setAttribute("aria-pressed", active ? "true" : "false");
    button.setAttribute("aria-label", active ? "退出全屏" : "全屏查看");
    button.setAttribute("title", active ? "退出全屏（Esc）" : "全屏查看");
  }

  function fsRemoveMask() {
    if (fsState.mask && fsState.mask.parentNode) {
      fsState.mask.parentNode.removeChild(fsState.mask);
    }
    fsState.mask = null;
  }

  function fsEnsureMask() {
    if (!fsState.mask) {
      var mask = document.createElement("div");
      mask.className = "chart-fs-mask";
      mask.setAttribute("aria-hidden", "true");
      // 点遮罩（全屏卡之外）退出；桌面端卡片留了边距，遮罩可见可点
      mask.addEventListener("click", function () {
        fsExit();
      });
      document.body.appendChild(mask);
      fsState.mask = mask;
    }
    return fsState.mask;
  }

  function fsExit() {
    var cardId = fsState.cardId;
    if (!cardId) {
      return;
    }
    var card = $(cardId);
    fsState.cardId = null;
    if (card) {
      card.classList.remove("is-fullscreen");
      fsSyncButton(card, false);
    }
    document.body.classList.remove("chart-fs-open");
    fsRemoveMask();
    if (fsState.lastFocus && typeof fsState.lastFocus.focus === "function") {
      try {
        fsState.lastFocus.focus();
      } catch (error) {
        /* 焦点元素已卸载，忽略 */
      }
    }
    fsState.lastFocus = null;
    // 退出后恢复原尺寸：不 resize 图表会留在全屏的画布尺寸
    fsResize(cardId);
  }

  function fsEnter(cardId) {
    var card = $(cardId);
    if (!card) {
      return;
    }
    // 同一时间只允许一张卡全屏：先关旧的
    fsExit();
    var trigger = card.querySelector(".chart-fullscreen-btn");
    fsState.lastFocus = trigger || null;
    fsEnsureMask();
    card.classList.add("is-fullscreen");
    document.body.classList.add("chart-fs-open");
    fsState.cardId = cardId;
    fsSyncButton(card, true);
    fsResize(cardId);
  }

  function fsToggle(cardId) {
    if (fsState.cardId === cardId) {
      fsExit();
    } else {
      fsEnter(cardId);
    }
  }

  function bind() {
    var prev = $("chart-prev");
    var next = $("chart-next");
    if (prev) {
      prev.addEventListener("click", function () {
        pageState.anchor = shiftAnchor(pageState.period, pageState.anchor, -1);
        renderAll();
      });
    }
    if (next) {
      next.addEventListener("click", function () {
        pageState.anchor = shiftAnchor(pageState.period, pageState.anchor, 1);
        renderAll();
      });
    }

    document.addEventListener("click", function (event) {
      // v0.16.3（N2）：全屏按钮优先，避免被下面的图表交互分支吃掉
      var fsButton = event.target.closest("[data-chart-fullscreen]");
      if (fsButton) {
        event.preventDefault();
        fsToggle(fsButton.getAttribute("data-chart-fullscreen"));
        return;
      }
      var periodButton = event.target.closest("[data-chart-period]");
      if (periodButton) {
        var period = periodButton.getAttribute("data-chart-period");
        if (period !== pageState.period) {
          pageState.period = period;
          // 切换维度回到「当前时间」，避免在去年 12 月切到周看到诡异的空窗
          pageState.anchor = new Date();
          // 数据已经在本地就直接重绘，不必再走一次「正在加载」的闪屏
          if (recordsReady()) {
            renderAll();
          } else {
            renderChartsPage(true);
          }
        }
        return;
      }
      var seriesButton = event.target.closest("[data-chart-series]");
      if (seriesButton) {
        pageState.series = seriesButton.getAttribute("data-chart-series");
        renderAll();
        return;
      }
      // U3（2026-12-08）：分类占比「饼图 / 环形」切换，仅重绘该卡，不动其它图
      var categoryModeButton = event.target.closest("[data-chart-category-mode]");
      if (categoryModeButton) {
        var mode = categoryModeButton.getAttribute("data-chart-category-mode");
        if (mode !== pageState.categoryMode) {
          pageState.categoryMode = mode === "donut" ? "donut" : "pie";
          syncCategoryModeButtons();
          renderCategory(periodRange(pageState.period, pageState.anchor));
        }
        return;
      }
      // X1（2026-12-09）：资金流向「自动 / 桑基 / 雷达」切换，仅重绘该卡，不动其它图。
      // 引导层里的「切到雷达」按钮用的是同一个 data-chart-flow-mode，走同一条委托。
      var flowModeButton = event.target.closest("[data-chart-flow-mode]");
      if (flowModeButton) {
        var flowMode = flowModeButton.getAttribute("data-chart-flow-mode");
        var nextFlow =
          flowMode === "sankey" || flowMode === "radar" ? flowMode : "auto";
        if (nextFlow !== pageState.flowMode) {
          pageState.flowMode = nextFlow;
          syncFlowModeButtons();
          safeCardRender("资金流向", renderSankey);
        }
        return;
      }
      var subnavButton = event.target.closest("[data-chart-section]");
      if (subnavButton) {
        var section = subnavButton.getAttribute("data-chart-section");
        syncSectionButtons(section);
        // B3-01：切完定位 + 目标卡片短暂高亮，并记住这次选择（下次进页面温和恢复）
        spyCurrent = section;
        spyProgrammatic = true;
        window.clearTimeout(spySettleTimer);
        spySettleTimer = window.setTimeout(function () {
          spyProgrammatic = false;
          scheduleSpySync(true);
        }, 320);
        scrollToCard(section);
        flashCard(cardOfSection(section));
        storeSection(section);
      }
    });

    // v0.16.3（N2）：Esc 退出全屏（浏览器原生全屏无此需求，这里是页面内全屏态）
    document.addEventListener("keydown", function (event) {
      if (event.key !== "Escape" && event.key !== "Esc") {
        return;
      }
      if (fsState.cardId) {
        event.preventDefault();
        fsExit();
      }
    });

    var resizeTimer = null;
    window.addEventListener("resize", function () {
      if (!($("page-charts") && $("page-charts").classList.contains("active"))) {
        return;
      }
      // v0.15.5：三个实例一起 resize，否则新加的两张图会留在旧尺寸上被拉伸
      // v0.15.4：分类占比实例一并 resize
      // v0.16.20（F9）：桑基 / 雷达共用实例，一并 resize
      // A2（2026-12-13）：总资产变化折线一并 resize
      [
        pageState.chart,
        pageState.compareChart,
        pageState.cumulativeChart,
        pageState.assetTrendChart,
        pageState.categoryChart,
        pageState.sankeyChart,
      ].forEach(function (instance) {
        if (instance) {
          instance.resize();
        }
      });
      // v0.16.20（F9）关键修复：跨过窄屏断点（768px）时 grid 边距、轴字号、图例策略都变了，
      // 只 resize 不会重算 option —— 手机转屏 / 桌面拖窗口后图表会一直停在上一档的排版
      // （右轴刻度挤着「预计 ¥X」标签就是这么暴露的）。这里防抖后判定，跨档就整页重绘一次。
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(function () {
        var narrow = isNarrowScreen();
        if (pageState.narrow !== narrow) {
          pageState.narrow = narrow;
          renderAll();
        }
      }, 140);
    });

    // 深浅色切换后 ECharts 的配色得重算一遍。
    // v0.13.1：除 data-theme 外一并监听 data-mode（若有实现会用它），保证任意换肤入口都即时生效。
    if (window.MutationObserver) {
      var observer = new MutationObserver(function () {
        if (pageState.chart) {
          renderAll();
        }
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-mode"],
      });
    }

    // v0.17：滚动联动子菜单高亮
    bindScrollSpy();

    if (typeof window.addEventListener === "function") {
      window.addEventListener("records:changed", function () {
        chartsDirty = true;
        if ($("page-charts") && $("page-charts").classList.contains("active")) {
          chartsDirty = false;
          renderChartsPage(true);
        }
      });
    }
  }

  window.renderChartsPage = renderChartsPage;
  window.reloadChartsPage = function () {
    /* v0.16.27.4（性能）：原来每次切到图表页都把 records 置 null 并 force 拉 4 个洞察接口，
       实测首次 97ms / 147 次样式重算。只有 records:changed 之后才需要 force；
       纯切页走缓存重绘，数据不变时不再重复请求。 */
    if (!chartsDirty && recordsReady() && insights.key === insightMonthKey()) {
      return renderChartsPage(false);
    }
    chartsDirty = false;
    pageState.records = null;
    return renderChartsPage(true);
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bind);
  } else {
    bind();
  }
})();
