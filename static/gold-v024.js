/* 智汇账 · v0.16.24（A2）黄金模块前端
 * ------------------------------------------------------------------
 * 独立文件：只动态注入「我的」页入口卡 + 黄金行情小窗口，不改任何模板 DOM，
 * 不碰 script.js / style.css / charts-v013.js。fetch 由 auth-v012.js 全局包装，
 * 自动带 Authorization: Bearer <token>。
 *
 * 接口契约（Z1 后端）：
 *   GET /api/gold/price   -> {ok, date, price, changePct, source, sourceUrl, fetchedAt, stale, fetchError?, history:[{date,price,changePct}]}
 *                            兼容别名 priceCNYPerGram / updatedAt（Z1 同值返回），优先读 price / fetchedAt
 *                            失败 HTTP 503 + {ok:false, code:"gold_unavailable"} → 友好降级
 *   GET /api/gold/history?days=7 -> {ok, days, count, history:[{date,price,priceCNYPerGram,changePct}]}
 *   GET /api/invest/overview -> {holdings:[{name, asset_type, shares, cost_price, ...}]}
 * 所有字段缺失一律降级显示「—」，不抛错、不阻塞页面。
 */
(function () {
  "use strict";

  var CARD_ID = "gold-entry-card";
  var BTN_ID = "gold-open-btn";
  var MODAL_ID = "gold-v024-modal";
  var PRICE_CACHE_KEY = "zhz_gold_price_v024";
  var HISTORY_KEY = "zhz_gold_history_v024";
  var HISTORY_MAX = 7;

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function isNum(v) { return typeof v === "number" && isFinite(v); }
  function numOr(v, fallback) { return isNum(v) ? v : fallback; }
  function fmtMoney(v) {
    if (!isNum(v)) return "—";
    // 负数把符号提到 ¥ 前（-¥744.00），符合中文金额阅读习惯
    return (v < 0 ? "-" : "") + "¥" + Math.abs(v).toFixed(2);
  }
  function fmtPct(v) {
    if (!isNum(v)) return "—";
    var sign = v > 0 ? "+" : (v < 0 ? "" : "");
    return sign + v.toFixed(2) + "%";
  }
  function fmtDate(v) {
    if (!v || typeof v !== "string") return "—";
    return v.replace("T", " ").slice(0, 19);
  }
  function readLocal(key) {
    try {
      var raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function writeLocal(key, val) {
    try { window.localStorage.setItem(key, JSON.stringify(val)); return true; }
    catch (e) { return false; }
  }

  /* ============ 入口卡（JS 动态注入，模板不写死） ============ */
  function injectEntryCard() {
    var grid = document.querySelector("#page-profile .profile-grid");
    if (!grid || $(CARD_ID)) { return; }
    var card = document.createElement("div");
    card.className = "panel gold-entry-card";
    card.id = CARD_ID;
    card.setAttribute("role", "button");
    card.setAttribute("tabindex", "0");
    card.setAttribute("aria-label", "打开黄金行情");
    card.setAttribute("data-card-action", BTN_ID);
    card.innerHTML =
      '<div class="export-head">' +
        '<h3>黄金</h3>' +
        '<span class="export-badge">每日金价</span>' +
      '</div>' +
      '<p class="debts-hint gold-entry-hint">今日金价、近 7 日走势与持仓盈亏，一屏看全。</p>' +
      '<div class="profile-actions">' +
        '<button class="btn btn-light btn-sm" type="button" id="' + BTN_ID + '">查看黄金</button>' +
      '</div>';
    grid.appendChild(card);

    // 封面：复用 C1（cover-picker-v023.js）暴露的 ZhzCoverStore，按 uid + cardId 记忆
    // TODO：C1 的 CARD_NAMES 尚未注册 gold-entry-card，官方封面选择器入口暂不可用；
    //       当前仅支持「读已存封面 + 自定义上传」（走 store.pick）。
    applyCover();
  }

  function applyCover() {
    var store = window.ZhzCoverStore;
    if (store && typeof store.applyCard === "function") {
      try { store.applyCard(CARD_ID); } catch (e) { /* 封面失败不影响入口 */ }
    }
  }

  /* ============ 小窗口（自建，固定尺寸，不依赖 Bootstrap） ============ */
  var lastFocus = null;

  function buildModal() {
    if ($(MODAL_ID)) { return $(MODAL_ID); }
    var modal = document.createElement("div");
    modal.className = "gold-modal";
    modal.id = MODAL_ID;
    modal.hidden = true;
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "gold-modal-title");
    modal.innerHTML =
      '<div class="gold-backdrop" data-gold-close></div>' +
      '<div class="gold-dialog" role="document">' +
        '<header class="gold-head">' +
          '<div class="gold-head-title">' +
            '<h2 id="gold-modal-title">黄金 · 每日金价</h2>' +
            '<p class="gold-sub" id="gold-sub">数据时间 —</p>' +
          '</div>' +
          '<div class="gold-head-actions">' +
            '<label class="gold-cover-btn" title="自定义封面（仅当前账号可见）">' +
              '<input type="file" id="gold-cover-file" accept="image/*" hidden>' +
              '封面' +
            '</label>' +
            '<button type="button" class="gold-close" data-gold-close aria-label="关闭黄金窗口">×</button>' +
          '</div>' +
        '</header>' +
        '<div class="gold-body" id="gold-body">' +
          '<div class="gold-loading">正在获取金价…</div>' +
        '</div>' +
        '<footer class="gold-foot">' +
          '<span class="gold-foot-note">金价每日同步一次 · 仅供参考</span>' +
          '<button type="button" class="gold-refresh" id="gold-refresh">刷新</button>' +
        '</footer>' +
      '</div>';
    document.body.appendChild(modal);

    modal.addEventListener("click", function (e) {
      if (e.target && e.target.closest && e.target.closest("[data-gold-close]")) { closeModal(); }
    });
    $("gold-refresh").addEventListener("click", function () { loadAll(true); });
    $("gold-cover-file").addEventListener("change", function (e) {
      var store = window.ZhzCoverStore;
      if (!store || typeof store.pick !== "function") { return; }
      store.pick(e, CARD_ID); // 复用 C1 压缩 + uid 隔离 key，成功后派发 zhz:coverchange
    });
    window.addEventListener("zhz:coverchange", function (e) {
      if (e && e.detail && e.detail.cardId === CARD_ID) { applyCover(); }
    });
    return modal;
  }

  function openModal() {
    var modal = buildModal();
    lastFocus = document.activeElement;
    modal.hidden = false;
    modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("gold-modal-open");
    window.setTimeout(function () {
      var close = modal.querySelector(".gold-close");
      if (close) { close.focus(); }
    }, 0);
    loadAll(false);
  }

  function closeModal() {
    var modal = $(MODAL_ID);
    if (!modal || modal.hidden) { return; }
    modal.hidden = true;
    modal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("gold-modal-open");
    if (lastFocus && lastFocus.focus) { lastFocus.focus(); }
    lastFocus = null;
  }

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && $(MODAL_ID) && !$(MODAL_ID).hidden) {
      e.preventDefault();
      closeModal();
    }
  }, true);

  /* ============ 数据适配层 ============ */
  function normalizePrice(raw) {
    if (!raw || typeof raw !== "object") { return null; }
    return {
      // 真实契约优先读 price；priceCNYPerGram 仅作旧字段兼容回退
      price: isNum(raw.price) ? raw.price : (isNum(raw.priceCNYPerGram) ? raw.priceCNYPerGram : null),
      changePct: isNum(raw.changePct) ? raw.changePct : null,
      date: typeof raw.date === "string" ? raw.date : "",
      source: typeof raw.source === "string" ? raw.source : "",
      sourceUrl: typeof raw.sourceUrl === "string" ? raw.sourceUrl : "",
      // fetchedAt 优先，updatedAt 为兼容别名
      fetchedAt: typeof raw.fetchedAt === "string" ? raw.fetchedAt
        : (typeof raw.updatedAt === "string" ? raw.updatedAt : ""),
      fetchError: typeof raw.fetchError === "string" ? raw.fetchError : "",
      code: typeof raw.code === "string" ? raw.code : "",
      ok: raw.ok === true,
      stale: raw.stale === true
    };
  }

  // 失败时回落最近一次成功价（本地缓存），保持 stale:true
  // 缓存格式同时写 price / fetchedAt（真实契约）与 priceCNYPerGram / updatedAt（兼容），
  // 读取时两套都认，保证旧版本写入的缓存也能用。
  function priceFromCache(stale) {
    var c = readLocal(PRICE_CACHE_KEY);
    if (!c) { return null; }
    if (!isNum(c.price) && !isNum(c.priceCNYPerGram)) { return null; }
    return normalizePrice({
      price: isNum(c.price) ? c.price : c.priceCNYPerGram,
      changePct: c.changePct,
      date: c.date,
      source: c.source,
      sourceUrl: c.sourceUrl,
      fetchedAt: c.fetchedAt || c.updatedAt || "",
      fetchError: stale ? "网络异常或上游同步失败" : "",
      stale: stale === true
    });
  }

  function upsertHistory(price) {
    if (!price || !isNum(price.price) || !price.date) { return; }
    var h = readLocal(HISTORY_KEY) || { points: [] };
    if (!Array.isArray(h.points)) { h.points = []; }
    var found = false;
    for (var i = 0; i < h.points.length; i += 1) {
      if (h.points[i] && h.points[i].date === price.date) {
        h.points[i].price = price.price;
        found = true;
        break;
      }
    }
    if (!found) { h.points.push({ date: price.date, price: price.price }); }
    h.points.sort(function (a, b) { return String(a.date).localeCompare(String(b.date)); });
    if (h.points.length > HISTORY_MAX) { h.points = h.points.slice(-HISTORY_MAX); }
    writeLocal(HISTORY_KEY, h);
    return h.points;
  }

  function fetchJSON(path, timeoutMs) {
    var wait = Number(timeoutMs) || 8000;
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = window.setTimeout(function () { if (ctrl) { ctrl.abort(); } }, wait);
    var opts = ctrl ? { signal: ctrl.signal } : {};
    return window.fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        if (!res.ok) {
          var err = new Error("HTTP " + res.status);
          err.status = res.status;
          throw err;
        }
        return data;
      });
    }).then(function (data) {
      window.clearTimeout(timer);
      return data;
    }).catch(function (err) {
      window.clearTimeout(timer);
      throw err;
    });
  }

  /* ============ 渲染 ============ */
  function setBody(html) {
    var body = $("gold-body");
    if (body) { body.innerHTML = html; }
  }

  function renderLoading() {
    setBody(
      '<div class="gold-loading" role="status">' +
        '<span class="gold-spinner" aria-hidden="true"></span>' +
        '<span>正在获取今日金价…</span>' +
      '</div>'
    );
  }

  function renderError(hasCache, retry) {
    setBody(
      '<div class="gold-state gold-state--error" role="alert">' +
        '<div class="gold-state-ico" aria-hidden="true">!</div>' +
        '<p class="gold-state-title">金价暂时无法获取</p>' +
        '<p class="gold-state-desc">' + (hasCache
          ? '已显示上次成功同步的价格，可能不是最新。'
          : '请检查网络或稍后重试。') + '</p>' +
        '<button type="button" class="gold-retry" id="gold-retry">重新加载</button>' +
      '</div>'
    );
    var btn = $("gold-retry");
    if (btn) { btn.addEventListener("click", function () { loadAll(true); }); }
    if (retry) { /* 保留参数以便扩展 */ }
  }

  function priceCardHtml(p) {
    var up = isNum(p.changePct) && p.changePct > 0;
    var down = isNum(p.changePct) && p.changePct < 0;
    var cls = up ? "is-up" : (down ? "is-down" : "is-flat");
    var src = p.source ? p.source : "—";
    // 来源可附 sourceUrl（真实契约提供），单独一行避免撑破卡片
    var srcHtml = '<span>来源：<b>' + esc(src) + '</b>' +
      (p.sourceUrl ? '<br><span class="gold-src-url">' + esc(p.sourceUrl) + '</span>' : '') + '</span>';
    var when = p.fetchedAt ? fmtDate(p.fetchedAt) : (p.date ? p.date : "—");
    // stale 时把 fetchError 一起展示，便于排障
    var staleMsg = "价格可能延迟（离线或同步失败，显示上次成功价）";
    if (p.fetchError) { staleMsg += " · " + p.fetchError; }
    return '' +
      '<section class="gold-price-card">' +
        '<div class="gold-price-main">' +
          '<span class="gold-price-label">今日金价（人民币 / 克）</span>' +
          '<strong class="gold-price-value">' + fmtMoney(p.price) + '</strong>' +
          '<span class="gold-price-change ' + cls + '">' + fmtPct(p.changePct) + '</span>' +
        '</div>' +
        '<div class="gold-price-meta">' +
          '<span>数据时间：<b>' + esc(when) + '</b></span>' +
          srcHtml +
        '</div>' +
        (p.stale ? '<div class="gold-stale" role="status">' + esc(staleMsg) + '</div>' : '') +
      '</section>';
  }

  function sparkHtml(points) {
    if (!Array.isArray(points) || points.length < 2) {
      return '<div class="gold-empty-inline">暂无近 7 日走势数据，每日同步后会自动累积。</div>';
    }
    var vals = points.map(function (pt) { return numOr(pt && pt.price, 0); });
    var lo = Math.min.apply(null, vals);
    var hi = Math.max.apply(null, vals);
    var span = hi - lo;
    var bars = "";
    var labels = "";
    points.forEach(function (pt, idx) {
      var v = vals[idx];
      var h = span > 0 ? 22 + ((v - lo) / span) * 68 : 55; // 22%~90%，避免全平
      h = Math.max(8, Math.min(92, h));
      var d = pt && pt.date ? String(pt.date).slice(5) : "—";
      bars +=
        '<div class="gold-bar" style="height:' + h.toFixed(1) + '%" ' +
             'title="' + esc(d) + ' · ' + fmtMoney(v) + '">' +
          '<span class="gold-bar-val">' + (isNum(v) ? v.toFixed(0) : "—") + '</span>' +
        '</div>';
      labels += '<span class="gold-bar-label">' + esc(d) + '</span>';
    });
    return '' +
      '<section class="gold-section">' +
        '<h3 class="gold-section-title">近 7 日走势</h3>' +
        '<div class="gold-spark" aria-hidden="true">' + bars + '</div>' +
        '<div class="gold-spark-labels">' + labels + '</div>' +
      '</section>';
  }

  function holdingsHtml(list, price) {
    var golds = (Array.isArray(list) ? list : []).filter(function (h) {
      return h && String(h.asset_type || "").toLowerCase() === "gold";
    });
    if (!golds.length) {
      return '<section class="gold-section">' +
        '<h3 class="gold-section-title">我的黄金持仓</h3>' +
        '<div class="gold-empty-inline">暂无持仓</div>' +
      '</section>';
    }
    var rows = "";
    golds.forEach(function (h) {
      var shares = numOr(h.shares, 0);
      var cost = numOr(h.cost_price, 0);
      var mv = isNum(price) ? shares * price : null; // 用最新价算市值
      var pl = isNum(mv) ? mv - shares * cost : null;
      var plCls = isNum(pl) ? (pl > 0 ? "is-up" : (pl < 0 ? "is-down" : "is-flat")) : "is-flat";
      rows +=
        '<div class="gold-holding">' +
          '<div class="gold-holding-name">' + esc(h.name || "黄金") + '</div>' +
          '<div class="gold-holding-grid">' +
            '<span>持有 <b>' + shares + '</b> 克</span>' +
            '<span>成本价 <b>' + fmtMoney(cost) + '</b></span>' +
            '<span>市值 <b>' + fmtMoney(mv) + '</b></span>' +
            '<span class="gold-holding-pl ' + plCls + '">盈亏 <b>' + fmtMoney(pl) + '</b></span>' +
          '</div>' +
        '</div>';
    });
    return '<section class="gold-section">' +
      '<h3 class="gold-section-title">我的黄金持仓 <span class="gold-section-tip">按最新价估算</span></h3>' +
      rows +
    '</section>';
  }

  function renderOK(price, points, holdings) {
    var sub = $("gold-sub");
    var when = price.fetchedAt ? fmtDate(price.fetchedAt) : (price.date || "—");
    if (sub) { sub.textContent = "数据时间 " + when + (price.stale ? " · 可能延迟" : ""); }
    setBody(priceCardHtml(price) + sparkHtml(points) + holdingsHtml(holdings, price.price));
  }

  /* ============ 加载编排 ============ */
  function loadAll(force) {
    renderLoading();
    var cached = priceFromCache(true);

    fetchJSON("/api/gold/price").then(function (data) {
      // 真实契约：成功 ok:true + price；失败 503 + {ok:false, code:"gold_unavailable"}
      // 这里两种都交给适配层，只有拿到可用 price 才继续；否则抛错走下方缓存降级。
      var p = normalizePrice(data);
      if (!p || !isNum(p.price)) { throw new Error("bad price payload"); }
      // 双写新旧字段名，保证刷新后旧逻辑与新逻辑都能读到
      writeLocal(PRICE_CACHE_KEY, {
        price: p.price, priceCNYPerGram: p.price,
        changePct: p.changePct, date: p.date,
        source: p.source, sourceUrl: p.sourceUrl,
        fetchedAt: p.fetchedAt, updatedAt: p.fetchedAt
      });
      upsertHistory(p);

      // 走势：优先后端历史；失败/缺失用本地累积
      // 后端实际返回 {ok, history:[{date,price,...}]}（Z1），契约草稿写 points，两者都兼容
      var historyPromise = fetchJSON("/api/gold/history?days=7").then(function (hd) {
        var pts = hd && (Array.isArray(hd.points) ? hd.points : (Array.isArray(hd.history) ? hd.history : null));
        return pts && pts.length >= 2 ? pts : (readLocal(HISTORY_KEY) || {}).points || [];
      }).catch(function () {
        return (readLocal(HISTORY_KEY) || {}).points || [];
      });

      // 持仓：走 /api/invest/overview，取不到就空态
      var holdingPromise = fetchJSON("/api/invest/overview").then(function (od) {
        return od && Array.isArray(od.holdings) ? od.holdings : [];
      }).catch(function () { return []; });

      return Promise.all([historyPromise, holdingPromise]).then(function (res) {
        renderOK(p, res[0], res[1]);
      });
    }).catch(function (err) {
      if (cached) {
        // 有缓存：照常渲染其余区块，但顶部标注 stale
        var historyPromise = fetchJSON("/api/gold/history?days=7").then(function (hd) {
          var pts = hd && (Array.isArray(hd.points) ? hd.points : (Array.isArray(hd.history) ? hd.history : null));
          return pts && pts.length >= 2 ? pts : (readLocal(HISTORY_KEY) || {}).points || [];
        }).catch(function () { return (readLocal(HISTORY_KEY) || {}).points || []; });
        var holdingPromise = fetchJSON("/api/invest/overview").then(function (od) {
          return od && Array.isArray(od.holdings) ? od.holdings : [];
        }).catch(function () { return []; });
        Promise.all([historyPromise, holdingPromise]).then(function (res) {
          renderOK(cached, res[0], res[1]);
        });
      } else {
        renderError(false, force);
      }
    });
  }

  /* ============ 事件绑定 ============ */
  function bindEntry() {
    var btn = $(BTN_ID);
    // 整卡点击 / 键盘 Enter·Space 由 index.html 的 U6 委托（#page-profile .profile-grid）
    // 依据 data-card-action 转发到本按钮，这里只需绑按钮自身的打开逻辑。
    if (btn) { btn.addEventListener("click", openModal); }
  }

  function init() {
    injectEntryCard();
    bindEntry();
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }

  // 验收脚本可读：不污染业务全局语义
  window.ZhzGold = {
    open: openModal,
    close: closeModal,
    cardId: CARD_ID,
    modalId: MODAL_ID,
    normalizePrice: normalizePrice,
    version: "0.16.24"
  };
})();
