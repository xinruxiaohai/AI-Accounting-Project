/* 智汇账 · v0.16.28 多币种前端适配层
 * ------------------------------------------------------------------
 * 边界：只读既有 DOM / state，不改 script.js、style.css、templates、任何 .py。
 * 依赖：auth-v012.js 已包装 window.fetch（自动带 Authorization）；
 *       script.js 的顶层 const state / money() / renderXxx 均为经典脚本全局可见。
 *
 * 本版新增「多币种开关 / 主货币」（契约 temp/20261210_CURRENCY2/CONTRACT.md）：
 *   1. 启动先 GET /api/currency-pref；失败（404/401/网络）一律按默认关闭处理。
 *   2. enabled=false：**完全被动**——不扫金额、不注入币种选择器、不插净资产卡；
 *      并把上次开启时注入的控件与改写过的文本还原，已存在的 ¥ 金额逐字不变。
 *   3. enabled=true：金额统一按 primary 换算显示；原币数值只读不改写。
 *   4. 设置区用纯 JS 注入 #settings-modal（开关 + 主货币下拉），保存走 POST，
 *      成功后原地刷新显示，不整页刷新，并派发 currency:pref-changed。
 *
 * 性能红线（v0.16.27.4 用户已验收，禁止回退）：
 *   - 扫描 140ms 尾去抖（动画期间只排一次队）；
 *   - syncFromAppState 300ms 节流，一批扫描才 force 重建一次映射；
 *   - MutationObserver 只对含 ¥ 的文本变动调度；
 *   - setInterval 只做状态同步，不做全量 DOM 扫描；关闭状态下连定时器都不开。
 */
