/* 智汇账 · v0.16.24（I1）投资收益模块前端
 * ------------------------------------------------------------------
 * 用户原话：「在我的界面加一个投资卡片，显示投资账户这段时间以来的收益情况，收益率什么的」
 *
 * 边界（团队契约）：
 *   - 本文件独占，只动态注入「我的」页入口卡 + 投资收益小窗口；
 *   - 不改 templates/index.html 任何卡片 DOM（模板只加两行 <link>/<script>）；
 *   - 不碰 script.js / style.css / 其它 v024 模块文件。
 *
 * 数据来源（全部为现有真实接口，无任何硬编假数据）：
 *   GET /api/invest/overview
 *     -> {total_market_value, total_cost, total_pl, day_pl, market_available,
 *         accounts:[{name,market_value,cost,pl,pl_percent,holdings_count}],
 *         holdings:[{account,platform,platform_id,id,name,ticker,asset_type,
 *                    shares,cost_price,current_price,market_value,pl,pl_percent,price_source}]}
 *   服务端口径见 database._row_to_holding：
 *     price = current_price > 0 ? current_price : cost_price
 *     market_value = round(shares*price, 2)
 *     cost_total   = round(存量 cost_total, 2)   （= market_value - pl，可无损还原）
 *     pl           = market_value - cost_total
 *   前端**不重算**总市值 / 总成本 / 总收益，只用服务端值做展示与聚合；
 *   唯一由前端算的是「收益率 = 收益 / 成本」与「按平台汇总」，公式与后端一致。
 *
 * 历史区间（近7天 / 近30天 / 今年以来）—— v0.16.28（K4）起以服务端为准：
 *   GET /api/invest/return-series?days=7|30|365
 *     -> {ok, points:[{date,cost,marketValue,pl,plPct}], start, end, days,
 *         insufficient, availableDays, expectedDays, periodPl, periodPlPct}
 *     口径：7 = 今天往前 6 天起；30 = 往前 29 天起；365 = **当年 1 月 1 日**起（今年以来）。
 *     periodPl/periodPlPct 由服务端算整段区间（末点 pl − 首点 pl），前端直接展示，不自己算。
 *     insufficient:true 表示按日快照天数不足，availableDays/expectedDays 是真实进度 —— 如实标注。
 *   POST /api/invest/snapshot （无 body，幂等）
 *     登录后每会话落一次当天快照；created:false 表示今天已落过，属正常。
 *
 *   为什么换成服务端：原先纯 localStorage 按日累积，换设备 / 清缓存就从零开始，
 *   「近 7 天 / 近 30 天 / 今年以来」首日必然为空 —— 用户反馈的正是这个问题。
 *   服务端表 holdings_daily_snapshot（UNIQUE(user_id,date)）按账号落库，换设备也连续。
 *
 *   降级：接口失败（断网 / 500 / 未接线）时**保留**原来的 localStorage 本机快照逻辑，
 *   不白屏、不显示 ¥0.00，并在界面说明「区间由本机记录计算」。
 */
