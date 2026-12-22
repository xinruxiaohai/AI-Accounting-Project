/* ==========================================================================
 * v0.15.4 · Agent B · 网页端动效与美化专项覆盖层（motion-v0154.js）
 *
 * 只做「动效增强」，不碰账务逻辑 / 接口 / 数据结构。
 * 依赖 script.js 暴露的全局函数（rollAmountsOnEnter / animateNumber /
 * renderBudget / renderCharts / __zhRefresh），本脚本在其之后加载。
 *
 * 红线：不新增重排动画；reduced-motion 下整体短路。
 * ========================================================================== */
(function () {
  "use strict";

  var reduceQuery = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)");
  if (reduceQuery && reduceQuery.matches) {
    return;
  }

  var $ = function (id) {
    return document.getElementById(id);
  };

  /* ========================================================================
   * A1 · 金额数字滚动
   * script.js 已有 count-up 能力（首次渲染从 0 滚到目标、进页面重播）。
   * 这里补的是「切月份 / 刷新数据后重播」：复用它的 animateNumber 令牌机制，
   * 不自己另起 rAF，避免两条动画抢写同一个节点。
   * ======================================================================== */
  function replayHomeAmounts() {
    if (typeof window.rollAmountsOnEnter === "function") {
      try {
        window.rollAmountsOnEnter("home");
      } catch (error) {
        /* 动效失败绝不影响业务 */
      }
    }
  }

  var origRefresh = window.__zhRefresh;
  if (typeof origRefresh === "function") {
    window.__zhRefresh = function () {
      var result = origRefresh.apply(this, arguments);
      try {
        Promise.resolve(result).then(function () {
          window.setTimeout(replayHomeAmounts, 60);
        });
      } catch (error) {
        /* ignore */
      }
      return result;
    };
  }

  // 月份徽章变化时重播（切月、刷新数据都会改写这些节点）
  ["hero-month-label", "calendar-title"].forEach(function (id) {
    var label = $(id);
    if (!label || !window.MutationObserver) {
      return;
    }
    var last = label.textContent;
    new MutationObserver(function () {
      var current = label.textContent;
      if (current !== last) {
        last = current;
        window.setTimeout(replayHomeAmounts, 40);
      }
    }).observe(label, { childList: true, characterData: true, subtree: true });
  });

  // 首屏补一次，确保入场时一定看得到滚动（脚本加载晚于业务渲染）
  window.setTimeout(replayHomeAmounts, 120);

  /* ========================================================================
   * A3 · 预算环 stroke-dashoffset 从空画到目标
   * script.js 用 setAttribute 写目标偏移，CSS 自带 0.55s transition。
   * 这里在补间期间临时关掉该 transition，用 rAF 从满偏移画到目标值。
   * ======================================================================== */
  var arc = $("budget-ring-arc");
  var RING_CIRCUMFERENCE = 326.73;
  var ringFrame = 0;

  function replayRing() {
    if (!arc) {
      return;
    }
    var raw = parseFloat(arc.getAttribute("stroke-dashoffset"));
    var target = isFinite(raw) ? raw : RING_CIRCUMFERENCE;
    window.cancelAnimationFrame(ringFrame);
    arc.classList.add("zhz-ring-anim");

    var startedAt = window.performance ? performance.now() : Date.now();
    var duration = 900;

    function step(now) {
      var progress = Math.max(0, Math.min(1, (now - startedAt) / duration));
      var eased = 1 - Math.pow(1 - progress, 3);
      var value = RING_CIRCUMFERENCE + (target - RING_CIRCUMFERENCE) * eased;
      arc.setAttribute("stroke-dashoffset", value.toFixed(2));
      if (progress < 1) {
        ringFrame = window.requestAnimationFrame(step);
      } else {
        arc.classList.remove("zhz-ring-anim");
        arc.setAttribute("stroke-dashoffset", String(target));
      }
    }
    ringFrame = window.requestAnimationFrame(step);
  }

  var origRenderBudget = window.renderBudget;
  if (typeof origRenderBudget === "function") {
    window.renderBudget = function () {
      var result = origRenderBudget.apply(this, arguments);
      window.setTimeout(replayRing, 20);
      return result;
    };
  }
  window.setTimeout(replayRing, 220);

  /* ========================================================================
   * B2 · 切换指示条滑动 + 图标轻弹
   * 指示条只动 transform；宽高是静态赋值，不进 transition。
   * ======================================================================== */
  var tabbar = $("mobile-tabbar");
  var nav = document.querySelector(".sidebar-nav");

  function ensureIndicator(container, className) {
    if (!container || container.querySelector("." + className)) {
      return null;
    }
    var indicator = document.createElement("span");
    indicator.className = className;
    indicator.setAttribute("aria-hidden", "true");
    container.appendChild(indicator);
    return indicator;
  }

  var tabIndicator = ensureIndicator(tabbar, "zhz-tab-indicator");
  var navIndicator = ensureIndicator(nav, "zhz-nav-indicator");

  function placeIndicator(container, indicator, activeSelector) {
    if (!container || !indicator) {
      return;
    }
    var active = container.querySelector(activeSelector);
    if (!active) {
      return;
    }
    indicator.style.width = active.offsetWidth + "px";
    indicator.style.height = active.offsetHeight + "px";
    indicator.style.transform =
      "translate3d(" + active.offsetLeft + "px," + active.offsetTop + "px,0)";
  }

  function updateIndicators() {
    placeIndicator(tabbar, tabIndicator, ".mtab-item.active");
    placeIndicator(nav, navIndicator, ".nav-item.active");
  }

  function popIcon(item) {
    if (!item) {
      return;
    }
    var icon = item.querySelector("svg, i, .nav-icon") || item.firstElementChild;
    if (!icon) {
      return;
    }
    icon.classList.remove("zhz-pop");
    // 强制重排以重启动画（仅读一次布局，不在动画中持续改尺寸）
    void icon.offsetWidth;
    icon.classList.add("zhz-pop");
    window.setTimeout(function () {
      icon.classList.remove("zhz-pop");
    }, 420);
  }

  document.addEventListener(
    "click",
    function (event) {
      var target = event.target;
      if (!target || !target.closest) {
        return;
      }
      var mtab = target.closest(".mtab-item");
      var navItem = target.closest(".nav-item");
      if (mtab) {
        popIcon(mtab);
        window.setTimeout(updateIndicators, 0);
      } else if (navItem) {
        popIcon(navItem);
        window.setTimeout(updateIndicators, 0);
      }
    },
    true
  );

  if (window.MutationObserver) {
    [tabbar, nav].forEach(function (container) {
      if (!container) {
        return;
      }
      new MutationObserver(function () {
        updateIndicators();
      }).observe(container, {
        attributes: true,
        attributeFilter: ["class"],
        subtree: true,
      });
    });
  }

  window.addEventListener("resize", updateIndicators);
  window.setTimeout(updateIndicators, 160);
  window.setTimeout(updateIndicators, 600);

  /* ========================================================================
   * B3 · 悬浮球点击涟漪 + toast 金额滚动
   * ======================================================================== */
  document.addEventListener("pointerdown", function (event) {
    var ball = event.target && event.target.closest ? event.target.closest("#fab-ball") : null;
    if (!ball) {
      return;
    }
    var rect = ball.getBoundingClientRect();
    var ripple = document.createElement("span");
    ripple.className = "zhz-ripple";
    ripple.style.left = event.clientX - rect.left + "px";
    ripple.style.top = event.clientY - rect.top + "px";
    ball.appendChild(ripple);
    window.setTimeout(function () {
      if (ripple.parentNode) {
        ripple.parentNode.removeChild(ripple);
      }
    }, 700);
  });

  function animateToastAmount(item) {
    if (!item || item.__zhzToastDone) {
      return;
    }
    item.__zhzToastDone = true;
    var lines = item.querySelectorAll(".toast-text, .toast-copy");
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];
      var text = line.textContent || "";
      var match = text.match(/¥\s*([\d,]+(?:\.\d+)?)/);
      if (!match) {
        continue;
      }
      var amount = parseFloat(match[1].replace(/,/g, ""));
      if (!isFinite(amount)) {
        continue;
      }
      var before = text.slice(0, match.index);
      var after = text.slice(match.index + match[0].length);
      var number = document.createElement("span");
      number.className = "zhz-toast-amt";
      number.textContent = "¥0.00";
      line.textContent = before;
      line.appendChild(number);
      line.appendChild(document.createTextNode(after));
      if (typeof window.animateNumber === "function") {
        window.animateNumber(number, 0, amount, 900);
      }
    }
  }

  var toastStack = $("toast-stack");
  if (toastStack && window.MutationObserver) {
    new MutationObserver(function (mutations) {
      mutations.forEach(function (mutation) {
        Array.prototype.forEach.call(mutation.addedNodes || [], function (node) {
          if (node.nodeType === 1 && node.classList.contains("toast-item")) {
            animateToastAmount(node);
          }
        });
      });
    }).observe(toastStack, { childList: true });
  }

  /* ========================================================================
   * C1 · ECharts 入场动画调优
   * 优先走实例 API，不改 charts-v013.js / script.js 里的 option 定义。
   * 所有带 _echarts_instance_ 的容器都会被覆盖到（首页饼图 / 折线 / 图表页各图）。
   * ======================================================================== */
  function applyChartAnimation() {
    if (!window.echarts) {
      return;
    }
    var containers = document.querySelectorAll("[_echarts_instance_]");
    for (var i = 0; i < containers.length; i += 1) {
      var instance = window.echarts.getInstanceByDom(containers[i]);
      if (!instance) {
        continue;
      }
      try {
        instance.setOption({
          animation: true,
          animationDuration: 900,
          animationEasing: "cubicOut",
          animationDurationUpdate: 520,
          animationEasingUpdate: "cubicInOut",
        });
      } catch (error) {
        /* 单个图表失败不影响其它图表 */
      }
    }
  }

  var origRenderCharts = window.renderCharts;
  if (typeof origRenderCharts === "function") {
    window.renderCharts = function () {
      var result = origRenderCharts.apply(this, arguments);
      // renderCharts 用 notMerge=true 重喂 option，会把动画字段冲回默认值，
      // 所以每次渲染后都要重新覆盖一次（不再用实例去重跳过）。
      window.setTimeout(applyChartAnimation, 0);
      return result;
    };
  }
  window.setTimeout(applyChartAnimation, 350);
  window.setTimeout(applyChartAnimation, 1200);
})();