(function () {
  "use strict";

  if (window.__curV028Installed) {
    if (typeof window.__curV028Boot === "function") window.__curV028Boot();
    return;
  }
  window.__curV028Installed = true;
  window.__curV027Installed = true; // 兼容旧探针

  // 用户明确要求：资产页「总净资产（折算美元 · USD）」换算卡不再显示。
  // 仅隐藏展示层；renderNetWorth 的数据计算与 syncHeroNetAmount 全部照常执行。
  var HIDE_NETWORTH_CARD = true;

  /* ==================== 一、内置币种元数据（API 失败时兜底） ==================== */

  var COMMON = [
    "CNY", "USD", "EUR", "JPY", "KRW", "RUB", "GBP",
    "HKD", "TWD", "SGD", "AUD", "CAD"
  ];

  // symbol | name | digits；未列出的币种用「代码 + 空格」当符号、2 位小数
  var SYMBOLS = {
    CNY: ["¥", "人民币", 2], USD: ["$", "美元", 2], EUR: ["€", "欧元", 2],
    JPY: ["¥", "日元", 0], KRW: ["₩", "韩元", 0], RUB: ["₽", "卢布", 2],
    GBP: ["£", "英镑", 2], HKD: ["HK$", "港币", 2], TWD: ["NT$", "新台币", 2],
    SGD: ["S$", "新加坡元", 2], AUD: ["A$", "澳元", 2], CAD: ["C$", "加元", 2],
    CHF: ["CHF ", "瑞士法郎", 2], NZD: ["NZ$", "新西兰元", 2],
    INR: ["₹", "印度卢比", 2], THB: ["฿", "泰铢", 2], MYR: ["RM", "马来西亚林吉特", 2],
    PHP: ["₱", "菲律宾比索", 2], IDR: ["Rp", "印尼盾", 0], VND: ["₫", "越南盾", 0],
    BRL: ["R$", "巴西雷亚尔", 2], MXN: ["Mex$", "墨西哥比索", 2],
    ZAR: ["R", "南非兰特", 2], SEK: ["kr", "瑞典克朗", 2], NOK: ["kr", "挪威克朗", 2],
    DKK: ["kr", "丹麦克朗", 2], PLN: ["zł", "波兰兹罗提", 2],
    TRY: ["₺", "土耳其里拉", 2], ILS: ["₪", "以色列新谢克尔", 2],
    AED: ["د.إ", "阿联酋迪拉姆", 2], SAR: ["﷼", "沙特里亚尔", 2],
    KZT: ["₸", "哈萨克斯坦坚戈", 2], UAH: ["₴", "乌克兰格里夫纳", 2],
    CZK: ["Kč", "捷克克朗", 2], HUF: ["Ft", "匈牙利福林", 0],
    RON: ["lei", "罗马尼亚列伊", 2], BGN: ["лв", "保加利亚列弗", 2],
    ISK: ["kr", "冰岛克朗", 0], CLP: ["CLP$", "智利比索", 0],
    COP: ["COL$", "哥伦比亚比索", 2], ARS: ["AR$", "阿根廷比索", 2],
    JMD: ["J$", "牙买加元", 2], MAD: ["DH", "摩洛哥迪拉姆", 2],
    EGP: ["E£", "埃及镑", 2], NGN: ["₦", "尼日利亚奈拉", 2],
    KES: ["KSh", "肯尼亚先令", 2], GHS: ["GH₵", "加纳塞地", 2],
    PKR: ["₨", "巴基斯坦卢比", 2], BDT: ["৳", "孟加拉塔卡", 2],
    LKR: ["Rs", "斯里兰卡卢比", 2], NPR: ["Rs", "尼泊尔卢比", 2],
    MMK: ["K", "缅甸元", 2], KHR: ["៛", "柬埔寨瑞尔", 2],
    LAK: ["₭", "老挝基普", 2], MNT: ["₮", "蒙古图格里克", 2],
    MOP: ["MOP$", "澳门元", 2], XAU: ["Au", "黄金", 2]
  };

  // ISO 4217 法定货币代码全集（API 不可用时的兜底；在线时以服务端 161 种为准）
  var ALL_CODES = (
    "AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BOV " +
    "BRL BSD BTN BWP BYN BZD CAD CDF CHE CHF CHW CLF CLP CNY COP COU CRC CUC CUP CVE " +
    "CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD " +
    "HNL HRK HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD " +
    "KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN " +
    "MXV MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD " +
    "RUB RWF SAR SBD SCR SDG SEK SGD SHP SLL SOS SRD SSP STN SVC SYP SZL THB TJS TMT " +
    "TND TOP TRY TTD TWD TZS UAH UGX USD USN UYI UYU UZS VES VND VUV WST XAF XCD XOF " +
    "XPF YER ZAR ZMW ZWL"
  ).split(/\s+/);

  var DIGITS_ZERO = {
    JPY: 1, KRW: 1, VND: 1, CLP: 1, ISK: 1, BIF: 1, DJF: 1, GNF: 1, KMF: 1,
    PYG: 1, RWF: 1, UGX: 1, XAF: 1, XOF: 1, XPF: 1, VUV: 1, HUF: 1, IDR: 1,
    LAK: 1, MNT: 1, SLL: 1
  };

  function fallbackMeta(code) {
    var s = SYMBOLS[code];
    return {
      code: code,
      symbol: s ? s[0] : code + " ",
      name: s ? s[1] : code,
      digits: s ? s[2] : (DIGITS_ZERO[code] ? 0 : 2)
    };
  }

  /* ==================== 二、运行时状态 ==================== */

  // 用户偏好：默认关闭 + CNY（契约 2）
  var P = {
    enabled: false,
    primary: "CNY",
    supported: [],
    loaded: false,
    apiOk: false
  };

  var db = {
    ready: false,
    list: [],
    common: COMMON.slice(),
    byCode: {},
    accountCurrency: {},   // 账户名 -> 币种
    recordCurrency: {},    // 记录 id -> 币种
    netWorth: null,
    rates: {},             // code -> rate(code -> primary)
    rateInfo: {},          // code -> {stale, source, date}
    rateTry: {},           // code -> 上次尝试时间
    missingCodes: {},      // 上一批扫描里拿不到汇率的币种（诊断用）
    transformed: 0,
    scans: 0,
    lastError: ""
  };

  var ratePending = {};

  var C = {
    CNY: fallbackMeta("CNY"),
    USD: fallbackMeta("USD"),
    EUR: fallbackMeta("EUR"),
    JPY: fallbackMeta("JPY"),
    KRW: fallbackMeta("KRW"),
    RUB: fallbackMeta("RUB"),
    GBP: fallbackMeta("GBP")
  };

  function meta(code) {
    var key = String(code || "").trim().toUpperCase();
    if (!key) return C.CNY;
    if (!db.byCode[key]) db.byCode[key] = fallbackMeta(key);
    return db.byCode[key];
  }

  function normCode(code) {
    var v = String(code == null ? "" : code).trim();
    if (!v) return "";
    if (/^[a-z]{3}$/.test(v)) return v.toUpperCase();
    return /^[A-Z]{3}$/.test(v) ? v : "";
  }

  /* ==================== 三、格式化 ==================== */

  function groupThousands(intPart) {
    return String(intPart).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  function formatWith(value, code) {
    var m = meta(code);
    var n = Number(value);
    if (!isFinite(n)) return "—";
    var sign = n < 0 ? "-" : "";
    var fixed = Math.abs(n).toFixed(m.digits);
    var parts = fixed.split(".");
    return sign + m.symbol + groupThousands(parts[0]) + (parts[1] ? "." + parts[1] : "");
  }

  // 把 script.js 产生的「¥1,234.50 / -¥1,234.50 / ¥••••」改写成主货币文本。
  // factor = 原币 -> 主货币的折算率；target 是主货币代码。
  var MONEY_RE = /(-?)¥\s*(\d[\d,]*(?:\.\d+)?|••••)/g;

  function rewriteText(text, target, factor) {
    var m = meta(target);
    return String(text).replace(MONEY_RE, function (all, sign, num) {
      if (num === "••••") return sign + m.symbol + "••••";
      var value = Number(String(num).replace(/,/g, ""));
      if (!isFinite(value)) return all;
      var target = value * factor;
      if (!isFinite(target)) return all;
      var fixed = Math.abs(target).toFixed(m.digits);
      var parts = fixed.split(".");
      return sign + m.symbol + groupThousands(parts[0]) + (parts[1] ? "." + parts[1] : "");
    });
  }

  /* ==================== 四、币种映射：从响应与全局 state 双向取值 ==================== */

  function appState() {
    try {
      return typeof state !== "undefined" && state && typeof state === "object" ? state : null;
    } catch (e) {
      return null;
    }
  }

  function absorbAccounts(payload) {
    var items = payload && Array.isArray(payload.accounts) ? payload.accounts : [];
    items.forEach(function (a) {
      if (!a || !a.name) return;
      var code = normCode(a.currency);
      if (code) db.accountCurrency[a.name] = code;
    });
  }

  function absorbRecords(payload) {
    var items = payload && Array.isArray(payload.records) ? payload.records : [];
    items.forEach(function (r) {
      if (!r || r.id == null) return;
      var code = normCode(r.currency);
      if (code) db.recordCurrency[String(r.id)] = code;
    });
  }

  var lastStateSync = 0;

  function syncFromAppState(force) {
    /* v0.16.27.4（性能）：原先每个 ¥ 节点都全量遍历 state.accounts + 5 组 records，
       等于 O(文本节点 × 记录数)。这里保留 300ms 节流，扫描批次开始才 force 重建。 */
    if (!force && Date.now() - lastStateSync < 300) return;
    lastStateSync = Date.now();
    var s = appState();
    if (!s) return;
    (s.accounts || []).forEach(function (a) {
      var code = normCode(a && a.currency);
      if (code && a && a.name) db.accountCurrency[a.name] = code;
    });
    ["allRecords", "detailRecords", "calendarRecords", "albumRecords", "trashRecords"].forEach(function (key) {
      (s[key] || []).forEach(function (r) {
        var code = normCode(r && r.currency);
        if (code && r && r.id != null) db.recordCurrency[String(r.id)] = code;
      });
    });
  }

  function accountCode(name) {
    if (!name) return "";
    syncFromAppState();
    return db.accountCurrency[name] || "";
  }

  function recordCode(id) {
    if (id == null) return "";
    syncFromAppState();
    return db.recordCurrency[String(id)] || "";
  }

  function detailAccountCode() {
    var s = appState();
    return s && s.detailAccount ? accountCode(s.detailAccount) : "";
  }

  /* ==================== 五、金额文本节点扫描 ==================== */

  function isOurNode(node) {
    var el = node && node.nodeType === 3 ? node.parentElement : node;
    while (el && el !== document.body) {
      if (el.nodeType === 1 && el.hasAttribute("data-cur-skip")) return true;
      if (el.id === "cur-record-select" || el.id === "amf-currency-select" ||
          el.id === "cur-networth-card" || el.id === "cur-record-search" ||
          el.id === "amf-currency-search" || el.id === "cur-pref-group") return true;
      el = el.parentElement;
    }
    return false;
  }

  // 一组行若币种统一则返回该币种（允许 CNY）；混币返回 ""
  function uniformCode(rows, pickCode) {
    var found = "";
    for (var i = 0; i < rows.length; i++) {
      var code = pickCode(rows[i]) || "CNY";
      if (!found) found = code;
      else if (found !== code) return "";
    }
    return found;
  }

  function groupCode(el) {
    var host = el.closest(".feed-year, .feed-month, .feed-day");
    if (host && host.querySelector) {
      var rows = Array.prototype.slice.call(host.querySelectorAll(".feed-row[data-id]"));
      return uniformCode(rows, function (r) { return recordCode(r.getAttribute("data-id")); });
    }
    if (el.closest && el.closest("#page-bills")) {
      var trs = Array.prototype.slice.call(
        document.querySelectorAll("#page-bills tr[data-record-id], #page-bills tr[data-id]")
      );
      return uniformCode(trs, function (tr) { return recordCode(tr.getAttribute("data-id")); });
    }
    return "";
  }

  // script.js 里「按 raw 数值直接相加」的汇总数字：口径等同于「全部按 CNY 记账」，
  // 因此开启多币种后按 CNY -> primary 统一换算，符号与卡口径一致。
  var CNY_TOTAL_IDS = {
    "hero-expense": 1, "hero-income": 1, "hero-net": 1,
    "asset-net": 1, "asset-total": 1, "asset-liability": 1,
    "asset-borrow": 1, "asset-lend": 1, "reimb-pending": 1, "reimb-done": 1,
    "budget-spent": 1, "budget-limit": 1, "budget-daily": 1, "budget-left": 1
  };
  // 后端已按主货币返回（不能二次换算）的节点：只换符号
  var PRIMARY_IDS = { "p1b-profile-networth": 1 };
  // 找不到精确业务映射时按「旧口径 = 全部当 CNY 相加」处理的汇总类（日历统计、图表指标、
  // 账单树汇总、统计卡里的 amt-* 等）。命中后继续向上找，找到行/账户级映射就以行的为准。
  var CNY_FALLBACK_IDS = {
    "cal-stat-net": 1, "cal-stat-daily": 1, "cal-stat-income": 1, "cal-stat-expense": 1,
    "chart-total-expense": 1, "chart-total-income": 1, "chart-total-net": 1
  };
  var CNY_FALLBACK_CLASSES = [
    "chart-metric-value", "bills-tree-month-sub", "bills-tree-year-sub", "bills-tree-foot",
    "bills-month-sub", "bills-year-sub", "bills-summary",
    "chart-card-end", "chart-insight-line", "debt-mgr-value",
    "amt-income", "amt-expense", "amt-neutral", "cal-footer-net"
  ];

  function groupAccountsCode(el) {
    var group = el.closest ? el.closest(".account-group") : null;
    if (!group) return "";
    var rows = Array.prototype.slice.call(group.querySelectorAll(".account-row[data-account]"));
    return uniformCode(rows, function (r) { return accountCode(r.getAttribute("data-account")); });
  }

  // 返回节点所在业务上下文的币种；"" = 上下文未知（一律不碰）
  function currencyFor(node) {
    var el = node.parentElement;
    if (!el) return "";
    if (isOurNode(node)) return "";
    var cur = el;
    var fallback = "";
    while (cur && cur !== document.body) {
      if (cur.nodeType !== 1) { cur = cur.parentElement; continue; }
      if (cur.hasAttribute("data-cur-skip")) return "";
      if (!fallback && cur.id && CNY_FALLBACK_IDS[cur.id]) fallback = "CNY";
      if (!fallback && cur.classList) {
        for (var cf = 0; cf < CNY_FALLBACK_CLASSES.length; cf++) {
          if (cur.classList.contains(CNY_FALLBACK_CLASSES[cf])) { fallback = "CNY"; break; }
        }
      }
      if (cur.id === "cur-networth-card" || cur.id === "cur-record-col" ||
          cur.id === "cur-pref-group") return "";
      if (cur.id && CNY_TOTAL_IDS[cur.id]) return "CNY";
      // 预算卡 / 图表卡里的数字都是「流水 raw 直接相加」，旧口径即 CNY
      if (cur.classList && (cur.classList.contains("budget-card") ||
          cur.classList.contains("charts-panel"))) return "CNY";
      if (cur.id && PRIMARY_IDS[cur.id]) return P.primary;
      // 首页 hero 左边独立的货币符号：属于主货币显示，别再当「未知上下文」还原掉
      if (cur.classList && cur.classList.contains("hero-currency")) return P.primary;
      if (cur.classList && cur.classList.contains("account-group-total")) {
        return groupAccountsCode(cur);
      }
      var id = cur.getAttribute &&
        (cur.getAttribute("data-id") || cur.getAttribute("data-record-id"));
      if (id && (cur.classList.contains("feed-row") || cur.tagName === "TR" ||
          cur.classList.contains("record-row"))) {
        return recordCode(id) || "CNY";
      }
      var name = cur.getAttribute && cur.getAttribute("data-account");
      if (name && cur.classList.contains("account-row")) {
        return accountCode(name) || "CNY";
      }
      if (cur.id === "account-balance-value") {
        return detailAccountCode() || "CNY";
      }
      if ((cur.classList && cur.classList.contains("feed-year-sub")) ||
          (cur.classList && cur.classList.contains("feed-month-sub")) ||
          (cur.classList && cur.classList.contains("feed-day-sub")) ||
          cur.id === "bills-summary") {
        // 分组折叠时行不在 DOM 里，拿不到统一币种：按「raw 直接相加」的旧口径当 CNY
        return groupCode(cur) || "CNY";
      }
      cur = cur.parentElement;
    }
    return fallback;
  }

  var touched = [];

  function clearApplied(node) {
    node.__curCode = "";
    node.__curAppliedValue = "";
  }

  // 节点当前文本若是我们改写的产物，还原成 script.js 原文
  function restoreIfApplied(node, value) {
    var applied = node.__curCode || "";
    if (!applied) return;
    if (node.__curAppliedValue === value && node.__curOrig != null && value !== node.__curOrig) {
      suppress++;
      try { node.nodeValue = node.__curOrig; } finally { suppress--; }
    }
    clearApplied(node);
  }

  function scanOne(node) {
    if (!P.enabled) return;
    if (!node || node.nodeType !== 3) return;
    var value = node.nodeValue || "";
    var applied = node.__curCode || "";

    // 首页 hero 左边是独立的 .hero-currency「¥」，只换符号不动数字（v0.16.26 T2 机制）
    var bareHost = node.parentElement;
    if (bareHost && bareHost.classList && bareHost.classList.contains("hero-currency") &&
        value.trim() === "¥") {
      if (P.primary === "CNY") { restoreIfApplied(node, value); return; }
      var sym = meta(P.primary).symbol;
      if (node.__curOrig == null) node.__curOrig = value;
      if (value === sym) { node.__curCode = P.primary; node.__curAppliedValue = sym; return; }
      suppress++;
      try {
        node.nodeValue = sym;
        node.__curCode = P.primary;
        node.__curAppliedValue = sym;
        if (touched.indexOf(node) === -1) touched.push(node);
      } finally {
        suppress--;
      }
      return;
    }

    if (value.indexOf("¥") === -1 && !applied) return;

    var code = currencyFor(node);
    if (!code) { restoreIfApplied(node, value); return; }

    var factor = rateFor(code);
    if (factor == null) {
      // 汇率缺失：不静默按 0 / 1 混进去，保留原文本，只记录待补汇率
      restoreIfApplied(node, value);
      db.missingCodes[code] = 1;
      ensureRate(code);
      return;
    }

    // 主货币是 CNY 且节点本身就是 CNY：原样不动（逐字不变红线）
    if (code === P.primary && P.primary === "CNY") { restoreIfApplied(node, value); return; }

    var source;
    if (applied && node.__curAppliedValue === value && node.__curOrig != null) {
      source = node.__curOrig;
    } else {
      node.__curOrig = value;
      source = value;
    }

    var out = rewriteText(source, P.primary, factor);
    if (out === value) {
      node.__curCode = code;
      node.__curAppliedValue = out;
      return;
    }
    suppress++;
    try {
      node.nodeValue = out;
      node.__curCode = code;
      node.__curAppliedValue = out;
      db.transformed++;
      if (touched.indexOf(node) === -1) touched.push(node);
    } finally {
      suppress--;
    }
  }

  function walk(root) {
    if (!root || root.nodeType === 9) root = document.body;
    if (root.nodeType === 3) { scanOne(root); return; }
    if (!root.querySelectorAll) return;
    var it = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
    var nodes = [];
    while (it.nextNode()) nodes.push(it.currentNode);
    nodes.forEach(scanOne);
  }

  /* 账户分组「N 个账户 合计 ¥xx」：script.js 是把各账户 raw 余额直接相加，
     混币时那个数字本身没有意义。这里按每行自己的币种 + 当日汇率重算成主货币，
     这样单一币种组与混合币种组的口径都正确。 */
  function groupTotalTarget(el) {
    var group = el.closest ? el.closest(".account-group") : null;
    if (!group) return null;
    var rows = Array.prototype.slice.call(group.querySelectorAll(".account-row[data-account]"));
    if (!rows.length) return null;
    var sum = 0;
    var ok = true;
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var bal = row.querySelector(".account-row-balance[data-amount]");
      if (!bal) continue;
      var raw = Number(bal.getAttribute("data-amount"));
      if (!isFinite(raw)) continue;
      var code = accountCode(row.getAttribute("data-account")) || "CNY";
      var rate = rateFor(code);
      if (rate == null) {
        db.missingCodes[code] = 1;
        ensureRate(code);
        ok = false;
        continue;
      }
      sum += raw * rate;
    }
    return { ok: ok, text: formatWith(sum, P.primary) };
  }

  function syncGroupTotals() {
    if (!P.enabled) return;
    var els = document.querySelectorAll(".account-group-total");
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.__curTotalOrig == null) el.__curTotalOrig = el.textContent;
      var orig = el.__curTotalOrig || "";
      if (orig.indexOf("••••") !== -1) {
        el.textContent = meta(P.primary).symbol + "••••";
        continue;
      }
      var target = groupTotalTarget(el);
      if (!target) continue;
      var out = target.ok ? target.text : orig;
      if (el.textContent !== out) {
        suppress++;
        try { el.textContent = out; } finally { suppress--; }
      }
    }
  }

  /* 首页 hero 左边是独立的 .hero-currency 符号。它偶尔会被页面重渲染写回「¥」，
     用一次极便宜的定点同步兜底（只查 1 个 class，绝不做全 DOM 扫描）。 */
  function syncHeroCurrency(force) {
    var want = (P.enabled && !force) ? (P.primary === "CNY" ? "¥" : meta(P.primary).symbol) : "¥";
    var els = document.querySelectorAll(".hero-currency");
    for (var i = 0; i < els.length; i++) {
      if (els[i].textContent !== want) {
        suppress++;
        try { els[i].textContent = want; } finally { suppress--; }
      }
    }
  }

  function restoreGroupTotals() {
    var els = document.querySelectorAll(".account-group-total");
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.__curTotalOrig != null) {
        suppress++;
        try { el.textContent = el.__curTotalOrig; } finally { suppress--; }
        el.__curTotalOrig = null;
      }
    }
  }

  var suppress = 0;
  var pendingRoots = [];
  var scanTimer = 0;

  /* 一次扫描的实际工作：重建映射 + 补汇率 + 遍历 + 定点同步。
     scheduleScan（140ms 尾去抖）与立即通道 scanNow 共用这一段，行为保持一致。
     walk/scanOne/sync* 内所有 DOM 写入都由 suppress 包裹，MutationObserver
     在这些写入期间被 suppress 挡住，不会形成递归回环。 */
  function flushScan(roots) {
    db.scans++;
    syncFromAppState(true); // 一批扫描只重建一次币种映射
    db.missingCodes = {};
    ensureControls();
    ensureRatesForKnown();
    roots.forEach(walk);
    syncGroupTotals();
    syncHeroCurrency();
    syncHeroNetAmount(); // 动画/重渲染收尾后再对一次，避免 ¥ 文本残留
  }

  function scheduleScan(root) {
    if (!P.enabled || suppress) return;
    pendingRoots.push(root || document.body);
    if (pendingRoots.length > 48) pendingRoots = [document.body];
    if (scanTimer) return;
    /* v0.16.27.4（性能）：140ms 尾去抖，动画期间只排一次队，结束后统一扫一遍。 */
    scanTimer = window.setTimeout(function () {
      scanTimer = 0;
      var roots = pendingRoots.slice();
      pendingRoots = [];
      flushScan(roots);
    }, 140);
  }

  /* ==================== 六、汇率（code -> primary） ==================== */

  function rateFor(code) {
    var key = normCode(code);
    if (!key) return null;
    if (key === P.primary) return 1;
    var r = db.rates[key];
    return (typeof r === "number" && isFinite(r)) ? r : null;
  }

  function ensureRate(code) {
    var key = normCode(code);
    if (!key || key === P.primary) return;
    if (db.rates[key] !== undefined) return;
    if (ratePending[key]) return;
    if (db.rateTry[key] && Date.now() - db.rateTry[key] < 60000) return;
    db.rateTry[key] = Date.now();
    ratePending[key] = 1;
    var to = P.primary;
    nativeFetch("/api/exchange/rate?from=" + encodeURIComponent(key) +
      "&to=" + encodeURIComponent(to), { headers: { Accept: "application/json" } })
      .then(function (r) { return r && r.ok ? r.json() : null; })
      .then(function (d) {
        delete ratePending[key];
        if (to !== P.primary) return; // 主货币已切换，本次结果作废
        if (d && d.ok !== false && d.rate != null && isFinite(Number(d.rate))) {
          db.rates[key] = Number(d.rate);
          db.rateInfo[key] = d;
          if (db.netWorth) renderNetWorth(); // 汇率到位后立刻刷新折算卡
          scheduleScan(document.body);
        } else {
          db.rates[key] = null; // 失败也缓存，避免打爆接口（60s 后重试）
        }
      })
      .catch(function () {
        delete ratePending[key];
        db.rates[key] = null;
      });
  }

  function ensureRatesForKnown() {
    var seen = {};
    Object.keys(db.accountCurrency).forEach(function (k) {
      var code = db.accountCurrency[k];
      if (code && !seen[code]) { seen[code] = 1; ensureRate(code); }
    });
    Object.keys(db.recordCurrency).forEach(function (k) {
      var code = db.recordCurrency[k];
      if (code && !seen[code]) { seen[code] = 1; ensureRate(code); }
    });
  }

  // 主货币为 CNY 时，可直接复用净资产接口已有的 rate（省一次网络）
  function seedRatesFromNetWorth() {
    if (P.primary !== "CNY" || !db.netWorth) return;
    asRows(db.netWorth.byCurrency || db.netWorth.by_currency).forEach(function (row) {
      var code = normCode(pick(row, "currency", "code"));
      var rate = pick(row, "rate");
      if (code && code !== "CNY" && db.rates[code] === undefined &&
          rate != null && isFinite(Number(rate))) {
        db.rates[code] = Number(rate);
        db.rateInfo[code] = { stale: row.stale === true, source: row.source, date: row.date };
      }
    });
  }

  /* ==================== 七、币种选择器（仅在启用时注入） ==================== */

  function optionsHtml(selected) {
    var common = db.common.map(function (code) { return db.byCode[code]; }).filter(Boolean);
    var commonCodes = common.map(function (c) { return c.code; });
    var rest = db.list.filter(function (c) { return commonCodes.indexOf(c.code) === -1; });
    function opt(c) {
      return '<option value="' + c.code + '"' + (c.code === selected ? " selected" : "") + ">" +
        c.code + " · " + c.name + " (" + c.symbol + ")" + "</option>";
    }
    return '<optgroup label="常用">' + common.map(opt).join("") + "</optgroup>" +
      '<optgroup label="全部币种">' + rest.map(opt).join("") + "</optgroup>";
  }

  function makeCombo(id, selected, label) {
    var wrap = document.createElement("div");
    wrap.className = "cur-combo";
    wrap.setAttribute("data-cur-skip", "1");

    var search = document.createElement("input");
    search.type = "search";
    search.className = "cur-search";
    search.id = id + "-search";
    search.placeholder = "搜索币种 / 代码";
    search.setAttribute("aria-label", label + "搜索");
    search.setAttribute("autocomplete", "off");

    var select = document.createElement("select");
    select.className = "cur-select form-select";
    select.id = id;
    select.setAttribute("aria-label", label);
    select.innerHTML = optionsHtml(selected);

    search.addEventListener("input", function () {
      var q = (search.value || "").trim().toUpperCase();
      Array.prototype.forEach.call(select.options, function (o) {
        if (!o.value) return;
        o.hidden = Boolean(q) && o.textContent.toUpperCase().indexOf(q) === -1;
      });
    });
    search.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        select.focus();
      }
    });

    wrap.appendChild(search);
    wrap.appendChild(select);
    wrap.__select = select;
    wrap.__search = search;
    return wrap;
  }

  function currentRecordCurrency() {
    var s = appState();
    var editId = s && s.editingId;
    if (editId != null) {
      var code = recordCode(editId);
      if (code) return code;
    }
    var accountSel = document.getElementById("account");
    var code2 = accountSel ? accountCode(accountSel.value) : "";
    return code2 || "CNY";
  }

  function ensureRecordForm() {
    if (!P.enabled) return;
    var form = document.getElementById("record-form");
    if (!form || document.getElementById("cur-record-select")) return;

    var amountCol = form.querySelector("#amount-shortcut-col");
    var col = document.createElement("div");
    col.className = "col-12 cur-record-col";
    col.id = "cur-record-col";
    col.setAttribute("data-cur-skip", "1");

    var label = document.createElement("label");
    label.className = "form-label";
    label.setAttribute("for", "cur-record-select");
    label.textContent = "币种";
    col.appendChild(label);

    var combo = makeCombo("cur-record-select", currentRecordCurrency(), "记账币种");
    col.appendChild(combo);
    if (amountCol && amountCol.parentNode) {
      amountCol.parentNode.insertBefore(col, amountCol);
    } else {
      form.insertBefore(col, form.firstChild);
    }

    var select = combo.__select;
    select.addEventListener("change", function () {
      select.dataset.curManual = "1";
      applyAmountPrefix(select.value);
    });

    var accountSel = document.getElementById("account");
    if (accountSel && accountSel.dataset.curBound !== "1") {
      accountSel.dataset.curBound = "1";
      accountSel.addEventListener("change", function () {
        if (select.dataset.curManual === "1") return;
        var code = accountCode(accountSel.value) || "CNY";
        select.value = code;
        applyAmountPrefix(code);
      });
    }

    applyAmountPrefix(select.value);
  }

  function applyAmountPrefix(code) {
    var form = document.getElementById("record-form");
    if (!form) return;
    var prefix = form.querySelector('.input-group-text[data-cur-prefix], .input-group-text');
    if (!prefix) return;
    prefix.setAttribute("data-cur-skip", "1");
    prefix.setAttribute("data-cur-prefix", "1");
    var symbol = meta(code).symbol;
    if (prefix.textContent !== symbol) prefix.textContent = symbol;
  }

  function ensureAccountForm() {
    if (!P.enabled) return;
    // 已注入过（或仍是隐藏镜像）就直接退出，避免每次扫描自激
    if (document.getElementById("amf-currency-select")) return;
    var input = document.getElementById("amf-currency");
    if (!input || input.tagName !== "INPUT" || input.type === "hidden") return;

    var row = input.parentNode;
    if (!row) return;
    var nameInput = document.getElementById("amf-name");
    var accountName = nameInput ? nameInput.value : "";
    var selected = accountCode(accountName) || normCode(input.value) || "CNY";

    var combo = makeCombo("amf-currency-select", selected, "账户币种");
    row.insertBefore(combo, input);
    // 原隐藏值仍是 script.js 的读值入口：保留原 input，仅隐藏
    input.style.display = "none";
    input.setAttribute("data-cur-hidden", "1");
    combo.__select.addEventListener("change", function () {
      input.value = combo.__select.value;
    });
  }

  function removeControls() {
    ["cur-record-col", "cur-record-select-search", "amf-currency-select-search"].forEach(function (id) {
      var el = document.getElementById(id);
      if (el && el.parentNode) el.parentNode.removeChild(el);
    });
    ["cur-record-select", "cur-record-search", "amf-currency-select", "amf-currency-search"]
      .forEach(function (id) {
        var el = document.getElementById(id);
        if (el && el.parentNode) el.parentNode.removeChild(el);
      });
    var input = document.getElementById("amf-currency");
    if (input && input.getAttribute("data-cur-hidden") === "1") {
      input.style.display = "";
      input.removeAttribute("data-cur-hidden");
    }
  }

  function ensureControls() {
    if (!P.enabled) return;
    ensureAccountForm();
    ensureRecordForm();
  }

  /* ==================== 八、fetch 包装：仅启用时生效 ==================== */

  var nativeFetch = window.fetch;

  function requestUrl(input) {
    if (typeof input === "string") return input;
    if (input && typeof input.url === "string") return input.url;
    return "";
  }

  function requestMethod(input, init) {
    var m = (init && init.method) || (input && input.method) || "GET";
    return String(m).toUpperCase();
  }

  function requestCurrency(url, body) {
    if (/^\/api\/accounts(?:\/|\?|$)/.test(url)) {
      if (/\/order/.test(url)) return "";
      var aSel = document.getElementById("amf-currency-select");
      var aModal = document.getElementById("account-form-modal");
      if (aSel && aModal && !aModal.hidden) return normCode(aSel.value) || "CNY";
      var name = body && (body.name || body.new_name);
      return name ? (accountCode(name) || "") : "";
    }
    if (/^\/api\/records(?:\/|\?|$)/.test(url)) {
      var rSel = document.getElementById("cur-record-select");
      var rModal = document.getElementById("record-modal");
      if (rSel && rModal && rModal.classList && rModal.classList.contains("show")) {
        return normCode(rSel.value) || "CNY";
      }
      var acct = body && body.account;
      return acct ? (accountCode(acct) || "") : "";
    }
    return "";
  }

  function observeResponse(url, response) {
    if (!response || !response.ok || !response.clone) return;
    if (/\/api\/currency-pref(?:\?|$)/.test(url)) {
      response.clone().json().then(function (d) {
        if (d && d.ok !== false) applyPref(d, { from: "api" });
      }).catch(function () {});
      return;
    }
    if (!P.enabled) return;
    if (/\/api\/currencies(?:\?|$)/.test(url)) {
      response.clone().json().then(absorbCurrencies).catch(function () {});
    } else if (/\/api\/accounts\/net-worth(?:\?|$)/.test(url)) {
      response.clone().json().then(function (d) {
        if (d && d.ok !== false) { db.netWorth = d; renderNetWorth(); }
      }).catch(function () {});
    } else if (/\/api\/accounts(?:\?|$)/.test(url)) {
      response.clone().json().then(function (d) {
        absorbAccounts(d);
        scheduleScan(document.body);
      }).catch(function () {});
    } else if (/\/api\/records(?:\?|$)/.test(url)) {
      response.clone().json().then(function (d) {
        absorbRecords(d);
        scheduleScan(document.body);
      }).catch(function () {});
    }
  }

  function absorbCurrencies(data) {
    if (!data || data.ok === false || !Array.isArray(data.currencies)) return;
    var list = data.currencies.map(function (c) {
      var code = normCode(c && c.code);
      if (!code) return null;
      var d = Number(c.digits);
      return {
        code: code,
        symbol: c.symbol == null || c.symbol === "" ? code + " " : String(c.symbol),
        name: c.name ? String(c.name) : code,
        digits: isFinite(d) ? d : (DIGITS_ZERO[code] ? 0 : 2)
      };
    }).filter(Boolean);
    if (!list.length) return;
    list.sort(function (a, b) { return a.code < b.code ? -1 : a.code > b.code ? 1 : 0; });
    db.list = list;
    db.byCode = {};
    list.forEach(function (c) { db.byCode[c.code] = c; });
    var common = (data.common || []).map(function (item) {
      return normCode(item && typeof item === "object" ? item.code : item);
    }).filter(function (c) {
      return c && db.byCode[c];
    });
    db.common = common.length ? common : COMMON.filter(function (c) { return db.byCode[c]; });
    Object.keys(C).forEach(function (k) { if (db.byCode[k]) C[k] = db.byCode[k]; });
    db.ready = true;

    if (!document.getElementById("cur-record-select")) ensureControls();
    else {
      ["cur-record-select", "amf-currency-select"].forEach(function (id) {
        var sel = document.getElementById(id);
        if (!sel) return;
        var keep = sel.value;
        sel.innerHTML = optionsHtml(normCode(keep) || "CNY");
        sel.value = db.byCode[keep] ? keep : "CNY";
      });
    }
    applyAmountPrefix(
      document.getElementById("cur-record-select")
        ? document.getElementById("cur-record-select").value : "CNY"
    );
    refreshSettings();
    scheduleScan(document.body);
  }

  function loadCurrencies() {
    if (!P.enabled) return;
    return nativeFetch("/api/currencies", { headers: { Accept: "application/json" } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(absorbCurrencies)
      .catch(function (e) { db.lastError = String(e && e.message || e); });
  }

  function loadNetWorth() {
    if (!P.enabled) return;
    return nativeFetch("/api/accounts/net-worth", { headers: { Accept: "application/json" } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (d && d.ok !== false) {
          db.netWorth = d;
          seedRatesFromNetWorth();
          renderNetWorth();
          ensureRatesForKnown();
          scheduleScan(document.body);
        }
      })
      .catch(function (e) { db.lastError = String(e && e.message || e); });
  }

  window.fetch = function (input, init) {
    var url = requestUrl(input);
    var method = requestMethod(input, init);
    var isWrite = method === "POST" || method === "PUT" || method === "PATCH";
    var nextInit = init;

    if (P.enabled && isWrite && /^\/api\/(accounts|records)(?:\/|\?|$)/.test(url)) {
      try {
        var body = init && typeof init.body === "string"
          ? JSON.parse(init.body) : null;
        if (body && typeof body === "object" && !Array.isArray(body)) {
          var code = requestCurrency(url, body);
          if (code && body.currency !== code) {
            body.currency = code;
            nextInit = Object.assign({}, init, { body: JSON.stringify(body) });
          }
        }
      } catch (e) { /* 非 JSON body 原样透传 */ }
    }

    var promise = nativeFetch(input, nextInit);
    if (url && /^\//.test(url)) {
      try {
        promise.then(function (response) {
          observeResponse(url, response);
          if (P.enabled && isWrite && response && response.ok &&
              /^\/api\/(accounts|records)(?:\/|\?|$)/.test(url)) {
            window.setTimeout(loadNetWorth, 500);
          }
        }).catch(function () {});
      } catch (e) { /* 不影响原请求 */ }
    }
    return promise;
  };

  /* ==================== 九、净资产折算卡（仅启用时） ==================== */

  function pick(obj) {
    for (var i = 1; i < arguments.length; i++) {
      var v = obj ? obj[arguments[i]] : null;
      if (v != null && typeof v !== "boolean" && v !== "") return v;
    }
    return null;
  }

  function asRows(value) {
    if (Array.isArray(value)) return value;
    if (value && typeof value === "object") {
      return Object.keys(value).map(function (k) {
        var v = value[k];
        return v && typeof v === "object" ? Object.assign({ currency: k }, v) : { currency: k, amount: v };
      });
    }
    return [];
  }

  function rateStatusOf(d) {
    var stale = d && (d.stale === true || d.stale === "true" ||
      d.rateStale === true || d.rate_stale === true);
    var source = d && String(d.source || d.rateSource || d.rate_source || "").toLowerCase();
    if (source === "fallback") return { text: "使用参考汇率", cls: "is-warn" };
    if (stale) return { text: "汇率可能延迟", cls: "is-stale" };
    return null;
  }

  function removeNetWorthCard() {
    var card = document.getElementById("cur-networth-card");
    if (card && card.parentNode) card.parentNode.removeChild(card);
  }

  /* ---------- I1：总净资产口径对齐 / 换算明细浮层（只读 DOM + state） ---------- */
  // hero 里的金额是「账户折算额 + 借出 − 借入」，后端 net-worth 卡只给账户折算额。
  // 这里把两端对齐到同一个总净资产，并把差异拆成可见的 reconciliation 行。
  function parseMoneyText(text) {
    var s = String(text == null ? "" : text);
    if (!s || /[•·]/.test(s)) return null;
    var n = Number(s.replace(/[^0-9.\-]/g, ""));
    return isFinite(n) ? n : null;
  }

  function domMoney(id) {
    var el = document.getElementById(id);
    if (!el) return { value: null, text: "", masked: false };
    var text = (el.textContent || "").trim();
    return { value: parseMoneyText(text), text: text, masked: /[•·]/.test(text) };
  }

  function maskText(value, code) {
    return meta(code).symbol + "••••";
  }

  function debtAdjustment() {
    var lendDom = domMoney("asset-lend");
    var borrowDom = domMoney("asset-borrow");
    var lend = lendDom.value;
    var borrow = borrowDom.value;
    var source = "dom";
    if (lend == null || borrow == null) {
      var s = appState();
      var ds = s && s.debtSummary;
      var factor = rateFor("CNY");
      if (ds && factor != null && isFinite(factor)) {
        if (lend == null && ds.lend != null) { lend = Number(ds.lend) * factor; source = "state"; }
        if (borrow == null && ds.borrow != null) { borrow = Number(ds.borrow) * factor; source = "state"; }
      }
    }
    return {
      lend: lend,
      borrow: borrow,
      masked: lendDom.masked || borrowDom.masked,
      source: source,
      lendText: lendDom.text,
      borrowText: borrowDom.text
    };
  }

  function accountConverted(d) {
    var direct = pick(d, "totalCNY", "netWorth", "convertedTotal", "total");
    if (direct != null && isFinite(Number(direct))) return Number(direct);
    var sum = 0;
    var count = 0;
    asRows(d && (d.byCurrency || d.by_currency)).forEach(function (row) {
      var v = pick(row, "converted", "amountCNY", "amount_cny");
      if (v != null && isFinite(Number(v))) { sum += Number(v); count++; }
    });
    return count ? sum : null;
  }

  function netWorthView(d) {
    var primary = P.primary;
    var x = accountConverted(d);
    var adj = debtAdjustment();
    var hero = domMoney("asset-net");
    var computed = (x != null && adj.lend != null && adj.borrow != null)
      ? x + adj.lend - adj.borrow : null;
    var total = null;
    var source = "computed";
    var tolerance = Math.max(0.05, Math.abs(computed || 0) * 0.00002);
    if (hero.value != null && computed != null && Math.abs(hero.value - computed) <= tolerance) {
      total = hero.value;
      source = "hero";
    } else if (computed != null) {
      total = computed;
    } else if (hero.value != null) {
      total = hero.value;
      source = "hero-only";
    }
    var masked = hero.masked || adj.masked;
    function fmtPart(v) {
      if (masked) return maskText("", primary);
      return v == null || !isFinite(v) ? "—" : formatWith(v, primary);
    }
    return {
      code: primary,
      x: x,
      lend: adj.lend,
      borrow: adj.borrow,
      total: total,
      source: source,
      adjustmentSource: adj.source,
      masked: masked,
      heroText: hero.text,
      xText: fmtPart(x),
      lendText: fmtPart(adj.lend),
      borrowText: fmtPart(adj.borrow),
      totalText: masked ? maskText("", primary)
        : (total == null ? "—" : formatWith(total, primary))
    };
  }

  /* N1：hero 总净资产数字与下方换算卡共用 netWorthView 口径。
     script.js 的数字滚动会在动画期间反复写回「¥数字」，原先只能等 140ms 去抖扫描
     才换符号，卡已经显示主货币而 hero 仍是 CNY。这里只对 #asset-net 这一个节点做
     定点同步（不扫全 DOM），并把原文留在 __curOrig 上，关闭多币种时由 teardownTexts 还原。 */
  function heroNetNode() {
    var el = document.getElementById("asset-net");
    if (!el) return null;
    for (var i = 0; i < el.childNodes.length; i++) {
      var n = el.childNodes[i];
      if (n.nodeType === 3 && String(n.nodeValue || "").trim()) return n;
    }
    return null;
  }

  function heroCnyOrig(node) {
    try {
      if (typeof lastAmountValues !== "undefined" && lastAmountValues &&
          typeof lastAmountValues.get === "function" && typeof money === "function") {
        var v = lastAmountValues.get("asset-net");
        if (v != null && isFinite(Number(v))) return money(Number(v));
      }
    } catch (e) { /* 老页面没有这些全局时退回当前文本 */ }
    var text = String(node.nodeValue || "");
    var factor = rateFor("CNY");
    if (text.indexOf("¥") === -1 && factor && factor !== 1) {
      var n = parseMoneyText(text);
      if (n != null) return formatWith(n / factor, "CNY");
    }
    return text;
  }

  function captureHeroOrig() {
    var node = heroNetNode();
    if (node && node.__curOrig == null) node.__curOrig = heroCnyOrig(node);
  }

  // followAnimation=true：动画每帧写回 ¥ 时按汇率换算当前帧，保留滚动且不留 CNY 文本；
  // 平时用 view.totalText（与卡同一口径），保证两处金额精确一致。
  function syncHeroNetAmount(view, followAnimation) {
    if (!P.enabled) return;
    var node = heroNetNode();
    if (!node) return;
    var text = String(node.nodeValue || "");
    var masked = /[•·]/.test(text);
    if (!view) view = db.netWorth ? netWorthView(db.netWorth) : null;

    var want = null;
    if (masked || (view && view.masked)) {
      want = maskText("", P.primary);
    } else if (followAnimation && text.indexOf("¥") !== -1) {
      var factor = rateFor("CNY");
      if (factor == null) return; // 汇率未到位：不写错数字，下一轮再同步
      want = rewriteText(text, P.primary, factor);
    } else if (view && view.total != null && view.x != null) {
      want = view.totalText;
    } else if (text.indexOf("¥") !== -1) {
      var f2 = rateFor("CNY");
      if (f2 == null) return;
      want = rewriteText(text, P.primary, f2);
    }
    if (!want || want === "—" || want === text) return;

    suppress++;
    try {
      if (node.__curOrig == null) node.__curOrig = heroCnyOrig(node);
      node.nodeValue = want;
      node.__curCode = "CNY";
      node.__curAppliedValue = want;
      if (touched.indexOf(node) === -1) touched.push(node);
    } finally {
      suppress--;
    }
  }

  function isHeroNetMutation(r) {
    var t = r && r.target;
    if (!t) return false;
    if (t.nodeType === 3) return !!(t.parentElement && t.parentElement.id === "asset-net");
    if (t.nodeType === 1 && t.id === "asset-net") return true;
    var added = (r && r.addedNodes) || [];
    for (var i = 0; i < added.length; i++) {
      var n = added[i];
      if (n.nodeType === 1 && n.id === "asset-net") return true;
      if (n.nodeType === 3 && n.parentElement && n.parentElement.id === "asset-net") return true;
    }
    return false;
  }

  function reconciliationHtml(v) {
    if (v.x == null || v.lend == null || v.borrow == null) return "";
    return '<div class="cur-nw-recon" data-cur-recon="1">' +
      '<span class="cur-nw-recon-label">总净资产口径</span>' +
      '<span>账户余额折算 <b>' + v.xText + "</b></span>" +
      '<span class="cur-nw-recon-op">＋借出 <b>' + v.lendText + "</b></span>" +
      '<span class="cur-nw-recon-op">−借入 <b>' + v.borrowText + "</b></span>" +
      '<span class="cur-nw-recon-eq">＝总净资产 <b>' + v.totalText + "</b></span>" +
      "</div>";
  }

  function currencyShareRows(d, view) {
    var rows = [];
    asRows(d && (d.byCurrency || d.by_currency)).forEach(function (row) {
      var code = normCode(pick(row, "currency", "code")) || "CNY";
      var raw = pick(row, "raw", "amount", "balance", "total", "value");
      var converted = pick(row, "converted", "amountCNY", "amount_cny", "totalCNY");
      var rate = pick(row, "rate");
      if (converted == null && rate != null && raw != null &&
          isFinite(Number(rate)) && isFinite(Number(raw))) converted = Number(raw) * Number(rate);
      if (converted == null || !isFinite(Number(converted))) return;
      rows.push({
        code: code,
        raw: raw == null || !isFinite(Number(raw)) ? null : Number(raw),
        converted: Number(converted),
        rate: rate == null || !isFinite(Number(rate)) ? rateFor(code) : Number(rate),
        date: row.date || row.fetchedAt || row.fetched_at || "",
        stale: rateStatusOf(row)
      });
    });
    function abs(v) { return Math.abs(Number(v) || 0); }
    var base = rows.reduce(function (a, r) { return a + abs(r.converted); }, 0);
    rows.forEach(function (r) {
      r.share = base > 0 ? abs(r.converted) / base * 100 : 0;
    });
    rows.sort(function (a, b) { return b.share - a.share; });
    if (rows.length > 5) {
      var rest = rows.slice(5);
      var restRaw = null;
      if (rest.every(function (r) { return r.raw != null; })) {
        restRaw = rest.reduce(function (a, r) { return a + r.raw; }, 0);
      }
      rows = rows.slice(0, 5).concat([{
        code: "其余 " + rest.length + " 种",
        raw: restRaw,
        converted: rest.reduce(function (a, r) { return a + r.converted; }, 0),
        rate: null,
        date: "",
        stale: null,
        share: rest.reduce(function (a, r) { return a + r.share; }, 0),
        isRest: true
      }]);
    }
    return { rows: rows, base: base, view: view };
  }

  function renderNetWorth() {
    if (!P.enabled) { removeNetWorthCard(); return; }
    var left = document.querySelector("#page-assets .assets-left");
    if (!left) return;

    var d = db.netWorth;
    var primary = P.primary;
    var pm = meta(primary);
    var card = document.getElementById("cur-networth-card");
    if (!card) {
      card = document.createElement("section");
      card.className = "cur-networth";
      card.id = "cur-networth-card";
      card.setAttribute("data-cur-skip", "1");
      card.setAttribute("aria-label", "多币种净资产折算");
      var hero = document.getElementById("assets-hero");
      if (hero && hero.nextElementSibling) {
        hero.parentNode.insertBefore(card, hero.nextElementSibling);
      } else {
        left.insertBefore(card, left.firstChild);
      }
    }

    var by = asRows(d && (d.byCurrency || d.by_currency));
    var unconv = asRows(d && (d.unconverted || d.un_converted));
    var status = rateStatusOf(d) || rateStatusOf(db.rateStatus);
    var dateText = d ? (d.date || d.fetchedAt || d.fetched_at || "") : "";
    var view = netWorthView(d);
    syncHeroNetAmount(view); // hero 与卡同一次渲染落地，不留「¥ 数字 + $ 卡」的空窗

    var total = view.total;
    var rowsHtml = "";
    var missingList = [];
    var sum = 0;
    var counted = 0;

    rowsHtml = by.map(function (row) {
      var code = normCode(pick(row, "currency", "code")) || "CNY";
      var raw = pick(row, "raw", "amount", "balance", "total", "value");
      var backendConv = pick(row, "converted", "amountCNY", "totalCNY", "amount_cny");
      var rate = rateFor(code);
      var conv = null;
      if (rate != null && raw != null) conv = Number(raw) * rate;
      else if (d && normCode(d.currency) === primary && backendConv != null) conv = Number(backendConv);
      else if (primary === "CNY" && backendConv != null) conv = Number(backendConv);
      if (conv == null || !isFinite(conv)) {
        missingList.push(code + (raw == null ? "" : " " + formatWith(raw, code)));
        conv = null;
      }
      if (conv != null) { sum += conv; counted++; }
      var shownRaw = raw == null ? "—" : formatWith(raw, code);
      var shownConv = conv == null ? "—" : formatWith(conv, primary);
      var rowStatus = rateStatusOf(row);
      var rateVal = rate != null ? rate : pick(row, "rate");
      var rateText = rateVal != null && isFinite(Number(rateVal))
        ? Number(rateVal).toFixed(4) : "—";
      if (rowStatus) rateText += "（" + rowStatus.text + "）";
      return "<tr><td>" + code + "</td><td>" + shownRaw + "</td><td>" + shownConv + "</td>" +
        "<td>" + rateText + "</td></tr>";
    }).join("");

    if (total == null) total = counted ? sum : null;

    var missing = unconv.map(function (row) {
      var code = normCode(pick(row, "currency", "code")) || "?";
      var amount = pick(row, "amount", "balance", "total");
      return code + (amount == null ? "" : " " + formatWith(amount, code));
    }).concat(missingList);

    if (!dateText) {
      for (var bi = 0; bi < by.length && !dateText; bi++) {
        dateText = by[bi].date || by[bi].fetchedAt || by[bi].fetched_at || "";
      }
    }
    var metaBits = [];
    if (dateText) metaBits.push("汇率日期 " + String(dateText).slice(0, 10));
    if (d && d.scope === "accounts_only") {
      metaBits.push("账户余额口径（含持仓市值）· 借入借出见下方调整");
    }

    var statusHtml = status
      ? '<span class="cur-status ' + status.cls + '">' + status.text + "</span>" : "";
    var dateHtml = metaBits.length
      ? '<span class="cur-date">' + metaBits.join(" · ") + "</span>" : "";
    var missHtml = missing.length
      ? '<div class="cur-nw-missing">' + missing.join("、") + " · 汇率缺失，未计入</div>" : "";

    var reconHtml = reconciliationHtml(view);
    var totalText = view.masked ? maskText("", primary)
      : (total == null ? "—" : formatWith(total, primary));
    card.innerHTML =
      '<div class="cur-nw-head">' +
        '<span class="cur-nw-title">总净资产（折算' + pm.name + " · " + primary + "）</span>" + statusHtml +
      "</div>" +
      '<strong class="cur-nw-total" data-cur-net-total="' + (total == null ? "" : total) + '">' +
        totalText + "</strong>" +
      '<div class="cur-nw-meta">' + dateHtml + "</div>" +
      reconHtml +
      (rowsHtml
        ? '<table class="cur-nw-table"><thead><tr><th>币种</th><th>原币</th><th>折合' +
          primary + "</th><th>汇率</th></tr></thead><tbody>" + rowsHtml + "</tbody></table>"
        : '<div class="cur-nw-empty">暂无分币种明细</div>') +
      missHtml;
    refreshFxPopover();
    if (HIDE_NETWORTH_CARD) removeNetWorthCard(); // 数据与 hero 同步已完成，仅撤掉展示卡
  }

  /* ---------- I1 问号浮层：多币种开启时显示「换算明细」 ---------- */
  var FX_POP_ID = "cur-fx-detail-popover";
  var fxOpen = false;

  function fxEsc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function fxPopover() {
    return document.getElementById(FX_POP_ID);
  }

  function fxRateText(row, code) {
    var rate = row.rate;
    if (rate == null || !isFinite(Number(rate))) return "—";
    return Number(rate).toFixed(4);
  }

  function fxBodyHtml() {
    var d = db.netWorth;
    var primary = P.primary;
    var pm = meta(primary);
    var view = netWorthView(d);
    var share = currencyShareRows(d, view);
    var rows = share.rows;
    var dateText = d ? (d.date || d.fetchedAt || d.fetched_at || "") : "";
    asRows(d && (d.byCurrency || d.by_currency)).some(function (r) {
      dateText = dateText || r.date || r.fetchedAt || r.fetched_at || "";
      return !!dateText;
    });

    var mainCount = rows.length > 3 ? 2 : 1;
    var mainBits = rows.slice(0, mainCount).map(function (r) {
      return fxEsc(r.code) + " " + r.share.toFixed(1) + "%";
    }).join(" · ");

    var rowsHtml = rows.length ? rows.map(function (r, i) {
      var isMain = i < mainCount && !r.isRest;
      var rawText = r.raw == null || view.masked ? (view.masked ? maskText("", r.code) : "—")
        : formatWith(r.raw, r.code);
      var convText = view.masked ? maskText("", primary) : formatWith(r.converted, primary);
      return '<div class="adp-row cur-fx-row' + (isMain ? " is-main" : "") + '"' +
        ' data-cur-fx-row="1" data-code="' + fxEsc(r.code) + '" data-share="' +
        r.share.toFixed(2) + '"' + (isMain ? ' data-cur-fx-main="1"' : "") + ">" +
          "<dt>" +
            '<b class="cur-fx-code">' + fxEsc(r.code) + "</b>" +
            (isMain ? '<span class="cur-fx-main-tag">主要</span>' : "") +
            '<small class="cur-fx-raw">' + rawText + "</small>" +
          "</dt>" +
          "<dd>" +
            '<span class="cur-fx-conv">' + convText + "</span>" +
            '<span class="cur-fx-share">' + r.share.toFixed(1) + "%</span>" +
            '<small class="cur-fx-rate">' + (isMain ? "汇率 ×" + fxRateText(r, r.code) : "") + "</small>" +
          "</dd>" +
        "</div>";
    }).join("") : '<div class="cur-nw-empty">暂无可折算的分币种明细</div>';

    var recon = view.x == null || view.lend == null || view.borrow == null
      ? '<div class="cur-fx-equation">总净资产 ' + view.totalText + "</div>"
      : '<div class="cur-fx-equation">账户折算 <b>' + view.xText + "</b>" +
          " + 借出 <b>" + view.lendText + "</b>" +
          " − 借入 <b>" + view.borrowText + "</b>" +
          " = 总净资产 <b>" + view.totalText + "</b></div>";

    return '<div class="adp-head"><span>换算明细</span><span class="adp-hint">Esc / 点击外部关闭</span></div>' +
      '<div class="cur-fx-meta">主货币 ' + fxEsc(primary) + " · " + fxEsc(pm.name) +
        (dateText ? " · 汇率日期 " + fxEsc(String(dateText).slice(0, 10)) : "") + "</div>" +
      '<div class="cur-fx-thead"><span>币种 / 原币</span><span>折合' + fxEsc(primary) + " / 占比</span></div>" +
      '<div class="cur-fx-rows">' + rowsHtml + "</div>" +
      '<div class="cur-fx-summary">' + recon +
        '<div class="adp-row" data-key="lend-adjust"><dt>借出调整</dt><dd>+' +
          view.lendText + "</dd></div>" +
        '<div class="adp-row" data-key="borrow-adjust"><dt>借入调整</dt><dd class="cur-fx-neg">−' +
          view.borrowText + "</dd></div>" +
      "</div>" +
      '<div class="cur-fx-foot">' + (mainBits ? "主要币种 " + mainBits + " · " : "") +
        "占比按账户折算额计算，借入/借出调整后为总净资产</div>";
  }

  function fxPlace() {
    var pop = fxPopover();
    if (!pop || !fxOpen) return;
    var hero = document.getElementById("assets-hero");
    var btn = document.getElementById("asset-detail-btn");
    if (!hero || !hero.offsetParent) { closeFxPopover(); return; }
    var r = (btn || document.getElementById("asset-net") || hero).getBoundingClientRect();
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var pw = pop.offsetWidth || 300;
    var ph = pop.offsetHeight || 240;
    var margin = 12;
    var left = vw >= 900 ? r.right + 12 : r.left - 4;
    var top = vw >= 900 ? Math.max(margin, r.top) : r.bottom + 10;
    if (vw < 900 && top + ph > vh - 76) top = Math.max(margin, vh - ph - 76);
    if (top + ph > vh - margin) top = Math.max(margin, vh - ph - margin);
    left = Math.max(margin, Math.min(left, vw - pw - margin));
    pop.style.left = Math.round(left) + "px";
    pop.style.top = Math.round(top) + "px";
  }

  function fxBuild() {
    var pop = fxPopover();
    if (pop) return pop;
    pop = document.createElement("div");
    pop.id = FX_POP_ID;
    pop.className = "asset-detail-popover cur-fx-popover";
    pop.setAttribute("role", "tooltip");
    pop.setAttribute("data-cur-skip", "1");
    pop.hidden = true;
    (document.body || document.documentElement).appendChild(pop);
    return pop;
  }

  function refreshFxPopover() {
    if (!fxOpen) return;
    var pop = fxPopover();
    if (!pop) return;
    pop.innerHTML = fxBodyHtml();
    fxPlace();
  }

  function openFxPopover() {
    var pop = fxBuild();
    var old = document.getElementById("asset-detail-popover");
    if (old && window.ZhzAssetDetail && typeof window.ZhzAssetDetail.close === "function") {
      window.ZhzAssetDetail.close();
    }
    pop.innerHTML = fxBodyHtml();
    pop.hidden = false;
    pop.classList.add("is-open");
    fxOpen = true;
    var btn = document.getElementById("asset-detail-btn");
    if (btn) btn.setAttribute("aria-expanded", "true");
    fxPlace();
  }

  function closeFxPopover() {
    var pop = fxPopover();
    if (pop) {
      pop.hidden = true;
      pop.classList.remove("is-open");
    }
    fxOpen = false;
    var btn = document.getElementById("asset-detail-btn");
    if (btn) btn.setAttribute("aria-expanded", "false");
  }

  function fxFrom(target) {
    var el = target;
    while (el && el !== document.body) {
      if (el.id === "asset-detail-btn") return "btn";
      if (el.id === FX_POP_ID) return "pop";
      el = el.parentNode;
    }
    return "";
  }

  function initFxInterceptor() {
    document.addEventListener("click", function (e) {
      if (!P.enabled) return;
      var where = fxFrom(e && e.target);
      if (where === "btn") {
        e.preventDefault();
        if (e.stopImmediatePropagation) e.stopImmediatePropagation();
        e.stopPropagation();
        if (fxOpen) closeFxPopover(); else openFxPopover();
        return;
      }
      if (where === "pop") return;
      if (fxOpen) closeFxPopover();
    }, true);
    document.addEventListener("pointerdown", function (e) {
      if (!P.enabled || !fxOpen) return;
      var where = fxFrom(e && e.target);
      if (where === "btn" || where === "pop") return;
      closeFxPopover();
    }, true);
    document.addEventListener("keydown", function (e) {
      if (!P.enabled || !fxOpen || !e) return;
      if (e.key === "Escape" || e.keyCode === 27) {
        e.preventDefault();
        if (e.stopImmediatePropagation) e.stopImmediatePropagation();
        var btn = document.getElementById("asset-detail-btn");
        closeFxPopover();
        if (btn && btn.focus) btn.focus();
      }
    }, true);
    window.addEventListener("resize", fxPlace, { passive: true });
    window.addEventListener("scroll", fxPlace, { passive: true, capture: true });
  }

  /* ==================== 十、设置区注入（#settings-modal） ==================== */

  function prefHint(text, cls) {
    var hint = document.getElementById("cur-pref-hint");
    if (!hint) return;
    hint.textContent = text;
    hint.className = "settings-hint cur-pref-hint" + (cls ? " " + cls : "");
  }

  function supportedOptions(selected) {
    var list = P.supported && P.supported.length ? P.supported : db.list;
    var commonSet = {};
    COMMON.forEach(function (c) { commonSet[c] = 1; });
    var normal = [];
    var common = [];
    list.forEach(function (item) {
      var code = normCode(item && typeof item === "object" ? item.code : item);
      if (!code) return;
      var m = typeof item === "object" ? item : meta(code);
      var entry = {
        code: code,
        name: m.name || code,
        symbol: m.symbol || ""
      };
      (commonSet[code] ? common : normal).push(entry);
    });
    function opt(e) {
      return '<option value="' + e.code + '"' + (e.code === selected ? " selected" : "") + ">" +
        e.code + " · " + e.name + "</option>";
    }
    var html = "";
    if (common.length) html += '<optgroup label="常用">' + common.map(opt).join("") + "</optgroup>";
    if (normal.length) html += '<optgroup label="全部币种">' + normal.map(opt).join("") + "</optgroup>";
    return html || '<option value="' + selected + '">' + selected + "</option>";
  }

  function buildSettings() {
    var pane = document.getElementById("settings-pane-personal");
    if (!pane) return;
    var box = document.getElementById("cur-pref-group");
    if (!box) {
      box = document.createElement("div");
      box.className = "settings-group cur-pref-group";
      box.id = "cur-pref-group";
      // 刻意不带 data-settings-group：避免被二级切换（小幽灵/外观/界面）判为隐藏
      box.innerHTML =
        '<span class="settings-label">多币种</span>' +
        '<label class="cur-switch" for="cur-pref-enabled">' +
          '<input type="checkbox" id="cur-pref-enabled">' +
          '<span class="cur-switch-track"><span class="cur-switch-dot"></span></span>' +
          '<span class="cur-switch-text">多币种模式（金额按主货币换算显示）</span>' +
        "</label>" +
        '<div class="cur-pref-row">' +
          '<span class="cur-pref-label">主货币</span>' +
          '<select id="cur-pref-primary" class="cur-pref-select" aria-label="主货币"></select>' +
        "</div>" +
        '<p class="settings-hint cur-pref-hint" id="cur-pref-hint"></p>';
      pane.appendChild(box);

      var toggle = box.querySelector("#cur-pref-enabled");
      var select = box.querySelector("#cur-pref-primary");
      toggle.addEventListener("change", savePref);
      select.addEventListener("change", savePref);
    }
    refreshSettings();
  }

  function refreshSettings() {
    var box = document.getElementById("cur-pref-group");
    if (!box) return;
    var toggle = document.getElementById("cur-pref-enabled");
    var select = document.getElementById("cur-pref-primary");
    if (toggle) toggle.checked = !!P.enabled;
    if (select) {
      var html = supportedOptions(P.primary);
      if (select.getAttribute("data-cur-opt") !== html) {
        select.innerHTML = html;
        select.setAttribute("data-cur-opt", html);
      }
      select.value = P.primary;
      select.disabled = false;
    }
    if (!P.loaded) {
      prefHint("正在读取偏好…");
    } else if (!P.apiOk) {
      /* v0.16.28.2（D2）：手机弹窗底部固定按钮区会压住超长说明，文案收成一句可整行读完的话 */
      prefHint("多币种接口未就绪，暂只能查看，开启后自动生效。", "is-warn");
    } else if (!P.enabled) {
      prefHint("默认关闭，金额按原值显示。开启后按主货币统一换算。");
    } else {
      prefHint("已开启：金额按 " + meta(P.primary).name + "（" + P.primary + "）换算显示。");
    }
  }

  var saving = false;

  function savePref() {
    if (saving) return;
    var toggle = document.getElementById("cur-pref-enabled");
    var select = document.getElementById("cur-pref-primary");
    var enabled = !!(toggle && toggle.checked);
    var primary = normCode(select && select.value) || P.primary;
    saving = true;
    if (select) select.disabled = true;
    prefHint("保存中…");
    nativeFetch("/api/currency-pref", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ enabled: enabled, primary: primary })
    })
      .then(function (r) {
        if (!r || !r.ok) throw new Error("HTTP " + (r ? r.status : "0"));
        return r.json();
      })
      .then(function (d) {
        if (!d || d.ok === false) throw new Error((d && d.error) || "保存失败");
        P.apiOk = true;
        applyPref(d, { from: "save" });
      })
      .catch(function (e) {
        prefHint("保存失败：" + String(e && e.message || e) + "，已恢复原设置。", "is-warn");
        refreshSettings();
      })
      .then(function () {
        saving = false;
        if (select) select.disabled = false;
      });
  }

  /* ==================== 十一、偏好应用 / 接管开关 ==================== */

  function dispatchPrefChanged() {
    try {
      window.dispatchEvent(new CustomEvent("currency:pref-changed", {
        detail: {
          ok: true,
          enabled: !!P.enabled,
          primary: P.primary,
          supported: P.supported
        }
      }));
    } catch (e) { /* 老浏览器忽略 */ }
  }

  function teardownTexts() {
    for (var i = 0; i < touched.length; i++) {
      var n = touched[i];
      if (!n) continue;
      if (n.isConnected && n.__curOrig != null &&
          n.__curAppliedValue === n.nodeValue && n.nodeValue !== n.__curOrig) {
        suppress++;
        try { n.nodeValue = n.__curOrig; } finally { suppress--; }
      }
      n.__curCode = "";
      n.__curAppliedValue = "";
      n.__curOrig = null;
    }
    touched = [];
  }

  var intervalId = 0;
  var lastHeroNetText = "";

  function arm() {
    syncFromAppState(true);
    captureHeroOrig();
    ensureControls();
    renderNetWorth(); // 主货币变化后先用现有数据原地重绘，不等接口
    loadCurrencies();
    loadNetWorth();
    ensureRatesForKnown();
    syncGroupTotals();
    scheduleScan(document.body);
    if (!intervalId) {
      /* 只同步状态，不做全量 DOM 扫描（v0.16.27.4 性能红线） */
      intervalId = window.setInterval(function () {
        syncFromAppState(true);
        syncHeroCurrency(); // 只查 1 个 class，成本可忽略
        syncHeroNetAmount(); // 单节点定点同步，不做全 DOM 扫描
        // hero 金额动画/刷新后，让折算卡的总额跟着同一个总净资产走
        var heroNet = document.getElementById("asset-net");
        var heroText = heroNet ? String(heroNet.textContent || "").trim() : "";
        if (heroText !== lastHeroNetText) {
          lastHeroNetText = heroText;
          if (db.netWorth) renderNetWorth();
          else refreshFxPopover();
        }
      }, 4000);
    }
  }

  function disarm() {
    // N1：小眼睛处于隐藏态时关闭多币种，不能把 __curOrig 里的真实数字放出来
    try {
      var s = appState();
      var hn = heroNetNode();
      if (hn && s && s.amountHidden && /[•·]/.test(String(hn.nodeValue || ""))) {
        hn.__curOrig = "¥••••";
      }
    } catch (e) { /* 无 state 时按常规还原 */ }
    teardownTexts();
    restoreGroupTotals();
    syncHeroCurrency(true);
    closeFxPopover();
    removeNetWorthCard();
    removeControls();
    if (intervalId) {
      window.clearInterval(intervalId);
      intervalId = 0;
    }
    if (scanTimer) {
      window.clearTimeout(scanTimer);
      scanTimer = 0;
    }
    pendingRoots = [];
  }

  function applyPref(pref, opts) {
    if (!pref || typeof pref !== "object") return;
    opts = opts || {};
    var enabled = !!pref.enabled;
    var primary = normCode(pref.primary) || "CNY";
    if (Array.isArray(pref.supported) && pref.supported.length) P.supported = pref.supported;

    var prevPrimary = P.primary;
    var prevEnabled = P.enabled;
    var first = !P.loaded;

    P.loaded = true;
    P.apiOk = true;
    P.enabled = enabled;
    P.primary = primary;

    if (primary !== prevPrimary) {
      // 汇率与已改写的文本都是「按旧主货币」算的，全部作废重算
      db.rates = {};
      db.rateInfo = {};
      db.rateTry = {};
      if (prevEnabled) teardownTexts();
    }

    if (enabled) arm();
    else disarm();

    buildSettings();
    refreshSettings();

    if (first || enabled !== prevEnabled || primary !== prevPrimary || opts.from === "save") {
      dispatchPrefChanged();
    }
  }

  function loadPref() {
    return nativeFetch("/api/currency-pref", { headers: { Accept: "application/json" } })
      .then(function (r) {
        if (!r) return null;
        if (!r.ok) return null;
        return r.json();
      })
      .then(function (d) {
        if (d && d.ok !== false && typeof d === "object") {
          applyPref(d, { from: "boot" });
        } else {
          P.loaded = true;
          P.apiOk = false;
          buildSettings();
          refreshSettings();
          dispatchPrefChanged(); // 默认关闭，也让外币卡知道
        }
      })
      .catch(function () {
        P.loaded = true;
        P.apiOk = false;
        buildSettings();
        refreshSettings();
        dispatchPrefChanged();
      });
  }

  /* ==================== 十二、启动 ==================== */

  var booted = false;
  var observer = null;

  function boot() {
    if (booted) {
      // 重复 boot 幂等：只补齐 UI 与偏好
      buildSettings();
      if (P.enabled) scheduleScan(document.body);
      return;
    }
    booted = true;

    // 兜底元数据先就位：即使接口还没回来，设置下拉也能列 161 种代码
    db.list = ALL_CODES.map(fallbackMeta);
    db.byCode = {};
    db.list.forEach(function (c) { db.byCode[c.code] = c; });
    db.ready = true;

    buildSettings();
    initFxInterceptor();

    observer = new MutationObserver(function (records) {
      if (!P.enabled || suppress) return;
      records.forEach(function (r) {
        // N1：hero 只做单节点同步，跟住 script.js 的逐帧动画，不等 140ms 去抖
        if (isHeroNetMutation(r)) syncHeroNetAmount(null, true);
        if (r.type === "characterData") {
          /* 数字滚动动画每帧都会改文本；scanOne 只认 ¥，纯数字变动直接跳过。 */
          var value = String(r.target && r.target.nodeValue || "");
          if (value.indexOf("¥") === -1) return;
          scheduleScan(r.target.parentElement || document.body);
        } else {
          if (r.target && r.target.nodeType === 1) scheduleScan(r.target);
          Array.prototype.forEach.call(r.addedNodes || [], function (n) {
            scheduleScan(n.nodeType === 1 ? n : n.parentElement);
          });
        }
      });
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });

    // 设置弹窗每次打开确保设置区在位（幂等，不会重复插入）
    document.addEventListener("shown.bs.modal", function (event) {
      if (!event.target) return;
      if (event.target.id === "settings-modal") {
        buildSettings();
        refreshSettings();
        return;
      }
      if (event.target.id !== "record-modal") return;
      if (!P.enabled) return;
      var sel = document.getElementById("cur-record-select");
      if (!sel || sel.dataset.curManual === "1") return;
      var code = currentRecordCurrency();
      sel.value = db.byCode[code] ? code : "CNY";
      applyAmountPrefix(sel.value);
    });

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && P.enabled) scheduleScan(document.body);
    });

    /* 切页（点导航）后 hero 符号可能被重渲染写回，一次 50ms 后的定点同步即可 */
    document.addEventListener("click", function () {
      if (!P.enabled) return;
      window.setTimeout(function () { syncHeroCurrency(); }, 50);
    }, true);

    // 先读偏好，再决定是否接管；默认关闭时这里什么也不做
    loadPref();

    window.__curV028 = {
      P: P,
      db: db,
      meta: meta,
      formatWith: formatWith,
      rateFor: rateFor,
      ensureRate: ensureRate,
      applyPref: applyPref,
      savePref: savePref,
      renderNetWorth: function () { removeNetWorthCard(); renderNetWorth(); },
      rescan: function () { scheduleScan(document.body); },
      /* 立即扫描单节点/子树：不走 140ms 去抖，供切页数字动画最后一帧主动触发。
         局部扫描只覆盖传入节点，避免每帧全量遍历；suppress 守卫防止重入。 */
      scanNow: function (root) {
        if (!P.enabled || suppress) return;
        flushScan([root || document.body]);
      },
      reload: function () { loadCurrencies(); loadNetWorth(); },
      netWorthView: netWorthView,
      currencyShareRows: currencyShareRows,
      openFxDetail: openFxPopover,
      closeFxDetail: closeFxPopover,
      teardown: function () { disarm(); },
      prefs: function () {
        return { enabled: P.enabled, primary: P.primary, apiOk: P.apiOk, supported: P.supported.length };
      }
    };
    // 兼容 v0.16.27 的探针脚本
    window.__curV027 = window.__curV028;

    window.__curV028Boot = boot;
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
