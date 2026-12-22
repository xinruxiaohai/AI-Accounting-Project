/*
 * v0.16.20（F10）· 我的专属月度结单（对标支付宝年度账单）
 *
 * 定位：从「我的」页入口打开的居中 modal 小窗（≤720px，半透明遮罩），一页看完这个月：
 *   记了几笔 → 钱花在哪 → 最大一笔 → 近 6 月走势 → 与上月对比 → 一句幽默总结，
 *   底部一键导出 PNG（html2canvas，本地 vendor，不走 CDN）。
 *
 * ---- 数据来源（三级自动降级，接口全部按 user_id 隔离）----
 *   1) 首选 /api/insights/monthly-report + /api/insights/month-compare（v0.16.20 B4
 *      新增的聚合接口，字段见 insight_api.py 的 docstring）。B4 在线时前端
 *      **完全不下载全量账单**：笔数/收支/净结余/TOP 分类/最大一笔/上月对比来自
 *      monthly-report，近 6 月走势来自 month-compare。做成「探测式」——调一次
 *      404 就整个会话不再重试，避免每次切月都刷一条 404 日志。
 *      字段名在 adaptInsight / adaptCompare 里做了 snake_case / camelCase 双兼容。
 *   2) 兜底 A：/api/biz/monthly-settlement?month=YYYY-MM —— 早就存在的月度结账
 *      聚合接口（app.py:7144），口径与 /api/statistics 一致（user_id 过滤 +
 *      deleted_at IS NULL + 只算 income/expense），月度总数、分类占比、
 *      available_months（可切月份）都从这来。
 *   3) 兜底 B：/api/records（全量、user_id 过滤、已软删排除）—— 在本地算
 *      最大一笔、近 6 月走势、上月对比。只有 1) / 2) 缺东西时才下载，会话内只取一次。
 *
 * ---- 依赖 ----
 *   index.html 在 </body> 前按顺序引入：
 *     monthly-report-v020.css → vendor/html2canvas.min.js → monthly-report-v020.js
 *   本文件不反向修改 script.js / charts-v013.js / dashboard-v017.js 任何逻辑，
 *   只读 DOM 与 localStorage 的登录态。
 */
