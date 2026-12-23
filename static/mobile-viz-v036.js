/* ==========================================================================
 * mobile-viz-v036.js — 首页「数据可视化」卡 · 手机端 ECharts 文字最小调整
 * --------------------------------------------------------------------------
 * 只在 @media (max-width: 768px) 生效；桌面端不做任何 setOption。
 * 不修改 script.js / charts-v013.js：通过 echarts.getInstanceByDom 取到
 * #chart-pie / #chart-trend 的既有实例，包一层 setOption：
 *   - 脚本每次重绘（换肤 / 数据刷新 / 点刷新）后，自动补一次「手机端可读性」
 *     增量 option（只覆盖字号 / 图例位置 / 网格留白，不碰数据与颜色）；
 *   - 从手机宽度跨回桌面宽度时调用 window.renderCharts()，恢复桌面原始版式。
 *
 * 调整项：
 *   饼图：图例 11 → 12px，标签 11 → 12px（超长截断），环径略收，中心留白；
 *   趋势：图例 10 → 11.5px 移到左上，grid.top 60 → 28，x/y 轴标签 10 → 11px，
 *         x 轴 interval:auto + hideOverlap 保证 360px 下刻度不重叠；
 *   prefers-reduced-motion: reduce 时关闭 ECharts 动画。
 * ========================================================================== */
