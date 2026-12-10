/* 智汇账 · v0.16.27 多币种前端适配层（D2）
 * ------------------------------------------------------------------
 * 边界：只读既有 DOM / state，不改 script.js、style.css、任何 .py。
 * 依赖：auth-v012.js 已包装 window.fetch（自动带 Authorization）；
 *       script.js 的顶层 const state / money() / renderXxx 均为经典脚本全局可见。
 *
 * 设计红线（验收第一条）：
 *   1. 默认 CNY —— 本文件对 CNY / 无 currency 字段的节点**一个字符都不碰**，
 *      所有老账户、老账单、汇总、隐藏金额的显示与改造前逐字一致。
 *   2. 金额存原币 —— 只改「显示层的符号与小数位」，绝不改写任何入库数值。
 *   3. 后端字段缺失时降级显示「—」，不抛错、不 console.error。
 *
 * 实现手段：window.fetch 轻量包装（观察响应 + 给写入补 currency）
 *          + MutationObserver 金额节点扫描 + DOM 注入币种选择器 / 净资产卡。
 */
(function () {
  "use strict";

  if (window.__curV027Installed) {
    return;
  }
  window.__curV027Installed = true;

  /* ==================== 一、内置币种元数据（API 失败时兜底） ==================== */

  var COMMON = [
    "CNY", "USD", "EUR", "JPY", "KRW", "RUB", "GBP",
    "HKD", "TWD", "SGD", "AUD", "CAD"
  ];

  // symbol | name | digits；未列出的币种用「代码 + 空格」当符号、2 位小数（契约规定）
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

  // ISO 4217 法定货币代码全集（Frankfurter /v2/currencies 的 currency 子集，
  // API 不可用时的兜底列表；API 在线时以服务端返回的 161 种为准）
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

  var db = {
    ready: false,
    list: [],
    common: COMMON.slice(),
    byCode: {},
    accountCurrency: {},   // 账户名 -> 币种
    recordCurrency: {},    // 记录 id -> 币种
    netWorth: null,
    rateStatus: null,
    transformed: 0,
    scans: 0,
    lastError: ""
  };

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
    if (!db.byCode[key]) {
      db.byCode[key] = fallbackMeta(key);
    }
    return db.byCode[key];
  }

  function normCode(code) {
    var v = String(code == null ? "" : code).trim();
    if (!v) return "";
    if (/^[a-z]{3}$/.test(v)) return v.toUpperCase();
    return /^[A-Z]{3}$/.test(v) ? v : "";
  }

  /* ==================== 三、格式化（只作用于非 CNY 节点） ==================== */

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
    var intPart = groupThousands(parts[0]);
    return sign + m.symbol + intPart + (parts[1] ? "." + parts[1] : "");
  }

  function cnyText(value) {
    var n = Number(value);
    if (!isFinite(n)) return "—";
    var sign = n < 0 ? "-" : "";
    var fixed = Math.abs(n).toFixed(2);
    var parts = fixed.split(".");
    return sign + "¥" + groupThousands(parts[0]) + "." + (parts[1] || "00");
  }

  // 把 script.js 产生的「¥1,234.50 / -¥1,234.50 / ¥••••」按目标币种改写。
  // CNY 永远不会走到这里（调用方已过滤）。
  var MONEY_RE = /(-?)¥\s*(\d[\d,]*(?:\.\d+)?|••••)/g;

  function rewriteText(text, code) {
    var m = meta(code);
    return String(text).replace(MONEY_RE, function (all, sign, num) {
      if (num === "••••") {
        return sign + m.symbol + "••••";
      }
      var value = Number(String(num).replace(/,/g, ""));
      if (!isFinite(value)) return all;
      var fixed = Math.abs(value).toFixed(m.digits);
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

  // script.js 里 state 是全局词法 const，经典脚本可以直接按标识符读取。
  // 这里再做一次兜底同步，避免响应观察漏掉（例如切页只更新了 detailRecords）。
  var lastStateSync = 0;

  function syncFromAppState(force) {
    /* v0.16.27.4（性能）：accountCode/recordCode 原先每扫到一个 ¥ 节点就全量遍历
       state.accounts + 5 组 records（1968 条）重建映射，等于 O(文本节点 × 记录数)。
       改为节流：扫描批次开始时 force=true 重建一次，节点级调用 300ms 内直接复用。 */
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

  /* ==================== 五、金额文本节点扫描（MutationObserver 跟随重绘） ==================== */

  function isOurNode(node) {
    var el = node && node.nodeType === 3 ? node.parentElement : node;
    while (el && el !== document.body) {
      if (el.nodeType === 1 && el.hasAttribute("data-cur-skip")) return true;
      if (el.id === "cur-record-select" || el.id === "amf-currency-select" ||
          el.id === "cur-networth-card" || el.id === "cur-record-search" ||
          el.id === "amf-currency-search") return true;
      el = el.parentElement;
    }
    return false;
  }

  function uniformCode(rows, pick) {
    var found = "";
    for (var i = 0; i < rows.length; i++) {
      var code = pick(rows[i]);
      if (!code || code === "CNY") return ""; // 混合 / CNY 一律保持原口径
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
        document.querySelectorAll("#page-bills tr[data-id]")
      );
      return uniformCode(trs, function (tr) { return recordCode(tr.getAttribute("data-id")); });
    }
    return "";
  }

  function currencyFor(node) {
    var el = node.parentElement;
    if (!el) return "";
    if (isOurNode(node)) return "";
    var cur = el;
    while (cur && cur !== document.body) {
      if (cur.nodeType !== 1) { cur = cur.parentElement; continue; }
      if (cur.hasAttribute("data-cur-skip")) return "";
      if (cur.id === "cur-networth-card" || cur.id === "cur-record-col") return "";
      var id = cur.getAttribute && cur.getAttribute("data-id");
      if (id && (cur.classList.contains("feed-row") || cur.tagName === "TR")) {
        return recordCode(id);
      }
      var name = cur.getAttribute && cur.getAttribute("data-account");
      if (name && cur.classList.contains("account-row")) {
        return accountCode(name);
      }
      if (cur.id === "account-balance-value") {
        return detailAccountCode();
      }
      if (cur.classList && cur.classList.contains("feed-year-sub") ||
          cur.classList && cur.classList.contains("feed-month-sub") ||
          cur.classList && cur.classList.contains("feed-day-sub") ||
          cur.id === "bills-summary") {
        return groupCode(cur);
      }
      cur = cur.parentElement;
    }
    return "";
  }

  function scanOne(node) {
    if (!node || node.nodeType !== 3) return;
    var value = node.nodeValue || "";
    if (value.indexOf("¥") === -1) return;

    var code = currencyFor(node);
    var applied = node.__curCode || "";

    if (!code || code === "CNY") {
      // 回到 CNY：把咱们改过的文本还原成 script.js 原本的写法
      if (applied && node.__curOrig != null && node.nodeValue !== node.__curOrig) {
        suppress++;
        try { node.nodeValue = node.__curOrig; } finally { suppress--; }
      }
      if (applied) node.__curCode = "";
      return;
    }

    if (applied === code && node.nodeValue === node.__curAppliedValue) return;
    if (node.__curOrig == null) node.__curOrig = value;
    var source = (applied === code && node.__curAppliedValue === value)
      ? node.__curOrig : value;
    var out = rewriteText(source, code);
    if (out === node.nodeValue) {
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

  var suppress = 0;
  var pendingRoots = [];
  var scanTimer = 0;

  function scheduleScan(root) {
    if (suppress) return;
    pendingRoots.push(root || document.body);
    if (pendingRoots.length > 48) pendingRoots = [document.body];
    if (scanTimer) return;
    /* v0.16.27.4（性能）：原来用 requestAnimationFrame 逐帧扫描。切页时
       rollAmountsOnEnter 每帧改金额文本 → MutationObserver 每帧调度一次全 DOM
       TreeWalker，资产页首次切换实测脚本 157ms / LongTask 72ms。改成 140ms 尾去抖：
       动画期间只排一次队，动画结束后统一扫一遍，币种符号结果不变。 */
    scanTimer = window.setTimeout(function () {
      scanTimer = 0;
      var roots = pendingRoots.slice();
      pendingRoots = [];
      db.scans++;
      syncFromAppState(true); // 一批扫描只重建一次币种映射
      ensureControls();
      roots.forEach(walk);
    }, 140);
  }

  /* ==================== 六、币种选择器（账户表单 + 记账弹窗） ==================== */

  function optionsHtml(selected) {
    // db.common 存的是代码字符串，先还原成元数据对象再交给 opt()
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
    // 我们注入的隐藏镜像也叫 amf-currency；见到它（或已注入的下拉）就直接退出，
    // 否则每次扫描都会把镜像再替换一次，形成 MutationObserver 自激循环。
    if (document.getElementById("amf-currency-select")) return;
    var input = document.getElementById("amf-currency");
    if (!input || input.tagName !== "INPUT" || input.type === "hidden") return;

    var row = input.parentNode;
    if (!row) return;
    var nameInput = document.getElementById("amf-name");
    var accountName = nameInput ? nameInput.value : "";
    var selected = accountCode(accountName) ||
      normCode(input.value) || "CNY";

    var combo = makeCombo("amf-currency-select", selected, "账户币种");
    row.replaceChild(combo, input);
    // 兼容既有脚本可能按 id 取值：同步写回一个隐藏的 CNY/实际值镜像
    var mirror = document.createElement("input");
    mirror.type = "hidden";
    mirror.id = "amf-currency";
    mirror.value = selected;
    row.appendChild(mirror);
    combo.__select.addEventListener("change", function () {
      mirror.value = combo.__select.value;
    });
  }

  function ensureControls() {
    ensureAccountForm();
    ensureRecordForm();
  }

  /* ==================== 七、fetch 包装：观察响应 + 写入补 currency ==================== */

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
    // D1 的 common 是元数据对象数组，旧契约草稿里是 code 字符串数组，两种都吃
    var common = (data.common || []).map(function (item) {
      return normCode(item && typeof item === "object" ? item.code : item);
    }).filter(function (c) {
      return c && db.byCode[c];
    });
    db.common = common.length ? common : COMMON.filter(function (c) { return db.byCode[c]; });
    // 同步给 aria / 占位符用的 C 常量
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
    scheduleScan(document.body);
  }

  function loadCurrencies() {
    return nativeFetch("/api/currencies", { headers: { Accept: "application/json" } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(absorbCurrencies)
      .catch(function (e) { db.lastError = String(e && e.message || e); });
  }

  function loadNetWorth() {
    return nativeFetch("/api/accounts/net-worth", { headers: { Accept: "application/json" } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (d && d.ok !== false) { db.netWorth = d; renderNetWorth(); }
      })
      .catch(function (e) { db.lastError = String(e && e.message || e); });
  }

  window.fetch = function (input, init) {
    var url = requestUrl(input);
    var method = requestMethod(input, init);
    var isWrite = method === "POST" || method === "PUT" || method === "PATCH";
    var nextInit = init;

    if (isWrite && /^\/api\/(accounts|records)(?:\/|\?|$)/.test(url)) {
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
          if (isWrite && response && response.ok) {
            window.setTimeout(loadNetWorth, 500);
          }
        }).catch(function () {});
      } catch (e) { /* 不影响原请求 */ }
    }
    return promise;
  };

  /* ==================== 八、净资产折算卡 ==================== */

  function pick(obj) {
    for (var i = 1; i < arguments.length; i++) {
      var v = obj ? obj[arguments[i]] : null;
      // 后端可能用 converted 表示「是否已换算」的布尔值，不能当金额显示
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

  function renderNetWorth() {
    var left = document.querySelector("#page-assets .assets-left");
    if (!left || document.getElementById("cur-networth-card")) return;

    var d = db.netWorth;
    var card = document.createElement("section");
    card.className = "cur-networth";
    card.id = "cur-networth-card";
    card.setAttribute("data-cur-skip", "1");
    card.setAttribute("aria-label", "多币种净资产折算");

    var total = d ? pick(d, "totalCNY", "total_cny", "totalCny", "total") : null;
    var by = asRows(d && (d.byCurrency || d.by_currency));
    var unconv = asRows(d && (d.unconverted || d.un_converted));
    var status = rateStatusOf(d) || rateStatusOf(db.rateStatus);
    var dateText = d ? (d.date || d.fetchedAt || d.fetched_at || "") : "";
    // D1 把汇率日期放在 byCurrency[].date，顶层不一定有 date
    if (!dateText) {
      for (var bi = 0; bi < by.length && !dateText; bi++) {
        dateText = by[bi].date || by[bi].fetchedAt || "";
      }
    }
    var statusHtml = status
      ? '<span class="cur-status ' + status.cls + '">' + status.text + "</span>"
      : "";
    var metaBits = [];
    if (dateText) metaBits.push("汇率日期 " + String(dateText).slice(0, 10));
    // 旧版大卡含持仓市值与借贷；本卡按后端 accounts_only 口径，说明清楚避免两个总数打架
    if (d && d.scope === "accounts_only") metaBits.push("按账户余额口径 · 不含持仓市值与借贷");
    var dateHtml = metaBits.length
      ? '<span class="cur-date">' + metaBits.join(" · ") + "</span>"
      : "";

    var rows = by.map(function (row) {
      var code = normCode(pick(row, "currency", "code")) || "CNY";
      var amount = pick(row, "amount", "balance", "total", "value");
      var converted = pick(row, "totalCNY", "total_cny", "amountCNY", "amount_cny",
        "convertedCNY", "convertedAmount", "cny");
      var amountText = amount == null ? "—" : formatWith(amount, code);
      var cny = converted == null ? "—" : cnyText(converted);
      var rowStatus = rateStatusOf(row);
      var rateVal = pick(row, "rate");
      var rateText = rateVal != null && isFinite(Number(rateVal))
        ? Number(rateVal).toFixed(4) : "—";
      if (rowStatus) rateText += "（" + rowStatus.text + "）";
      return "<tr><td>" + code + "</td><td>" + amountText + "</td><td>" + cny + "</td>" +
        "<td>" + rateText + "</td></tr>";
    }).join("");

    var missing = unconv.map(function (row) {
      var code = normCode(pick(row, "currency", "code")) || "?";
      var amount = pick(row, "amount", "balance", "total");
      return code + (amount == null ? "" : " " + formatWith(amount, code));
    }).join("、");

    card.innerHTML =
      '<div class="cur-nw-head">' +
        '<span class="cur-nw-title">总资产（折算人民币）</span>' + statusHtml +
      "</div>" +
      '<strong class="cur-nw-total">' + cnyText(total) + "</strong>" +
      '<div class="cur-nw-meta">' + dateHtml + "</div>" +
      (rows
        ? '<table class="cur-nw-table"><thead><tr><th>币种</th><th>原币</th><th>折合人民币</th><th>汇率</th></tr></thead>' +
          "<tbody>" + rows + "</tbody></table>"
        : '<div class="cur-nw-empty">暂无分币种明细</div>') +
      (missing ? '<div class="cur-nw-missing">' + missing + " · 汇率缺失，未计入</div>" : "");

    var hero = document.getElementById("assets-hero");
    if (hero && hero.nextElementSibling) {
      hero.parentNode.insertBefore(card, hero.nextElementSibling);
    } else {
      left.insertBefore(card, left.firstChild);
    }
  }

  /* ==================== 九、启动 ==================== */

  function boot() {
    // 兜底元数据先就位：即使 /api/currencies 还没回来，也能选 161 种代码
    db.list = ALL_CODES.map(fallbackMeta);
    db.list.forEach(function (c) { db.byCode[c.code] = c; });
    db.ready = true;

    ensureControls();
    scheduleScan(document.body);

    var observer = new MutationObserver(function (records) {
      if (suppress) return;
      records.forEach(function (r) {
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

    loadCurrencies();
    loadNetWorth();

    // 记账弹窗打开时，按当前账户重设未手动改过的币种
    document.addEventListener("shown.bs.modal", function (event) {
      if (!event.target || event.target.id !== "record-modal") return;
      var sel = document.getElementById("cur-record-select");
      if (!sel || sel.dataset.curManual === "1") return;
      var code = currentRecordCurrency();
      sel.value = db.byCode[code] ? code : "CNY";
      applyAmountPrefix(sel.value);
    });

    /* 4 秒全量扫一次是固定卡顿源；状态同步保留，全量扫描只在页面重新可见时做。
       动态节点由上面的 MutationObserver 去抖覆盖，不再周期性打断切页。 */
    window.setInterval(function () {
      syncFromAppState(true);
    }, 4000);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) scheduleScan(document.body);
    });

    window.__curV027 = {
      db: db,
      meta: meta,
      formatWith: formatWith,
      requestCurrency: requestCurrency,
      renderNetWorth: function () {
        var card = document.getElementById("cur-networth-card");
        if (card && card.parentNode) card.parentNode.removeChild(card);
        renderNetWorth();
      },
      rescan: function () { scheduleScan(document.body); },
      reload: function () { loadCurrencies(); loadNetWorth(); }
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