(function () {
  "use strict";

  var OVERLAY_ID = "zhz-monthly-report";
  var SHEET_ID = "mr-sheet";
  var MONTH_TITLE_ID = "mr-title";

  /* 消费人格：按本月支出占比最高的分类给一个俏皮头衔 */
  var PERSONA = {
    "餐饮": "干饭王 🍚",
    "购物": "剁手侠 🛍️",
    "居住": "房东的心头好 🏠",
    "交通": "位移大师 🚗",
    "娱乐": "快乐供应商 🎮",
    "医疗": "健康投资人 🩺",
    "人情": "人情办大师 🎁",
    "教育": "上进青年 📚",
    "通讯": "信号守护者 📶",
    "宠物": "毛孩子后勤部长 🐾",
    "其他": "杂项收藏家 🧩"
  };

  var state = {
    month: "",
    months: [],
    data: null,
    status: "idle", // idle | loading | ready | empty | error
    errorText: "",
    hint: "",
    autoJumped: false,
    opened: false,
    busy: false
  };

  var recordsPromise = null; // 全量账单（会话内只取一次）
  var b4State = "unknown";   // unknown | ok | absent
  var overlay = null;
  var sheet = null;
  var bodyEl = null;
  var selectEl = null;
  var hintEl = null;
  var exportBtn = null;
  var monthStaticEl = null;
  var prevBtn = null;
  var nextBtn = null;
  var toastEl = null;
  var toastTimer = null;
  var lastExport = null;
  var scrollLockPrev = null;
  var modalOpenAdded = false; // body.modal-open 是否由本弹窗加上（避免误删别的 Bootstrap 模态的锁）

  /* 目标设置小窗（叠在结单小窗之上，结构独立，避免与 .mr-sheet 的导出/滚动互相干扰） */
  var goalOverlay = null;
  var goalCard = null;
  var goalType = "savings";
  var goalBusy = false;
  var goalReturnFocus = null;

  /* ==================== 基础工具 ==================== */

  function pad2(n) {
    return n < 10 ? "0" + n : "" + n;
  }

  function num(v) {
    var n = Number(v);
    return isFinite(n) ? n : 0;
  }

  function money(v) {
    var n = num(v);
    /* 负数写成 -¥1,234.00 而不是 ¥-1,234.00：中文账本里前者才读得顺 */
    var sign = n < 0 ? "-" : "";
    return sign + "¥" + Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  /* 趋势条上的小标签：省空间，¥12.3万 / ¥1.2k / ¥680 */
  function shortMoney(v) {
    var n = num(v);
    if (n >= 10000) {
      return "¥" + (n / 10000).toFixed(n >= 100000 ? 0 : 1) + "万";
    }
    if (n >= 1000) {
      return "¥" + (n / 1000).toFixed(1) + "k";
    }
    return "¥" + Math.round(n);
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function todayMonth() {
    var d = new Date();
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1);
  }

  function monthLabel(ym) {
    var y = String(ym).slice(0, 4);
    var m = parseInt(String(ym).slice(5, 7), 10);
    return y + " 年 " + m + " 月";
  }

  function shiftMonth(ym, delta) {
    var y = parseInt(ym.slice(0, 4), 10);
    var m = parseInt(ym.slice(5, 7), 10);
    var base = new Date(y, m - 1 + delta, 1);
    return base.getFullYear() + "-" + pad2(base.getMonth() + 1);
  }

  function monthOf(dateStr) {
    return String(dateStr || "").slice(0, 7);
  }

  function nextFrame() {
    return new Promise(function (resolve) {
      if (window.requestAnimationFrame) {
        window.requestAnimationFrame(function () {
          window.requestAnimationFrame(resolve);
        });
      } else {
        setTimeout(resolve, 32);
      }
    });
  }

  function fetchJson(url) {
    return fetch(url, {
      headers: { Accept: "application/json" },
      credentials: "same-origin"
    }).then(function (res) {
      if (!res.ok) {
        var err = new Error("HTTP " + res.status);
        err.status = res.status;
        throw err;
      }
      return res.json();
    });
  }

  /* ==================== 数据层 ==================== */

  /*
   * 取数策略（三条链路，按可用性自动降级，全部带 user_id 隔离）：
   *
   *   A. v0.16.20 B4 新增的 /api/insights/*（真正的「联调目标」）
   *        - monthly-report   → 笔数 / 收支 / 净结余 / TOP 分类 / 最大一笔 / 与上月对比 / 人格
   *        - month-compare    → 近 6 个月收支序列（省掉一次全量账单下载）
   *        约定：失败时 HTTP 200 + {ok:false}；404 表示这套接口还没上线。
   *   B. /api/biz/monthly-settlement → 月度总数 + 分类占比 + available_months（老接口，一直在）
   *   C. /api/records 全量 → 本地聚合（A/B 都不可用时才走，会话内只取一次）
   *
   * 也就是说：B4 在线时前端**完全不需要下载全量账单**；B4 不在时行为与 v0.16.19 一致。
   */
  function fetchInsight(ym) {
    if (b4State === "absent") {
      return Promise.resolve(null);
    }
    return fetchJson("/api/insights/monthly-report?month=" + encodeURIComponent(ym))
      .then(function (payload) {
        if (!payload || payload.ok === false) {
          return null; // B4 自己在 200 里报错：本月降级，但不判定整套接口不可用
        }
        b4State = "ok";
        return adaptInsight(payload, ym);
      })
      .catch(function (err) {
        if (err && err.status === 404) {
          b4State = "absent"; // 接口未上线：本会话不再探测，直接走 B/C
        }
        return null;
      });
  }

  function fetchCompare(ym) {
    if (b4State === "absent") {
      return Promise.resolve(null);
    }
    return fetchJson("/api/insights/month-compare?month=" + encodeURIComponent(ym) + "&count=6")
      .then(function (payload) {
        if (!payload || payload.ok === false) {
          return null;
        }
        return adaptCompare(payload);
      })
      .catch(function () {
        return null;
      });
  }

  /* 全量账单只取一次；失败时清掉 promise，下次打开还能重试 */
  function ensureRecords() {
    if (!recordsPromise) {
      recordsPromise = fetchJson("/api/records")
        .then(function (payload) {
          var rows = (payload && payload.records) || [];
          return rows.filter(function (r) {
            return r && monthOf(r.date);
          });
        })
        .catch(function (err) {
          recordsPromise = null;
          throw err;
        });
    }
    return recordsPromise;
  }

  function deriveFromRecords(rows, ym) {
    var out = {
      count: 0,
      expense: 0,
      income: 0,
      net: 0,
      categories: [],
      biggest: null,
      trend: [],
      prev: null
    };
    var byCat = {};
    var months = {};
    var i, r, m;

    for (i = 0; i < rows.length; i += 1) {
      r = rows[i];
      m = monthOf(r.date);
      if (!m) {
        continue;
      }
      if (!months[m]) {
        months[m] = { month: m, expense: 0, income: 0 };
      }
      var amt = num(r.amount);
      if (r.type === "expense") {
        months[m].expense += amt;
      } else if (r.type === "income") {
        months[m].income += amt;
      }

      if (m !== ym) {
        continue;
      }
      if (r.type === "income") {
        out.income += amt;
        out.count += 1;
      } else if (r.type === "expense") {
        out.expense += amt;
        out.count += 1;
        var name = r.category || "未分类";
        if (!byCat[name]) {
          byCat[name] = { name: name, amount: 0, count: 0 };
        }
        byCat[name].amount += amt;
        byCat[name].count += 1;
        if (!out.biggest || amt > out.biggest.amount) {
          out.biggest = {
            amount: amt,
            note: r.note || "",
            category: name,
            date: String(r.date || "")
          };
        }
      }
    }

    out.expense = Math.round(out.expense * 100) / 100;
    out.income = Math.round(out.income * 100) / 100;
    out.net = Math.round((out.income - out.expense) * 100) / 100;

    var cats = Object.keys(byCat).map(function (k) {
      var c = byCat[k];
      return {
        name: c.name,
        amount: Math.round(c.amount * 100) / 100,
        count: c.count,
        pct: out.expense > 0 ? Math.round((c.amount / out.expense) * 1000) / 10 : 0
      };
    });
    cats.sort(function (a, b) {
      return b.amount - a.amount;
    });
    out.categories = cats;

    /* 近 6 月（含当前月）支出走势 */
    var trend = [];
    var cursor = ym;
    for (i = 0; i < 6; i += 1) {
      var hit = months[cursor];
      trend.unshift({
        month: cursor,
        expense: hit ? Math.round(hit.expense * 100) / 100 : 0,
        income: hit ? Math.round(hit.income * 100) / 100 : 0
      });
      cursor = shiftMonth(cursor, -1);
    }
    out.trend = trend;

    /* 与上月对比 */
    var prevYm = shiftMonth(ym, -1);
    var prevHit = months[prevYm] || null;
    if (prevHit && prevHit.expense > 0) {
      out.prev = {
        month: prevYm,
        expense: Math.round(prevHit.expense * 100) / 100,
        pct: Math.round(((out.expense - prevHit.expense) / prevHit.expense) * 1000) / 10
      };
    } else {
      out.prev = { month: prevYm, expense: 0, pct: null };
    }

    out.availableMonths = Object.keys(months).sort().reverse();
    return out;
  }

  /* B4 字段适配层：一趟认下 snake_case / camelCase 两套写法，
     B4 后续微调字段名也不至于让结单白屏。字段对照见 insight_api.py 的 docstring。 */
  function adaptInsight(raw, ym) {
    if (!raw || typeof raw !== "object") {
      return null;
    }
    var pick = function (keys) {
      for (var i = 0; i < keys.length; i += 1) {
        if (raw[keys[i]] !== undefined && raw[keys[i]] !== null) {
          return raw[keys[i]];
        }
      }
      return undefined;
    };
    var count = pick(["count", "record_count", "records_count", "total_count"]);
    var expense = pick(["expense", "expense_total", "total_expense", "month_expense"]);
    var income = pick(["income", "income_total", "total_income", "month_income"]);
    if (count === undefined && expense === undefined && income === undefined) {
      return null;
    }
    var cats = pick(["topCategories", "categories", "top_categories", "category_rank"]) || [];
    var out = {
      count: num(count),
      expense: num(expense),
      income: num(income),
      categories: [],
      hasData: raw.hasData !== false,
      biggest: null,
      prev: null
    };
    out.net = raw.net !== undefined && raw.net !== null
      ? num(raw.net)
      : Math.round((out.income - out.expense) * 100) / 100;

    if (Array.isArray(cats)) {
      out.categories = cats.map(function (c) {
        return {
          name: c.category || c.name || "未分类",
          amount: num(c.amount !== undefined ? c.amount : c.total),
          count: num(c.count),
          pct: num(c.percent !== undefined ? c.percent : c.pct)
        };
      });
    }

    var big = pick(["biggestExpense", "biggest", "max_expense", "largest_expense"]);
    if (big && typeof big === "object") {
      out.biggest = {
        amount: num(big.amount),
        note: big.note || "",
        category: big.category || "",
        date: big.date || ""
      };
    }

    var prevObj = pick(["prevMonth", "prev_month"]);
    var prevPct = pick(["expenseChangePct", "expense_change_pct"]);
    var prevKey = pick(["prevMonthKey", "prev_month_key"]);
    if (prevObj || prevPct !== undefined || prevKey) {
      out.prev = {
        month: prevKey || (prevObj && prevObj.month) || shiftMonth(ym, -1),
        expense: prevObj ? num(prevObj.expense) : 0,
        /* B4 明确约定：上月 0 支出算不出百分比时返回 null（不是 0），这里原样保留 null */
        pct: prevPct === undefined || prevPct === null ? null : num(prevPct)
      };
      if (out.prev.pct === null && out.prev.expense > 0) {
        out.prev.pct = Math.round(((out.expense - out.prev.expense) / out.prev.expense) * 1000) / 10;
      }
    }

    /* ---- v0.16.20 联调补充：直接采用后端口径，前端不再自己拼 ----
     * 1) humor.* 是后端拼好的中文（含千分位与「」书名号），直接当纯文本渲染，
     *    前端再 toFixed 一遍只会两套文案打架；
     * 2) prevMonthKey / nextMonthKey 由后端算好（跨年 2026-12 → 2027-01 是对的），
     *    翻月优先用它，避免前端自己减月份算错；
     * 3) persona.kind 与 dashboard-v017.js 同规则，结单页与图表页人格卡不会两套说法。 */
    if (raw.humor && typeof raw.humor === "object") {
      out.humor = {
        countLine: raw.humor.countLine || "",
        personaLine: raw.humor.personaLine || "",
        biggestLine: raw.humor.biggestLine || "",
        goalLine: raw.humor.goalLine || "",
        emptyLine: raw.humor.emptyLine || "",
        /* 后补的两条事实型文案：topCategoryLine 有支出就一定有；diversifiedLine 只在
           「没命中人格且分类够分散」时才非空（命中人格时为 ""） */
        topCategoryLine: raw.humor.topCategoryLine || "",
        diversifiedLine: raw.humor.diversifiedLine || ""
      };
    }
    if (raw.persona && typeof raw.persona === "object") {
      out.persona = {
        label: raw.persona.label || raw.persona.name || "",
        kind: raw.persona.kind || "",
        category: raw.persona.category || "",
        matched: raw.persona.matched === true
      };
    }
    out.prevKey = pick(["prevMonthKey", "prev_month_key"]) || shiftMonth(ym, -1);
    out.nextKey = pick(["nextMonthKey", "next_month_key"]) || shiftMonth(ym, 1);
    out.daysRecorded = num(pick(["daysRecorded", "days_recorded"]));
    /* v0.16.20 增量字段：该用户全部有账月份（倒序）+ 最新有账月。
       有了它就不必再为「月份下拉列表」单独打一次 /api/biz/monthly-settlement。 */
    var avail = pick(["availableMonths", "available_months"]);
    if (Array.isArray(avail)) {
      out.availableMonths = avail.filter(function (m) {
        return typeof m === "string" && /^\d{4}-\d{2}$/.test(m);
      }).sort().reverse();
    }
    out.latestMonth = pick(["latestMonth", "latest_month"]) || (out.availableMonths || [])[0] || "";
    return out;
  }

  function adaptCompare(payload) {
    var rows = payload.months || payload.items || payload.list || [];
    if (!Array.isArray(rows) || !rows.length) {
      return null;
    }
    var out = [];
    rows.forEach(function (r) {
      var key = r.month || r.ym || r.month_key || "";
      if (/^\d{4}-\d{2}$/.test(key)) {
        out.push({ month: key, expense: num(r.expense), income: num(r.income) });
      }
    });
    out.sort(function (a, b) {
      return a.month < b.month ? -1 : a.month > b.month ? 1 : 0;
    });
    return out.length ? out : null;
  }

  /* 从 month-compare 序列里裁出「含目标月在内、往前 6 个月」的窗口 */
  function trendFromCompare(list, ym) {
    if (!list || !list.length) {
      return [];
    }
    var upTo = list.filter(function (r) {
      return r.month <= ym;
    });
    if (!upTo.length) {
      upTo = list;
    }
    var win = upTo.slice(-6);
    /* 缺月补 0，保证渲染永远是 6 根柱子 */
    var byMonth = {};
    win.forEach(function (r) {
      byMonth[r.month] = r;
    });
    var out = [];
    var cursor = ym;
    for (var i = 0; i < 6; i += 1) {
      var hit = byMonth[cursor];
      out.unshift({
        month: cursor,
        expense: hit ? hit.expense : 0,
        income: hit ? hit.income : 0
      });
      cursor = shiftMonth(cursor, -1);
    }
    return out;
  }

  function emptyReport(ym) {
    return {
      month: ym,
      count: 0,
      expense: 0,
      income: 0,
      net: 0,
      categories: [],
      biggest: null,
      trend: [],
      prev: null,
      availableMonths: [],
      /* B4 给的四句中文 / 人格 / 前后月键：有就直接用，没有才前端自己兜 */
      humor: null,
      persona: null,
      prevKey: shiftMonth(ym, -1),
      nextKey: shiftMonth(ym, 1),
      latestMonth: "",
      daysRecorded: 0,
      source: ""
    };
  }

  /* 把三条链路的产物合并成结单页需要的唯一数据结构 */
  function assemble(bag, ym) {
    var insight = bag.insight;
    var settled = bag.settle;
    var local = bag.rows ? deriveFromRecords(bag.rows, ym) : null;
    var data = emptyReport(ym);

    /* 注意：判「有没有结果」不能看金额是否非 0 —— 空月（hasData:false）也是 B4 的
       有效答案，金额天然全 0。adaptInsight 只在「连字段都认不出来」时才返回 null，
       所以这里只要有对象就以它为准，否则空月会被误判成「取数失败」。 */
    if (insight) {
      data.count = insight.count;
      data.expense = insight.expense;
      data.income = insight.income;
      data.net = insight.net;
      data.categories = insight.categories;
      data.biggest = insight.biggest;
      data.prev = insight.prev;
      data.humor = insight.humor || null;
      data.persona = insight.persona || null;
      data.prevKey = insight.prevKey || data.prevKey;
      data.nextKey = insight.nextKey || data.nextKey;
      data.daysRecorded = insight.daysRecorded || 0;
      data.source = "insights";
    } else if (settled) {
      data.count = num(settled.count);
      data.expense = num(settled.expense);
      data.income = num(settled.income);
      data.net = num(settled.net);
      data.categories = (settled.categories || []).map(function (c) {
        return {
          name: c.name || "未分类",
          amount: num(c.amount),
          count: num(c.count),
          pct: num(c.pct)
        };
      });
      data.source = "settlement";
    } else if (local) {
      data.count = local.count;
      data.expense = local.expense;
      data.income = local.income;
      data.net = local.net;
      data.categories = local.categories;
      data.biggest = local.biggest;
      data.source = "records";
    } else {
      throw new Error("本月数据全部取数失败");
    }

    /* 6 月走势：B4 的 month-compare 优先，其次本地全量账单 */
    if (bag.compare && bag.compare.length) {
      data.trend = trendFromCompare(bag.compare, ym);
    } else if (local) {
      data.trend = local.trend;
    }

    /* 缺的零碎字段按优先级补齐（不影响主数据来源） */
    if (!data.biggest && local) {
      data.biggest = local.biggest;
    }
    if (!data.prev && local) {
      data.prev = local.prev;
    } else if (!data.prev && data.trend && data.trend.length >= 2) {
      var last = data.trend[data.trend.length - 1];
      var before = data.trend[data.trend.length - 2];
      data.prev = {
        month: before.month,
        expense: before.expense,
        pct: before.expense > 0
          ? Math.round(((last.expense - before.expense) / before.expense) * 1000) / 10
          : null
      };
    }

    if (insight && (insight.availableMonths || []).length) {
      data.availableMonths = insight.availableMonths;
      data.latestMonth = insight.latestMonth || data.availableMonths[0];
    } else if (settled && (settled.available_months || []).length) {
      data.availableMonths = settled.available_months;
    } else if (local) {
      data.availableMonths = local.availableMonths;
    }

    if (!data.categories.length && local) {
      data.categories = local.categories;
    }

    /* 占比重算兜底：后端只给金额没给占比时按支出总额补上 */
    if (data.expense > 0) {
      data.categories = data.categories.slice(0, 8).map(function (c) {
        return {
          name: c.name,
          amount: c.amount,
          count: c.count,
          pct: c.pct || Math.round((c.amount / data.expense) * 1000) / 10
        };
      });
    }
    data.categories.sort(function (a, b) {
      return b.amount - a.amount;
    });
    return data;
  }

  function loadMonth(ym) {
    var bag = { insight: null, settle: null, compare: null, rows: null };

    /* 先打两个 insights 端点（B4 在线时这就够了） */
    return Promise.all([fetchInsight(ym), fetchCompare(ym)])
      .then(function (res) {
        bag.insight = res[0];
        bag.compare = res[1];
        /* 月份下拉列表：B4 的 availableMonths 已经给全了，就不必再打老接口。
           只有在 B4 不在 / 没给列表时，才补一次 /api/biz/monthly-settlement。 */
        var hasMonths = bag.insight && (bag.insight.availableMonths || []).length;
        if (hasMonths) {
          return null;
        }
        return fetchJson("/api/biz/monthly-settlement?month=" + encodeURIComponent(ym))
          .then(function (payload) {
            bag.settle = payload || null;
            return null;
          })
          .catch(function () {
            bag.settle = null;
            return null;
          });
      })
      .then(function () {
        /* 主数据或走势缺了，才需要兜底下载全量账单 */
        if (bag.insight && bag.compare) {
          return null;
        }
        return ensureRecords()
          .then(function (rows) {
            bag.rows = rows;
            return null;
          })
          .catch(function () {
            bag.rows = null;
            return null;
          });
      })
      .then(function () {
        return assemble(bag, ym);
      });
  }

  /* 可切月份：用户有账单的月份 + 当前自然月，倒序，最多 24 个 */
  function buildMonthList(data) {
    var set = {};
    var out = [];
    var cur = todayMonth();
    set[cur] = true;
    (data.availableMonths || []).forEach(function (m) {
      if (/^\d{4}-\d{2}$/.test(m)) {
        set[m] = true;
      }
    });
    out = Object.keys(set).sort().reverse();
    return out.slice(0, 24);
  }

  /* ==================== DOM ==================== */

  function ensureDom() {
    if (overlay) {
      return overlay;
    }
    overlay = document.createElement("div");
    overlay.id = OVERLAY_ID;
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    /* 首次打开时标题节点还没渲染出来，补一个 aria-label 兜底，读屏软件不会读到空名字 */
    overlay.setAttribute("aria-label", "我的月度结单");
    overlay.setAttribute("aria-labelledby", MONTH_TITLE_ID);
    overlay.innerHTML =
      '<div class="mr-sheet" id="' + SHEET_ID + '">' +
        '<div class="mr-head">' +
          '<div class="mr-month-nav">' +
            '<button class="mr-icon-btn" type="button" data-mr="prev" aria-label="上一个月" title="上一个月">‹</button>' +
            '<select class="mr-month-select" data-mr="month" aria-label="选择月份"></select>' +
            '<button class="mr-icon-btn" type="button" data-mr="next" aria-label="下一个月" title="下一个月">›</button>' +
          '</div>' +
          '<span class="mr-month-static" data-mr="month-static" aria-hidden="true"></span>' +
          /* 未设目标时目标区整块不渲染，这里保留一个常驻入口让用户能创建第一个目标 */
          '<button class="mr-goal-edit mr-head-goal" type="button" data-mr="goal-settings" ' +
            'aria-label="设置攒钱或省钱目标">🎯 目标</button>' +
          '<button class="mr-close-btn" type="button" data-mr="close" aria-label="关闭月度结单">✕</button>' +
        '</div>' +
        '<p class="mr-hint" data-mr="hint" hidden></p>' +
        '<div data-mr="body"></div>' +
        '<div class="mr-foot" data-mr="foot">' +
          '<button class="mr-btn mr-btn-primary" type="button" data-mr="export">📷 保存图片</button>' +
          '<button class="mr-btn mr-btn-ghost" type="button" data-mr="close">关闭</button>' +
          '<p class="mr-foot-note">图片只存在你自己的设备上，不上传、不联网。</p>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlay);

    sheet = overlay.querySelector("#" + SHEET_ID);
    bodyEl = overlay.querySelector('[data-mr="body"]');
    selectEl = overlay.querySelector('[data-mr="month"]');
    hintEl = overlay.querySelector('[data-mr="hint"]');
    exportBtn = overlay.querySelector('[data-mr="export"]');
    monthStaticEl = overlay.querySelector('[data-mr="month-static"]');
    prevBtn = overlay.querySelector('[data-mr="prev"]');
    nextBtn = overlay.querySelector('[data-mr="next"]');

    overlay.addEventListener("click", function (event) {
      var target = event.target;
      var holder = target && target.closest ? target.closest("[data-mr]") : null;
      if (!holder) {
        // 标准 Bootstrap modal 行为：点半透明遮罩关闭
        if (event.target === overlay) {
          close();
        }
        return;
      }
      var action = holder.getAttribute("data-mr");
      if (action === "prev") {
        stepMonth(-1);
      } else if (action === "next") {
        stepMonth(1);
      } else if (action === "close") {
        close();
      } else if (action === "export") {
        exportPng();
      } else if (action === "goal-settings") {
        openGoalSettings();
      }
    });

    selectEl.addEventListener("change", function () {
      pickMonth(selectEl.value, { manual: true });
    });

    document.addEventListener("keydown", onKeydown);
    return overlay;
  }

  function onKeydown(event) {
    if (!state.opened) {
      return;
    }
    if (event.key === "Escape") {
      /* 目标设置小窗叠在上层时，Esc 只关它，不能连带把结单也关掉 */
      if (goalOverlay && goalOverlay.classList.contains("is-open")) {
        return;
      }
      event.preventDefault();
      close();
    }
  }

  /* ==================== 目标设置小窗（/api/goals） ==================== */

  var GOAL_OVERLAY_ID = "zhz-goal-modal";

  function goalTipText(type) {
    return type === "expense"
      ? "省钱目标是本月支出上限：花得比上限少算达成，超了会如实告诉你超出多少。"
      : "攒钱目标看本月结余离目标还差多少；结余为负也会如实显示。";
  }

  function ensureGoalDom() {
    if (goalOverlay) {
      return goalOverlay;
    }
    goalOverlay = document.createElement("div");
    goalOverlay.id = GOAL_OVERLAY_ID;
    goalOverlay.setAttribute("role", "dialog");
    goalOverlay.setAttribute("aria-modal", "true");
    goalOverlay.setAttribute("aria-label", "设置攒钱或省钱目标");
    goalOverlay.innerHTML =
      '<div class="mr-goal-card">' +
        '<div class="mr-goal-modal-head">' +
          '<h3 class="mr-goal-modal-title">攒钱 / 省钱目标设置</h3>' +
          '<button class="mr-close-btn" type="button" data-goal="close" aria-label="关闭目标设置">✕</button>' +
        "</div>" +
        '<div class="mr-goal-modal-body">' +
          '<div class="mr-goal-tabs" role="tablist">' +
            '<button class="mr-goal-tab is-active" type="button" role="tab" data-goal="tab" ' +
              'data-type="savings" aria-selected="true">攒钱目标</button>' +
            '<button class="mr-goal-tab" type="button" role="tab" data-goal="tab" ' +
              'data-type="expense" aria-selected="false">省钱目标</button>' +
          "</div>" +
          '<label class="mr-goal-field">' +
            '<span class="mr-goal-label">目标名称（可选，最多 30 字）</span>' +
            '<input class="mr-goal-input" type="text" data-goal="name" maxlength="30" ' +
              'placeholder="例如：旅行基金 / 每月省钱">' +
          "</label>" +
          '<label class="mr-goal-field">' +
            '<span class="mr-goal-label">目标金额（元）</span>' +
            '<input class="mr-goal-input" type="number" data-goal="amount" min="0.01" ' +
              'max="99999999.99" step="0.01" inputmode="decimal" placeholder="例如：100000">' +
          "</label>" +
          '<p class="mr-goal-tip" data-goal="tip">' + esc(goalTipText("savings")) + "</p>" +
          '<p class="mr-goal-status" data-goal="status" role="status" aria-live="polite" hidden></p>' +
        "</div>" +
        '<div class="mr-goal-modal-foot">' +
          '<button class="mr-btn mr-btn-primary" type="button" data-goal="save">保存目标</button>' +
          '<button class="mr-btn mr-btn-ghost" type="button" data-goal="delete">删除目标</button>' +
          '<button class="mr-btn mr-btn-ghost" type="button" data-goal="close">取消</button>' +
        "</div>" +
      "</div>";
    document.body.appendChild(goalOverlay);
    goalCard = goalOverlay.querySelector(".mr-goal-card");

    goalOverlay.addEventListener("click", function (event) {
      if (event.target === goalOverlay) {
        closeGoalSettings();
        return;
      }
      var holder = event.target && event.target.closest ? event.target.closest("[data-goal]") : null;
      if (!holder) {
        return;
      }
      var action = holder.getAttribute("data-goal");
      if (action === "close") {
        closeGoalSettings();
      } else if (action === "tab") {
        switchGoalType(holder.getAttribute("data-type"));
      } else if (action === "save") {
        saveGoal();
      } else if (action === "delete") {
        deleteGoal();
      }
    });
    document.addEventListener("keydown", onGoalKeydown);
    return goalOverlay;
  }

  function goalEl(name) {
    return goalOverlay ? goalOverlay.querySelector('[data-goal="' + name + '"]') : null;
  }

  function setGoalStatus(text) {
    var node = goalEl("status");
    if (!node) {
      return;
    }
    node.hidden = !text;
    node.textContent = text || "";
  }

  function setGoalBusy(busy) {
    goalBusy = !!busy;
    ["save", "delete"].forEach(function (name) {
      var node = goalEl(name);
      if (node) {
        node.disabled = goalBusy;
      }
    });
  }

  function switchGoalType(type) {
    if (type !== "savings" && type !== "expense") {
      return;
    }
    goalType = type;
    var tabs = goalOverlay.querySelectorAll('[data-goal="tab"]');
    for (var i = 0; i < tabs.length; i += 1) {
      var active = tabs[i].getAttribute("data-type") === type;
      tabs[i].classList.toggle("is-active", active);
      tabs[i].setAttribute("aria-selected", active ? "true" : "false");
    }
    var tip = goalEl("tip");
    if (tip) {
      tip.textContent = goalTipText(type);
    }
    var amount = goalEl("amount");
    if (amount) {
      amount.placeholder = type === "expense" ? "例如：3000" : "例如：100000";
    }
  }

  /* 请求头不用手拼 Bearer：auth-v012.js 已全局包装 window.fetch，会自动补 JWT。
     uid 只由服务端从 JWT 取，body 里绝不传。 */
  function goalApi(path, method, body) {
    var init = { method: method || "GET", cache: "no-store" };
    if (body !== undefined) {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(body);
    }
    return window.fetch(path, init).then(function (response) {
      return response.text().then(function (raw) {
        var data = null;
        try {
          data = raw ? JSON.parse(raw) : null;
        } catch (error) {
          data = null;
        }
        if (!response.ok || (data && data.ok === false)) {
          var message = (data && (data.error || data.message)) ||
            ("请求失败（HTTP " + response.status + "）");
          var failure = new Error(message);
          failure.status = response.status;
          throw failure;
        }
        return data || {};
      });
    });
  }

  function openGoalSettings() {
    ensureGoalDom();
    goalReturnFocus = document.activeElement;
    /* 结单小窗已经持锁时不重复锁；单独打开目标窗时才锁 body */
    if (!state.opened) {
      lockScroll();
    }
    goalOverlay.classList.add("is-open");
    setGoalStatus("");
    setGoalBusy(true);
    switchGoalType("savings");
    var nameEl = goalEl("name");
    var amountEl = goalEl("amount");
    if (nameEl) {
      nameEl.value = "";
    }
    if (amountEl) {
      amountEl.value = "";
    }
    goalApi("/api/goals", "GET")
      .then(function (data) {
        var goal = data.goal || null;
        if (goal) {
          switchGoalType(goal.type === "expense" ? "expense" : "savings");
          if (nameEl) {
            nameEl.value = goal.name || "";
          }
          if (amountEl) {
            amountEl.value = goal.targetAmount == null ? "" : String(goal.targetAmount);
          }
        }
        setGoalStatus("");
      })
      .catch(function (error) {
        setGoalStatus("读取目标失败：" + ((error && error.message) || "请稍后再试"));
      })
      .then(function () {
        setGoalBusy(false);
        if (nameEl && nameEl.focus) {
          setTimeout(function () {
            try {
              nameEl.focus({ preventScroll: true });
            } catch (error) {
              nameEl.focus();
            }
          }, 40);
        }
      });
  }

  function closeGoalSettings() {
    if (!goalOverlay || !goalOverlay.classList.contains("is-open")) {
      return;
    }
    goalOverlay.classList.remove("is-open");
    setGoalStatus("");
    if (!state.opened) {
      unlockScroll();
    }
    if (goalReturnFocus && goalReturnFocus.focus) {
      try {
        goalReturnFocus.focus({ preventScroll: true });
      } catch (error) {
        goalReturnFocus.focus();
      }
    }
    goalReturnFocus = null;
  }

  function onGoalKeydown(event) {
    if (!goalOverlay || !goalOverlay.classList.contains("is-open")) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeGoalSettings();
    }
  }

  function refreshAfterGoalChange() {
    if (!state.opened) {
      return Promise.resolve();
    }
    return pickMonth(state.month, { force: true });
  }

  function saveGoal() {
    if (goalBusy) {
      return;
    }
    var nameEl = goalEl("name");
    var amountEl = goalEl("amount");
    var name = nameEl ? String(nameEl.value || "").trim() : "";
    var raw = amountEl ? String(amountEl.value || "").trim() : "";
    var amount = Number(raw);
    if (!raw || !isFinite(amount) || amount < 0.01 || amount > 99999999.99) {
      setGoalStatus("请输入 0.01 ~ 99999999.99 之间的金额。");
      return;
    }
    if (name.length > 30) {
      setGoalStatus("目标名称最多 30 个字。");
      return;
    }
    setGoalStatus("");
    setGoalBusy(true);
    goalApi("/api/goals", "PUT", { type: goalType, name: name, targetAmount: amount })
      .then(function () {
        closeGoalSettings();
        toast("目标已保存，结单已更新", "ok");
        return refreshAfterGoalChange();
      })
      .catch(function (error) {
        setGoalStatus("保存失败：" + ((error && error.message) || "请稍后再试"));
      })
      .then(function () {
        setGoalBusy(false);
      });
  }

  function deleteGoal() {
    if (goalBusy) {
      return;
    }
    setGoalStatus("");
    setGoalBusy(true);
    goalApi("/api/goals", "DELETE")
      .then(function () {
        closeGoalSettings();
        toast("目标已删除", "ok");
        return refreshAfterGoalChange();
      })
      .catch(function (error) {
        setGoalStatus("删除失败：" + ((error && error.message) || "请稍后再试"));
      })
      .then(function () {
        setGoalBusy(false);
      });
  }

  function makeToast() {
    if (toastEl) {
      return toastEl;
    }
    toastEl = document.createElement("div");
    toastEl.className = "mr-toast";
    toastEl.setAttribute("role", "status");
    toastEl.setAttribute("aria-live", "polite");
    document.body.appendChild(toastEl);
    return toastEl;
  }

  function toast(text, kind) {
    var node = makeToast();
    node.textContent = text;
    node.className = "mr-toast is-show" + (kind ? " is-" + kind : "");
    if (toastTimer) {
      clearTimeout(toastTimer);
    }
    toastTimer = setTimeout(function () {
      node.className = "mr-toast";
    }, 2600);
  }

  /* ==================== 渲染 ==================== */

  function renderLoading(text) {
    bodyEl.innerHTML =
      '<div class="mr-status"><span class="mr-spinner"></span>' +
      esc(text || "正在翻你的账本…") + "</div>";
    if (exportBtn) {
      exportBtn.disabled = true;
    }
  }

  function renderError(text) {
    bodyEl.innerHTML =
      '<div class="mr-status is-error">😵 ' + esc(text || "结单生成失败") +
      "<br>换个网络或稍后再试一次，数据都在库里好好待着呢。</div>";
    if (exportBtn) {
      exportBtn.disabled = true;
    }
  }

  /* B4 的文案是纯文本（要 textContent / 转义后渲染），我这边的兜底句带少量 <span>，
     统一成纯文本，两条路径渲染方式才一致 */
  function stripTags(html) {
    return String(html == null ? "" : html)
      .replace(/<[^>]*>/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  /* 空态标题：优先用后端 humor.emptyLine（"这个月还没记账哦。"），没有就用我自己的语气。
     注意别再拿它跟自己的引导语拼在一起 —— 上面有标题、下面有引导，拼起来会读成两句重复的话。 */
  function emptyTitleOf(data) {
    var line = data && data.humor && data.humor.emptyLine;
    return line || "这个月还没记账哦～";
  }

  function renderEmpty(data) {
    bodyEl.innerHTML =
      '<div class="mr-hero">' +
        '<p class="mr-kicker">MONTHLY REPORT</p>' +
        '<h2 class="mr-title" id="' + MONTH_TITLE_ID + '">' +
          esc(monthLabel(data.month)) + "，账本安安静静的。" +
        "</h2>" +
      "</div>" +
      '<div class="mr-empty">' +
        '<span class="mr-empty-emoji" aria-hidden="true">🌙</span>' +
        '<p class="mr-empty-title">' + esc(emptyTitleOf(data)) + "</p>" +
        '<p class="mr-empty-text">' +
          "换个有账单的月份看看，或者现在去记一笔，<br>月底这里就会长出一份属于你的结单。" +
        "</p>" +
      "</div>";
    exportBtn.disabled = false;
    exportBtn.textContent = "📷 保存图片";
  }

  function deltaBadge(prev) {
    if (!prev || prev.pct === null || prev.pct === undefined) {
      return '<span class="mr-delta is-flat">上月没账单，没法比</span>';
    }
    if (Math.abs(prev.pct) < 0.05) {
      return '<span class="mr-delta is-flat">≈ 和上月一样</span>';
    }
    var up = prev.pct > 0;
    return '<span class="mr-delta ' + (up ? "is-up" : "is-down") + '">' +
      (up ? "↑" : "↓") + Math.abs(prev.pct).toFixed(1) + "% 比上月</span>";
  }

  function renderTrend(trend) {
    if (!trend || !trend.length) {
      return "";
    }
    var max = 0;
    trend.forEach(function (t) {
      max = Math.max(max, num(t.expense));
    });
    if (max <= 0) {
      return "";
    }
    var html = '<div class="mr-trend" role="img" aria-label="近 6 个月支出走势">';
    trend.forEach(function (t, index) {
      var m = parseInt(String(t.month).slice(5, 7), 10);
      var pct = Math.max(4, Math.round((num(t.expense) / max) * 100));
      var isCurrent = index === trend.length - 1;
      var isEmpty = num(t.expense) <= 0;
      html += '<div class="mr-trend-col' + (isCurrent ? " is-current" : "") +
        (isEmpty ? " is-empty" : "") + '">' +
        '<span class="mr-trend-num">' + (isEmpty ? "—" : esc(shortMoney(t.expense))) + "</span>" +
        '<div class="mr-trend-bar" style="height:' + pct + '%"></div>' +
        '<span class="mr-trend-label">' + m + "月</span>" +
        "</div>";
    });
    html += "</div>";
    return html;
  }

  function renderCats(cats) {
    if (!cats || !cats.length) {
      return "";
    }
    var html = '<div class="mr-cats">';
    cats.slice(0, 5).forEach(function (c, index) {
      var pct = Math.max(2, Math.min(100, num(c.pct)));
      html += '<div class="mr-cat-row' + (index === 0 ? " is-top" : "") + '">' +
        '<span class="mr-cat-name" title="' + esc(c.name) + '">' + esc(c.name) + "</span>" +
        '<span class="mr-cat-track"><span class="mr-cat-fill" style="width:' + pct + '%"></span></span>' +
        '<span class="mr-cat-amount">' + esc(money(c.amount)) +
          '<span class="mr-cat-pct">' + pct.toFixed(0) + "%</span></span>" +
        "</div>";
    });
    html += "</div>";
    return html;
  }

  function personaOf(cats) {
    if (!cats || !cats.length) {
      return { name: "空白账本", label: "神秘人 🕵️", pct: 0 };
    }
    var top = cats[0];
    var label = PERSONA[top.name] || (top.name + "大户 ✨");
    return { name: top.name, label: label, pct: num(top.pct) };
  }

  function biggestLine(biggest) {
    if (!biggest || !num(biggest.amount)) {
      return "这个月没有支出记录，钱包表示很欣慰。";
    }
    var dateStr = String(biggest.date || "");
    var day = parseInt(dateStr.slice(8, 10), 10);
    var mon = parseInt(dateStr.slice(5, 7), 10);
    var when = isFinite(day) && isFinite(mon) ? mon + " 月 " + day + " 日" : "某个瞬间";
    var note = String(biggest.note || "").trim();
    if (!note) {
      note = biggest.category ? biggest.category + "（没写备注）" : "一笔没写备注的账";
    }
    return "你最大的一笔支出是 <span class=\"mr-strong-warm\">" + esc(when) +
      "</span> 的「<span class=\"mr-quote\">" + esc(note) +
      "</span>」，金额 <span class=\"mr-strong-warm\">" + esc(money(biggest.amount)) +
      "</span>。";
  }

  function renderReport(data) {
    var persona = personaOf(data.categories);
    var topCat = data.categories[0];
    var humor = data.humor || {};

    /* 文案口径（v0.16.20 与 B4 联调后统一）：
     *   「记了几笔 / 花在哪 / 最大一笔 / 目标」四句，**优先直接用后端 humor.* 拼好的中文**
     *   （含千分位与「」书名号），前端不再重复拼一遍，省得两套文案打架；
     *   后端没给（或接口降级到兜底链路）时，才用本模块自己的句子兜底。 */
    var lineCount = humor.countLine ||
      ("这个月，你一共记了 " + data.count + " 笔账。");
    /* 分类主句：按主控封板的优先级三选一
     *   ① 真命中人格（persona.matched === true）→ 后端 personaLine（「是当之无愧的「干饭王」」）
     *   ② 没命中但有事实句 → humor.topCategoryLine（「本月最大开销去向是「居住」：¥3,725.12，占 33.5%」）
     *   ③ 两个都没有 → 不渲染主句（空月本来就走空态）
     * 刻意不做「兜底授衔」：人格判定只有 dashboard-v017.js / insight_api.py 一份，
     * 结单页不另造称号，避免同一个用户在图表页和结单页看到两个人格。
     */
    var matched = !!(data.persona && data.persona.matched);
    var lineCategory = "";
    var showShareLine = false;
    if (matched && humor.personaLine) {
      lineCategory = humor.personaLine;
      showShareLine = !!topCat;      // 命中时 personaLine 不含占比，小字补上
    } else if (humor.topCategoryLine) {
      lineCategory = humor.topCategoryLine;
      showShareLine = false;         // 事实句自带「占 33.5%」，再补小字就重复了
    } else if (humor.personaLine) {
      lineCategory = humor.personaLine;
      showShareLine = !!topCat;
    } else if (topCat) {
      lineCategory = "你在「" + topCat.name + "」上花了 " + money(topCat.amount) + "。";
      showShareLine = true;
    }
    /* 趣味补足：后端只在「没命中人格且分类够分散」时给这句，命中人格时是空串。
       空串就一个字都不追加 —— 否则会出现「你花得挺分散」和「干饭王」自相矛盾。
       另加一道**展示层**兜底（不是重算人格规则）：后面这句是「没有单一「大头」」，
       当 top1 占比已经 ≥30% 时（比如 33.5% 的居住），再这么说就自相矛盾了，
       所以这里按占比把它挡掉。判定阈值本身仍然只由 insight_api.py / dashboard-v017.js 说了算。 */
    var lineDiverse = humor.diversifiedLine || "";
    if (lineDiverse && topCat && num(topCat.pct) >= 30) {
      lineDiverse = "";
    }
    var lineBiggest = humor.biggestLine || stripTags(biggestLine(data.biggest));
    /* 目标文案只认后端：未设目标时 humor.goalLine 是空串，整块目标区不渲染。
       绝不再用前端硬编码句子兜底，否则会出现用户没设目标却被按头「买房」的情况。 */
    var lineGoal = String(humor.goalLine || "").trim();

    var html = "";
    html += '<div class="mr-hero">' +
      '<p class="mr-kicker">MONTHLY REPORT · ' + esc(data.month) + "</p>" +
      '<h2 class="mr-title" id="' + MONTH_TITLE_ID + '">' + esc(monthLabel(data.month)) +
        "，你的账本小结。</h2>" +
      '<p class="mr-title-sub">这个月你记了 <b>' + data.count + "</b> 笔账，" +
        "收入 " + esc(money(data.income)) + "，支出 " + esc(money(data.expense)) +
        "，结余 " + esc(money(data.net)) + "。</p>" +
      "</div>";

    /* 1. 笔数 */
    html += '<div class="mr-section">' +
      '<h3 class="mr-section-title">记账笔数</h3>' +
      '<p class="mr-line mr-line-lead">' + esc(lineCount) + deltaBadge(data.prev) + "</p>" +
      '<div class="mr-stats">' +
        '<div class="mr-stat is-out"><span class="mr-stat-label">支出</span>' +
          '<span class="mr-stat-value">' + esc(money(data.expense)) + "</span></div>" +
        '<div class="mr-stat is-in"><span class="mr-stat-label">收入</span>' +
          '<span class="mr-stat-value">' + esc(money(data.income)) + "</span></div>" +
        '<div class="mr-stat' + (num(data.net) < 0 ? " is-neg" : "") +
          '"><span class="mr-stat-label">结余</span>' +
          '<span class="mr-stat-value">' + esc(money(data.net)) + "</span></div>" +
      "</div>" +
      "</div>";

    /* 2. 花在哪 + TOP 分类 */
    html += '<div class="mr-section">' +
      '<h3 class="mr-section-title">钱都花在哪了</h3>';
    if (lineCategory) {
      html += '<p class="mr-line mr-line-lead">' + esc(lineCategory) + "</p>";
    }
    if (showShareLine && topCat) {
      /* 「占比 xx%」单独一行小字：只在主句没自带占比时补，避免同一段出现两次百分比 */
      html += '<p class="mr-cat-share">' + esc(topCat.name) + " 占本月支出的 " +
        num(topCat.pct).toFixed(1) + "%</p>";
    }
    if (lineDiverse) {
      html += '<p class="mr-line mr-line-diverse">' + esc(lineDiverse) + "</p>";
    }
    html += renderCats(data.categories);
    html += "</div>";

    /* 3. 最大一笔 */
    html += '<div class="mr-section">' +
      '<h3 class="mr-section-title">最肉疼的一笔</h3>' +
      '<p class="mr-line mr-line-lead">' + esc(lineBiggest) + "</p>" +
      "</div>";

    /* 4. 近 6 月走势 */
    if (data.trend && data.trend.length) {
      html += '<div class="mr-section">' +
        '<h3 class="mr-section-title">近 6 个月支出走势</h3>' +
        renderTrend(data.trend) +
        "</div>";
    }

    /* 5. 攒钱 / 省钱目标：只有后端给了 goalLine 才渲染这一块 */
    if (lineGoal) {
      html += '<div class="mr-section mr-goal-section">' +
        '<div class="mr-goal-head">' +
          '<h3 class="mr-section-title">攒钱 / 省钱目标</h3>' +
          '<button class="mr-goal-edit" type="button" data-mr="goal-settings">设置目标</button>' +
        "</div>" +
        '<p class="mr-line mr-line-lead">' + esc(lineGoal) + "</p>" +
        "</div>";
    }

    bodyEl.innerHTML = html;
    exportBtn.disabled = false;
    exportBtn.textContent = "📷 保存图片";
  }

  function render(data) {
    state.data = data;
    if (!data.count && !num(data.expense) && !num(data.income)) {
      state.status = "empty";
      renderEmpty(data);
    } else {
      state.status = "ready";
      renderReport(data);
    }
    syncMonthControls();
  }

  /* 翻月优先用后端给的 prevMonthKey / nextMonthKey（跨年由后端算好，
     2026-12 → 2027-01 不会算成 2026-00），后端没给才本地推月份 */
  /* 有账的月份（倒序），来源优先级：B4 availableMonths > 老接口 > 本地全量 */
  function dataMonths() {
    var data = state.data || {};
    var list = (data.availableMonths || []).filter(function (m) {
      return /^\d{4}-\d{2}$/.test(m);
    });
    return list.sort().reverse();
  }

  /*
   * 左右箭头：**只在「有账的月份」之间跳**。
   * 理由：结单页是回看账单的，用户连按 ‹ 想看的是「上一个有账的月」，
   * 而不是连续穿过几个月空页。空月仍可从下拉里选（列表里恒含当前自然月），
   * 所以「空态」这条路径没被堵死。
   * 若 availableMonths 缺失（B4 不在、本地也拿不到），退回按自然月加减，
   * 并保留「不翻到未来」的规则。
   */
  function neighborMonth(dir) {
    var months = dataMonths();
    var cur = state.month;
    var today = todayMonth();
    if (months.length) {
      var i;
      if (dir < 0) {
        for (i = 0; i < months.length; i += 1) {
          if (months[i] < cur) {
            return months[i];
          }
        }
        return "";
      }
      for (i = months.length - 1; i >= 0; i -= 1) {
        if (months[i] > cur) {
          return months[i];
        }
      }
      /* 数据月里没有更晚的了，但如果「当前自然月」还在这之后，
         仍然允许往后看一眼本月（用户就是想确认「这月还没记账」），再往后就不翻了。 */
      return today > cur ? today : "";
    }
    var guess = shiftMonth(cur, dir);
    if (dir > 0 && guess > today) {
      return "";
    }
    return guess;
  }

  function stepMonth(dir) {
    var target = neighborMonth(dir);
    if (target) {
      pickMonth(target, { manual: true });
    }
  }

  function syncMonthControls() {
    if (!selectEl) {
      return;
    }
    var list = state.months.length ? state.months : [state.month];
    var html = "";
    list.forEach(function (m) {
      html += '<option value="' + m + '"' + (m === state.month ? " selected" : "") + ">" +
        esc(monthLabel(m)) + "</option>";
    });
    if (list.indexOf(state.month) === -1) {
      html = '<option value="' + state.month + '" selected>' + esc(monthLabel(state.month)) +
        "</option>" + html;
    }
    selectEl.innerHTML = html;
    // 置灰与点击用同一个函数：能点就一定跳得动，不会出现「点了没反应」
    prevBtn.disabled = !neighborMonth(-1);
    nextBtn.disabled = !neighborMonth(1);
    if (monthStaticEl) {
      monthStaticEl.textContent = monthLabel(state.month);
    }
    hintEl.hidden = !state.hint;
    hintEl.textContent = state.hint || "";
  }

  /* ==================== 取数与切月 ==================== */

  function pickMonth(ym, options) {
    if (!ym || (state.busy && !(options && options.force))) {
      return Promise.resolve();
    }
    ensureDom();
    state.hint = "";
    state.month = ym;
    var token = (state.token = (state.token || 0) + 1);
    state.status = "loading";
    renderLoading();
    syncMonthControls();
    return loadMonth(ym)
      .then(function (data) {
        if (token !== state.token) {
          return; // 快速连点切月：只认最后一次
        }
        state.months = buildMonthList(data);
        render(data);
      })
      .catch(function (err) {
        if (token !== state.token) {
          return;
        }
        state.status = "error";
        state.errorText = (err && err.message) || "取数失败";
        renderError("这一页没翻出来：" + state.errorText);
        syncMonthControls();
      });
  }

  /* ==================== 开关 ==================== */

  function lockScroll() {
    if (scrollLockPrev !== null) {
      return;
    }
    scrollLockPrev = {
      body: document.body.style.overflow,
      html: document.documentElement.style.overflow
    };
    document.body.style.overflow = "hidden";
    document.documentElement.style.overflow = "hidden";
    /* 与投资/借贷/定存等 Bootstrap 台账一致：给 body 挂 modal-open。
       只在原本没有时挂、关闭时也只摘自己挂的那一份，避免误伤同时打开的其他模态。 */
    if (!document.body.classList.contains("modal-open")) {
      document.body.classList.add("modal-open");
      modalOpenAdded = true;
    }
  }

  function unlockScroll() {
    if (scrollLockPrev === null) {
      return;
    }
    document.body.style.overflow = scrollLockPrev.body || "";
    document.documentElement.style.overflow = scrollLockPrev.html || "";
    scrollLockPrev = null;
    if (modalOpenAdded) {
      document.body.classList.remove("modal-open");
      modalOpenAdded = false;
    }
  }

  function open(options) {
    ensureDom();
    state.opened = true;
    overlay.classList.add("is-open");
    if (overlay.scrollTop) {
      overlay.scrollTop = 0;
    }
    /* 小窗内容是内部滚动的，重新打开必须回到顶部，不能接着上次的半截看 */
    if (sheet && sheet.scrollTop) {
      sheet.scrollTop = 0;
    }
    lockScroll();
    var startMonth = (options && options.month) || todayMonth();
    state.autoJumped = false;
    state.hint = "";
    state.month = startMonth;
    renderLoading();
    syncMonthControls();

    var focusTarget = exportBtn;
    if (focusTarget && focusTarget.focus) {
      setTimeout(function () {
        try {
          focusTarget.focus({ preventScroll: true });
        } catch (error) {
          focusTarget.focus();
        }
      }, 60);
    }

    return loadMonth(startMonth)
      .then(function (data) {
        /* 首屏自动跳月：当月还没记账、但历史有账单时，直接给最近一个有数据的月份，
           避免「打开就是空态」的扫兴体验（并明确告诉用户跳了哪个月）。 */
        var empty = !data.count && !num(data.expense) && !num(data.income);
        /* latestMonth 是 B4 直接给的最新有账月（无账时为 ""），比「列表第一个」语义更明确 */
        var latest = data.latestMonth || (data.availableMonths || [])[0];
        if (empty && latest && latest !== startMonth && !state.autoJumped) {
          state.autoJumped = true;
          return pickMonth(latest, { force: true }).then(function () {
            state.hint = "本月还没有账单，先看看 " + monthLabel(latest) + " 的结单。";
            syncMonthControls();
          });
        }
        state.months = buildMonthList(data);
        render(data);
      })
      .catch(function (err) {
        state.status = "error";
        renderError("这一页没翻出来：" + ((err && err.message) || "取数失败"));
        syncMonthControls();
      });
  }

  function close() {
    if (!overlay) {
      return;
    }
    state.opened = false;
    overlay.classList.remove("is-open");
    overlay.classList.remove("is-exporting");
    unlockScroll();
    if (exportBtn) {
      exportBtn.disabled = false;
      exportBtn.textContent = "📷 保存图片";
    }
  }

  /* ==================== 导出 PNG ==================== */

  /*
   * U11：导出画布的垫底色不能写死。
   * 以前的写死值 "#0d1117" 是给「固定深色结单」配的，现在结单跟随用户主题，
   * 浅色主题下导出图的圆角外侧会露出一圈深蓝黑，非常突兀。
   * 这里改读主题令牌 --page-bg（由 v0151-theme.css / style.css 按 skin+mode 定义），
   * 只影响「画布垫底色」，截图与下载逻辑一行未动。
   */
  function exportBackdrop() {
    var fallback = "#0d1117";
    try {
      var value = getComputedStyle(document.documentElement)
        .getPropertyValue("--page-bg");
      value = (value || "").trim();
      return value || fallback;
    } catch (error) {
      return fallback;
    }
  }

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(url);
      if (a.parentNode) {
        a.parentNode.removeChild(a);
      }
    }, 6000);
  }

  /* v0.17.1：html2canvas 改为「点导出才加载」，首屏不再白下 199 KB；
     加载成功后自动续跑导出，失败给出可重试提示。 */
  function ensureHtml2Canvas() {
    if (typeof window.html2canvas === "function") {
      return Promise.resolve(window.html2canvas);
    }
    if (typeof window.__zhzLoadScript === "function") {
      return window.__zhzLoadScript("/static/vendor/html2canvas.min.js").then(function () {
        if (typeof window.html2canvas === "function") {
          return window.html2canvas;
        }
        throw new Error("html2canvas missing");
      });
    }
    return Promise.reject(new Error("html2canvas missing"));
  }

  function exportPng() {
    if (state.busy) {
      return Promise.resolve(lastExport);
    }
    if (typeof window.html2canvas !== "function") {
      state.busy = true;
      exportBtn.disabled = true;
      exportBtn.textContent = "正在准备画图组件…";
      return ensureHtml2Canvas().then(
        function () {
          state.busy = false;
          exportBtn.disabled = false;
          exportBtn.textContent = "📷 保存图片";
          return exportPng();
        },
        function () {
          state.busy = false;
          exportBtn.disabled = false;
          exportBtn.textContent = "📷 保存图片";
          toast("画图组件加载失败，请检查网络后再试一次", "err");
          lastExport = { ok: false, error: "html2canvas load failed", ts: Date.now() };
          return lastExport;
        }
      );
    }
    state.busy = true;
    exportBtn.disabled = true;
    exportBtn.textContent = "正在生成图片…";

    /* 移动端内存比桌面紧，scale 降到 1.5；桌面 2 倍图更清晰 */
    var scale = window.innerWidth <= 560 ? 1.5 : 2;
    var filename = "智汇账-月度结单-" + state.month + ".png";

    /*
     * 单次截图。flat=true 时额外挂 .is-flat：把所有渐变背景压成纯色。
     * 为什么要有这条降级路径：html2canvas 1.4.1 的渐变渲染对「0 尺寸 + 渐变」
     * 这类边界会算出 NaN 色标，直接抛 addColorStop 异常（本项目踩过一次：
     * 分类条的 span 没设 display:block，宽度算成 0 就炸）。真机上再遇到类似
     * 边角情况时，自动退到纯色重画一遍，用户至少能拿到图，而不是一个 toast。
     */
    function capture(flat) {
      overlay.classList.add("is-exporting");
      overlay.classList.toggle("is-flat", !!flat);
      if (overlay.scrollTop) {
        overlay.scrollTop = 0;
      }
      /* 导出时 .is-exporting 会解开 max-height，先把内部滚动归零再量尺寸 */
      if (sheet && sheet.scrollTop) {
        sheet.scrollTop = 0;
      }
      return nextFrame()
        .then(function () {
          /* background-clip:text 的渐变标题已在 .is-exporting 里切成实心，
             发光阴影 / 旋转动画也一并关掉，html2canvas 1.4.1 才画得准。 */
          return window.html2canvas(sheet, {
            /* 垫底色跟当前主题走（浅色主题 → 浅色底，深色主题 → 深色底） */
            backgroundColor: exportBackdrop(),
            scale: scale,
            useCORS: true,
            logging: false,
            scrollX: 0,
            scrollY: 0,
            windowWidth: Math.max(sheet.scrollWidth, document.documentElement.clientWidth || 0),
            windowHeight: Math.max(sheet.scrollHeight + 16, window.innerHeight || 0)
          });
        })
        .then(function (canvas) {
          return new Promise(function (resolve, reject) {
            if (canvas.toBlob) {
              canvas.toBlob(function (blob) {
                if (blob) {
                  resolve({ canvas: canvas, blob: blob });
                } else {
                  reject(new Error("toBlob 返回空"));
                }
              }, "image/png");
            } else {
              reject(new Error("浏览器不支持 canvas.toBlob"));
            }
          });
        });
    }

    return capture(false)
      .catch(function (firstError) {
        /* 第一次失败：压掉所有渐变再来一次，第二次失败才真正认输 */
        return capture(true).then(function (result) {
          result.flattened = true;
          return result;
        }, function () {
          throw firstError;
        });
      })
      .then(function (result) {
        downloadBlob(result.blob, filename);
        lastExport = {
          ok: true,
          name: filename,
          month: state.month,
          width: result.canvas.width,
          height: result.canvas.height,
          bytes: result.blob.size,
          scale: scale,
          flattened: !!result.flattened,
          ts: Date.now()
        };
        /* 自测开关：打开 window.__zhzMonthlyReportDebug 时额外留一份 dataURL，
           供真机验收脚本取走当证据（生产环境默认不开，避免多占一份内存）。 */
        if (window.__zhzMonthlyReportDebug) {
          try {
            lastExport.preview = result.canvas.toDataURL("image/png");
          } catch (error) {
            lastExport.preview = "";
          }
        }
        toast("图片好了，去下载记录里看看 📷", "ok");
        return lastExport;
      })
      .catch(function (err) {
        lastExport = {
          ok: false,
          error: (err && err.message) || String(err),
          month: state.month,
          ts: Date.now()
        };
        toast("保存图片失败了：" + lastExport.error, "err");
        return lastExport;
      })
      .then(function (result) {
        overlay.classList.remove("is-exporting");
        overlay.classList.remove("is-flat");
        state.busy = false;
        exportBtn.disabled = false;
        exportBtn.textContent = "📷 保存图片";
        return result;
      });
  }

  /* ==================== 入口绑定与初始化 ==================== */

  function bindEntry() {
    var entryBtn = document.getElementById("open-monthly-report-btn");
    if (!entryBtn || entryBtn.__mrBound) {
      return false;
    }
    entryBtn.__mrBound = true;
    entryBtn.addEventListener("click", function () {
      open();
    });
    return true;
  }

  function init() {
    bindEntry();
    /* 「我的」页是 SPA 切页（内容常驻 DOM），入口按钮一次性绑好即可；
       这里再挂一个轻量兜底：万一未来入口被异步插入，MutationObserver 也能补绑。 */
    if (!bindEntry() && window.MutationObserver) {
      var observer = new MutationObserver(function () {
        if (bindEntry()) {
          observer.disconnect();
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  /* 给自测 / 未来的调用方留的只读 + 受控入口（不污染业务全局命名空间） */
  window.__zhzMonthlyReport = {
    version: "0.16.25",
    open: open,
    close: close,
    setMonth: function (ym) {
      return pickMonth(ym, { manual: true, force: true });
    },
    exportPng: exportPng,
    getState: function () {
      return {
        month: state.month,
        status: state.status,
        data: state.data,
        months: state.months,
        hint: state.hint,
        opened: state.opened,
        busy: state.busy,
        source: state.data ? state.data.source : "",
        b4: b4State
      };
    },
    lastExport: function () {
      return lastExport;
    },
    /* 只给自测用：强制走兜底链路，方便对比 / 排查 B4 未就绪时的表现 */
    useFallbackOnly: function (on) {
      b4State = on ? "absent" : "unknown";
    }
  };
})();