(function () {
  "use strict";

  var CARD_ID = "invest-return-card";
  var MODAL_ID = "invest-return-v024-modal";

  var SERIES_PATH = "/api/invest/return-series";   // GET ?days=7|30|365
  var SNAPSHOT_PATH = "/api/invest/snapshot";      // POST（无 body，幂等）

  var SNAP_KEY_BASE = "zhz_inv_snap_v024";     // 按日快照，key 含 uid
  var PERIOD_KEY_BASE = "zhz_inv_period_v024"; // 上次选中的周期，按 uid 记忆
  var SNAP_KEEP_DAYS = 400;
  var TODAY_REFRESH_MS = 60000;

  var PERIODS = [
    { key: "7", label: "近7天", days: 7 },
    { key: "30", label: "近30天", days: 30 },
    { key: "ytd", label: "今年以来", days: 0 }
  ];

  var model = null;          // 最近一次成功加载的数据
  var period = "30";         // 当前周期，默认近30天
  var loadState = "idle";    // idle | loading | ok | empty | error
  var lastFocus = null;
  var loadingToken = 0;

  /* 区间序列（服务端）：key = "7" / "30" / "ytd"，每档各请求各缓存 */
  var seriesCache = {};      // key -> { data, at, error }
  var seriesState = "idle";  // idle | loading | ok | error（当前 period 的状态）
  var seriesToken = 0;
  var snapshotOnce = null;   // Promise：一次会话只落一次当天快照
  var snapshotInfo = null;   // POST /api/invest/snapshot 的结果，供验收读取

  /* ================= 基础工具 ================= */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function num(v, d) { var n = Number(v); return isFinite(n) ? n : (d || 0); }
  function round2(v) { return Math.round((num(v) + Number.EPSILON) * 100) / 100; }
  function round4(v) { return Math.round((num(v) + Number.EPSILON) * 10000) / 10000; }

  /** 金额：¥1,234.56 / -¥1,234.56 */
  function fmtMoney(v) {
    if (!isNum(v)) { return "—"; }
    var neg = v < 0;
    var parts = Math.abs(v).toFixed(2).split(".");
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return (neg ? "-¥" : "¥") + parts[0] + "." + parts[1];
  }
  /** 收益：带正负号 +¥1,234.56 / -¥1,234.56 / ¥0.00 */
  function fmtSigned(v) {
    if (!isNum(v)) { return "—"; }
    if (v > 0) { return "+" + fmtMoney(v); }
    if (v < 0) { return fmtMoney(v); }
    return fmtMoney(0);
  }
  /** 百分比：+2.35% / -1.20% / 0.00% */
  function fmtPct(v) {
    if (!isNum(v)) { return "—"; }
    var sign = v > 0 ? "+" : "";
    return sign + v.toFixed(2) + "%";
  }
  function dirOf(v) { return v > 0 ? "up" : (v < 0 ? "down" : "flat"); }
  function dirClass(v) { return "is-" + dirOf(v); }

  function todayISO() {
    var d = new Date();
    return isoOf(d);
  }
  function isoOf(d) {
    var m = d.getMonth() + 1, day = d.getDate();
    return d.getFullYear() + "-" + (m < 10 ? "0" : "") + m + "-" + (day < 10 ? "0" : "") + day;
  }
  function shiftDaysISO(iso, delta) {
    var p = String(iso).split("-");
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    d.setDate(d.getDate() + delta);
    return isoOf(d);
  }
  function mdText(iso) {
    if (!iso) { return "—"; }
    var s = String(iso);
    // 跨年区间（如「今年以来」的年初基点）必须带年份，否则 12/31 会被误读成今年
    if (s.slice(0, 4) !== String(new Date().getFullYear())) { return s.replace(/-/g, "/"); }
    return s.slice(5).replace("-", "/");
  }

  /** 取 uid：与 script.js 的 currentUserId() 同源（ai_accounting_user），取不到落 guest */
  function uid() {
    try {
      var raw = window.localStorage.getItem("ai_accounting_user");
      var user = raw ? JSON.parse(raw) : null;
      var id = user && (user.id || user.user_id);
      return id ? String(id) : "guest";
    } catch (e) { return "guest"; }
  }
  function lsGet(key) {
    try {
      var raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function lsSet(key, val) {
    try { window.localStorage.setItem(key, JSON.stringify(val)); return true; }
    catch (e) { return false; }
  }

  /* v0.16.28（K4）：GET / POST 共用一个内核。window.fetch 已被 auth-v012.js 包过一层
     （自动补 Authorization: Bearer <token>），所以这里只管 method / 超时 / 错误封装。 */
  function requestJSON(path, method, timeoutMs) {
    var wait = Number(timeoutMs) || 12000;
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = window.setTimeout(function () { if (ctrl) { ctrl.abort(); } }, wait);
    var opts = { method: method || "GET", credentials: "same-origin" };
    if (ctrl) { opts.signal = ctrl.signal; }
    return window.fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        window.clearTimeout(timer);
        if (!res.ok) {
          var err = new Error("HTTP " + res.status);
          err.status = res.status;
          err.payload = data;
          throw err;
        }
        return data;
      });
    }, function (err) {
      window.clearTimeout(timer);
      throw err;
    });
  }

  function fetchJSON(path, timeoutMs) { return requestJSON(path, "GET", timeoutMs); }
  function postJSON(path, timeoutMs) { return requestJSON(path, "POST", timeoutMs); }

  /* ================= 数据适配 ================= */
  /**
   * 把 /api/invest/overview 规整成模块内部结构。
   * 服务端字段缺失时才用持仓兜底（兜底公式与后端一致），绝不凭空造数。
   */
  function normalize(raw) {
    var o = raw && typeof raw === "object" ? raw : {};
    var list = Array.isArray(o.holdings) ? o.holdings : [];
    var holdings = [];
    for (var i = 0; i < list.length; i += 1) {
      var h = list[i];
      if (!h || typeof h !== "object") { continue; }
      var mv = round2(num(h.market_value, 0));
      var pl = round2(num(h.pl, 0));
      holdings.push({
        id: h.id != null ? h.id : null,
        account: String(h.account || ""),
        platform: String(h.platform || "") || "未命名平台",
        platformId: h.platform_id != null ? h.platform_id : null,
        name: String(h.name || "未命名标的"),
        ticker: String(h.ticker || ""),
        assetType: String(h.asset_type || ""),
        shares: round4(num(h.shares, 0)),
        costPrice: round4(num(h.cost_price, 0)),
        currentPrice: round4(num(h.current_price, 0)),
        marketValue: mv,
        pl: pl,
        // cost_total 后端未下发，但 pl = market_value - cost_total 是恒等式，可无损还原
        cost: round2(mv - pl),
        plPercent: round2(num(h.pl_percent, 0)),
        priceSource: String(h.price_source || "cost")
      });
    }

    var sumMv = 0, sumCost = 0;
    holdings.forEach(function (h) { sumMv += h.marketValue; sumCost += h.cost; });

    var totalMv = isNum(Number(o.total_market_value)) && o.total_market_value !== null && o.total_market_value !== undefined
      ? round2(num(o.total_market_value, 0)) : round2(sumMv);
    var totalCost = o.total_cost !== undefined && o.total_cost !== null
      ? round2(num(o.total_cost, 0)) : round2(sumCost);
    var totalPl = o.total_pl !== undefined && o.total_pl !== null
      ? round2(num(o.total_pl, 0)) : round2(totalMv - totalCost);

    var accounts = (Array.isArray(o.accounts) ? o.accounts : []).map(function (a) {
      return {
        name: String((a && a.name) || ""),
        marketValue: round2(num(a && a.market_value, 0)),
        cost: round2(num(a && a.cost, 0)),
        pl: round2(num(a && a.pl, 0)),
        plPercent: round2(num(a && a.pl_percent, 0)),
        holdingsCount: num(a && a.holdings_count, 0)
      };
    });

    return {
      totalMarketValue: totalMv,
      totalCost: totalCost,
      totalPl: totalPl,
      totalPlPercent: totalCost > 0 ? round2(totalPl / totalCost * 100) : 0,
      marketAvailable: o.market_available === true,
      accounts: accounts,
      holdings: holdings,
      hasHoldings: holdings.length > 0,
      skipped: Array.isArray(o.skipped_accounts) ? o.skipped_accounts : []
    };
  }

  /**
   * 按平台聚合（平台名来自 invest_platforms，随持仓下发）。
   * 注意：invest_platforms 的平台名只在**某个投资账户内**唯一（同一账户下可有两个「默认」），
   * 所以分组键必须是「账户 + 平台」，否则两个账户的默认平台会被错误合并成一行。
   */
  function groupByPlatform(holdings) {
    var map = {}, order = [];
    holdings.forEach(function (h) {
      var key = (h.account || "") + "\u0000" + (h.platform || "未命名平台");
      if (!map[key]) {
        map[key] = { name: h.platform || "未命名平台", account: h.account || "", marketValue: 0, cost: 0, pl: 0, count: 0 };
        order.push(key);
      }
      map[key].marketValue = round2(map[key].marketValue + h.marketValue);
      map[key].cost = round2(map[key].cost + h.cost);
      map[key].pl = round2(map[key].pl + h.pl);
      map[key].count += 1;
    });
    return order.map(function (k) {
      var p = map[k];
      p.plPercent = p.cost > 0 ? round2(p.pl / p.cost * 100) : 0;
      return p;
    }).sort(function (a, b) { return b.marketValue - a.marketValue; });
  }

  /* ================= 历史快照（本机按日累积） ================= */
  function snapKey() { return SNAP_KEY_BASE + "::u" + uid(); }
  function periodKey() { return PERIOD_KEY_BASE + "::u" + uid(); }

  function readSnaps() {
    var raw = lsGet(snapKey());
    var points = raw && Array.isArray(raw.points) ? raw.points : [];
    points = points.filter(function (p) {
      return p && typeof p.d === "string" && isNum(Number(p.mv)) && isNum(Number(p.cost));
    }).map(function (p) {
      return { d: p.d, mv: round2(num(p.mv, 0)), cost: round2(num(p.cost, 0)) };
    });
    points.sort(function (a, b) { return a.d < b.d ? -1 : (a.d > b.d ? 1 : 0); });
    return points;
  }

  /** 记录当日快照（同一天只保留一条，多次打开以最后一次为准） */
  function recordSnapshot(m) {
    if (!m || !m.hasHoldings) { return readSnaps(); }
    var points = readSnaps();
    var today = todayISO();
    var hit = null;
    for (var i = 0; i < points.length; i += 1) {
      if (points[i].d === today) { hit = points[i]; break; }
    }
    if (hit) {
      hit.mv = m.totalMarketValue;
      hit.cost = m.totalCost;
    } else {
      points.push({ d: today, mv: m.totalMarketValue, cost: m.totalCost });
    }
    var floorISO = shiftDaysISO(today, -SNAP_KEEP_DAYS);
    points = points.filter(function (p) { return p.d >= floorISO; });
    points.sort(function (a, b) { return a.d < b.d ? -1 : (a.d > b.d ? 1 : 0); });
    lsSet(snapKey(), { points: points, updatedAt: new Date().toISOString() });
    return points;
  }

  function periodWindow(key) {
    var today = todayISO();
    var def = PERIODS[0];
    for (var i = 0; i < PERIODS.length; i += 1) {
      if (PERIODS[i].key === key) { def = PERIODS[i]; break; }
    }
    if (def.key === "ytd") {
      return { key: def.key, label: def.label, start: today.slice(0, 4) + "-01-01", end: today };
    }
    return { key: def.key, label: def.label, start: shiftDaysISO(today, -(def.days - 1)), end: today };
  }

  /**
   * 取区间起点快照：优先取「不晚于区间起点」的最近一条，
   * 没有就退到区间内最早一条（并在界面标注实际起点），
   * 两条都没有 → 说明历史还没攒够，返回 unavailable。
   */
  function resolveBaseline(points, windowStart) {
    var best = null, i;
    for (i = 0; i < points.length; i += 1) {
      var p = points[i];
      if (p.d <= windowStart && (!best || p.d > best.d)) { best = p; }
    }
    if (best) { return { point: best, exact: best.d === windowStart }; }
    var earliest = null;
    for (i = 0; i < points.length; i += 1) {
      var q = points[i];
      if (q.d > windowStart && q.d < todayISO() && (!earliest || q.d < earliest.d)) { earliest = q; }
    }
    if (earliest) { return { point: earliest, exact: false }; }
    return null;
  }

  /** 计算某周期的区间收益；数据不足时 available=false，界面如实说明而不是显示 0 */
  function computePeriod(m, key, points) {
    var win = periodWindow(key);
    var out = {
      key: win.key, label: win.label, start: win.start, end: win.end,
      available: false, pl: null, pct: null, baselineDate: "", exact: false,
      reason: ""
    };
    if (!m || !m.hasHoldings) { out.reason = "empty"; return out; }
    var all = Array.isArray(points) ? points : readSnaps();
    var base = resolveBaseline(all, win.start);
    if (!base) {
      out.reason = all.length ? "too-short" : "no-history";
      out.earliest = all.length ? all[0].d : "";
      out.needDays = win.key === "ytd" ? 0 : Number(win.key);
      return out;
    }
    var basePl = round2(base.point.mv - base.point.cost);
    out.available = true;
    out.baselineDate = base.point.d;
    out.exact = base.exact;
    out.pl = round2(m.totalPl - basePl);
    // 区间收益率 = 区间收益 / 区间起点市值（起点市值是那段行情的本金）
    out.pct = base.point.mv > 0 ? round2(out.pl / base.point.mv * 100) : 0;
    return out;
  }

  /* ================= 区间序列（服务端，v0.16.28-K4） =================
   * 三档周期各自请求 GET /api/invest/return-series?days=7|30|365。
   * 一律用服务端 periodPl / periodPlPct / insufficient / availableDays，不自己重算。
   * 只有接口不可用时才退回上面的 localStorage 老口径（降级不白屏）。
   */
  function seriesDaysOf(key) {
    if (key === "ytd") { return 365; }
    return key === "7" ? 7 : 30;
  }

  function numOrNull(v) {
    if (v === null || v === undefined || v === "") { return null; }
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  function normPoint(p) {
    if (!p || typeof p !== "object" || typeof p.date !== "string") { return null; }
    return {
      date: p.date,
      cost: round2(num(p.cost, 0)),
      marketValue: round2(num(p.marketValue, 0)),
      pl: round2(num(p.pl, 0)),
      plPct: round2(num(p.plPct, 0))
    };
  }

  function normalizeSeries(raw, key) {
    var o = raw && typeof raw === "object" ? raw : {};
    var points = [];
    (Array.isArray(o.points) ? o.points : []).forEach(function (p) {
      var q = normPoint(p);
      if (q) { points.push(q); }
    });
    var start = normPoint(o.start) || (points.length ? points[0] : null);
    var end = normPoint(o.end) || (points.length ? points[points.length - 1] : null);
    return {
      key: key,
      days: seriesDaysOf(key),
      ok: o.ok !== false,
      points: points,
      start: start,
      end: end,
      insufficient: o.insufficient === true,
      // 服务端没给就用点数兜底：availableDays 语义就是「该区间内实有快照条数」
      availableDays: numOrNull(o.availableDays) === null ? points.length : numOrNull(o.availableDays),
      expectedDays: numOrNull(o.expectedDays) === null ? seriesDaysOf(key) : numOrNull(o.expectedDays),
      periodPl: numOrNull(o.periodPl),
      periodPlPct: numOrNull(o.periodPlPct),
      at: Date.now()
    };
  }

  function seriesFor(key) {
    var hit = seriesCache[key];
    return hit && hit.data ? hit.data : null;
  }

  /** 服务端序列 → 与老 computePeriod 同字段形状的视图对象（多带 insufficient / 天数进度） */
  function computePeriodFromSeries(m, key, s) {
    var win = periodWindow(key);
    var out = {
      key: win.key, label: win.label, start: win.start, end: win.end,
      available: false, pl: null, pct: null, baselineDate: "", exact: false,
      reason: "",
      server: true,
      insufficient: s.insufficient === true,
      availableDays: s.availableDays,
      expectedDays: s.expectedDays,
      earliest: ""
    };
    if (!m || !m.hasHoldings) { out.reason = "empty"; return out; }
    if (s.end) { out.end = s.end.date; }
    if (s.start) { out.baselineDate = s.start.date; out.earliest = s.start.date; }
    out.exact = !!(s.start && s.start.date === win.start);
    if (!s.points.length || !(s.availableDays > 0)) {
      out.reason = "no-history";
      return out;
    }
    // 只有 1 天点位时服务端 periodPl 结构性为 0（无跨天可比对），不能当「区间收益 ¥0.00」展示
    if (s.availableDays < 2) {
      out.reason = "too-short";
      return out;
    }
    out.available = true;
    // 主数字用服务端口径；仅在服务端字段缺失时才由点位首尾兜底（并保持同一公式）
    out.pl = s.periodPl === null
      ? round2(s.end.pl - s.start.pl)
      : round2(s.periodPl);
    if (s.periodPlPct === null) {
      out.pct = s.start.cost > 0 ? round2(out.pl / s.start.cost * 100) : 0;
    } else {
      out.pct = round2(s.periodPlPct);
    }
    return out;
  }

  /** 对外统一入口：有服务端序列就用服务端，没有才退回本机快照 */
  function periodView(m, key) {
    var s = seriesFor(key);
    if (s) { return computePeriodFromSeries(m, key, s); }
    var legacy = computePeriod(m, key, readSnaps());
    legacy.server = false;
    legacy.serverError = seriesState === "error";
    return legacy;
  }

  /* --------- 落当天快照（一次会话一次，幂等） --------- */
  function ensureSnapshot() {
    if (snapshotOnce) { return snapshotOnce; }
    // 未登录（guest）不请求：接口是 @login_required，打了只会白拿 401
    if (uid() === "guest") {
      snapshotOnce = Promise.resolve(null);
      return snapshotOnce;
    }
    snapshotOnce = postJSON(SNAPSHOT_PATH, 12000).then(function (res) {
      snapshotInfo = res && typeof res === "object"
        ? { created: res.created === true, snapshot: res.snapshot || null }
        : { created: false, snapshot: null };
      if (snapshotInfo.created) {
        // 今天刚新增点位：三档缓存全部作废，重新取才有当天数据
        seriesCache = {};
      }
      return snapshotInfo;
    }).catch(function (err) {
      // 401 / 500 / 断网都不阻断主流程：区间接口照请求，本地快照照兜底
      snapshotInfo = { created: false, snapshot: null, error: { status: err && err.status } };
      return snapshotInfo;
    });
    return snapshotOnce;
  }

  /* --------- 拉某一档区间序列 --------- */
  function loadSeries(key, opts) {
    var t = ++seriesToken;
    var o = opts || {};
    seriesState = "loading";
    if (!o.silent) {
      renderCard();
      if (modalEl() && !modalEl().hidden) { renderModal(); }
    }
    var url = SERIES_PATH + "?days=" + seriesDaysOf(key);
    return fetchJSON(url, 12000).then(function (raw) {
      if (t !== seriesToken) { return; }
      var s = normalizeSeries(raw, key);
      if (!s.ok) {
        var err = new Error("series not ok");
        err.status = 500;
        throw err;
      }
      seriesCache[key] = { data: s, at: Date.now() };
      if (key === period) { seriesState = "ok"; }
      renderCard();
      if (modalEl() && !modalEl().hidden) { renderModal(); }
    }).catch(function (err) {
      if (t !== seriesToken) { return; }
      seriesCache[key] = { data: null, at: Date.now(), error: { status: err && err.status } };
      if (key === period) { seriesState = "error"; }
      renderCard();
      if (modalEl() && !modalEl().hidden) { renderModal(); }
    });
  }

  /* ================= 入口卡 ================= */
  function injectEntryCard() {
    var grid = document.querySelector("#page-profile .profile-grid");
    if (!grid || $(CARD_ID)) { return; }

    var card = document.createElement("div");
    card.className = "panel invest-return-card";
    card.id = CARD_ID;
    card.setAttribute("role", "button");
    card.setAttribute("tabindex", "0");
    card.setAttribute("aria-haspopup", "dialog");
    card.setAttribute("aria-label", "查看投资收益详情");
    card.innerHTML =
      // v0.16.26（T1）：官方封面库入口。这张卡此前**既没有官方封面入口、也没有自定义上传**
      // （invest-return-v024.js 只读 store 应用封面），是全站唯一「完全不能设封面」的卡。
      // 点击走 cover-picker-v023.js 的 document 捕获阶段委托 → openPicker("invest-return-card")，
      // 捕获阶段 stopPropagation 保证不会顺带触发下面的整卡 click → openModal。
      '<button class="zhz-cover-trigger" type="button" id="ir-cover-picker-btn" title="设置卡片封面" aria-label="设置投资收益卡封面" data-cover-card="invest-return-card">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          '<rect x="3" y="4" width="18" height="16" rx="2.5"></rect>' +
          '<circle cx="9" cy="9.5" r="1.6"></circle>' +
          '<path d="m4 17 4.8-4.6a2 2 0 0 1 2.8.1L21 19"></path>' +
        '</svg>' +
      '</button>' +
      '<div class="export-head irr-head">' +
        '<h3>投资收益</h3>' +
        '<span class="export-badge irr-chip" id="irr-chip">近30天</span>' +
      '</div>' +
      '<div class="irr-main">' +
        '<strong class="irr-amount" id="irr-amount">—</strong>' +
        '<span class="irr-pct" id="irr-pct" hidden></span>' +
      '</div>' +
      '<p class="irr-sub" id="irr-sub">正在读取持仓…</p>';

    // 入口卡放在「投资总览」后面，投资相关信息聚在一起；没有就追加到末尾
    var anchor = $("invest-overview-card");
    if (anchor && anchor.parentNode === grid) {
      grid.insertBefore(card, anchor.nextSibling);
    } else {
      grid.appendChild(card);
    }

    card.addEventListener("click", function () { openModal(); });
    card.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
        e.preventDefault();
        openModal();
      }
    });
    applyCover(card);
  }

  function applyCover(card) {
    // 复用 C1 封面体系
    var store = window.ZhzCoverStore;
    if (!store || typeof store.applyCard !== "function") { return; }
    try { store.applyCard(CARD_ID); } catch (e) { /* 封面失败不影响入口 */ }
  }
  /* v0.16.26（T1）：这里原本有一份「行内 !important」兜底，用来绕开 invest-return-v024.css 里
     `background: 渐变, var(--surface) !important` 简写（简写会重置 background-image，
     把行内封面图压掉）。根因已在 invest-return-v024.css 里根治（拆成 background-color +
     带 :not(.zhz-cover-applied) 守卫的 background-image），兜底随之删除 ——
     不留两套机制，避免将来有人动 JS 顺序时功能静默失效。 */

  // v0.16.26（T1）：封面状态变化后补一次 applyCover（幂等）。
  //   zhz:coverchange  = 自定义上传（store.pick 成功后由 script.js 派发）
  //   zhz:coverrefresh = 官方封面库选完 / 恢复默认（cover-picker-v023.js 派发）
  // 监听必须注册在**模块级**：本文件的小窗若不是首个打开的对象，写在 buildModal() 里会永远不生效。
  ["zhz:coverchange", "zhz:coverrefresh"].forEach(function (name) {
    window.addEventListener(name, function (e) {
      if (e && e.detail && e.detail.cardId === CARD_ID) {
        applyCover(document.getElementById(CARD_ID));
      }
    });
  });

  function renderCard() {
    var amountEl = $("irr-amount");
    var pctEl = $("irr-pct");
    var subEl = $("irr-sub");
    var chipEl = $("irr-chip");
    if (!amountEl || !pctEl || !subEl || !chipEl) { return; }

    var win = periodWindow(period);
    chipEl.textContent = win.label;

    if (loadState === "loading" || loadState === "idle") {
      amountEl.textContent = "—";
      amountEl.className = "irr-amount";
      pctEl.hidden = true;
      subEl.textContent = "正在读取持仓…";
      return;
    }
    if (loadState === "error") {
      amountEl.textContent = "—";
      amountEl.className = "irr-amount";
      pctEl.hidden = true;
      subEl.textContent = "收益数据读取失败，点击重试";
      return;
    }
    if (loadState === "empty" || !model || !model.hasHoldings) {
      amountEl.textContent = "暂无投资记录";
      amountEl.className = "irr-amount is-empty";
      pctEl.hidden = true;
      subEl.textContent = "在资产页添加投资账户后，这里显示收益与收益率";
      return;
    }

    var s = seriesFor(period);
    if (!s && seriesState === "loading") {
      // 区间还在取：主数字先不猜，避免先闪一个 ¥0.00 再跳成真值
      amountEl.textContent = "—";
      amountEl.className = "irr-amount";
      pctEl.hidden = true;
      subEl.textContent = "正在读取" + win.label + "收益…";
      return;
    }

    var p = periodView(model, period);

    if (p.available) {
      amountEl.textContent = fmtSigned(p.pl);
      amountEl.className = "irr-amount " + dirClass(p.pl);
      pctEl.hidden = false;
      pctEl.textContent = fmtPct(p.pct);
      pctEl.className = "irr-pct " + dirClass(p.pct);
      if (p.server !== false && p.insufficient) {
        // 区间还没攒满：chip 改成「区间累计」，避免让人以为这是完整 N 天的收益
        chipEl.textContent = "区间累计";
      }
      if (!model.marketAvailable) {
        subEl.textContent = "持仓未同步行情价，收益暂按成本价计";
      } else if (p.server !== false) {
        subEl.textContent = p.insufficient
          ? (win.label + " · 记录自 " + mdText(p.baselineDate) + " 起 · 已有 " +
             p.availableDays + "/" + p.expectedDays + " 天")
          : ("累计收益 " + fmtSigned(model.totalPl) + " · " + model.holdings.length + " 个持仓");
      } else {
        // 降级路径保持老文案（本机快照口径）
        subEl.textContent = "累计收益 " + fmtSigned(model.totalPl) + " · " + model.holdings.length + " 个持仓" +
          (p.exact ? "" : " · 起点 " + mdText(p.baselineDate));
      }
    } else if (p.server !== false && p.reason === "no-history") {
      // 服务端明说一条历史都没有：如实引导，绝不显示 ¥0.00
      amountEl.textContent = "暂无历史数据";
      amountEl.className = "irr-amount is-empty";
      pctEl.hidden = true;
      chipEl.textContent = win.label;
      subEl.textContent = "明天起自动累积，" + win.label + "收益按日记录";
    } else if (p.server !== false && p.reason === "too-short") {
      // 只有 1 天记录：区间收益结构性不可算，显示进度而不是 0
      amountEl.textContent = "数据积累中";
      amountEl.className = "irr-amount is-empty";
      pctEl.hidden = true;
      chipEl.textContent = win.label;
      subEl.textContent = "已有 " + p.availableDays + "/" + p.expectedDays + " 天，明天起显示" + win.label + "收益";
    } else {
      // 服务端区间不可用（断网 / 500 / 未接线）→ 退回本机快照老口径，不白屏
      amountEl.textContent = fmtSigned(model.totalPl);
      amountEl.className = "irr-amount " + dirClass(model.totalPl);
      pctEl.hidden = false;
      pctEl.textContent = fmtPct(model.totalPlPercent);
      pctEl.className = "irr-pct " + dirClass(model.totalPlPercent);
      chipEl.textContent = "累计";
      subEl.textContent = model.marketAvailable
        ? cardShortText(p)
        : "持仓未同步行情价，收益暂按成本价计";
    }
  }

  /** 卡面一行说明：区间数据不足时说清「本机从哪天开始记」，不糊弄 */
  function cardShortText(p) {
    var need = p.key === "ytd" ? "跨年" : p.key + " 天";
    if (p.reason === "no-history") {
      return "今天开始记录，攒够 " + need + " 可看区间收益";
    }
    return "本机记录自 " + mdText(p.earliest) + " 起，暂不足 " + need;
  }

  /* ================= 小窗口 ================= */
  function modalEl() { return $(MODAL_ID); }

  function buildModal() {
    var exist = modalEl();
    if (exist) { return exist; }
    var modal = document.createElement("div");
    modal.className = "irr-modal";
    modal.id = MODAL_ID;
    modal.hidden = true;
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "irr-modal-title");
    modal.innerHTML =
      '<div class="irr-backdrop" data-irr-close></div>' +
      '<div class="irr-dialog" role="document">' +
        '<header class="irr-dialog-head">' +
          '<div class="irr-dialog-title">' +
            '<h2 id="irr-modal-title">投资收益</h2>' +
            '<p class="irr-dialog-sub" id="irr-dialog-sub">—</p>' +
          '</div>' +
          '<div class="irr-dialog-actions">' +
            // v0.16.26（T1）：自定义封面上传，与黄金小窗的「封面」label 同一写法
            // （gold-v024.js:114~140）：input 走 store.pick → 复用 C1 的 1600px/JPEG 压缩
            // 与 uid 隔离 key，成功后 script.js 会派发 zhz:coverchange 触发回填。
            '<label class="irr-cover-btn" title="自定义封面（仅当前账号可见）">' +
              '<input type="file" id="irr-cover-file" accept="image/*" hidden>' +
              '封面' +
            '</label>' +
            '<button type="button" class="irr-refresh" id="irr-refresh">刷新</button>' +
            '<button type="button" class="irr-close" data-irr-close aria-label="关闭投资收益窗口">×</button>' +
          '</div>' +
        '</header>' +
        '<div class="irr-body" id="irr-body">' +
          '<div class="irr-loading" role="status">' +
            '<span class="irr-spinner" aria-hidden="true"></span>' +
            '<span>正在读取持仓…</span>' +
          '</div>' +
        '</div>' +
        '<footer class="irr-dialog-foot">' +
          '<span class="irr-foot-note">历史区间按账号每日自动记录（换设备同样连续），行情价缺失时按成本价计</span>' +
        '</footer>' +
      '</div>';
    document.body.appendChild(modal);

    modal.addEventListener("click", function (e) {
      if (e.target && e.target.closest && e.target.closest("[data-irr-close]")) { closeModal(); }
    });
    $("irr-refresh").addEventListener("click", function () { load(true); });
    // v0.16.26（T1）：自定义封面上传 → 复用 C1 的压缩与 uid 隔离 key（与黄金卡同一条路）
    var coverFile = $("irr-cover-file");
    if (coverFile) {
      coverFile.addEventListener("change", function (e) {
        var store = window.ZhzCoverStore;
        if (!store || typeof store.pick !== "function") { return; }
        store.pick(e, CARD_ID); // 内部异步压缩，成功后派发 zhz:coverchange
      });
    }
    return modal;
  }

  function openModal() {
    var modal = buildModal();
    lastFocus = document.activeElement;
    modal.hidden = false;
    modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("irr-modal-open");
    window.setTimeout(function () {
      var close = modal.querySelector(".irr-close");
      if (close) { close.focus(); }
    }, 0);
    if (loadState === "ok" || loadState === "empty") {
      renderModal();
      // 打开时静默刷新一次，保证数字不是几分钟前的
      if (!model || Date.now() - (model.at || 0) > TODAY_REFRESH_MS) { load(false); }
    } else {
      load(false);
    }
    // 每次打开都回到顶部：上次滚到持仓明细后关闭，再打开不该仍停在半截
    window.setTimeout(function () {
      var body = $("irr-body");
      if (body) { body.scrollTop = 0; }
    }, 0);
  }

  function closeModal() {
    var modal = modalEl();
    if (!modal || modal.hidden) { return; }
    modal.hidden = true;
    modal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("irr-modal-open");
    if (lastFocus && lastFocus.focus) { lastFocus.focus(); }
    lastFocus = null;
  }

  document.addEventListener("keydown", function (e) {
    var modal = modalEl();
    if (e.key === "Escape" && modal && !modal.hidden) {
      e.preventDefault();
      closeModal();
    }
  }, true);

  /* --------- 渲染各区块 --------- */
  function setBody(html) {
    var body = $("irr-body");
    if (body) { body.innerHTML = html; }
  }

  function overviewGridHtml(m) {
    var cells = [
      { label: "累计投入", value: fmtMoney(m.totalCost), cls: "" },
      { label: "当前市值", value: fmtMoney(m.totalMarketValue), cls: "" },
      { label: "累计收益", value: fmtSigned(m.totalPl), cls: dirClass(m.totalPl) },
      { label: "收益率", value: fmtPct(m.totalPlPercent), cls: dirClass(m.totalPlPercent) }
    ];
    var html = cells.map(function (c) {
      return '<div class="irr-cell">' +
        '<span class="irr-cell-label">' + c.label + '</span>' +
        '<strong class="irr-cell-value ' + c.cls + '">' + c.value + '</strong>' +
        '</div>';
    }).join("");
    return '<section class="irr-section">' +
      '<h3 class="irr-section-title">总览</h3>' +
      '<div class="irr-grid">' + html + '</div>' +
      (m.marketAvailable ? "" :
        '<p class="irr-inline-note">当前持仓还没有同步过行情价，按成本价计入，所以收益为 0 属正常。</p>') +
      '</section>';
  }

  function periodSectionHtml(m, p, s) {
    var tabs = PERIODS.map(function (t) {
      var on = t.key === period;
      return '<button type="button" class="irr-tab' + (on ? " is-active" : "") + '"' +
        ' role="tab" aria-selected="' + (on ? "true" : "false") + '"' +
        ' data-period="' + t.key + '">' + t.label + '</button>';
    }).join("");

    var body;
    if (!m.hasHoldings) {
      body = '<p class="irr-inline-note">暂无持仓，暂不统计区间收益。</p>';
    } else if (!s && seriesState === "loading") {
      body = '<p class="irr-inline-note">正在读取' + p.label + '区间收益…</p>';
    } else if (p.available) {
      var rangeNote = p.server !== false
        ? (p.exact ? '区间起点为当日记录' : '区间起点为区间内最早一条记录（' + mdText(p.baselineDate) + '）')
        : (p.exact ? '区间起点为本机当日记录' : '区间起点为本机最早记录（' + mdText(p.baselineDate) + '）');
      body =
        '<div class="irr-period-main">' +
          '<strong class="irr-period-value ' + dirClass(p.pl) + '">' + fmtSigned(p.pl) + '</strong>' +
          '<span class="irr-period-pct ' + dirClass(p.pct) + '">' + fmtPct(p.pct) + '</span>' +
        '</div>' +
        '<div class="irr-period-meta">' +
          '<span>区间 <b>' + mdText(p.baselineDate) + ' → ' + mdText(p.end) + '</b></span>' +
          '<span>' + rangeNote + '</span>' +
        '</div>' +
        (p.server !== false && p.insufficient
          ? '<p class="irr-inline-note">数据积累中：按日记录自 ' + mdText(p.baselineDate) + ' 起，已有 ' +
            p.availableDays + ' 天，还不足 ' + p.expectedDays + ' 天；上面是已有记录算出的区间收益，' +
            '攒满 ' + p.expectedDays + ' 天后即为完整' + p.label + '。</p>'
          : '');
    } else if (p.server !== false) {
      // 服务端如实标记「历史还不够」：只讲进度，不给 ¥0.00
      var tip;
      if (p.reason === "no-history") {
        tip = "暂无历史数据：从明天起，每天打开一次即可自动累积，" +
          (p.key === "ytd" ? "跨年后" : "攒够 " + p.key + " 天") + "后这里显示" + p.label + "区间收益。";
      } else {
        tip = "数据积累中：已有 " + p.availableDays + " / " + p.expectedDays + " 天记录，还不足，明天起即可显示" +
          p.label + "区间收益。";
      }
      body = '<p class="irr-inline-note">' + tip + '</p>' +
        '<p class="irr-inline-note irr-inline-note--dim">区间收益需要跨天比对，历史按账号每日自动记录在服务端，换设备同样连续。</p>';
    } else {
      // 降级：服务端区间拿不到，用本机快照老口径，并说明清楚
      var tip2;
      if (p.reason === "no-history") {
        tip2 = p.key === "ytd"
          ? "本机今天开始记录收益，跨年后即可查看「今年以来」收益。"
          : "本机今天开始记录收益，攒够 " + p.key + " 天后自动显示" + p.label + "收益。";
      } else if (p.key === "ytd") {
        tip2 = "本机记录自 " + mdText(p.earliest) + " 起，还没有年初的对比点，跨年后即可看完整「今年以来」。";
      } else {
        tip2 = "本机记录自 " + mdText(p.earliest) + " 起，还不足 " + p.key + " 天，攒够后自动显示" + p.label + "收益。";
      }
      body = '<p class="irr-inline-note">' + tip2 + '</p>' +
        '<p class="irr-inline-note irr-inline-note--dim">服务端历史暂不可用，以上区间由本机记录计算（仅当前账号可见）。</p>';
    }

    return '<section class="irr-section">' +
      '<div class="irr-section-head">' +
        '<h3 class="irr-section-title">区间收益</h3>' +
        '<div class="irr-tabs" role="tablist" aria-label="收益区间">' + tabs + '</div>' +
      '</div>' +
      body +
      '</section>';
  }

  function platformSectionHtml(m) {
    var platforms = groupByPlatform(m.holdings);
    if (!platforms.length) {
      return '<section class="irr-section">' +
        '<h3 class="irr-section-title">按平台拆分</h3>' +
        '<p class="irr-inline-note">暂无平台数据。</p>' +
        '</section>';
    }
    var multiAccount = m.accounts.length > 1;
    var rows = platforms.map(function (p) {
      return '<li class="irr-platform">' +
        '<div class="irr-platform-name">' +
          '<span class="irr-platform-label">' + esc(p.name) + '</span>' +
          (multiAccount && p.account ? '<span class="irr-platform-account">' + esc(p.account) + '</span>' : "") +
          '<span class="irr-platform-count">' + p.count + ' 个持仓</span>' +
        '</div>' +
        '<div class="irr-platform-nums">' +
          '<span class="irr-platform-pl ' + dirClass(p.pl) + '">' + fmtSigned(p.pl) + '</span>' +
          '<span class="irr-platform-pct ' + dirClass(p.plPercent) + '">' + fmtPct(p.plPercent) + '</span>' +
        '</div>' +
        '</li>';
    }).join("");
    return '<section class="irr-section">' +
      '<h3 class="irr-section-title">按平台拆分</h3>' +
      '<ul class="irr-platform-list">' + rows + '</ul>' +
      '</section>';
  }

  function holdingsSectionHtml(m) {
    if (!m.holdings.length) {
      return '<section class="irr-section">' +
        '<h3 class="irr-section-title">持仓明细</h3>' +
        '<p class="irr-inline-note">暂无持仓。</p>' +
        '</section>';
    }
    var rows = m.holdings.map(function (h) {
      var priceTip = h.priceSource === "market" ? "" : '<span class="irr-tag">成本价</span>';
      return '<tr>' +
        '<td data-label="标的">' +
          '<span class="irr-holding-name">' + esc(h.name) + '</span>' +
          (h.ticker ? '<span class="irr-holding-ticker">' + esc(h.ticker) + '</span>' : "") +
        '</td>' +
        '<td data-label="份额">' + esc(String(h.shares)) + '</td>' +
        '<td data-label="成本价">' + fmtMoney(h.costPrice) + '</td>' +
        '<td data-label="现价">' + fmtMoney(h.currentPrice > 0 ? h.currentPrice : h.costPrice) + priceTip + '</td>' +
        '<td data-label="盈亏" class="' + dirClass(h.pl) + '">' + fmtSigned(h.pl) + '</td>' +
        '<td data-label="收益率" class="' + dirClass(h.plPercent) + '">' + fmtPct(h.plPercent) + '</td>' +
        '</tr>';
    }).join("");

    return '<section class="irr-section">' +
      '<h3 class="irr-section-title">持仓明细 <span class="irr-section-tip">红涨绿跌</span></h3>' +
      '<div class="irr-table-wrap">' +
        '<table class="irr-table">' +
          '<thead><tr>' +
            '<th scope="col">标的</th><th scope="col">份额</th><th scope="col">成本价</th>' +
            '<th scope="col">现价</th><th scope="col">盈亏</th><th scope="col">收益率</th>' +
          '</tr></thead>' +
          '<tbody>' + rows + '</tbody>' +
        '</table>' +
      '</div>' +
      '</section>';
  }

  function emptyHtml() {
    return '<div class="irr-state irr-state--empty">' +
      '<div class="irr-state-ico" aria-hidden="true">＋</div>' +
      '<p class="irr-state-title">暂无投资记录</p>' +
      '<p class="irr-state-desc">在「资产」页添加投资账户并录入持仓后，这里会显示累计投入、市值、收益与收益率。</p>' +
      '</div>';
  }

  function errorHtml(err) {
    var msg = err && err.status === 401
      ? "登录状态已失效，请重新登录后再打开。"
      : "收益数据读取失败，可能是网络波动或服务暂时不可用。";
    return '<div class="irr-state irr-state--error" role="alert">' +
      '<div class="irr-state-ico" aria-hidden="true">!</div>' +
      '<p class="irr-state-title">暂时拿不到投资数据</p>' +
      '<p class="irr-state-desc">' + esc(msg) + '</p>' +
      '<button type="button" class="irr-retry" id="irr-retry">重新加载</button>' +
      '</div>';
  }

  function bindRetry() {
    var btn = $("irr-retry");
    if (btn) { btn.addEventListener("click", function () { load(true); }); }
  }

  function bindTabs() {
    var body = $("irr-body");
    if (!body || body.__irrTabsBound) { return; }
    body.__irrTabsBound = true;
    body.addEventListener("click", function (e) {
      var tab = e.target && e.target.closest ? e.target.closest(".irr-tab") : null;
      if (!tab) { return; }
      var key = tab.getAttribute("data-period");
      if (!key || key === period) { return; }
      period = key;
      lsSet(periodKey(), { period: period });
      renderCard();
      renderModal();
      // v0.16.28（K4）：每档都真发一次对应请求（days=7 / 30 / 365），不吃缓存
      loadSeries(key);
      var again = $("irr-body") && $("irr-body").querySelector('.irr-tab[data-period="' + key + '"]');
      if (again) { again.focus(); }
    });
  }

  function renderModal() {
    if (!modalEl() || modalEl().hidden) { return; }
    bindTabs();
    var sub = $("irr-dialog-sub");
    if (loadState === "loading" || loadState === "idle") {
      if (sub) { sub.textContent = "正在读取持仓…"; }
      setBody('<div class="irr-loading" role="status">' +
        '<span class="irr-spinner" aria-hidden="true"></span><span>正在读取持仓…</span></div>');
      return;
    }
    if (loadState === "error") {
      if (sub) { sub.textContent = "读取失败"; }
      setBody(errorHtml(model && model.error));
      bindRetry();
      return;
    }
    var m = model;
    if (!m || !m.hasHoldings) {
      if (sub) { sub.textContent = "暂无持仓"; }
      setBody(emptyHtml());
      return;
    }
    if (sub) {
      sub.textContent = m.holdings.length + " 个持仓 · " + m.accounts.length + " 个投资账户" +
        (m.marketAvailable ? "" : " · 未同步行情价");
    }
    var p = periodView(m, period);
    setBody(
      overviewGridHtml(m) +
      periodSectionHtml(m, p, seriesFor(period)) +
      platformSectionHtml(m) +
      holdingsSectionHtml(m)
    );
  }

  /* ================= 加载编排 ================= */
  function load(force) {
    var token = ++loadingToken;
    loadState = "loading";
    if (force) { seriesCache = {}; }
    seriesState = "idle";
    renderCard();
    if (modalEl() && !modalEl().hidden) { renderModal(); }

    fetchJSON("/api/invest/overview").then(function (raw) {
      if (token !== loadingToken) { return null; }
      var m = normalize(raw);
      m.at = Date.now();
      model = m;
      loadState = m.hasHoldings ? "ok" : "empty";
      // 本机快照继续记：接口不可用时的降级数据源
      recordSnapshot(m);
      renderCard();
      renderModal();
      if (!m.hasHoldings) {
        // 无持仓不落快照（避免把 0 成本行写进历史），也不请求区间序列
        seriesState = "idle";
        return null;
      }
      // 顺序很重要：先落当天快照（幂等），再取区间序列，否则今天的点还没进库
      return ensureSnapshot().then(function () {
        if (token !== loadingToken) { return null; }
        return loadSeries(period, { silent: true });
      });
    }).catch(function (err) {
      if (token !== loadingToken) { return; }
      loadState = "error";
      model = { error: { status: err && err.status } };
      renderCard();
      renderModal();
    });
  }

  /* ================= 初始化 ================= */
  function readSavedPeriod() {
    var saved = lsGet(periodKey());
    var v = saved && saved.period;
    for (var i = 0; i < PERIODS.length; i += 1) {
      if (PERIODS[i].key === v) { return v; }
    }
    return "30";
  }

  function init() {
    period = readSavedPeriod();
    injectEntryCard();
    renderCard();
    load(false);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }

  // 验收 / 调试接口（只读，不参与业务）
  window.ZhzInvestReturn = {
    cardId: CARD_ID,
    modalId: MODAL_ID,
    open: openModal,
    close: closeModal,
    reload: function () { load(true); },
    setPeriod: function (k) {
      period = k;
      lsSet(periodKey(), { period: period });
      renderCard();
      renderModal();
      loadSeries(k);
    },
    period: function () { return period; },
    snapshots: function () { return readSnaps(); },
    computePeriod: function (k) {
      return model && model.hasHoldings ? periodView(model, k || period) : null;
    },
    /* v0.16.28（K4）：服务端区间序列（验收用，只读） */
    series: function (k) {
      var s = seriesFor(k || period);
      if (!s) { return null; }
      return {
        days: s.days,
        points: s.points.length,
        availableDays: s.availableDays,
        expectedDays: s.expectedDays,
        insufficient: s.insufficient,
        periodPl: s.periodPl,
        periodPlPct: s.periodPlPct,
        startDate: s.start ? s.start.date : null,
        endDate: s.end ? s.end.date : null
      };
    },
    seriesState: function () { return seriesState; },
    snapshot: function () { return snapshotInfo; },
    state: function () {
      var modal = modalEl();
      return {
        loadState: loadState,
        period: period,
        hasModel: !!model && !!model.holdings,
        modalOpen: !!modal && !modal.hidden,
        snapshotCount: readSnaps().length,
        seriesState: seriesState,
        seriesKeys: Object.keys(seriesCache)
      };
    },
    values: function () {
      if (!model || !model.hasHoldings) { return null; }
      var out = {
        totalCost: model.totalCost,
        totalMarketValue: model.totalMarketValue,
        totalPl: model.totalPl,
        totalPlPercent: model.totalPlPercent,
        holdings: model.holdings.length,
        platforms: groupByPlatform(model.holdings).map(function (p) {
          return { name: p.name, pl: p.pl, plPercent: p.plPercent, cost: p.cost, marketValue: p.marketValue };
        })
      };
      return out;
    },
    version: "0.16.24"
  };
})();
