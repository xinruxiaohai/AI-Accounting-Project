/*
 * v0.16.17 · S3 看板画像（包装式挂载，不改 script.js 主体）
 * 1) 预算卡动态「今日建议消费」文案
 * 2) 消费人格标签（复用 monthExpenseByCategory）
 * 3) ECharts 近 30 天折线追加「月底预测」虚线 series
 * 依赖：script.js 已加载；index.html 在 script.js 之后引用本文件。
 */
(function () {
  "use strict";

  var FORECAST_NAME = "月底预测";
  var LS_BUDGET = "ai-accounting-budget";
  var PLACEHOLDER_NO_BUDGET = "设置预算后可查看今日建议";
  var PLACEHOLDER_LOADING = "账单数据加载中，稍后再看今日建议";
  var PLACEHOLDER_OVER = "本月预算已用完，今天量入为出就好";

  var PERSONA_RULES = [
    { key: "餐饮", label: "干饭王 🍚", kind: "food", threshold: 0.5 },
    { key: "购物", label: "剁手党 🛍️", kind: "shopping", threshold: 0.4 },
    { key: "交通", label: "通勤达人 🚗", kind: "commute", threshold: 0.35 },
    { key: "娱乐", label: "快乐玩家 🎮", kind: "fun", threshold: 0.3 },
    { key: "居住", label: "租房一族 🏠", kind: "home", threshold: 0.45 }
  ];

  var dataReady = false;

  function byId(id) {
    return document.getElementById(id);
  }

  function num(value) {
    var n = Number(value);
    return isFinite(n) ? n : 0;
  }

  function pad2(n) {
    return n < 10 ? "0" + n : "" + n;
  }

  function moneyText(value) {
    var n = num(value);
    var text = n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return text + " 元";
  }

  function cssVar(name, fallback) {
    try {
      var value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return value || fallback;
    } catch (error) {
      return fallback;
    }
  }

  function getState() {
    try {
      return typeof state === "undefined" ? null : state;
    } catch (error) {
      return null;
    }
  }

  function getTrendChart() {
    try {
      return typeof trendChart === "undefined" ? null : trendChart;
    } catch (error) {
      return null;
    }
  }

  function monthInfo() {
    var now = new Date();
    var daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    return {
      now: now,
      daysInMonth: daysInMonth,
      elapsed: Math.max(1, now.getDate()),
      // 含今天的剩余天数；与需求文案口径一致
      remaining: Math.max(1, daysInMonth - now.getDate() + 1)
    };
  }

  function monthSpend(st) {
    if (!st || !Array.isArray(st.calendarRecords)) {
      return 0;
    }
    try {
      if (typeof window.currentMonthRecords === "function" && typeof window.summarize === "function") {
        return num(window.summarize(window.currentMonthRecords()).expense);
      }
    } catch (error) {
      /* 退回本地遍历 */
    }
    var prefix = stYear() + "-" + pad2(new Date().getMonth() + 1) + "-";
    var total = 0;
    st.calendarRecords.forEach(function (record) {
      if (!record || record.type !== "expense") {
        return;
      }
      var key = "";
      try {
        key = typeof window.displayDate === "function" ? window.displayDate(record.date) : String(record.date || "");
      } catch (error) {
        key = String(record.date || "");
      }
      if (key.indexOf(prefix) === 0) {
        total += num(record.amount);
      }
    });
    return total;
  }

  function stYear() {
    return new Date().getFullYear();
  }

  function ensureDom() {
    var card = byId("home-budget-card") || document.querySelector(".budget-card");
    if (!card) {
      return null;
    }
    var right = card.querySelector(".budget-right") || card;
    var footer = byId("v017-budget-footer");
    if (!footer) {
      footer = document.createElement("div");
      footer.id = "v017-budget-footer";
      footer.className = "v017-budget-footer";
      right.appendChild(footer);
    }
    var advice = byId("v017-daily-advice");
    if (!advice) {
      advice = document.createElement("p");
      advice.id = "v017-daily-advice";
      advice.className = "v017-daily-advice";
      advice.setAttribute("aria-live", "polite");
      footer.appendChild(advice);
    }
    var persona = byId("v017-persona");
    if (!persona) {
      persona = document.createElement("span");
      persona.id = "v017-persona";
      persona.className = "v017-persona";
      persona.hidden = true;
      footer.appendChild(persona);
    }
    return { card: card, advice: advice, persona: persona };
  }

  function updateAdvice() {
    var dom = ensureDom();
    if (!dom || !dom.advice) {
      return;
    }
    var el = dom.advice;
    el.classList.remove("is-over", "is-ready");

    var st = getState();
    var limit = 0;
    try {
      var raw = localStorage.getItem(LS_BUDGET);
      if (raw !== null && isFinite(Number(raw))) {
        limit = Number(raw);
      }
    } catch (error) {
      limit = 0;
    }
    if (!(limit > 0) && st && isFinite(Number(st.budget)) && Number(st.budget) > 0) {
      var saved = 0;
      try {
        saved = Number(localStorage.getItem(LS_BUDGET));
      } catch (error) {
        saved = 0;
      }
      // state.budget 有值但 localStorage 为空时，说明服务端预算尚未同步完，仍按占位处理
      if (saved > 0) {
        limit = Number(st.budget);
      }
    }

    if (!(limit > 0)) {
      el.textContent = PLACEHOLDER_NO_BUDGET;
      return;
    }
    if (!dataReady || !st || !Array.isArray(st.calendarRecords)) {
      el.textContent = PLACEHOLDER_LOADING;
      return;
    }

    var spent = monthSpend(st);
    if (spent >= limit) {
      el.textContent = PLACEHOLDER_OVER;
      el.classList.add("is-over");
      return;
    }
    var info = monthInfo();
    var daily = (limit - spent) / info.remaining;
    if (!isFinite(daily) || daily < 0) {
      el.textContent = PLACEHOLDER_NO_BUDGET;
      return;
    }
    el.textContent = "距离月底还有 " + info.remaining + " 天，今日建议消费不超过 " + moneyText(daily);
    el.classList.add("is-ready");
  }

  function hidePersona(dom) {
    if (!dom || !dom.persona) {
      return;
    }
    dom.persona.hidden = true;
    dom.persona.textContent = "";
    dom.persona.className = "v017-persona";
  }

  function updatePersona() {
    var dom = ensureDom();
    if (!dom || !dom.persona || !dataReady) {
      hidePersona(dom);
      return;
    }
    var data = null;
    try {
      if (typeof window.monthExpenseByCategory === "function") {
        data = window.monthExpenseByCategory();
      }
    } catch (error) {
      data = null;
    }
    if (!data || !data.count || !Array.isArray(data.list) || !data.list.length) {
      hidePersona(dom);
      return;
    }

    var total = 0;
    var top = null;
    data.list.forEach(function (item) {
      var value = Math.max(0, num(item && item.value));
      total += value;
      if (!top || value > num(top.value)) {
        top = item;
      }
    });
    if (!(total > 0) || !top) {
      hidePersona(dom);
      return;
    }

    var name = String(top.name || "");
    var ratio = num(top.value) / total;
    var rule = null;
    for (var i = 0; i < PERSONA_RULES.length; i += 1) {
      if (name.indexOf(PERSONA_RULES[i].key) >= 0 && ratio > PERSONA_RULES[i].threshold) {
        rule = PERSONA_RULES[i];
        break;
      }
    }
    var label = rule ? rule.label : "精打细算 💰";
    var kind = rule ? rule.kind : "thrifty";
    dom.persona.textContent = label;
    dom.persona.className = "v017-persona is-visible v017-persona--" + kind;
    dom.persona.hidden = false;
    dom.persona.setAttribute("aria-label", "本月消费人格：" + label);
    dom.persona.title = "本月支出占比最高：" + name + "（" + Math.round(ratio * 100) + "%）";
  }

  function asArray(value) {
    if (value === undefined || value === null) {
      return [];
    }
    return Array.isArray(value) ? value : [value];
  }

  function updateForecast() {
    if (!dataReady) {
      return;
    }
    var chart = getTrendChart();
    var st = getState();
    if (!chart || !st || typeof chart.getOption !== "function" || typeof chart.setOption !== "function") {
      return;
    }
    var spent = num(monthSpend(st));
    var info = monthInfo();
    var option = null;
    try {
      option = chart.getOption();
    } catch (error) {
      return;
    }
    if (!option || !Array.isArray(option.series)) {
      return;
    }

    var series = option.series.filter(function (item) {
      return item && item.name !== FORECAST_NAME;
    });

    if (!(spent > 0)) {
      if (series.length !== option.series.length) {
        try {
          option.series = series;
          chart.setOption(option, false, true);
        } catch (error) {
          /* 无支出时只撤掉预测线，失败也不影响主图 */
        }
      }
      return;
    }

    var projected = Math.round((spent / info.elapsed) * info.daysInMonth * 100) / 100;
    var xAxes = asArray(option.xAxis);
    var axis = null;
    for (var i = 0; i < xAxes.length; i += 1) {
      if (xAxes[i] && Array.isArray(xAxes[i].data)) {
        axis = xAxes[i];
        break;
      }
    }
    if (!axis) {
      return;
    }

    var labels = axis.data.slice();
    var todayLabel = pad2(info.now.getMonth() + 1) + "/" + pad2(info.now.getDate());
    var endLabel = pad2(info.now.getMonth() + 1) + "/" + pad2(info.daysInMonth) + " 末";
    var todayIndex = labels.indexOf(todayLabel);
    if (todayIndex < 0) {
      todayIndex = labels.length - 1;
    }
    if (todayIndex < 0) {
      return;
    }
    var endIndex = labels.indexOf(endLabel);
    if (endIndex < 0 || endIndex <= todayIndex) {
      endLabel = pad2(info.now.getMonth() + 1) + "/" + pad2(info.daysInMonth) + " 预测";
      endIndex = labels.indexOf(endLabel);
      if (endIndex < 0) {
        labels.push(endLabel);
        endIndex = labels.length - 1;
      }
    }

    var forecastData = new Array(labels.length);
    for (var j = 0; j < forecastData.length; j += 1) {
      forecastData[j] = null;
    }
    forecastData[todayIndex] = Math.round(spent * 100) / 100;
    forecastData[endIndex] = projected;

    var palette = typeof window.__chartColors === "function" ? window.__chartColors() : {};
    var lineColor = cssVar("--v017-forecast-line", palette.brand || "#60a5fa");
    series.push({
      id: "v017-forecast-series",
      name: FORECAST_NAME,
      type: "line",
      smooth: false,
      symbol: "circle",
      symbolSize: 5,
      showSymbol: true,
      z: 5,
      data: forecastData,
      lineStyle: { color: lineColor, width: 1.8, type: "dashed", opacity: 0.75 },
      itemStyle: { color: lineColor, opacity: 0.9 },
      emphasis: { focus: "series" }
    });

    option.series = series;
    option.xAxis = xAxes.map(function (item) {
      return item === axis ? Object.assign({}, item, { data: labels }) : item;
    });

    var legends = asArray(option.legend);
    if (legends.length) {
      var legendColor = cssVar("--v017-legend-text", palette.text || "#475569");
      legends = legends.map(function (legend) {
        if (!legend) {
          return legend;
        }
        var items = asArray(legend.data).slice();
        if (items.indexOf(FORECAST_NAME) < 0) {
          items.push(FORECAST_NAME);
        }
        return Object.assign({}, legend, {
          data: items,
          textStyle: Object.assign({}, legend.textStyle || {}, { color: legendColor })
        });
      });
      option.legend = Array.isArray(option.legend) ? legends : legends[0];
    }

    try {
      // 第三个参数 lazyUpdate=true；第二个参数必须 false，绝不覆盖原有 series
      chart.setOption(option, false, true);
    } catch (error) {
      /* 预测线失败不影响已有图表 */
    }
  }

  function refreshAll() {
    try {
      updateAdvice();
    } catch (error) {
      /* 单项失败不影响其它模块 */
    }
    try {
      updatePersona();
    } catch (error) {
      /* 单项失败不影响其它模块 */
    }
    try {
      updateForecast();
    } catch (error) {
      /* 单项失败不影响其它模块 */
    }
  }

  function wrap(name, after) {
    var original = window[name];
    if (typeof original !== "function") {
      return;
    }
    window[name] = function () {
      var result = original.apply(this, arguments);
      try {
        after.apply(this, arguments);
      } catch (error) {
        /* 包装逻辑不能破坏原函数 */
      }
      return result;
    };
  }

  function setup() {
    ensureDom();
    wrap("renderBudget", function () {
      updateAdvice();
    });
    wrap("renderCharts", function () {
      dataReady = true;
      refreshAll();
    });
    updateAdvice();

    // 只读调试出口，方便 CDP 断言；不写 localStorage、不触发任何业务逻辑
    window.__zhzDashboardV017 = {
      version: "0.16.17",
      isReady: function () {
        return dataReady;
      },
      advice: function () {
        var el = byId("v017-daily-advice");
        return el ? el.textContent : "";
      },
      persona: function () {
        var el = byId("v017-persona");
        return el && !el.hidden ? el.textContent : "";
      },
      forecast: function () {
        var chart = getTrendChart();
        try {
          var option = chart && chart.getOption ? chart.getOption() : null;
          var found = (option && option.series || []).filter(function (s) {
            return s && s.name === FORECAST_NAME;
          });
          return found.length ? found[0] : null;
        } catch (error) {
          return null;
        }
      }
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", setup, { once: true });
  } else {
    setup();
  }
})();
