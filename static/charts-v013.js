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
    // v0.15.4：分类占比环形图实例
    categoryChart: null,
    records: null,
    loading: false,
  };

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

  /** 把账目按当前周期分桶汇总 */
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

    records.forEach(function (record) {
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

  function trendOption(buckets, seriesKey) {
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

    return {
      animationDuration: 520,
      grid: { left: 12, right: 22, top: 26, bottom: 8, containLabel: true },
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
          return (
            "<div style='font-weight:600;margin-bottom:4px'>" +
            point.axisValue +
            "</div>" +
            meta.label +
            "：" +
            moneySafe(point.value)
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
          formatter: function (value) {
            return Math.abs(value) >= 10000 ? value / 10000 + "w" : String(value);
          },
        },
      },
      series: [
        {
          name: meta.label,
          type: "line",
          smooth: 0.32,
          showSymbol: false,
          symbolSize: 7,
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
              formatter: function (params) {
                return params.name + "  " + moneySafe(params.value);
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
                yAxis: Number(avg.toFixed(2)),
                name: "均值",
                lineStyle: { color: avgColor },
                label: { color: avgColor, position: "insideStartTop" },
              },
            ],
          },
        },
      ],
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

  function renderTrend(buckets) {
    var element = $("chart-trend-main");
    if (!element || typeof window.echarts === "undefined") {
      return;
    }
    if (!pageState.chart) {
      pageState.chart = window.echarts.init(element, null, { renderer: "canvas" });
    }
    pageState.chart.resize();
    pageState.chart.setOption(trendOption(buckets, pageState.series), true);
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

  /** 柱宽自适应：>20 桶（月）收窄到 12，10-20 桶（年）用 22，≤10 桶（季 / 周）放大到 34 */
  function compareBarWidth(bucketCount) {
    if (bucketCount > 20) {
      return 12;
    }
    if (bucketCount >= 10) {
      return 22;
    }
    return 34;
  }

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

  /**
   * 收支对比柱状图。柱数 == 当前周期桶数（年 12 / 季 3 / 月 28-31 / 周 7），
   * 这样四个周期切换时图表的「密度」肉眼可辨，而不是同一条折线换个形状。
   */
  function compareOption(buckets) {
    var palette = chartTokens();
    var textColor = palette.text || "#475569";
    var strongColor = palette.strong || "#1e293b";
    var gridLine = palette.line || "#e6ebf2";
    var incomeColor = seriesColor("income");
    var expenseColor = seriesColor("expense");
    var barWidth = compareBarWidth(buckets.length);

    var labels = buckets.map(function (bucket) {
      return bucket.label;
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

    return {
      animationDuration: 520,
      legend: {
        data: ["收入", "支出"],
        top: 0,
        right: 0,
        itemWidth: 10,
        itemHeight: 10,
        itemGap: 14,
        icon: "roundRect",
        textStyle: { color: textColor, fontSize: 11 },
      },
      grid: { left: 12, right: 16, top: 36, bottom: 6, containLabel: true },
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
          lines.push(
            "<div style='margin-top:2px;color:" +
              textColor +
              "'>结余：" +
              moneySafe(Number((income - expense).toFixed(2))) +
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
          name: "收入",
          type: "bar",
          data: incomeValues,
          barMaxWidth: barWidth,
          barGap: "18%",
          barCategoryGap: "32%",
          itemStyle: { color: incomeColor, borderRadius: [3, 3, 0, 0] },
          emphasis: { focus: "series" },
        },
        {
          name: "支出",
          type: "bar",
          data: expenseValues,
          barMaxWidth: barWidth,
          itemStyle: { color: expenseColor, borderRadius: [3, 3, 0, 0] },
          emphasis: { focus: "series" },
        },
      ],
      graphic: hasData ? [] : emptyGraphic("这段时间还没有收支记录", textColor),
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

  function renderCompare(buckets, range) {
    var element = $("chart-compare-main");
    var sub = $("chart-compare-sub");
    if (sub) {
      sub.textContent = (range && range.label) || "";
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
    (records || []).forEach(function (record) {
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

  function categoryOption(result) {
    var palette = chartTokens();
    var textColor = palette.text || "#475569";
    var strongColor = palette.strong || "#1e293b";
    var surfaceColor = palette.surface || "#ffffff";
    var hasData = result.list.length > 0 && result.total > 0;
    var colors = categoryColors(result.list.length);
    var data = result.list.map(function (item, index) {
      return { name: item.name, value: item.value, itemStyle: { color: colors[index] } };
    });
    return {
      backgroundColor: "transparent",
      color: colors,
      tooltip: {
        trigger: "item",
        formatter: function (params) {
          var pct = result.total > 0 ? ((params.value / result.total) * 100).toFixed(1) : "0.0";
          return params.name + " · " + moneySafe(params.value) + " · " + pct + "%";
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
        ? [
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
      series: [
        {
          type: "pie",
          name: "分类占比",
          radius: ["42%", "66%"],
          center: ["50%", "50%"],
          avoidLabelOverlap: true,
          label: { show: false },
          labelLine: { show: false },
          itemStyle: { borderColor: surfaceColor, borderWidth: 2 },
          emphasis: { scale: true, scaleSize: 4, label: { show: false } },
          data: data,
        },
      ],
    };
  }

  function renderCategory(range) {
    var element = $("chart-category-main");
    var sub = $("chart-category-sub");
    if (sub) {
      sub.textContent = (range && range.label) || "";
    }
    if (!element || typeof window.echarts === "undefined") {
      return;
    }
    if (!pageState.categoryChart) {
      pageState.categoryChart = window.echarts.init(element, null, { renderer: "canvas" });
    }
    pageState.categoryChart.resize();
    pageState.categoryChart.setOption(categoryOption(categorySlices(pageState.records || [], range)), true);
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

  function renderAll() {
    var records = pageState.records || [];
    var range = periodRange(pageState.period, pageState.anchor);
    var buckets = aggregate(records, range);
    var totals = totalsOf(buckets);
    renderPeriodLabel(range);
    renderOverview(totals);
    // B3-03：三张统计卡下方补一句「较上期」对比（纯本地计算，上期无基数就留白/破折号）
    renderOverviewDeltas(totals, records);
    renderTrend(buckets);
    // v0.15.5：两张新图跟着周期 / 翻页 / 换肤一起重绘
    renderCompare(buckets, range);
    renderCumulative(buckets);
    // v0.15.4：分类占比同样吃 range（start/end 过滤）+ palette（换肤重算）
    renderCategory(range);
    renderSummary(buckets, range);
    syncPeriodButtons();
    syncSeriesButtons();
    // B3-01：进页面 / 重绘时温和恢复上次选中的子菜单高亮（不强制滚动，避免打断阅读）
    syncSectionButtons(readStoredSection());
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
      var records = await loadRecords(force);
      if (!records.length) {
        pageState.records = records;
      }
      renderAll();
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
    "chart-cumulative-card": "cumulativeChart",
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
      var subnavButton = event.target.closest("[data-chart-section]");
      if (subnavButton) {
        var section = subnavButton.getAttribute("data-chart-section");
        syncSectionButtons(section);
        // B3-01：切完定位 + 目标卡片短暂高亮，并记住这次选择（下次进页面温和恢复）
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

    window.addEventListener("resize", function () {
      if (!($("page-charts") && $("page-charts").classList.contains("active"))) {
        return;
      }
      // v0.15.5：三个实例一起 resize，否则新加的两张图会留在旧尺寸上被拉伸
      // v0.15.4：分类占比实例一并 resize
      [pageState.chart, pageState.compareChart, pageState.cumulativeChart, pageState.categoryChart].forEach(
        function (instance) {
          if (instance) {
            instance.resize();
          }
        }
      );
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

    if (typeof window.addEventListener === "function") {
      window.addEventListener("records:changed", function () {
        if ($("page-charts") && $("page-charts").classList.contains("active")) {
          renderChartsPage(true);
        }
      });
    }
  }

  window.renderChartsPage = renderChartsPage;
  window.reloadChartsPage = function () {
    pageState.records = null;
    return renderChartsPage(true);
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bind);
  } else {
    bind();
  }
})();