(function () {
  "use strict";

  var MOBILE_QUERY = "(max-width: 768px)";
  var REDUCE_QUERY = "(prefers-reduced-motion: reduce)";
  var WRAP_FLAG = "__zhzVizV036Wrapped";
  var IDS = ["chart-pie", "chart-trend"];
  var busy = false;

  function matches(query) {
    try {
      return !!(window.matchMedia && window.matchMedia(query).matches);
    } catch (error) {
      return false;
    }
  }

  function isMobile() {
    return matches(MOBILE_QUERY);
  }

  function reducedMotion() {
    return matches(REDUCE_QUERY);
  }

  function pieOverride() {
    var option = {
      legend: {
        bottom: 0,
        itemWidth: 9,
        itemHeight: 9,
        itemGap: 8,
        textStyle: { fontSize: 12, lineHeight: 16 },
      },
      series: [
        {
          radius: ["36%", "60%"],
          center: ["50%", "43%"],
          label: { fontSize: 12, overflow: "truncate", width: 86 },
          labelLine: { length: 6, length2: 6 },
          emphasis: { label: { fontSize: 13 } },
        },
      ],
    };
    if (reducedMotion()) {
      option.animation = false;
    }
    return option;
  }

  function trendOverride() {
    var option = {
      legend: {
        top: 0,
        left: 0,
        right: "auto",
        itemWidth: 12,
        itemHeight: 8,
        itemGap: 10,
        textStyle: { fontSize: 11.5, lineHeight: 16 },
      },
      // 原 grid.top:60 是为了给 top:30 的图例让位；图例挪到左上后收到 28
      grid: { left: 2, right: 8, top: 28, bottom: 2, containLabel: true },
      xAxis: {
        axisLabel: { fontSize: 11, interval: "auto", hideOverlap: true, margin: 6 },
      },
      yAxis: {
        axisLabel: { fontSize: 11, margin: 6 },
      },
      series: [
        { markPoint: { label: { fontSize: 11 } } },
        { markPoint: { label: { fontSize: 11 } } },
        { markPoint: { label: { fontSize: 11 } } },
      ],
    };
    if (reducedMotion()) {
      option.animation = false;
    }
    return option;
  }

  function kindOf(instance) {
    var dom = instance && typeof instance.getDom === "function" ? instance.getDom() : null;
    var id = dom && dom.id;
    if (id === "chart-pie") {
      return "pie";
    }
    if (id === "chart-trend") {
      return "trend";
    }
    return "";
  }

  function applyInstance(instance) {
    if (!instance || busy || !isMobile()) {
      return;
    }
    var kind = kindOf(instance);
    if (!kind) {
      return;
    }
    busy = true;
    try {
      instance.setOption(kind === "pie" ? pieOverride() : trendOverride(), false);
    } catch (error) {
      /* 实例被 dispose / 尚未就绪：忽略，下次扫描再试 */
    } finally {
      busy = false;
    }
  }

  function wrapInstance(instance) {
    if (!instance || instance[WRAP_FLAG]) {
      return false;
    }
    var original = instance.setOption;
    if (typeof original !== "function") {
      return false;
    }
    instance[WRAP_FLAG] = true;
    instance.setOption = function () {
      var result = original.apply(this, arguments);
      // busy 时说明正在写本次的手机端覆盖，不能递归
      if (!busy && isMobile()) {
        applyInstance(instance);
      }
      return result;
    };
    return true;
  }

  function instanceOf(id) {
    var el = document.getElementById(id);
    if (!el) {
      return null;
    }
    var echarts = window.echarts;
    if (echarts && typeof echarts.getInstanceByDom === "function") {
      try {
        var real = echarts.getInstanceByDom(el);
        if (real) {
          return real;
        }
      } catch (error) {
        /* 继续尝试首页迷你图表实例 */
      }
    }
    // v0.17.2（性能）：首页图表改为轻量 Canvas 迷你图表，同样接管 setOption 做手机端字号覆盖
    var mini = window.__zhzMiniCharts;
    if (mini && typeof mini.getInstanceByDom === "function") {
      try {
        return mini.getInstanceByDom(el);
      } catch (error) {
        return null;
      }
    }
    return null;
  }

  var pollTimer = 0;

  function allWrapped() {
    for (var i = 0; i < IDS.length; i += 1) {
      var instance = instanceOf(IDS[i]);
      if (!instance || !instance[WRAP_FLAG]) {
        return false;
      }
    }
    return true;
  }

  function stopPoll() {
    if (pollTimer) {
      window.clearInterval(pollTimer);
      pollTimer = 0;
    }
  }

  function ensurePoll() {
    if (!pollTimer) {
      pollTimer = window.setInterval(scan, 500);
    }
  }

  function scan() {
    for (var i = 0; i < IDS.length; i += 1) {
      var instance = instanceOf(IDS[i]);
      if (!instance) {
        continue;
      }
      if (wrapInstance(instance) && isMobile()) {
        applyInstance(instance);
      }
    }
    /* v0.16.66：两个实例都包好就停掉 500ms 轮询（旧版整个会话一直空转）；
       数据刷新若重建了实例，由 records:changed 重新拉起。 */
    if (allWrapped()) {
      stopPoll();
    }
  }

  function applyAll() {
    for (var i = 0; i < IDS.length; i += 1) {
      var instance = instanceOf(IDS[i]);
      if (instance) {
        applyInstance(instance);
      }
    }
  }

  function onMediaChange() {
    if (isMobile()) {
      scan();
      applyAll();
    } else if (typeof window.renderCharts === "function") {
      // 回到桌面：让 script.js 用它自己的 option 完整重绘一次（wrapper 在桌面不再覆盖）
      try {
        window.renderCharts();
      } catch (error) {
        /* 图表尚未初始化：忽略 */
      }
    }
  }

  function bindMedia(query, handler) {
    try {
      var mql = window.matchMedia(query);
      if (mql.addEventListener) {
        mql.addEventListener("change", handler);
      } else if (mql.addListener) {
        mql.addListener(handler);
      }
    } catch (error) {
      /* 老浏览器不支持时靠轮询兜底 */
    }
  }

  function bindChartSwitch() {
    var panel = document.getElementById("home-charts-panel");
    var charts = panel && panel.querySelector(".charts-grid");
    if (!charts) return;
    var buttons = Array.from(panel.querySelectorAll("[data-home-chart]"));
    var slides = Array.from(charts.children);
    function sync() {
      var selected = charts.scrollLeft > charts.clientWidth / 2 ? 1 : 0;
      buttons.forEach(function (button, index) {
        button.setAttribute("aria-pressed", String(index === selected));
      });
    }
    buttons.forEach(function (button, index) {
      button.addEventListener("click", function () {
        var offset = slides[index].getBoundingClientRect().left - charts.getBoundingClientRect().left;
        charts.scrollTo({
          left: charts.scrollLeft + offset,
          behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth"
        });
      });
    });
    charts.addEventListener("scroll", sync, { passive: true });
    sync();
  }

  function start() {
    bindChartSwitch();
    scan();
    bindMedia(MOBILE_QUERY, onMediaChange);
    bindMedia(REDUCE_QUERY, applyAll);
    window.addEventListener("resize", scan, { passive: true });
    // script.js 的实例在数据到达后才 init；用轻量轮询兜住时序（两个实例包好后自动停止）
    ensurePoll();
    window.addEventListener("records:changed", function () {
      ensurePoll();
      scan();
    });
    // v0.17.2：真实 ECharts 按需加载完成后重扫一次（投资 K 线 / 图表页等新实例）
    window.addEventListener("echarts-ready", scan);
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", scan);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
