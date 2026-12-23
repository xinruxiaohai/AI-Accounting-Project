"use strict";

/*
 * 智汇账 · 前端逻辑（v0.06.3）
 *
 * v0.06.3 在 v0.06.2 的三栏看板上补上蓝图里欠的三件：
 *   1. ECharts 支出分类饼图 + 近 30 天折线（本地 vendor，Toolbox 可存图）
 *   2. 右下悬浮球：本月预算剩余 + 快捷键面板（N / Ctrl+K / Esc）
 *   3. 账单分页（20/50/100/不分页）与滚动到底自动追加 20 条
 *
 * v0.06.2 完成的结构性重构：
 *   1. 首页变三栏 Dashboard：巨型本月支出卡 + 预算环 + 近 7 天分组卡片，右栏是日历
 *   2. 账单不再有行内「编辑 / 删除」按钮，整行点击弹出详情，操作收进详情弹窗（幽灵按钮）
 *   3. 深色模式（CSS 变量 + localStorage）、侧栏折叠、全局搜索、通知中心
 *   4. 日历热力图透明度上限降到 0.35，文字始终深色，不再出现白字混搭
 */

/* ==================== 常量 ==================== */

const PAGE_TITLES = {
  home: "首页",
  assets: "资产",
  bills: "账单",
  charts: "图表",
  profile: "我的",
  // v0.16.27（Q1）：手机底栏第二位「日历」独立页（桌面侧栏不加入口，页面标题表兜底）
  calendar: "日历",
};

// localStorage 键名集中在这里，避免各函数各写一份字符串
const LS_THEME = "ai-accounting-theme";
/* v0.14.1：Shift + D 在「跟随系统」模式下的临时覆盖标记。
 * 纯内存变量，绝不写 localStorage —— 刷新即消失，boot() 的
 * applyTheme(readTheme()) 会按「跟随系统」重新套用，设置值永不改变。 */
let themeTempOverride = false;
const LS_SIDEBAR = "ai-accounting-sidebar-collapsed";
const LS_BUDGET = "ai-accounting-budget";
const LS_NOTIFY_READ = "ai-accounting-notify-read-at";
// v0.06.3：账单列表每页条数（0 = 不分页，滚动到底自动追加）
const LS_PAGE_SIZE = "ai-accounting-page-size";
// v0.13.1：资产页账户分组折叠状态（实际写入时再拼 user_id，见 userScopedKey）
const LS_ACCOUNT_COLLAPSE = "ai-accounting-account-collapse";
// auth-v012.js 里存用户 JSON 的键（那边在 IIFE 里取不到，这里照抄一份）
const LS_AUTH_USER = "ai_accounting_user";
/* v0.16.3（B3-04）：记一笔弹窗的「常用金额 / 最近分类」。
 * 纯前端使用偏好，不参与任何账务计算，读写失败一律静默降级（见 readPreferenceList）。 */
const LS_COMMON_AMOUNTS = "zhz_common_amounts";
const LS_RECENT_CATEGORIES = "zhz_recent_categories";
const PAGE_SIZE_OPTIONS = [20, 50, 100, 0];
const INFINITE_STEP = 20;
const DEFAULT_BUDGET = 3000;

// v0.13.1：分类饼图调色板改由 pieColors() 生成（分类维度色相 + 首色让位语义支出红），
// 不再写死在这里，详见下方「语义色唯一出口」区块。

// 预算环半径 52，周长 2πr，画进度时用
const BUDGET_RING_CIRCUMFERENCE = 326.73;

const TYPE_LABELS = {
  expense: "支出",
  income: "收入",
  transfer: "转账",
};

const TYPE_BADGES = {
  expense: '<span class="badge bg-danger">支出</span>',
  income: '<span class="badge bg-success">收入</span>',
  transfer: '<span class="badge bg-info text-dark">转账</span>',
};

/* ==================== 小工具 ==================== */

function $(id) {
  return document.getElementById(id);
}

function cents(value) {
  // 统一四舍五入到分，避免 78.19999999999999 这种浮点尾巴跑到界面上
  return Math.round(Number(value || 0) * 100) / 100;
}

/**
 * v0.16 性能：千分位正则提到模块级预编译。
 * 正则字面量写在函数体里时，每次求值都会新建一个 RegExp 对象；而 money() 在
 * count-up 动画里每帧都调（500ms × 60fps），白白产生大量临时对象。
 * 带 g 的正则在 String.replace 内部会自动重置 lastIndex，复用是安全的。
 */
const THOUSANDS_RE = /\B(?=(\d{3})+(?!\d))/g;

/** money() 结果的有界缓存：列表/汇总会反复渲染同一个金额，命中即省掉格式化 */
const MONEY_CACHE = new Map();
const MONEY_CACHE_LIMIT = 1000;

function money(value) {
  const number = cents(value);
  // 缓存键就是 cents 之后的值：不同入参只要分位一致，输出必然一致
  const hit = MONEY_CACHE.get(number);
  if (hit !== undefined) {
    return hit;
  }
  const sign = number < 0 ? "-" : "";
  // v0.13.2：金额统一带千分位。核心大数字要做滚动，若列表/汇总不带逗号，
  // 同一屏会出现「¥2,544.01」与「¥2544.01」两种写法，比不加更显粗糙。
  // 优化：toFixed(2) 一定只含一个小数点，直接按位置切分，省掉 split/join 的数组分配；
  // 无小数点时（NaN / Infinity）退化为整串参与替换，与旧版 split/join 结果一致。
  const fixed = Math.abs(number).toFixed(2);
  const dot = fixed.indexOf(".");
  const intPart = dot === -1 ? fixed : fixed.slice(0, dot);
  const fracPart = dot === -1 ? "" : fixed.slice(dot);
  const text = sign + "¥" + intPart.replace(THOUSANDS_RE, ",") + fracPart;
  if (MONEY_CACHE.size >= MONEY_CACHE_LIMIT) {
    MONEY_CACHE.clear();
  }
  MONEY_CACHE.set(number, text);
  return text;
}

/**
 * E1：账单行金额展示。多币种关闭（默认）时，非人民币记录必须带自己的币种符号，
 * 否则 AI 记的 5 美元会显示成 ¥5，币种信息在 UI 上彻底丢失。
 * 多币种开启时保持原 ¥ 文本，交给 currency-v027 按主货币换算（不抢它的口径）。
 */
const MASCOT_CURRENCY_SYMBOLS = {
  CNY: "¥", USD: "$", EUR: "€", GBP: "£", HKD: "HK$", KRW: "₩",
  TWD: "NT$", SGD: "S$", AUD: "A$", CAD: "C$", CHF: "CHF ", THB: "฿",
};
const MASCOT_ZERO_DECIMAL = { JPY: 1, KRW: 1, VND: 1, CLP: 1, ISK: 1 };

function mascotRecordEnabled() {
  try {
    return Boolean(window.__curV028 && window.__curV028.P && window.__curV028.P.enabled);
  } catch (error) {
    return false;
  }
}

function mascotRecordAmountText(record) {
  const number = cents((record && record.amount) || 0);
  const code = String((record && record.currency) || "").trim().toUpperCase();
  if (!mascotRecordEnabled() && code && code !== "CNY" && /^[A-Z]{3}$/.test(code)) {
    const digits = MASCOT_ZERO_DECIMAL[code] ? 0 : 2;
    if (code === "JPY") {
      return "JPY " + Math.abs(number).toFixed(0);
    }
    return (MASCOT_CURRENCY_SYMBOLS[code] || code + " ") + Math.abs(number).toFixed(digits);
  }
  return money(number);
}

/* ==================== v0.13.2：核心金额数字滚动（Count-up，零依赖） ==================== */

/**
 * 千分位 + 两位小数。与 money() 完全一致（同一个格式口径），
 * 滚动过程中每帧都调它，所以不能有额外分配以外的开销。
 */
function formatAmountText(value) {
  return money(value);
}

/**
 * v0.16.26（T2）：货币符号只能出现一次。
 *
 * 首页 hero 主数字左边有一个**独立的** <span class="hero-currency">¥</span>，
 * 而 money() 的输出本身自带「¥」——两段叠在一起就渲染成「¥ ¥0.00」，
 * 这就是用户看到的重复货币符号。其余核心数字（hero-income / hero-net / asset-net…）
 * 的「¥」写在 <strong> 的文本里、由 textContent 整体覆盖，只会有一次，不能跟着改。
 *
 * 所以这里维护一份「外部已有货币符号」的节点名单：名单内的节点只输出数字正文。
 */
const EXTERNAL_CURRENCY_IDS = ["hero-expense"];

/** 该节点是否由外部（HTML 里的 .hero-currency）负责显示「¥」 */
function hasExternalCurrency(element) {
  return Boolean(element && EXTERNAL_CURRENCY_IDS.indexOf(element.id) !== -1);
}

/** 按节点口径输出金额文本：有外部货币符号的去掉 money() 前缀的「¥」 */
function amountTextFor(element, value) {
  const text = formatAmountText(value);
  if (!hasExternalCurrency(element)) return text;

  element.__heroExpenseCny = Number(value);
  const currency = window.__curV028;
  if (currency && typeof currency.formatHeroExpense === "function" &&
      Number.isFinite(element.__heroExpenseCny)) {
    return currency.formatHeroExpense(element, element.__heroExpenseCny);
  }
  return text.replace("¥", "");
}

/** 与 amountTextFor 同口径的遮罩文案（隐藏金额时也不能叠两个「¥」） */
function amountMaskFor(element) {
  return hasExternalCurrency(element) ? "••••" : "¥••••";
}

const REDUCED_MOTION_QUERY =
  window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)");

/** 系统开了「减少动态效果」就跳过补间，直接落终值 */
function prefersReducedMotion() {
  return Boolean(REDUCED_MOTION_QUERY && REDUCED_MOTION_QUERY.matches);
}

const COUNT_UP_DURATION = 500;

/** 每个元素最近一次动画的令牌：新动画接管后旧帧自行退出，避免多个 rAF 抢写同一个节点 */
const countUpTokens = new WeakMap();

/**
 * 轻量数字滚动：从 from 滚到 to，全程保留千分位与两位小数。
 * @param {HTMLElement} element 目标节点
 * @param {number} from 起始值
 * @param {number} to 结束值
 * @param {number} [duration] 时长（毫秒），默认 500
 */
function animateNumber(element, from, to, duration) {
  if (!element) {
    return;
  }
  const start = Number(from);
  const end = Number(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || prefersReducedMotion()) {
    element.textContent = amountTextFor(element, end);
    return;
  }
  const token = (countUpTokens.get(element) || 0) + 1;
  countUpTokens.set(element, token);

  const total = Number.isFinite(duration) && duration > 0 ? duration : COUNT_UP_DURATION;
  const startedAt = window.performance ? performance.now() : Date.now();

  function frame(now) {
    if (countUpTokens.get(element) !== token ||
        (hasExternalCurrency(element) && (state.amountHidden || state.recordsUnloaded))) {
      return; // 已被更新的动画接管，这一帧直接放弃
    }
    // rAF 回调的 now 是「帧开始时间」，可能早于注册时的 performance.now()
    // （实测差 -15.5ms）。不钳下界时 progress 为负，easeOutCubic 会算出负插值，
    // 数字滚动首帧闪出一个负值（终值为正时尤其明显）。上下界都要钳。
    const progress = Math.max(0, Math.min(1, (now - startedAt) / total));
    const eased = 1 - Math.pow(1 - progress, 3); // easeOutCubic：起步轻快、收尾平稳
    element.textContent = amountTextFor(element, start + (end - start) * eased);
    if (progress < 1) {
      window.requestAnimationFrame(frame);
    } else {
      element.textContent = amountTextFor(element, end);
      // 动画最后一帧写入带 ¥ 终值后立刻触发一次局部重扫，避免等 140ms 去抖时闪出原值。
      if (window.__curV028 && typeof window.__curV028.scanNow === "function") {
        window.__curV028.scanNow(element.parentElement || element);
      }
    }
  }
  window.requestAnimationFrame(frame);
}

/** 记录各核心数字上一次的值，只有新旧不同才触发滚动 */
const lastAmountValues = new Map();

/**
 * 统一的「带滚动地写入金额」入口。
 * 首次出现直接落值（不滚动），之后值有变化才从旧值滚到新值。
 * @param {string} key 稳定的标识（同一块 UI 每次刷新必须一致）
 * @param {HTMLElement} element 目标节点
 * @param {number} value 金额
 */
function setAmountAnimated(key, element, value) {
  if (!element) {
    return;
  }
  if (state.amountHidden) {
    element.textContent = amountMaskFor(element);
    lastAmountValues.delete(key);
    return;
  }
  const next = cents(value);
  const previous = lastAmountValues.get(key);
  lastAmountValues.set(key, next);
  if (next === 0) {
    element.textContent = amountTextFor(element, 0);
    return;
  }
  // 首次出现（刷新 / 新渲染）= 从 0 滚到目标值，打开页面就能看到滚动
  if (previous === undefined || !Number.isFinite(previous)) {
    animateNumber(element, 0, next, COUNT_UP_DURATION);
    return;
  }
  if (previous === next) {
    element.textContent = amountTextFor(element, next);
    return;
  }
  animateNumber(element, previous, next, COUNT_UP_DURATION);
}

/**
 * 哪些数字属于哪个页面。
 *
 * 关键：资产页的核心数字在**页面还隐藏时**就已经渲染完了，
 * 0 → 目标值的滚动会跑在看不见的页面上，等用户切过去动画早已结束，看着像"没生效"。
 * 所以这里进入某个页面时再补一次滚动，保证用户真的看得到。
 *
 * v0.13.3：资金需求改成「每次进入页面 / 每次刷新，核心数字都要从 0 滚到目标值」，
 * 去掉原先 enteredPages 的「只对首次生效」去重，改成每次切入都重放一次 0 → 当前值。
 */
const AMOUNT_PAGE_KEYS = {
  home: ["hero-expense", "hero-income", "hero-net"],
  assets: ["asset-net", "asset-borrow", "asset-lend", "reimb-pending", "reimb-done"],
};

/**
 * 进入某个页面时，把该页核心数字从 0 重新滚到当前值。
 *
 * 每次切入都会重放；animateNumber() 内部的 countUpTokens 令牌会让上一次未跑完
 * 的 rAF 自动退出，所以反复来回切换不会出现多个动画抢写同一个节点。
 * @param {string} page 页面标识（home / assets …）
 */
function rollAmountsOnEnter(page) {
  // 金额被小眼睛隐藏时不能滚，滚起来等于把真实数字露出来
  if (prefersReducedMotion() || (state && state.amountHidden)) {
    return;
  }
  (AMOUNT_PAGE_KEYS[page] || []).forEach(function (key) {
    const value = lastAmountValues.get(key);
    const element = document.getElementById(key);
    if (element && Number.isFinite(value)) {
      animateNumber(element, 0, value, COUNT_UP_DURATION);
    }
  });
  if (page === "assets") {
    document
      .querySelectorAll(".account-row-balance[data-amount]")
      .forEach(function (element) {
        const value = Number(element.getAttribute("data-amount"));
        if (Number.isFinite(value)) {
          animateNumber(element, 0, value, COUNT_UP_DURATION);
        }
      });
  }
}

/** 账户列表是整体重建的，重建后按账户名把余额补上滚动 */
function animateAccountRowBalances() {
  const box = $("account-groups");
  if (!box) {
    return;
  }
  box.querySelectorAll(".account-row[data-account]").forEach(function (row) {
    const balanceEl = row.querySelector(".account-row-balance");
    if (!balanceEl) {
      return;
    }
    const raw = Number(balanceEl.getAttribute("data-amount"));
    if (!Number.isFinite(raw)) {
      return;
    }
    // 多币种开启时账户行不做滚动动画：animateNumber 每帧经 amountTextFor()->money() 写 ¥ 原值，
    // 500ms 动画期间整页账户余额会先闪成 ¥ 再被 scanNow 换算回主货币。这里直接写终值并立即
    // 触发局部换算；金额被隐藏时保持原路径（写遮罩，不动画），CNY 单币种也保持原滚动动画。
    if (mascotRecordEnabled() && !(state && state.amountHidden)) {
      balanceEl.textContent = amountTextFor(balanceEl, raw);
      if (window.__curV028 && typeof window.__curV028.scanNow === "function") {
        window.__curV028.scanNow(balanceEl.parentElement || balanceEl);
      }
      return;
    }
    setAmountAnimated("account:" + (row.getAttribute("data-account") || ""), balanceEl, raw);
  });
}

function escapeHtml(text) {
  return String(text === null || text === undefined ? "" : text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function displayDate(value) {
  // 后端已经统一成「YYYY-MM-DD HH:MM」，这里只兜底
  const text = String(value || "").trim();
  if (text.length === 10) {
    return text + " 00:00";
  }
  return text.slice(0, 16);
}

function toInputValue(value) {
  // datetime-local 需要「YYYY-MM-DDTHH:MM」
  return displayDate(value).replace(" ", "T");
}

function nowInputValue() {
  const now = new Date();
  const pad = (number) => String(number).padStart(2, "0");
  return (
    now.getFullYear() +
    "-" +
    pad(now.getMonth() + 1) +
    "-" +
    pad(now.getDate()) +
    "T" +
    pad(now.getHours()) +
    ":" +
    pad(now.getMinutes())
  );
}

function todayText() {
  return nowInputValue().slice(0, 10);
}

/* ==================== Toast 轻提示 ==================== */

// 各类 Toast 的停留时长（毫秒）。错误类要给用户足够时间读完后续到底错在哪，
// 2400ms 实测来不及看清（v0.13.3 QA）；成功类是「知道了」的确认感，保持短。
const TOAST_DURATION = { success: 2400, info: 3000, warn: 3600, error: 4800 };

/* v0.14.1-FIX：每条 Toast 的销毁定时器都登记在册，清空实例时一并清掉，
 * 否则旧定时器会去 remove 已不在 DOM 的节点、或抢在新 Toast 上执行退场动画。 */
const TOAST_TIMERS = new Set();

/** 强制销毁页面上所有已存在的 Toast 实例（单实例契约，杜绝多实例叠加） */
function clearToastStack() {
  TOAST_TIMERS.forEach(function (timer) {
    window.clearTimeout(timer);
  });
  TOAST_TIMERS.clear();
  const stack = $("toast-stack");
  if (!stack) {
    return;
  }
  Array.prototype.slice.call(stack.querySelectorAll(".toast-item")).forEach(function (item) {
    if (item.parentNode) {
      item.parentNode.removeChild(item);
    }
  });
}

// v0.14.0：Toast 颜文字文案库（**严禁 Emoji**，只用 Kaomoji）。
// 后端 /api/tips 可用时优先用后台「提示文案管理」里同类启用中的随机文案；
// 接口报错或该类型一条都没有时回退到这里，保证提示永远「有话说」。
// v0.14.1-FIX：成功类文案必须是**通用**的。旧版第一条写死「记账成功，又存下了一笔」，
// 结果切主题、改分类、加联系人全都被串成记账成功 —— 场景专属文案一律不进公共池。
const TOAST_COPY = {
  success: [
    "(≧∇≦)ﾉ 搞定啦！",
    "(๑•̀ㅂ•́)و✧ 已经为您处理好啦！",
    "(・ω・)ノ 操作成功，数据已更新！",
  ],
  error: [
    ">_< 网络开小差了，请稍后再试",
    "(´･ω･\\) 操作失败了，检查一下网络吧",
  ],
  info: ["(・ω・)ノ 正在为您拉取最新数据..."],
  warn: ["(・_・;) 这个操作要小心一点哦"],
};

// 后端提示文案缓存：{ success: [...], error: [...], info: [...], warn: [...] }
const TOAST_TIPS = { items: null, loading: false };

/** 拉一次后台启用的提示文案；失败就静默保持内置池（不能再弹 toast，否则互相套娃） */
function loadToastTips() {
  if (TOAST_TIPS.loading) {
    return;
  }
  TOAST_TIPS.loading = true;
  fetch("/api/tips", { headers: { Accept: "application/json" } })
    .then(function (response) {
      return response.ok ? response.json() : null;
    })
    .then(function (data) {
      if (data && data.tips && typeof data.tips === "object") {
        TOAST_TIPS.items = data.tips;
      }
    })
    .catch(function () {
      TOAST_TIPS.items = TOAST_TIPS.items || null;
    })
    .then(function () {
      TOAST_TIPS.loading = false;
    });
}

/** 按类型取一条文案：优先后端启用的，退到内置颜文字池 */
function pickToastCopy(kind) {
  const remote = TOAST_TIPS.items && TOAST_TIPS.items[kind];
  const pool = Array.isArray(remote) && remote.length ? remote : TOAST_COPY[kind] || [];
  if (!pool.length) {
    return "";
  }
  return String(pool[Math.floor(Math.random() * pool.length)] || "").trim();
}

// 左侧状态小图标：内联 SVG，避免 Emoji 在不同平台长得不一样（需求禁止 Emoji）
const TOAST_ICON_SVG = {
  success:
    '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M4 10.5l4 4 8-9"/></svg>',
  error:
    '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="10" cy="10" r="8"/><path d="M10 5.8v5.4"/>' +
    '<circle cx="10" cy="14.4" r="1.1" fill="currentColor" stroke="none"/></svg>',
  info:
    '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="10" cy="10" r="8"/><path d="M10 9.2v5"/>' +
    '<circle cx="10" cy="6" r="1.1" fill="currentColor" stroke="none"/></svg>',
  warn:
    '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M10 3.2L18 16.8H2z"/><path d="M10 7.6v3.8"/>' +
    '<circle cx="10" cy="14" r="1.1" fill="currentColor" stroke="none"/></svg>',
};

/**
 * 顶部堆叠提示（v0.14.0：深色磨砂 + 颜文字，原 message 一律保留在副行）。
 * @param {string} message 原始文案（业务信息，必须保留，方便定位问题）
 * @param {string} type "success" | "warn" | "error" | "info"
 * @param {object} [options] 传 { duration: ms } 可覆盖默认时长
 */
function toast(message, type, options) {
  const stack = $("toast-stack");
  if (!stack) {
    return;
  }
  /* v0.14.1-FIX 单实例契约：每次弹新提示之前，强制清空 / 销毁当前页面上
   * 所有已存在的 Toast 实例与定时器。旧实现直接 appendChild，用户连续操作
   * 时多条 Toast 叠在一起，视觉上就像两段不相关文案被拼成了一句话。 */
  clearToastStack();
  const kind =
    type === "error"
      ? "error"
      : type === "warn"
        ? "warn"
        : type === "info"
          ? "info"
          : "success";
  let duration = TOAST_DURATION[kind] || 2400;
  if (options && Number.isFinite(options.duration) && options.duration > 0) {
    duration = options.duration;
  }

  const text = String(message == null ? "" : message).trim();
  // exclusive：只显示业务文案，绝不叠加任何随机颜文字（主题切换等专属提示走这里）
  const exclusive = !!(options && options.exclusive);
  let copy = exclusive ? "" : pickToastCopy(kind);
  if (copy && copy === text) {
    copy = "";
  }
  /* v0.14.1-FIX 文案隔离护栏：后台「提示文案管理」里可能仍存着旧版
   * 「记账成功 / 又存下了一笔」这类强场景文案，只要当前业务文案不属于记账语境
   * 就直接丢掉随机文案，避免主题切换、分类保存等提示被串成记账成功。 */
  if (
    copy &&
    /记账成功|又存下|存下了一笔|记下了一笔/.test(copy) &&
    !/记账|存下|记下|记一笔|保存成功|同步成功/.test(text)
  ) {
    copy = "";
  }

  const item = document.createElement("div");
  item.className = "toast-item toast-" + kind;
  item.setAttribute("data-toast-kind", kind);
  item.setAttribute("data-toast-duration", String(duration));
  item.setAttribute("role", kind === "error" ? "alert" : "status");

  const icon = document.createElement("span");
  icon.className = "toast-icon";
  icon.innerHTML = TOAST_ICON_SVG[kind] || TOAST_ICON_SVG.info;

  const body = document.createElement("div");
  body.className = "toast-body";

  // 成功 / 信息：颜文字文案当主角，原 message 作副行（保留业务信息）；
  // 错误 / 提醒：原 message 当主角（错误原因不能被颜文字盖住），颜文字作副行。
  const copyFirst = kind === "success" || kind === "info";
  const lines = [];
  if (copyFirst) {
    if (copy) {
      lines.push({ cls: "toast-copy", text: copy });
    }
    if (text) {
      lines.push({ cls: "toast-text", text: text });
    }
  } else {
    if (text) {
      lines.push({ cls: "toast-text", text: text });
    }
    if (copy) {
      lines.push({ cls: "toast-copy", text: copy });
    }
  }
  if (!lines.length) {
    // 极端兜底：两种文案都空时也不让一个空气泡冒出来
    lines.push({ cls: "toast-copy", text: TOAST_COPY.success[0] });
  }
  lines.forEach(function (line) {
    const paragraph = document.createElement("p");
    paragraph.className = line.cls;
    paragraph.textContent = line.text;
    body.appendChild(paragraph);
  });

  item.appendChild(icon);
  item.appendChild(body);
  stack.appendChild(item);

  // 先插进 DOM 再加 show，才有从上面滑下来的动画
  requestAnimationFrame(function () {
    item.classList.add("show");
  });

  const hideTimer = window.setTimeout(function () {
    TOAST_TIMERS.delete(hideTimer);
    item.classList.remove("show");
    item.setAttribute("data-toast-hiding", "1");
    const removeTimer = window.setTimeout(function () {
      TOAST_TIMERS.delete(removeTimer);
      if (item.parentNode) {
        item.parentNode.removeChild(item);
      }
    }, 260);
    TOAST_TIMERS.add(removeTimer);
  }, duration);
  TOAST_TIMERS.add(hideTimer);
}

/**
 * 本地校验失败专用：只显示校验原因，绝不拼接「网络开小差了」这类随机文案。
 * v0.14.1-FIX-P3：本地输入校验（本金必须大于 0、请选择账户…）和网络故障是两回事，
 * 旧实现走 toast(msg, "error") 被追加上网络话术，用户会误以为是自己网络有问题。
 * 真·网络/服务端错误（catch 里的 error.message）继续走 toast()，保留随机押韵的调性。
 * @param {string} message 校验原因（必须具体，能直接告诉用户改哪个字段）
 * @param {object} [options] 传 { duration: ms } 可覆盖默认时长
 */
function toastValidation(message, options) {
  const opts = Object.assign({ exclusive: true }, options || {});
  toast(message, "error", opts);
}

/* ==================== 表单防呆：字段错误提示 ==================== */

/** 必填标记，和 style.css 的 .req 配套 */
const REQ_MARK = '<span class="req">*</span>';

/** 找到字段所属的表单块，错误文案挂在它下面 */
function fieldHolder(field) {
  if (!field) {
    return null;
  }
  return (
    field.closest(".col-6, .col-12, .mb-3, .category-add-wrap, .category-add, .panel-tools") ||
    field.parentNode
  );
}

function setFieldError(field, message) {
  if (!field) {
    return;
  }
  const holder = fieldHolder(field);
  field.classList.add("is-invalid");
  field.setAttribute("aria-invalid", "true");

  let tip = holder.querySelector('.field-error[data-for="' + field.id + '"]');
  if (!tip) {
    tip = document.createElement("div");
    tip.className = "field-error";
    tip.setAttribute("data-for", field.id);
    holder.appendChild(tip);
  }
  tip.textContent = message;
}

function clearFieldError(field) {
  if (!field) {
    return;
  }
  field.classList.remove("is-invalid");
  field.removeAttribute("aria-invalid");
  const holder = fieldHolder(field);
  if (!holder) {
    return;
  }
  const tip = holder.querySelector('.field-error[data-for="' + field.id + '"]');
  if (tip) {
    tip.remove();
  }
}

function clearFormErrors(scope) {
  if (!scope) {
    return;
  }
  scope.querySelectorAll(".is-invalid").forEach(function (element) {
    element.classList.remove("is-invalid");
    element.removeAttribute("aria-invalid");
  });
  scope.querySelectorAll(".field-error").forEach(function (element) {
    element.remove();
  });
}

/**
 * 统一处理校验结果：先清掉旧红框，再把每条问题标到对应字段，
 * 用 Toast 列出全部出错字段（让用户知道有几处、分别是什么），
 * 聚焦第一个出错字段，并把视口外的错误字段滚进弹窗滚动容器的可视区。
 * 返回 true 表示「有错，已拦截」。
 * v0.16.31（M2）：不再用「另有 N 项待完善」掩盖具体字段；
 * focus 走 preventScroll 防止带动整页，scrollIntoView 后还原页面滚动位置。
 */
function reportIssues(scope, issues) {
  clearFormErrors(scope);
  if (!issues.length) {
    return false;
  }

  issues.forEach(function (issue) {
    setFieldError(issue.field, issue.message);
  });

  // Toast 列出全部出错字段名，替代旧的「请填写X（另有 N 项待完善）」，
  // 让用户一眼看清有几处、分别是什么（例：金额、时间未完善）。
  const labels = issues.map(function (issue) {
    return issue.label || (issue.field && issue.field.getAttribute("data-field-label")) || issue.message;
  });
  toastValidation(labels.join("、") + "未完善");

  const first = issues[0];
  if (first.field && typeof first.field.focus === "function") {
    try {
      first.field.focus({ preventScroll: true });
    } catch (e) {
      first.field.focus();
    }
  }

  // 校验错误可能落在 .modal-body 滚动区之外（如「时间」排在分类网格之后）。
  // 滚动目标是 setFieldError 挂出的 .field-error 提示本身——它一定在可见表单块里；
  // 直接用 field 会踩到 #category 这类 visually-hidden 元素而滚不动。
  // focus 已用 preventScroll；这里再记录并还原页面滚动，确保不会带动整页；
  // modal-header 在 modal-body 之外，滚动不会遮住标题。
  const scroller = scope && scope.querySelector(".modal-body");
  if (scroller) {
    const page = document.scrollingElement || document.documentElement;
    const pageTop = page ? page.scrollTop : 0;
    const sr = scroller.getBoundingClientRect();
    const targets = issues.map(function (issue) {
      if (!issue.field) {
        return null;
      }
      const tip = issue.field.id
        ? scope.querySelector('.field-error[data-for="' + issue.field.id + '"]')
        : null;
      return tip || issue.field;
    });
    const offenders = targets.filter(function (target) {
      if (!target || typeof target.getBoundingClientRect !== "function") {
        return false;
      }
      const tr = target.getBoundingClientRect();
      return tr.bottom > sr.bottom || tr.top < sr.top;
    });
    // 只滚第一个落在可视区之外的错误提示；其余错误仍可手动滚动到。
    const target = offenders.length ? offenders[0] : targets[targets.length - 1];
    if (target && typeof target.scrollIntoView === "function") {
      try {
        target.scrollIntoView({ block: "center" });
      } catch (e) {
        target.scrollIntoView(true);
      }
      if (page && page.scrollTop !== pageTop) {
        page.scrollTop = pageTop;
      }
    }
  }
  return true;
}

/* ==================== 表单防呆：并发锁 + 按钮 Loading ==================== */

// 正在进行的动作：同一个 key 重复触发直接忽略，防止狂点重复提交
const pendingActions = new Set();

function lockAction(key) {
  if (pendingActions.has(key)) {
    return false;
  }
  pendingActions.add(key);
  return true;
}

function unlockAction(key) {
  pendingActions.delete(key);
}

/**
 * 按钮里的转圈：不禁用按钮（Bootstrap 的 disabled 样式会发灰），
 * 只把内容换成 Spinner + 文案；真正的防重复交给 lockAction()。
 */
function setButtonBusy(button, busy, busyText) {
  if (!button) {
    return;
  }

  if (busy) {
    if (button.dataset.idleHtml === undefined) {
      button.dataset.idleHtml = button.innerHTML;
    }
    button.classList.add("is-busy");
    button.setAttribute("aria-busy", "true");
    button.innerHTML =
      '<span class="btn-spinner" aria-hidden="true"></span><span>' +
      escapeHtml(busyText || "保存中…") +
      "</span>";
    return;
  }

  button.classList.remove("is-busy");
  button.removeAttribute("aria-busy");
  if (button.dataset.idleHtml !== undefined) {
    button.innerHTML = button.dataset.idleHtml;
    delete button.dataset.idleHtml;
  }
}

/* ==================== 表格骨架屏 / 空状态 ==================== */

const SKELETON_WIDTHS = [38, 26, 52, 34, 44, 62, 30];

function emptyStateInner(hint, title) {
  return (
    '<div class="empty-state">' +
    '<svg class="empty-icon" viewBox="0 0 64 64" fill="none" stroke="currentColor" ' +
    'stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="14" y="24" width="36" height="26" rx="6"></rect>' +
    '<path d="M22 24v-3a6 6 0 0 1 6-6h8a6 6 0 0 1 6 6v3"></path>' +
    '<circle cx="32" cy="37" r="5.5"></circle>' +
    '<path d="M32 34v6M29 37h6"></path>' +
    "</svg>" +
    '<div class="empty-title">' + (title ? escapeHtml(title) : "空空如也") + "</div>" +
    (hint ? '<div class="empty-text">' + escapeHtml(hint) + "</div>" : "") +
    "</div>"
  );
}

/** 表格里的空数据行：图标 + 暂无数据 + 一句引导 */
function emptyStateHtml(colspan, hint, title) {
  return (
    '<tr><td colspan="' + colspan + '" class="empty-cell">' + emptyStateInner(hint, title) + "</td></tr>"
  );
}

/** 非表格区域（账户卡片）的空数据块 */
function emptyBlockHtml(hint, title) {
  return '<div class="empty-block">' + emptyStateInner(hint, title) + "</div>";
}

function skeletonRowsHtml(colspan, rows) {
  let html = "";
  for (let r = 0; r < rows; r += 1) {
    let cells = "";
    for (let c = 0; c < colspan; c += 1) {
      cells +=
        '<td><span class="sk-line" style="width:' +
        SKELETON_WIDTHS[c % SKELETON_WIDTHS.length] +
        '%"></span></td>';
    }
    html += '<tr class="skeleton-row">' + cells + "</tr>";
  }
  return html;
}

/**
 * 表格加载骨架：延迟 120ms 才插入，本地接口很快时不会闪一下。
 * 返回的收尾函数：请求出错没来得及渲染时，把骨架换成失败提示，避免永远转圈。
 */
function beginTableLoad(tbody, colspan, rows) {
  if (!tbody) {
    return function () {};
  }
  const isTable = tbody.tagName === "TBODY";
  const timer = setTimeout(function () {
    tbody.innerHTML = isTable ? skeletonRowsHtml(colspan, rows || 5) : skeletonFeedHtml(rows || 5);
    tbody.setAttribute("aria-busy", "true");
  }, 120);

  return function () {
    clearTimeout(timer);
    tbody.removeAttribute("aria-busy");
    if (tbody.querySelector(".skeleton-row, .sk-feed-row")) {
      tbody.innerHTML = isTable
        ? emptyStateHtml(colspan, "数据加载失败，请稍后重试", "加载失败了")
        : feedEmptyHtml("数据加载失败，请稍后重试", "加载失败了");
    }
  };
}

/** 旧版：列表流骨架屏（不是表格） */
function skeletonFeedHtml(rows) {
  let html = "";
  for (let r = 0; r < (rows || 5); r += 1) {
    html +=
      '<div class="sk-feed-row"><span class="sk-line" style="width:12%"></span>' +
      '<span class="sk-line" style="width:46%"></span>' +
      '<span class="sk-line" style="width:22%"></span></div>';
  }
  return html;
}

function groupsSkeletonHtml() {
  let cards = "";
  for (let i = 0; i < 4; i += 1) {
    cards +=
      '<div class="account-card is-skeleton">' +
      '<span class="sk-line" style="width:55%"></span>' +
      '<span class="sk-line sk-line-lg" style="width:80%"></span>' +
      "</div>";
  }
  return (
    '<div class="account-group">' +
    '<div class="account-group-head"><span class="sk-line" style="width:80px"></span></div>' +
    '<div class="account-cards">' +
    cards +
    "</div></div>"
  );
}

/** 账户卡片区的骨架屏，收尾逻辑和表格一致 */
function beginGroupsLoad(box) {
  if (!box) {
    return function () {};
  }
  const timer = setTimeout(function () {
    box.innerHTML = groupsSkeletonHtml();
    box.setAttribute("aria-busy", "true");
  }, 120);

  return function () {
    clearTimeout(timer);
    box.removeAttribute("aria-busy");
    if (box.querySelector(".is-skeleton")) {
      box.innerHTML = emptyBlockHtml("账户加载失败，请刷新重试", "加载失败了");
    }
  };
}

/* ==================== 快捷键：弹窗内 Enter 提交 ==================== */
/* Esc 关闭由 Bootstrap 的 data-bs-keyboard 负责，这里只补「回车提交」 */

function bindEnterSubmit(modalElement, handler) {
  if (!modalElement) {
    return;
  }
  modalElement.addEventListener("keydown", function (event) {
    if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) {
      return;
    }
    const target = event.target;
    if (!target) {
      return;
    }
    const tag = String(target.tagName || "").toLowerCase();
    // 下拉框回车是选选项、textarea 回车要换行、按钮回车是它自己的事
    if (tag === "select" || tag === "textarea" || tag === "button" || tag === "a") {
      return;
    }
    event.preventDefault();
    handler();
  });
}

/** 输入 / 切换选项时，把这个字段的红框清掉 */
function bindErrorClearing(scope) {
  if (!scope) {
    return;
  }
  scope.querySelectorAll(".form-control, .form-select").forEach(function (field) {
    field.addEventListener("input", function () {
      clearFieldError(field);
    });
    field.addEventListener("change", function () {
      clearFieldError(field);
    });
  });
}

/**
 * Esc 关闭弹窗。
 * Bootstrap 只在自己身上监听 keydown，焦点还在「+ 记一笔」按钮上时收不到；
 * 这里在 document 上兜一层，保证弹窗开着时按 Esc 一定关。
 */
function bindEscClose(modalElement, instance) {
  if (!modalElement || !instance) {
    return;
  }
  document.addEventListener("keydown", function (event) {
    if (event.key !== "Escape" || event.isComposing) {
      return;
    }
    if (!modalElement.classList.contains("show")) {
      return;
    }
    event.preventDefault();
    instance.hide();
  });
}

/* ==================== 请求封装 ==================== */

// 10 秒还没回来就当超时，给用户一个明确提示，而不是让按钮一直转圈
const REQUEST_TIMEOUT_MS = 10000;
// 截图识别要等视觉模型（后端最长 45 秒），单独给更宽的超时
const SHOT_REQUEST_TIMEOUT_MS = 90000;

async function api(path, options, timeoutMs) {
  const waitMs = Number(timeoutMs) || REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = window.setTimeout(function () {
    controller.abort();
  }, waitMs);

  let response;
  try {
    response = await fetch(
      path,
      Object.assign({}, options, { signal: controller.signal })
    );
  } catch (error) {
    if (error && error.name === "AbortError") {
      throw new Error("请求超时（" + Math.round(waitMs / 1000) + " 秒），请检查网络后重试");
    }
    if (error instanceof TypeError) {
      throw new Error("网络连接失败，请确认后端服务已启动");
    }
    throw error;
  } finally {
    window.clearTimeout(timer);
  }

  let data = null;
  try {
    data = await response.json();
  } catch (error) {
    data = null;
  }
  if (!response.ok) {
    const message = (data && data.error) || "请求失败（HTTP " + response.status + "）";
    // v0.16：带上 HTTP 状态码，调用方才能区分「参数错（400）」与「功能不可用（503）」
    const failure = new Error(message);
    failure.status = response.status;
    throw failure;
  }
  return data;
}

function jsonOptions(method, body) {
  return {
    method: method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

/* ==================== 全局状态 ==================== */

const state = {
  // B7: 本页尚未成功读到服务端账单；离线冷启动只有 PWA 壳缓存时用破折号/联网提示代替零值空态。
  recordsUnloaded: true,
  categories: [],
  accountGroups: [],
  accounts: [],
  allRecords: [],
  amountHidden: false,
  detailAccount: "",
  detailRecords: [],
  reimbSummary: null,
  debtSummary: null,
  trashRecords: [],
  // v0.11 相册：带截图凭证的账目（按 id 倒序）
  albumRecords: [],
  editingId: null,
  presetAccount: "",
  // 日历：模式、当前年月、选中的某一天、日历专用的全量账单（不受账户筛选影响）
  calMode: "month",
  calYear: new Date().getFullYear(),
  calMonth: new Date().getMonth(),
  calSelectedDate: "",
  calendarRecords: [],
  // v0.06.2：全局搜索词、通知缓存、预算上限（预算同步存 localStorage）
  searchQuery: "",
  notifications: [],
  budget: DEFAULT_BUDGET,
  // 详情弹窗当前展示的账单 id，编辑 / 删除都以它为准
  detailRecordId: null,
  // v0.06.3：账单列表分页（0 = 不分页）与滚动加载进度
  pageSize: 20,
  pageIndex: 1,
  renderedCount: INFINITE_STEP,
  // v0.07：通讯录与当前选中的联系人
  contacts: [],
  selectedContactId: null,
  // v0.11.6：账户行内编辑 / 批量管理状态
  editingAccount: "",
  batchMode: "",
  batchRecordIds: [],
  batchAccountNames: [],
  /*
   * v0.13.1「双清单」——编辑态专用的临时分类清单。
   *
   * 为什么需要：分类被停用后就不在 state.categories 里了，但历史账单的 category_id
   * 仍然指向它（D19）。编辑这种账单时如果找不到分类就静默跳过，浏览器会把
   * <select> 回落到第一个选项（餐饮），用户不改任何字段点保存 → 分类被悄悄改掉。
   *
   * 所以编辑态额外维护这一个扁平清单，只装「账单自带的、但正式树里没有的分类」，
   * 由账单字段（category / category_parent / category_parent_id）零请求合成。
   * 它**只在 isEditingRecord() 为真时被 categorySource() 读取**，
   * 新增记账、批量改分类、分类管理树、父级下拉一律不读它 —— 停用分类不会漏进新增场景。
   */
  recordOnlyCategories: [],
  // v0.13.3：投资账户双视图看板（会话态）。activeTab 只记 holdings / ledger，
  // 默认 holdings（持仓）；每次打开投资账户沿用会话内上一次停留的视图。
  invest: { accountName: "", activeTab: "holdings" },
  // v0.14.0：设置弹窗「帮助与反馈」内容缓存（GET /api/help），null = 还没拉到
  help: null,
  // v0.14.0：当前登录用户（反馈提交自动带 email / uid / nickname，缺失时再兜底拉 /api/auth/me）
  user: null,
};

let recordModal = null;
let accountModal = null;
let categoryModal = null;
let recordDetailModal = null;
let albumModal = null;
let imagePreviewModal = null;

/* ==================== 金额 / 公式 ==================== */

function looksLikeFormula(text) {
  return /[+\-*/()%^]/.test(text);
}

/* v0.17.1：第三方重库按需加载 —— math.min.js（约 660 KB）只在金额框写算式时才需要，
 * 首次用到再注入，首屏不再白下；加载失败保持原有提示，不影响普通数字记账。 */
const zhzScriptPromises = {};
window.__zhzLoadScript = function (src) {
  if (zhzScriptPromises[src]) {
    return zhzScriptPromises[src];
  }
  zhzScriptPromises[src] = new Promise(function (resolve, reject) {
    const el = document.createElement("script");
    el.src = src;
    el.async = true;
    el.onload = function () {
      resolve();
    };
    el.onerror = function () {
      delete zhzScriptPromises[src];
      if (el.parentNode) {
        el.parentNode.removeChild(el);
      }
      reject(new Error("script load failed: " + src));
    };
    document.head.appendChild(el);
  });
  return zhzScriptPromises[src];
};

let mathLibPromise = null;
let mathHintLoadFailed = false;
function ensureMathLib() {
  if (window.math) {
    return Promise.resolve(window.math);
  }
  if (!mathLibPromise) {
    mathLibPromise = window.__zhzLoadScript("/static/vendor/math.min.js").then(
      function () {
        if (window.math) {
          return window.math;
        }
        mathLibPromise = null;
        throw new Error("math lib missing");
      },
      function (error) {
        mathLibPromise = null;
        throw error;
      }
    );
  }
  return mathLibPromise;
}

/* v0.17.2（性能）：首页图表改用轻量 Canvas 迷你图表（static/mini-charts-v039.js），
 * 真正的 ECharts（约 1 MB）不再同步加载；只有图表页 / 投资 K 线 / 其它按需页面
 * 才通过 ensureEcharts() 动态注入，首屏省下解析与常驻内存。 */
let echartsPromise = null;
window.ensureEcharts = function () {
  if (window.echarts) {
    return Promise.resolve(window.echarts);
  }
  if (!echartsPromise) {
    echartsPromise = window.__zhzLoadScript("/static/vendor/echarts.min.js").then(
      function () {
        if (window.echarts) {
          try {
            window.dispatchEvent(new CustomEvent("echarts-ready"));
          } catch (error) {
            /* 老浏览器不支持 CustomEvent 时忽略 */
          }
          return window.echarts;
        }
        echartsPromise = null;
        throw new Error("echarts lib missing");
      },
      function (error) {
        echartsPromise = null;
        throw error;
      }
    );
  }
  return echartsPromise;
};

/**
 * 把金额框里的文字变成数字。
 * - 纯数字：直接用 Number，不经过 math.js（省得把 0.1+0.2 的浮点尾巴带进来）
 * - 算式：交给 math.js 算，算不出来就报错，绝不 eval
 */
function amountFromInput(raw) {
  const text = String(raw === null || raw === undefined ? "" : raw).trim();
  if (!text) {
    return { ok: false, message: "请填写金额" };
  }

  if (/^\d+(\.\d+)?$/.test(text)) {
    const value = Number(text);
    if (!Number.isFinite(value)) {
      return { ok: false, message: "金额不是合法数字" };
    }
    if (value <= 0) {
      return { ok: false, message: "金额必须大于 0" };
    }
    return { ok: true, value: cents(value), formula: "" };
  }

  if (!window.math) {
    return { ok: false, message: "计算库没加载成功，请刷新页面再试" };
  }

  let result = null;
  try {
    result = window.math.evaluate(text);
  } catch (error) {
    return { ok: false, message: "公式不完整，请把算式写完整" };
  }

  if (typeof result !== "number" || !Number.isFinite(result)) {
    return { ok: false, message: "公式算不出有效数字，请检查算式" };
  }
  if (result <= 0) {
    return { ok: false, message: "公式结果必须大于 0" };
  }
  return { ok: true, value: cents(result), formula: text };
}

function updateAmountHint() {
  const hint = $("amount-hint");
  if (!hint) {
    return;
  }
  const text = String($("amount").value || "").trim();

  // 空、纯数字、不带运算符：都不用打扰用户
  if (!text || !looksLikeFormula(text)) {
    hint.textContent = "";
    return;
  }

  // v0.17.1：公式库按需加载；还没到位就先拉库，加载完成自动补算一次提示
  if (!window.math) {
    hint.textContent = "";
    if (!mathHintLoadFailed) {
      ensureMathLib().then(
        function () {
          updateAmountHint();
        },
        function () {
          mathHintLoadFailed = true;
        }
      );
    }
    return;
  }

  // 边输边算：只有真的算出一个有效数字才显示「= ¥55.50」
  // 算不出来（25+ 这种还没输完、括号没闭合、写错了）就保持安静，
  // 真正的拦截放在 saveRecord() 里，用 Toast 提示。
  const value = evaluateQuietly(text);
  if (value === null) {
    hint.textContent = "";
    return;
  }
  hint.textContent = "= " + money(value);
}

/**
 * 静默求值：算不出来、结果不是数字、结果 <= 0 都返回 null，不产生任何提示。
 */
function evaluateQuietly(text) {
  if (!window.math) {
    return null;
  }
  let result = null;
  try {
    result = window.math.evaluate(text);
  } catch (error) {
    return null;
  }
  if (typeof result !== "number" || !Number.isFinite(result) || result <= 0) {
    return null;
  }
  return cents(result);
}

/* ==================== 类型（支出 / 收入 / 转账） ==================== */

function currentType() {
  const checked = document.querySelector('input[name="record-type"]:checked');
  return checked ? checked.value : "expense";
}

function setType(type) {
  const target = $("type-" + (type || "expense"));
  if (target) {
    target.checked = true;
  }
  applyTypeUi();
}

function isTransferType() {
  return currentType() === "transfer";
}

function isDebtType() {
  return currentType() === "debt";
}

function applyTypeUi() {
  const transfer = isTransferType();
  const debt = isDebtType();

  // 转账、借贷都没有分类概念：分类整块藏起来
  $("category-col").classList.toggle("d-none", transfer || debt);
  $("to-account-wrap").classList.toggle("d-none", !transfer);
  $("fee-wrap").classList.toggle("d-none", !transfer);
  $("contact-col").classList.toggle("d-none", !debt);
  $("debt-direction-wrap").classList.toggle("d-none", !debt);
  $("debt-due-wrap").classList.toggle("d-none", !debt);
  $("debt-interest-wrap").classList.toggle("d-none", !debt);
  $("debt-voucher-wrap").classList.toggle("d-none", !debt);
  // debts 表没有备注字段，借贷模式不显示备注，免得填了却没处存
  $("note-col").classList.toggle("d-none", debt);
  $("record-reimb-col").hidden = currentType() !== "expense" || Boolean(state.editingId);

  let label = "账户";
  if (transfer) {
    label = "转出账户";
  } else if (debt) {
    label = "资金账户";
  }
  $("account-label").innerHTML = label + REQ_MARK;

  // 切类型时把被藏起来那一组的红框清掉，免得下次显示还挂着旧错误
  if (transfer) {
    clearFieldError($("category"));
  } else {
    clearFieldError($("to-account"));
    clearFieldError($("fee"));
  }
  if (debt) {
    clearFieldError($("category"));
    fillContactSelect();
  }

  updateSubCategoryVisibility();
  // v0.13：支出/收入切换后网格跟着刷新（转账/借贷整块隐藏）
  hideCategoryFlyout();
  renderCategoryGrid();
  // v0.16.3（B3-04）：最近分类按收支类型隔离，类型一变就要重画（转账/借贷直接隐藏）
  renderRecentCategories();
}

/* ==================== 分类 ==================== */

/** 是否处于「编辑已有账单」态：新增态一律 false，临时分类清单因此永不参与渲染 */
function isEditingRecord() {
  return state.editingId !== null && state.editingId !== undefined && state.editingId !== "";
}

/**
 * 编辑态参与渲染的分类树 = 正式树 + 临时停用节点（按 parent_id 挂载）。
 * 每次调用现拼，绝不改动 state.categories 本体，所以新增场景完全不受影响。
 */
function editCategoryTree() {
  const base = state.categories.map(function (top) {
    return {
      id: top.id,
      name: top.name,
      type: top.type,
      parent_id: null,
      is_disabled: !!top.is_disabled,
      children: top.children.slice(),
    };
  });
  state.recordOnlyCategories.forEach(function (node) {
    if (node.parent_id === null || node.parent_id === undefined) {
      const exists = base.some(function (top) {
        return Number(top.id) === Number(node.id);
      });
      if (!exists) {
        base.push({
          id: node.id,
          name: node.name,
          type: node.type,
          parent_id: null,
          is_disabled: true,
          children: [],
        });
      }
      return;
    }
    const parent = base.filter(function (top) {
      return Number(top.id) === Number(node.parent_id);
    })[0];
    if (parent) {
      parent.children.push(node);
      return;
    }
    // 父级也停用了：连父级一起合成一个顶层节点，否则二级分类无处可挂
    base.push({
      id: node.parent_id,
      name: node.parent_name || node.name,
      type: node.type,
      parent_id: null,
      is_disabled: true,
      children: [node],
    });
  });
  return base;
}

/**
 * 分类渲染/查询的唯一入口。
 * 新增态 → 只给正式分类；编辑态 → 正式分类 + 临时停用节点。
 */
function categorySource() {
  if (!isEditingRecord() || !state.recordOnlyCategories.length) {
    return state.categories;
  }
  return editCategoryTree();
}

function findCategory(categoryId) {
  const id = Number(categoryId);
  const source = categorySource();
  for (let i = 0; i < source.length; i += 1) {
    const top = source[i];
    if (Number(top.id) === id) {
      return { node: top, parent: null };
    }
    for (let j = 0; j < top.children.length; j += 1) {
      if (Number(top.children[j].id) === id) {
        return { node: top.children[j], parent: top };
      }
    }
  }
  return null;
}

function childrenOf(parentId) {
  const id = Number(parentId);
  const source = categorySource();
  for (let i = 0; i < source.length; i += 1) {
    if (Number(source[i].id) === id) {
      return source[i].children;
    }
  }
  return [];
}

function fillCategoryParent(selectedId) {
  const select = $("category");
  if (!select) {
    return;
  }
  const source = categorySource();
  select.innerHTML = "";

  source.forEach(function (top) {
    const option = document.createElement("option");
    option.value = String(top.id);
    option.textContent = top.is_disabled ? top.name + "（已停用）" : top.name;
    select.appendChild(option);
  });

  if (selectedId === undefined || selectedId === null || selectedId === "") {
    return;
  }
  // v0.13.1：必须显式赋值。原来只重建 <option> 不赋值，浏览器默认选第一项，
  // 于是「编辑一张挂在停用分类上的账单」会被悄悄改成餐饮。
  const want = String(selectedId);
  select.value = want;
  if (select.value !== want) {
    // 兜底：万一目标 option 不在列表里（数据异常），补一个并强制选中，绝不留在首项
    const known = source.filter(function (top) {
      return String(top.id) === want;
    })[0];
    const fallback = document.createElement("option");
    fallback.value = want;
    fallback.textContent = known ? known.name : "已停用的分类";
    select.appendChild(fallback);
    select.value = want;
  }
}

function fillCategoryChild(parentId, selectedChildId) {
  const select = $("sub-category");
  const wrap = $("sub-category-wrap");
  select.innerHTML = "";

  const children = childrenOf(parentId);
  if (!children.length) {
    wrap.classList.add("d-none");
    updateSubCategoryVisibility();
    return;
  }

  // 空值表示「就记在一级分类上」，不一定非要选二级
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "不细分（记在 " + categoryNameOf(parentId) + "）";
  select.appendChild(placeholder);

  children.forEach(function (child) {
    const option = document.createElement("option");
    option.value = String(child.id);
    option.textContent = child.is_disabled ? child.name + "（已停用）" : child.name;
    select.appendChild(option);
  });

  if (selectedChildId !== undefined && selectedChildId !== null && selectedChildId !== "") {
    // v0.13.1：同样要显式赋值 + 校验，避免浏览器回落到「不细分」
    const want = String(selectedChildId);
    select.value = want;
    if (select.value !== want) {
      const known = children.filter(function (child) {
        return String(child.id) === want;
      })[0];
      const fallback = document.createElement("option");
      fallback.value = want;
      fallback.textContent = known ? known.name : "已停用的分类";
      select.appendChild(fallback);
      select.value = want;
    }
  }

  updateSubCategoryVisibility();
}

function categoryNameOf(categoryId) {
  const found = findCategory(categoryId);
  return found ? found.node.name : "";
}

function updateSubCategoryVisibility() {
  const wrap = $("sub-category-wrap");
  const select = $("sub-category");
  const hasChildren = select.options.length > 0;
  wrap.classList.toggle("d-none", isTransferType() || isDebtType() || !hasChildren);
}

function selectedCategoryId() {
  if (isTransferType() || isDebtType()) {
    return null;
  }
  const child = $("sub-category");
  const wrap = $("sub-category-wrap");
  if (child && !wrap.classList.contains("d-none") && child.value) {
    return Number(child.value);
  }
  const parent = $("category");
  return parent && parent.value ? Number(parent.value) : null;
}


/* ==================== v0.13 可视化分类网格 ==================== */

/** 当前选中的一级分类 id（二级选中时回溯到父级） */
function selectedTopCategoryId() {
  const selected = selectedCategoryId();
  const found = findCategory(selected);
  if (!found) {
    return null;
  }
  return found.parent ? Number(found.parent.id) : Number(found.node.id);
}

function updateCategoryHint() {
  const hint = $("category-hint");
  if (!hint) {
    return;
  }
  const found = findCategory(selectedCategoryId());
  if (!found) {
    hint.textContent = "请选择分类";
    hint.classList.remove("is-picked");
    return;
  }
  hint.textContent = found.parent
    ? "已选：" + found.parent.name + " / " + found.node.name
    : "已选：" + found.node.name;
  hint.classList.add("is-picked");
}

function hideCategoryFlyout() {
  const flyout = $("category-flyout");
  if (flyout) {
    flyout.classList.add("d-none");
    flyout.removeAttribute("data-parent-id");
  }
}

/** 网格：大图标 + 名称；有二级的分类右上角带数量角标 */
function renderCategoryGrid() {
  const grid = $("category-grid");
  if (!grid) {
    return;
  }
  if (isTransferType() || isDebtType()) {
    hideCategoryFlyout();
    return;
  }
  const income = currentType() === "income";
  grid.dataset.type = income ? "income" : "expense";
  const wantType = income ? "income" : "expense";
  const categories = categorySource().filter(top => (top.type || "expense") === wantType);
  const selected = findCategory(selectedCategoryId());
  if (!selected || ((selected.parent || selected.node).type || "expense") !== wantType) {
    const first = categories.find(top => !top.is_disabled);
    $("category").value = first ? String(first.id) : "";
    fillCategoryChild($("category").value, "");
  }
  const topId = selectedTopCategoryId();
  grid.innerHTML = categories
    .map(function (top) {
      const active = Number(top.id) === Number(topId);
      const disabled = !!top.is_disabled;
      return (
        '<button type="button" class="cat-item' +
        (active ? " is-active" : "") +
        (disabled ? " is-disabled" : "") +
        '" data-cat-id="' +
        top.id +
        '" role="option" aria-selected="' +
        (active ? "true" : "false") +
        '">' +
        '<span class="cat-item-icon">' +
        entityIconHtml("category", top.name, 42) +
        "</span>" +
        '<span class="cat-item-name">' +
        escapeHtml(top.name) +
        "</span>" +
        (disabled ? '<span class="cat-item-disabled">已停用</span>' : "") +
        (top.children.length
          ? '<span class="cat-item-more">' + top.children.length + "</span>"
          : "") +
        "</button>"
      );
    })
    .join("");
  updateCategoryHint();
  if (!categories.length) {
    const hint = $("category-hint");
    hint.classList.remove("is-picked");
    hint.textContent = categoriesRequest ? "正在加载分类…" : navigator.onLine ? "暂无可用分类，" : "离线时无法加载分类";
    if (!categoriesRequest && navigator.onLine) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "category-retry";
      retry.textContent = "重新加载";
      retry.addEventListener("click", () => loadCategories().catch(error => toast(error.message, "error")));
      hint.appendChild(retry);
    }
  }
}

/** 只切换选中样式，不重建节点（重建会把当前 click 的 target 摘掉） */
function syncCategoryGridSelection() {
  const grid = $("category-grid");
  if (!grid) {
    return;
  }
  const topId = selectedTopCategoryId();
  Array.prototype.forEach.call(grid.querySelectorAll(".cat-item"), function (item) {
    const active = Number(item.getAttribute("data-cat-id")) === Number(topId);
    item.classList.toggle("is-active", active);
    item.setAttribute("aria-selected", active ? "true" : "false");
  });
  updateCategoryHint();
}

function positionCategoryFlyout(itemElement) {
  const flyout = $("category-flyout");
  const picker = $("cat-picker");
  if (!flyout || !picker) {
    return;
  }
  const item = itemElement || picker.querySelector(".cat-item.is-active");
  if (!item) {
    return;
  }
  // 右侧空间不够就贴到下方，避免小屏被弹窗裁掉
  const roomRight = picker.clientWidth - (item.offsetLeft + item.offsetWidth);
  const below = roomRight < 220;
  flyout.classList.toggle("is-below", below);
  if (below) {
    flyout.style.left = Math.max(0, Math.min(item.offsetLeft, picker.clientWidth - 232)) + "px";
    flyout.style.top = item.offsetTop + item.offsetHeight + 8 + "px";
  } else {
    flyout.style.left = item.offsetLeft + item.offsetWidth + 10 + "px";
    flyout.style.top = Math.max(0, item.offsetTop - 6) + "px";
  }
}

function openCategoryFlyout(topId, itemElement) {
  const flyout = $("category-flyout");
  const list = $("category-flyout-list");
  const title = $("category-flyout-title");
  const children = childrenOf(topId);
  if (!flyout || !list || !children.length) {
    hideCategoryFlyout();
    return;
  }
  if (title) {
    title.textContent = categoryNameOf(topId) + " 的二级分类";
  }
  const currentChild = $("sub-category") ? $("sub-category").value : "";
  list.innerHTML = children
    .map(function (child) {
      const disabled = !!child.is_disabled;
      return (
        '<button type="button" class="cat-flyout-item' +
        (String(currentChild) === String(child.id) ? " is-active" : "") +
        (disabled ? " is-disabled" : "") +
        '" data-cat-child="' +
        child.id +
        '">' +
        // v0.15.3：二级项左侧 22px 图标，与一级网格同一套 entity 图标（用户自定义图优先）
        '<span class="cat-flyout-icon">' +
        entityIconHtml("category", child.name, 22) +
        "</span>" +
        '<span class="cat-flyout-name">' +
        escapeHtml(child.name) +
        "</span>" +
        (disabled ? '<span class="cat-item-disabled">已停用</span>' : "") +
        "</button>"
      );
    })
    .join("");
  // 「不细分」是控制项不是分类，但为视觉整齐也补一个图标（只补一次，避免重复插入）
  const skipButton = $("category-flyout-skip");
  if (skipButton && skipButton.dataset.iconized !== "1") {
    skipButton.insertAdjacentHTML(
      "afterbegin",
      '<span class="cat-flyout-icon">' + entityIconHtml("category", "不细分", 22) + "</span>"
    );
    skipButton.dataset.iconized = "1";
  }
  flyout.dataset.parentId = String(topId);
  flyout.classList.remove("d-none");
  positionCategoryFlyout(itemElement);
}

/** 点一级分类：立刻选中它（默认就记在一级上），有二级才再弹小卡片让用户可选 */
function selectTopCategory(topId, itemElement) {
  const select = $("category");
  if (!select) {
    return;
  }
  select.value = String(topId);
  fillCategoryChild(topId, "");
  const childSelect = $("sub-category");
  if (childSelect) {
    childSelect.value = "";
  }
  clearFieldError(select);
  syncCategoryGridSelection();
  openCategoryFlyout(topId, (itemElement || document.querySelector(".cat-item.is-active")));
}

function selectChildCategory(childId) {
  const childSelect = $("sub-category");
  const parentSelect = $("category");
  const found = findCategory(childId);
  if (!childSelect || !parentSelect || !found || !found.parent) {
    return;
  }
  parentSelect.value = String(found.parent.id);
  fillCategoryChild(found.parent.id, childId);
  childSelect.value = String(childId);
  const list = $("category-flyout-list");
  if (list) {
    Array.prototype.forEach.call(list.querySelectorAll("[data-cat-child]"), function (button) {
      button.classList.toggle(
        "is-active",
        Number(button.getAttribute("data-cat-child")) === Number(childId)
      );
    });
  }
  syncCategoryGridSelection();
  // 选完二级让浮层让位，不挡下面的金额/账户
  window.setTimeout(hideCategoryFlyout, 220);
}

function bindCategoryPicker() {
  const grid = $("category-grid");
  if (!grid || grid.dataset.bound === "1") {
    return;
  }
  grid.dataset.bound = "1";
  grid.addEventListener("click", function (event) {
    const item = event.target.closest(".cat-item");
    if (!item) {
      return;
    }
    selectTopCategory(Number(item.getAttribute("data-cat-id")), item);
  });

  const list = $("category-flyout-list");
  if (list) {
    list.addEventListener("click", function (event) {
      const button = event.target.closest("[data-cat-child]");
      if (!button) {
        return;
      }
      selectChildCategory(Number(button.getAttribute("data-cat-child")));
    });
  }

  // 「不细分」= 清空二级，只记在一级分类上
  const skip = $("category-flyout-skip");
  if (skip) {
    skip.addEventListener("click", function () {
      const childSelect = $("sub-category");
      if (childSelect) {
        childSelect.value = "";
      }
      updateCategoryHint();
      hideCategoryFlyout();
    });
  }

  // 点别处收起浮层；弹窗关闭也收起
  document.addEventListener("click", function (event) {
    const picker = $("cat-picker");
    if (!picker || !document.documentElement.contains(event.target)) {
      return;
    }
    if (!picker.contains(event.target)) {
      hideCategoryFlyout();
    }
  });
  const modalElement = $("record-modal");
  if (modalElement) {
    modalElement.addEventListener("hidden.bs.modal", hideCategoryFlyout);
  }
}

function categoryLabel(record) {
  if (record.type === "transfer") {
    return escapeHtml(record.account) + " → " + escapeHtml(record.to_account);
  }
  const name = escapeHtml(record.category || "");
  if (record.category_parent) {
    return escapeHtml(record.category_parent) + " / " + name;
  }
  return name;
}

function countRecordsByCategory() {
  const counts = {};
  state.allRecords.forEach(function (record) {
    if (record.category_id === null || record.category_id === undefined) {
      return;
    }
    const key = String(record.category_id);
    counts[key] = (counts[key] || 0) + 1;
  });
  return counts;
}

/**
 * 把一份分类树落到 state 上并重画所有依赖视图。
 * 合并接口会返回最新完整树，直接喂进来即可，不用前端自己拼装。
 */
function applyCategoryTree(tree) {
  state.categories = Array.isArray(tree) ? tree : [];

  fillCategoryParent($("category").value ? Number($("category").value) : null);
  fillCategoryChild($("category").value, $("sub-category").value);

  // 分类管理弹窗里的「父级」下拉
  const parentSelect = $("new-category-parent");
  const keep = parentSelect.value;
  parentSelect.innerHTML = '<option value="">作为一级分类</option>';
  state.categories.forEach(function (top) {
    const option = document.createElement("option");
    option.value = String(top.id);
    option.textContent = top.name;
    parentSelect.appendChild(option);
  });
  parentSelect.value = keep;

  renderCategoryTree();
  renderCategoryGrid();
  // v0.18：预览分类网格（约 240 节点）属于设置弹窗内部，弹窗未打开时不构建
  if (settingsModalVisible()) {
    renderPreviewCategoryGrid();
  } else {
    iconSettingsDirty = true;
  }
}

let categoriesRequest = null;
function loadCategories() {
  if (!navigator.onLine) return Promise.resolve();
  if (!categoriesRequest) {
    categoriesRequest = api("/api/categories")
      .then(data => applyCategoryTree(data.categories || []))
      .finally(function () {
        categoriesRequest = null;
        renderCategoryGrid();
      });
    renderCategoryGrid();
  }
  return categoriesRequest;
}

/* v0.18：分类管理树有 1600+ 节点，弹窗默认隐藏，首屏不再构建；
   数据变更时只记脏标记，等分类管理弹窗真正打开（show.bs.modal）再一次性渲染。 */
let categoryTreeDirty = true;
function categoryModalVisible() {
  const modal = $("category-modal");
  return !!(modal && modal.classList.contains("show"));
}

function renderCategoryTree(force) {
  const list = $("category-tree");
  if (!list) {
    return;
  }
  if (!force && !categoryModalVisible()) {
    categoryTreeDirty = true;
    return;
  }
  categoryTreeDirty = false;
  const counts = countRecordsByCategory();
  list.innerHTML = "";

  state.categories.forEach(function (top) {
    const item = document.createElement("li");
    item.setAttribute("data-category-id", String(top.id));
    item.innerHTML =
      categoryRowHtml(top, counts, true) +
      (top.children.length
        ? '<ul class="category-sub" data-parent-id="' +
          top.id +
          '">' +
          top.children
            .map(function (child) {
              return (
                '<li data-category-id="' +
                child.id +
                '">' +
                categoryRowHtml(child, counts, false) +
                "</li>"
              );
            })
            .join("") +
          "</ul>"
        : "");
    list.appendChild(item);
  });

  if (!state.categories.length) {
    list.innerHTML = '<li class="empty-cell">还没有分类</li>';
    return;
  }

  // 一级分类树与每个二级分组都是独立拖拽区，顺序只在自己内部调换
  list.setAttribute("data-parent-id", "");
  initCategorySortable();
}

function categoryRowHtml(category, counts, isTop) {
  const used = counts[String(category.id)] || 0;
  const tag = used ? '<span class="tag-count">' + used + " 笔</span>" : "";
  const disabled = !!category.is_disabled;
  const id = String(category.id);
  // v0.13.1：停用 / 恢复（切换）+ 合并 + 删除，统一收在右侧操作区，标题区可伸缩不被挤
  const toggleLabel = disabled ? "恢复" : "停用";
  const actions =
    '<span class="category-actions">' +
    '<button class="cat-op" type="button" data-toggle-disabled="' +
    id +
    '" data-disabled="' +
    (disabled ? "1" : "0") +
    '">' +
    toggleLabel +
    "</button>" +
    (disabled
      ? ""
      : '<button class="cat-op" type="button" data-merge-category="' + id + '">合并</button>') +
    '<button class="cat-del" type="button" data-del-category="' + id + '">删除</button>' +
    "</span>";
  return (
    '<div class="category-row' + (disabled ? " is-disabled" : "") + '">' +
    '<span class="drag-handle" title="按住拖动排序" aria-hidden="true">⋮⋮</span>' +
    '<span class="category-icon">' +
    entityIconHtml("category", category.name, 22) +
    "</span>" +
    '<span class="category-name">' +
    escapeHtml(category.name) +
    "</span>" +
    (category.type === "income"
      ? '<span class="category-tip" style="background:var(--color-income-soft);color:var(--color-income-strong);">收入</span>'
      : '<span class="category-tip" style="background:var(--color-expense-soft);color:var(--color-expense-strong);">支出</span>') +
    (isTop ? "" : '<span class="category-tip">二级</span>') +
    (disabled ? '<span class="cat-disabled-tag">已停用</span>' : "") +
    tag +
    actions +
    "</div>"
  );
}

/* ---------- 拖拽排序（Sortable） ---------- */

// key -> Sortable 实例：重绘列表前先销毁旧的，否则同一节点会叠出一堆监听
const sortableInstances = {};

function mountSortable(key, element, options) {
  if (sortableInstances[key]) {
    sortableInstances[key].destroy();
    delete sortableInstances[key];
  }
  if (!element || typeof Sortable === "undefined") {
    return;
  }
  sortableInstances[key] = new Sortable(element, options);
}

/** 分类拖完立即写回后端；失败就重新加载，把 DOM 拉回真实顺序 */
function saveCategoryOrder(container, parentId) {
  const ids = Array.prototype.slice
    .call(container.querySelectorAll(":scope > li[data-category-id]"))
    .map(function (item) {
      return Number(item.getAttribute("data-category-id"));
    });
  api(
    "/api/categories/order",
    jsonOptions("PUT", { ids: ids, parent_id: parentId || null })
  )
    .then(function () {
      toast("分类顺序已保存", "success");
    })
    .catch(function (error) {
      toast(error.message, "error");
    })
    .then(function () {
      return loadCategories();
    });
}

function initCategorySortable() {
  const list = $("category-tree");
  if (!list) {
    return;
  }

  mountSortable("categories-top", list, {
    handle: ".drag-handle",
    animation: 150,
    ghostClass: "sortable-ghost",
    chosenClass: "sortable-chosen",
    onEnd: function (event) {
      saveCategoryOrder(event.to, null);
    },
  });

  Array.prototype.forEach.call(
    list.querySelectorAll("ul.category-sub"),
    function (subList) {
      const parentId = Number(subList.getAttribute("data-parent-id"));
      mountSortable("categories-" + parentId, subList, {
        handle: ".drag-handle",
        animation: 150,
        ghostClass: "sortable-ghost",
        chosenClass: "sortable-chosen",
        onEnd: function (event) {
          saveCategoryOrder(event.to, parentId);
        },
      });
    }
  );
}

/* ---------- 账户弹窗里的排序列表 ---------- */

function renderAccountSortList() {
  const list = $("account-sort-list");
  if (!list) {
    return;
  }

  if (!state.accounts.length) {
    list.innerHTML = '<li class="empty-cell">还没有账户</li>';
    return;
  }

  list.innerHTML = state.accounts
    .map(function (account) {
      return (
        '<li class="account-sort-item" data-account-name="' +
        escapeHtml(account.name) +
        '">' +
        '<span class="drag-handle" title="按住拖动排序" aria-hidden="true">⋮⋮</span>' +
        '<span class="account-sort-name">' +
        escapeHtml(account.name) +
        "</span>" +
        '<span class="account-sort-group">' +
        escapeHtml(account.group_name || "资金账户") +
        "</span>" +
        "</li>"
      );
    })
    .join("");

  mountSortable("account-sort", list, {
    handle: ".drag-handle",
    animation: 150,
    ghostClass: "sortable-ghost",
    chosenClass: "sortable-chosen",
    onEnd: function (event) {
      const names = Array.prototype.slice
        .call(event.to.querySelectorAll(":scope > li[data-account-name]"))
        .map(function (item) {
          return item.getAttribute("data-account-name");
        });
      api("/api/accounts/order", jsonOptions("PUT", { names: names }))
        .then(function () {
          toast("账户顺序已保存", "success");
        })
        .catch(function (error) {
          toast(error.message, "error");
        })
        .then(function () {
          return refresh();
        });
    },
  });
}

/* ==================== 账户 ==================== */

function accountOptionsHtml(selectedName) {
  // 按大类用 <optgroup> 分组，避免 8 个账户平铺在一起看花眼
  return state.accountGroups
    .map(function (group) {
      const inner = group.accounts
        .map(function (account) {
          const selected = account.name === selectedName ? " selected" : "";
          return (
            '<option value="' +
            escapeHtml(account.name) +
            '"' +
            selected +
            ">" +
            escapeHtml(account.name) +
            "（" +
            money(account.balance) +
            "）</option>"
          );
        })
        .join("");
      if (!inner) {
        return "";
      }
      return '<optgroup label="' + escapeHtml(group.name) + '">' + inner + "</optgroup>";
    })
    .join("");
}

function fillAccountSelects() {
  const accountSelect = $("account");
  const keepAccount = accountSelect.value;
  accountSelect.innerHTML = accountOptionsHtml(keepAccount);

  // 筛选框多一个「全部账户」，并且不显示余额，免得下拉太宽
  const filter = $("filter-account");
  const keepFilter = filter.value;
  const plainOptions = state.accountGroups
    .map(function (group) {
      const inner = group.accounts
        .map(function (account) {
          return '<option value="' + escapeHtml(account.name) + '">' + escapeHtml(account.name) + "</option>";
        })
        .join("");
      if (!inner) {
        return "";
      }
      return '<optgroup label="' + escapeHtml(group.name) + '">' + inner + "</optgroup>";
    })
    .join("");
  filter.innerHTML = '<option value="">全部账户</option>' + plainOptions;
  filter.value = keepFilter;

  // 转入账户：全量账户，默认挑一个和转出账户不同的
  const toAccount = $("to-account");
  const keepTo = toAccount.value;
  toAccount.innerHTML = accountOptionsHtml(keepTo);
  if (!toAccount.value && state.accounts.length) {
    const firstOther = state.accounts.find(function (account) {
      return account.name !== accountSelect.value;
    });
    if (firstOther) {
      toAccount.value = firstOther.name;
    }
  }
}

/** 平台色：常见账户用品牌色，其余按名字哈希取色 */
const ACCOUNT_TONES = {
  现金: "#0ea5e9",
  支付宝: "#1677ff",
  微信: "#07c160",
  银行卡: "#f59e0b",
  信用卡: "#ef4444",
  花呗: "#8b5cf6",
  借呗: "#10b981",
  云闪付: "#e11d48",
};

function accountTone(name) {
  const key = String(name || "");
  if (ACCOUNT_TONES[key]) {
    return ACCOUNT_TONES[key];
  }
  const palette = ["#0ea5e9", "#1677ff", "#07c160", "#f59e0b", "#ef4444", "#8b5cf6", "#10b981", "#e11d48", "#64748b"];
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return palette[hash % palette.length];
}

/* ---------- v0.13.1 Step4-2：账户分组折叠 ---------- */

// 分组标题右侧的折叠箭头（内联 SVG，展开朝下、收起转 -90°）
const ACCOUNT_GROUP_CHEVRON =
  '<span class="account-group-chevron" aria-hidden="true">' +
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" ' +
  'stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="m6 9 6 6 6-6"></path>' +
  "</svg></span>";

/**
 * v0.13.1：分组折叠 key 一律由「分组名」派生，不能用数组下标，
 * 否则排序/增删账户导致顺序变化时状态会串到别的分组上。
 * @param {string} name 分组名
 * @returns {string} 稳定的 localStorage key
 */
function accountGroupKey(name) {
  const raw = String(name === null || name === undefined ? "" : name).trim();
  return raw || "未分组";
}

/**
 * v0.13.1：分组标题的悬浮提示文案
 * @param {string} name 分组名
 * @param {boolean} collapsed 是否处于收起状态
 * @returns {string} 中文提示
 */
function accountGroupTitle(name, collapsed) {
  return (collapsed ? "展开分组：" : "收起分组：") + String(name || "");
}

/**
 * v0.13.1：把折叠状态写回 DOM（只切 class 与 aria，不整体重绘），
 * 这样 class 变化才能吃到 CSS 过渡。
 * @param {HTMLElement|null} groupEl .account-group 容器
 * @param {boolean} collapsed 是否收起
 */
function applyAccountGroupCollapse(groupEl, collapsed) {
  if (!groupEl) {
    return;
  }
  const next = Boolean(collapsed);
  groupEl.classList.toggle("is-collapsed", next);

  const wrap = groupEl.querySelector(".account-collapse-wrap");
  if (wrap) {
    wrap.classList.toggle("is-collapsed", next);
  }

  const head = groupEl.querySelector(".account-group-head");
  if (head) {
    const name = groupEl.getAttribute("data-group-name") || "";
    head.setAttribute("aria-expanded", next ? "false" : "true");
    head.setAttribute("title", accountGroupTitle(name, next));
  }
}

/**
 * v0.13.1：点击 / 键盘触发某一分组的折叠切换，
 * 状态通过 toggleAccountCollapse 落到「按用户隔离」的 localStorage。
 * @param {HTMLElement|null} head .account-group-head 节点
 */
function toggleAccountGroup(head) {
  if (!head) {
    return;
  }
  const key = head.getAttribute("data-group-toggle");
  if (!key) {
    return;
  }
  const collapsed = toggleAccountCollapse(key);
  applyAccountGroupCollapse(head.closest(".account-group"), collapsed);
}

function renderAccountGroups() {
  const box = $("account-groups");
  if (!state.accounts.length) {
    box.innerHTML = emptyBlockHtml("还没有账户，点右上角「+ 新增账户」建一个");
    return;
  }

  box.innerHTML = state.accountGroups
    .map(function (group) {
      // v0.14.0-TST：分组合计按「可用资金 + 持仓市值」算，和总资产口径保持一致
      const total = group.accounts.reduce(function (sum, account) {
        return sum + accountTotalValue(account);
      }, 0);

      const rows = group.accounts
        .map(function (account) {
          const name = escapeHtml(account.name);
          // balance 仅用于行内编辑表单与「可用资金」文案；对外显示统一走 totalValue
          const balance = Number(account.balance || 0);
          const marketValue = Number(account.market_value || 0);
          const totalValue = accountTotalValue(account);
          // v0.11.6：行内编辑表单，保存 / 取消由事件委托处理
          if (state.editingAccount === account.name) {
            // v0.13.3：账户类型可改（普通 ⇄ 投资）。改成投资账户时后端幂等补「默认」子平台；
            // 改回普通账户不删任何平台/持仓/定投，只是不再显示投资看板。
            const editType = account.type === "investment" ? "investment" : "normal";
            return (
              '<div class="account-row is-editing" data-account="' +
              name +
              '">' +
              '<form class="account-edit-form" data-edit-form="' +
              name +
              '" onsubmit="return false;">' +
              '<input class="form-control form-control-sm account-edit-name" type="text" maxlength="30" value="' +
              name +
              '" aria-label="账户名称" autocomplete="off">' +
              '<input class="form-control form-control-sm account-edit-balance" type="number" step="0.01" value="' +
              balance.toFixed(2) +
              '" aria-label="账户余额" autocomplete="off">' +
              '<select class="form-select form-select-sm account-edit-type" aria-label="账户类型">' +
              '<option value="normal"' +
              (editType === "normal" ? " selected" : "") +
              ">普通账户</option>" +
              '<option value="investment"' +
              (editType === "investment" ? " selected" : "") +
              ">投资账户</option>" +
              "</select>" +
              '<button class="btn btn-sm btn-primary account-edit-save" type="button">保存</button>' +
              '<button class="btn btn-sm btn-light account-edit-cancel" type="button">取消</button>' +
              '<p class="account-edit-hint">' +
              (editType === "investment"
                ? "改为普通账户后，平台 / 持仓 / 定投数据不会删除，只是不再显示投资看板。"
                : "改成投资账户后，右栏会换成【投资看板】，并自动建一个「默认」子平台。") +
              "</p>" +
              "</form></div>"
            );
          }
          const active = account.name === state.detailAccount ? " active" : "";
          const batchOn = state.batchMode === "accounts";
          const selected =
            batchOn && state.batchAccountNames.indexOf(account.name) >= 0;
          const shown = state.amountHidden ? "¥••••" : money(totalValue);
          // 投资账户额外说明市值来源，避免用户以为「可用资金」被改大了
          const marketHint =
            marketValue > 0
              ? " · 含持仓 " + (state.amountHidden ? "¥••••" : money(marketValue))
              : "";
          return (
            '<div class="account-row' +
            active +
            (batchOn ? " is-batch" : "") +
            (selected ? " is-batch-selected" : "") +
            '" data-account="' +
            name +
            '" role="button" tabindex="0">' +
            (batchOn
              ? '<input type="checkbox" class="batch-check account-batch-check" data-batch-account="' +
                name +
                '"' +
                (selected ? " checked" : "") +
                ' tabindex="-1" aria-label="选择账户">'
              : "") +
            '<span class="account-row-icon">' +
            entityIconHtml("account", account.name, 34, "solid") +
            "</span>" +
            '<span class="account-row-main">' +
            '<span class="account-row-name">' +
            name +
            (account.type === "investment"
              ? '<span class="account-row-badge" title="投资账户">投资</span>'
              : "") +
            "</span>" +
            '<span class="account-row-sub">' +
            escapeHtml(group.name) +
            marketHint +
            "</span></span>" +
            '<span class="account-row-balance' +
            (totalValue < 0 ? " is-negative" : "") +
            '" data-amount="' +
            Number(totalValue || 0) +
            '">' +
            shown +
            "</span>" +
            /* v0.14.0-TST：快捷改余额入口。改余额会联动生成收入/支出流水，
             * 与右侧「编辑账户」（改名/改类型）分开，避免误以为只能行内改。 */
            '<button class="account-row-adjust" type="button" data-adjust-balance="' +
            name +
            '" title="修改余额" aria-label="修改余额">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<path d="M7 5h10M7 9h10M12 9v10M8.5 13.5 12 17l3.5-3.5"></path>' +
            "</svg></button>" +
            '<button class="account-row-edit" type="button" data-edit-account="' +
            name +
            '" title="编辑账户" aria-label="编辑账户">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<path d="m4 20 4.2-1 10-10a2.1 2.1 0 0 0-3-3l-10 10z"></path><path d="M13.5 6.5 17 10"></path>' +
            "</svg></button>" +
            '<button class="account-row-del" type="button" data-del-account="' +
            name +
            '" title="删除账户">×</button>' +
            "</div>"
          );
        })
        .join("");

      // v0.13.1：折叠 key 用分组名，初次渲染按 localStorage 里的历史状态还原
      const groupKey = accountGroupKey(group.name);
      const groupKeyAttr = escapeHtml(groupKey);
      const groupNameAttr = escapeHtml(group.name);
      const collapsed = isAccountCollapsed(groupKey);
      const totalText = state.amountHidden ? "¥••••" : money(total);

      return (
        '<div class="account-group' +
        (collapsed ? " is-collapsed" : "") +
        '" data-group="' +
        groupKeyAttr +
        '" data-group-name="' +
        groupNameAttr +
        '">' +
        '<div class="account-group-head" data-group-toggle="' +
        groupKeyAttr +
        '" role="button" tabindex="0" aria-expanded="' +
        (collapsed ? "false" : "true") +
        '" title="' +
        escapeHtml(accountGroupTitle(group.name, collapsed)) +
        '">' +
        '<span class="account-group-name">' +
        groupNameAttr +
        "</span>" +
        '<span class="account-group-meta">' +
        // v0.15.4：数字与「个账户」拆成两个 span，纯为手机端把标题行显示成「(6)」；
        // 桌面端两个 span 内联渲染，文本与改动前逐字一致（"6 个账户"）。
        '<span class="account-group-count">' +
        '<span class="acc-count-n">' +
        group.accounts.length +
        "</span>" +
        '<span class="acc-count-unit"> 个账户</span>' +
        "</span>" +
        // 同理：「合计 」单独包裹，手机端隐藏后只剩金额
        '<span class="account-group-total">' +
        '<span class="acc-total-prefix">合计 </span>' +
        totalText +
        "</span>" +
        "</span>" +
        ACCOUNT_GROUP_CHEVRON +
        "</div>" +
        // v0.13.1：外层 grid 容器负责 0fr/1fr 折叠动画，内层才是真正的账户列表
        '<div class="account-collapse-wrap' +
        (collapsed ? " is-collapsed" : "") +
        '">' +
        '<div class="account-list">' +
        rows +
        "</div>" +
        "</div>" +
        "</div>"
      );
    })
    .join("");

  // v0.13.2：整块重建后按账户名补上余额滚动（只有值变了才会滚）
  animateAccountRowBalances();
}

async function loadAccounts() {
  const finish = beginGroupsLoad($("account-groups"));
  try {
    const data = await api("/api/accounts");
    state.accounts = data.accounts || [];
    state.accountGroups = data.groups || [];

    fillAccountSelects();
    renderAccountGroups();
    renderAccountSortList();

    // 选中的账户被删掉了，详情区要退回未选中状态
    if (state.detailAccount) {
      const stillThere = state.accounts.some(function (account) {
        return account.name === state.detailAccount;
      });
      if (!stillThere) {
        clearDetail();
      }
    }

    // 旧版：进入资产页默认选中「现金」（没有就选第一个账户），右侧直接渲染流水
    if (!state.detailAccount && state.accounts.length) {
      const hasCash = state.accounts.some(function (account) {
        return account.name === "现金";
      });
      const preferred = hasCash ? "现金" : state.accounts[0].name;
      state.detailAccount = preferred;
      $("detail-title").textContent = preferred + " · 流水";
      $("quick-add-btn").disabled = false;
      renderAccountGroups();
    }
    renderAccountBalanceCard();
    // v0.13.3：账户列表变了同步给投资看板（改名 / 删除 / 新增）
    if (typeof window.investOnAccountsChanged === "function") {
      window.investOnAccountsChanged();
    }
  } finally {
    finish();
  }
}

/* ==================== v0.13.3：投资看板钩子（详细实现在 static/invest-v0133.js） ==================== */

/** 取当前账户对象（拿不到就 null），供投资账户判定使用 */
function findAccount(name) {
  return (
    (state.accounts || []).filter(function (account) {
      return account.name === name;
    })[0] || null
  );
}

/** 普通账户 ⇄ 投资看板：两套 DOM 互斥显隐，右栏内容整块切换 */
function toggleInvestBoard(show) {
  const board = $("invest-board");
  const balanceCard = $("account-balance-card");
  const records = $("account-records");
  const on = Boolean(show);
  if (board) {
    board.hidden = !on;
  }
  if (balanceCard) {
    balanceCard.hidden = on;
  }
  if (records) {
    records.hidden = on;
  }
}

function clearDetail() {
  state.detailAccount = "";
  state.detailRecords = [];
  toggleInvestBoard(false);
  if (typeof window.investResetBoard === "function") {
    window.investResetBoard();
  }
  $("detail-title").textContent = "账户流水";
  $("quick-add-btn").disabled = true;
  $("account-records").innerHTML = feedEmptyHtml("先在上方点一个账户，这里会显示它的流水");
  accountFeedShown = 0;
  accountFeedCarry = null;
  renderAccountBalanceCard();
}

async function selectAccount(name) {
  state.detailAccount = name;
  renderAccountGroups();

  // v0.13.3：投资账户走独立看板（持仓 / 流水双 Tab），不再渲染普通流水列表
  if (typeof window.isInvestmentAccount === "function" && window.isInvestmentAccount(findAccount(name))) {
    $("quick-add-btn").disabled = false;
    renderAccountBalanceCard();
    toggleInvestBoard(true);
    state.detailRecords = [];
    if (typeof window.renderInvestBoard === "function") {
      await window.renderInvestBoard(name);
    }
    return;
  }

  toggleInvestBoard(false);
  if (typeof window.investResetBoard === "function") {
    window.investResetBoard();
  }
  $("detail-title").textContent = name + " · 流水";
  $("quick-add-btn").disabled = false;
  renderAccountBalanceCard();

  const finish = beginTableLoad($("account-records"), 5);
  try {
    const data = await api("/api/records?account=" + encodeURIComponent(name));
    state.detailRecords = data.records || [];
    renderAccountRecords({ reset: true });
  } finally {
    finish();
  }
}


/* ==================== v0.11.6：账户编辑 / 余额卡 / 批量管理 / 设置中心 ==================== */

const LS_CARDS = "ai-accounting-card-visibility";

const HOME_CARD_OPTIONS = [
  { id: "home-hero-card", label: "本月支出主卡" },
  { id: "home-budget-card", label: "预算环形卡" },
  { id: "home-charts-panel", label: "数据可视化" },
  { id: "home-recent-panel", label: "近 7 天账单" },
  { id: "home-records-panel", label: "全部账单" },
  { id: "home-calendar-panel", label: "日历" },
  { id: "home-day-panel", label: "按日明细" }
];

function readHiddenCards() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_CARDS) || "[]");
    return Array.isArray(raw) ? raw : [];
  } catch (error) {
    return [];
  }
}

/** 按 localStorage 里保存的隐藏清单，给首页卡片加 display:none */
function applyCardVisibility() {
  const hidden = readHiddenCards();
  HOME_CARD_OPTIONS.forEach(function (item) {
    const node = $(item.id);
    if (!node) {
      return;
    }
    node.classList.toggle("is-card-hidden", hidden.indexOf(item.id) >= 0);
  });
}

function renderCardVisibility() {
  const box = $("card-visibility");
  if (!box) {
    return;
  }
  const hidden = readHiddenCards();
  box.innerHTML = HOME_CARD_OPTIONS.map(function (item) {
    return (
      '<label class="card-visibility-item">' +
      '<input type="checkbox" data-card-id="' + item.id + '"' +
      (hidden.indexOf(item.id) >= 0 ? "" : " checked") +
      ">" +
      "<span>" + item.label + "</span></label>"
    );
  }).join("");
}

function saveSettings() {
  const box = $("card-visibility");
  const hidden = [];
  if (box) {
    Array.prototype.forEach.call(box.querySelectorAll("[data-card-id]"), function (input) {
      if (!input.checked) {
        hidden.push(input.getAttribute("data-card-id"));
      }
    });
  }
  localStorage.setItem(LS_CARDS, JSON.stringify(hidden));
  applyCardVisibility();
  toast("显示与主题设置已保存", "success", { exclusive: true });
  // v0.16：改设置属于操作确认类反馈，不受「账小幽提示」开关限制
  if (typeof mascotSay === "function") {
    mascotSay("settings_ok", { delay: 260 });
  }
  // v0.11.7：设置搬进独立弹窗，保存完顺手收起
  if (window.ZhzSubpage?.isOpen() && document.querySelector("#zhz-subpage-root .settings-page-dialog")) {
    window.ZhzSubpage.close();
    return;
  }
  if (window.bootstrap) {
    const modalElement = $("settings-modal");
    if (modalElement) {
      window.bootstrap.Modal.getOrCreateInstance(modalElement).hide();
    }
  }
}

function resetSettings() {
  localStorage.removeItem(LS_CARDS);
  localStorage.removeItem(LS_THEME);
  // v0.13.6：品牌图标主题一并回到默认 logo-main.png
  if (window.ZHAccountBrandLogo) {
    window.ZHAccountBrandLogo.set("logo-main.png");
  }
  applyTheme("system");
  renderCardVisibility();
  applyCardVisibility();
  toast("已恢复默认显示与主题", "success", { exclusive: true });
}

/** 主题三态：把设置值同步到「我的」页的单选按钮 */
function syncThemeSetting() {
  const current = readTheme();
  Array.prototype.forEach.call(document.querySelectorAll('input[name="dsh-theme"]'), function (radio) {
    radio.checked = radio.value === current;
  });
}

/** 跟随系统模式：系统主题一变就重新套一次 */
function initThemeSystemWatcher() {
  if (!window.matchMedia) {
    return;
  }
  const query = window.matchMedia("(prefers-color-scheme: dark)");
  const onChange = function () {
    if (readTheme() === "system") {
      applyTheme("system");
    }
  };
  if (query.addEventListener) {
    query.addEventListener("change", onChange);
  } else if (query.addListener) {
    query.addListener(onChange);
  }
}

/* ---------- 账户行内编辑 ---------- */

function startAccountEdit(name) {
  state.editingAccount = name;
  renderAccountGroups();
  window.setTimeout(function () {
    const form = document.querySelector('.account-edit-form[data-edit-form="' + name + '"]');
    const input = form && form.querySelector(".account-edit-name");
    if (input) {
      input.focus();
      input.select();
    }
  }, 30);
}

function cancelAccountEdit() {
  state.editingAccount = "";
  renderAccountGroups();
}

async function saveAccountEdit(form) {
  const name = form.getAttribute("data-edit-form");
  const nameInput = form.querySelector(".account-edit-name");
  const balanceInput = form.querySelector(".account-edit-balance");
  const typeInput = form.querySelector(".account-edit-type");
  const newName = String((nameInput && nameInput.value) || "").trim();
  const balance = Number((balanceInput && balanceInput.value) || 0);
  const nextType = String((typeInput && typeInput.value) || "normal");
  if (!newName) {
    toastValidation("账户名不能为空");
    return;
  }
  if (!isFinite(balance)) {
    toastValidation("余额必须是数字");
    return;
  }
  const current = findAccount(name);
  const wasInvestment = !!(current && current.type === "investment");
  // v0.13.3：投资 → 普通 是一次「降级」，必须让用户确认「数据没被删，只是不再显示看板」
  if (wasInvestment && nextType !== "investment") {
    const accepted = await confirmAction({
      title: "改为普通账户",
      text: "把「" + name + "」改回普通账户？",
      extra: "平台 / 持仓 / 定投数据不会被删除，只是不再显示投资看板；改回投资账户即可重新看到。",
      confirmText: "改为普通账户",
      danger: false,
    });
    if (!accepted) {
      return;
    }
  }
  try {
    await api(
      "/api/accounts/" + encodeURIComponent(name),
      jsonOptions("PUT", {
        new_name: newName,
        balance: balance,
        type: nextType === "investment" ? "investment" : "normal",
      })
    );
    state.editingAccount = "";
    toast(
      newName === name
        ? "账户已更新"
        : "账户已重命名为 " + newName,
      "success"
    );
    if (wasInvestment && nextType !== "investment") {
      toast("已改为普通账户，持仓数据保留未删除", "success");
    }
    const wasSelected = state.detailAccount === name;
    await loadAccounts();
    if (wasSelected) {
      await selectAccount(newName);
    }
    refresh().catch(function () {});
  } catch (error) {
    toast(error.message, "error");
  }
}

/* ---------- 右栏账户余额卡 ---------- */

/** v0.11.8：按账户名归类，给余额卡换对应品牌的渐变色 */
function accountCardKind(name) {
  const text = String(name || "").toLowerCase();
  if (!text) {
    return "default";
  }
  if (/微信|wechat/.test(text)) {
    return "wechat";
  }
  if (/支付宝|alipay|余额宝/.test(text)) {
    return "alipay";
  }
  if (/基金|投资|股票|理财/.test(text)) {
    return "invest";
  }
  if (/现金|cash/.test(text)) {
    return "cash";
  }
  if (/银行|卡|招行|招商|建行|工行|农行|中信|储蓄|信用/.test(text)) {
    return "bank";
  }
  return "default";
}

function renderAccountBalanceCard() {
  const nameEl = $("account-balance-name");
  const valueEl = $("account-balance-value");
  const cardEl = $("account-balance-card");
  if (!nameEl || !valueEl) {
    return;
  }
  const selected = (state.accounts || []).filter(function (item) {
    return item.name === state.detailAccount;
  })[0];
  const kind = selected ? accountCardKind(selected.name) : "default";
  if (cardEl) {
    ["wechat", "alipay", "invest", "cash", "bank", "default"].forEach(function (item) {
      cardEl.classList.toggle("is-card-" + item, item === kind);
    });
  }
  if (!selected) {
    nameEl.textContent = "请选择账户";
    valueEl.textContent = "¥0.00";
    return;
  }
  nameEl.textContent = selected.name;
  // 大卡片显示的是「账户余额」（可用资金），投资账户的市值在投资看板里，
  // 这里保持 balance 口径，和左侧列表的 total 口径区分开。
  valueEl.textContent = state.amountHidden ? "¥••••" : money(selected.balance);
}

/* ---------- v0.14.0-TST：快捷修改账户余额 ---------- */

let balanceAdjustModal = null;
let balanceAdjustTarget = "";

/** 分类下拉：一级分类全列，「其他」默认选中（后端拿不到会自己回落「其他」） */
function fillBalanceAdjustCategories() {
  const select = $("balance-adjust-category");
  if (!select) {
    return;
  }
  const tops = (state.categories || []).filter(function (item) {
    return item && item.id;
  });
  select.innerHTML = tops
    .map(function (top) {
      return '<option value="' + Number(top.id) + '">' + escapeHtml(top.name) + "</option>";
    })
    .join("");
  const fallback =
    tops.filter(function (top) {
      return top.name === "其他";
    })[0] || tops[0];
  if (fallback) {
    select.value = String(fallback.id);
  }
}

async function openBalanceAdjustModal(accountName) {
  const account = (state.accounts || []).filter(function (item) {
    return item.name === accountName;
  })[0];
  if (!account) {
    toastValidation("账户不存在，请刷新后重试");
    return;
  }
  balanceAdjustTarget = account.name;
  const market = Number(account.market_value || 0);
  $("balance-adjust-summary").textContent =
    "「" + account.name + "」当前可用资金 " + money(account.balance) +
    (market > 0 ? "，另有持仓市值 " + money(market) : "");
  $("balance-adjust-input").value = Number(account.balance || 0).toFixed(2);
  $("balance-adjust-record").checked = true;
  $("balance-adjust-note").value = "账户余额修改";

  if (!(state.categories || []).length) {
    try {
      await loadCategories();
    } catch (error) {
      // 分类拉不到就留空下拉，后端会自动落到「其他」
    }
  }
  fillBalanceAdjustCategories();

  if (!balanceAdjustModal && window.bootstrap && window.bootstrap.Modal) {
    balanceAdjustModal = new window.bootstrap.Modal($("balance-adjust-modal"));
  }
  if (balanceAdjustModal) {
    balanceAdjustModal.show();
  }
}

async function submitBalanceAdjust() {
  const input = $("balance-adjust-input");
  const raw = String((input && input.value) || "").trim();
  if (!raw) {
    toastValidation("请输入调整后余额");
    if (input) {
      input.focus();
    }
    return;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    toastValidation("金额格式不对");
    if (input) {
      input.focus();
    }
    return;
  }
  if (!balanceAdjustTarget) {
    toastValidation("没有选中账户");
    return;
  }

  const recordBox = $("balance-adjust-record");
  const generate = !!(recordBox && recordBox.checked);
  const noteBox = $("balance-adjust-note");
  const note = ((noteBox && noteBox.value) || "").trim() || "账户余额修改";
  const categoryEl = $("balance-adjust-category");
  const categoryId = categoryEl && categoryEl.value ? Number(categoryEl.value) : null;
  const button = $("balance-adjust-confirm");
  const target = balanceAdjustTarget;

  if (button) {
    button.disabled = true;
    button.textContent = "保存中…";
  }
  try {
    const result = await api(
      "/api/accounts/" + encodeURIComponent(target) + "/adjust_balance",
      jsonOptions("POST", {
        balance: Math.round(value * 100) / 100,
        generate_record: generate,
        note: note,
        category_id: categoryId,
      })
    );

    // 后端已回带最新账户（含 market_value / total），直接替换避免多拉一次
    const fresh = result.account_detail;
    state.accounts = (state.accounts || []).map(function (item) {
      if (item.name !== target) {
        return item;
      }
      if (fresh) {
        return fresh;
      }
      return Object.assign({}, item, { balance: result.balance });
    });
    // state.accountGroups 是独立副本，必须同步，否则左栏还显示旧数字
    state.accountGroups = (state.accountGroups || []).map(function (group) {
      return Object.assign({}, group, {
        accounts: (group.accounts || []).map(function (item) {
          return item.name === target ? Object.assign({}, item, fresh || { balance: result.balance }) : item;
        }),
      });
    });

    renderAccountGroups();
    renderAssetsHero();
    renderAccountBalanceCard();

    // 当前正停在这个账户上就重拉一次：普通账户刷新流水（新账单可见），
    // 投资账户刷新看板（可用资金是最显眼的那行数字）。不依赖是否生成账单，
    // 否则「只改余额不留流水」时右栏数字不会跟着变。
    if (state.detailAccount === target) {
      try {
        await selectAccount(target);
      } catch (error) {
        // 刷新失败不影响余额已改，忽略
      }
    }
    if (balanceAdjustModal) {
      balanceAdjustModal.hide();
    }

    if (result.record_id) {
      toast(
        "余额已更新，并生成一笔" +
          (result.record_type === "income" ? "收入" : "支出") +
          " " +
          money(result.record_amount),
        "success"
      );
    } else if (Math.abs(Number(result.diff || 0)) < 0.01) {
      toast("余额没有变化", "success");
    } else {
      toast("余额已更新（未生成账单）", "success");
    }
  } catch (error) {
    toast(error.message || "修改余额失败", "error");
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = "确认修改";
    }
  }
}

/* ---------- 批量管理（账单 + 账户） ---------- */

let batchBarElement = null;
let batchConfirmModal = null;
let pendingBatchConfirm = null;
let batchCategoryModal = null;
let aiMergeModal = null;
let mergeSourceName = "";

function ensureBatchBar() {
  if (batchBarElement) {
    return batchBarElement;
  }
  const bar = document.createElement("div");
  bar.id = "batch-bar";
  bar.className = "batch-bar";
  bar.hidden = true;
  bar.innerHTML =
    '<span class="batch-bar-count" id="batch-bar-count">已选 0 项</span>' +
    '<div class="batch-bar-actions">' +
      '<button type="button" class="btn btn-sm btn-outline-primary" id="batch-category-btn">批量改分类</button>' +
      '<button type="button" class="btn btn-sm btn-danger" id="batch-delete-btn">批量删除</button>' +
      '<button type="button" class="btn btn-sm btn-light" id="batch-cancel-btn">退出批量</button>' +
    "</div>";
  document.body.appendChild(bar);
  $("batch-cancel-btn").addEventListener("click", exitBatchMode);
  $("batch-delete-btn").addEventListener("click", confirmBatchDelete);
  $("batch-category-btn").addEventListener("click", openBatchCategoryModal);
  batchBarElement = bar;
  return bar;
}

function updateBatchBar() {
  const bar = ensureBatchBar();
  const checkCol = $("bills-check-col");
  if (checkCol) {
    checkCol.classList.toggle("is-batch-hidden", state.batchMode !== "records");
  }
  if (!state.batchMode) {
    bar.hidden = true;
    document.body.classList.remove("zhz-batch-open");
    return;
  }
  const count = state.batchMode === "accounts" ? state.batchAccountNames.length : state.batchRecordIds.length;
  bar.hidden = false;
  document.body.classList.add("zhz-batch-open");
  $("batch-bar-count").textContent = "已选 " + count + " 项";
  $("batch-category-btn").hidden = state.batchMode !== "records";
  $("batch-delete-btn").disabled = count === 0;
}

function syncBatchToggles() {
  const accountsToggle = $("accounts-batch-toggle");
  if (accountsToggle) {
    accountsToggle.textContent = state.batchMode === "accounts" ? "退出批量" : "批量管理";
    accountsToggle.classList.toggle("is-active", state.batchMode === "accounts");
  }
  const billsToggle = $("bills-batch-toggle");
  if (billsToggle) {
    billsToggle.textContent = state.batchMode === "records" ? "退出批量" : "批量管理";
    billsToggle.classList.toggle("is-active", state.batchMode === "records");
  }
}

function enterBatchMode(mode) {
  state.batchMode = mode;
  state.batchRecordIds = [];
  state.batchAccountNames = [];
  syncBatchToggles();
  updateBatchBar();
  renderAccountGroups();
  renderBillsTable();
}

function exitBatchMode() {
  state.batchMode = "";
  state.batchRecordIds = [];
  state.batchAccountNames = [];
  syncBatchToggles();
  updateBatchBar();
  renderAccountGroups();
  renderBillsTable();
}

function toggleBatchAccount(name) {
  if (!name) {
    return;
  }
  const index = state.batchAccountNames.indexOf(name);
  if (index >= 0) {
    state.batchAccountNames.splice(index, 1);
  } else {
    state.batchAccountNames.push(name);
  }
  updateBatchBar();
  renderAccountGroups();
}

function toggleBatchRecord(rawId) {
  const recordId = Number(rawId);
  if (!recordId) {
    return;
  }
  const index = state.batchRecordIds.indexOf(recordId);
  if (index >= 0) {
    state.batchRecordIds.splice(index, 1);
  } else {
    state.batchRecordIds.push(recordId);
  }
  updateBatchBar();
  renderBillsTable();
}

function openBatchConfirm(title, text, action) {
  const element = $("batch-confirm-modal");
  if (!element || !window.bootstrap) {
    return;
  }
  $("batch-confirm-title").textContent = title;
  $("batch-confirm-text").textContent = text;
  $("batch-confirm-ok").textContent = title.indexOf("删除") >= 0 ? "确认删除" : "确认";
  $("batch-confirm-ok").className = title.indexOf("删除") >= 0 ? "btn btn-danger" : "btn btn-primary";
  pendingBatchConfirm = action;
  if (!batchConfirmModal) {
    batchConfirmModal = new window.bootstrap.Modal(element);
  }
  batchConfirmModal.show();
}

function runPendingBatchConfirm() {
  if (!pendingBatchConfirm) {
    if (batchConfirmModal) {
      batchConfirmModal.hide();
    }
    return;
  }
  const action = pendingBatchConfirm;
  pendingBatchConfirm = null;
  const button = $("batch-confirm-ok");
  button.disabled = true;
  Promise.resolve()
    .then(action)
    .catch(function (error) {
      toast(error.message, "error");
    })
    .then(function () {
      button.disabled = false;
      if (batchConfirmModal) {
        batchConfirmModal.hide();
      }
    });
}

function confirmBatchDelete() {
  if (state.batchMode === "accounts") {
    if (!state.batchAccountNames.length) {
      return;
    }
    const names = state.batchAccountNames.slice();
    openBatchConfirm(
      "删除账户",
      "将删除选中的 " + names.length + " 个账户；仍挂着账目的账户会被跳过并提示。确定继续？",
      function () {
        return api("/api/accounts/batch/delete", jsonOptions("POST", { names: names })).then(function (data) {
          const failed = data.failed || [];
          toast(
            "已删除 " + (data.deleted || 0) + " 个账户" +
              (failed.length ? "，跳过 " + failed.length + " 个（仍有账目）" : ""),
            failed.length ? "warn" : "success"
          );
          exitBatchMode();
          return loadAccounts().then(function () {
            return refresh();
          });
        });
      }
    );
    return;
  }
  if (!state.batchRecordIds.length) {
    return;
  }
  const ids = state.batchRecordIds.slice();
  openBatchConfirm(
    "删除账单",
    "将删除选中的 " + ids.length + " 笔账单，余额会同步回滚（删除后可在回收站恢复）。确定继续？",
    function () {
      return api("/api/records/batch/delete", jsonOptions("POST", { ids: ids })).then(function (data) {
        const failed = data.failed || [];
        toast(
          "已删除 " + (data.deleted || 0) + " 笔账单" +
            (failed.length ? "，" + failed.length + " 笔失败" : ""),
          failed.length ? "warn" : "success"
        );
        exitBatchMode();
        return refresh();
      });
    }
  );
}

function openBatchCategoryModal() {
  if (state.batchMode !== "records" || !state.batchRecordIds.length) {
    return;
  }
  const element = $("batch-category-modal");
  const select = $("batch-category-select");
  if (!element || !select || !window.bootstrap) {
    return;
  }
  const names = [];
  (state.categories || []).forEach(function (item) {
    if (item && item.name && names.indexOf(item.name) < 0) {
      names.push(item.name);
    }
  });
  select.innerHTML = names
    .map(function (name) {
      return '<option value="' + escapeHtml(name) + '">' + escapeHtml(name) + "</option>";
    })
    .join("");
  $("batch-category-error").classList.add("d-none");
  $("batch-category-error").textContent = "";
  if (!batchCategoryModal) {
    batchCategoryModal = new window.bootstrap.Modal(element);
  }
  batchCategoryModal.show();
}

function submitBatchCategory() {
  const select = $("batch-category-select");
  const category = select ? select.value : "";
  const ids = state.batchRecordIds.slice();
  if (!category || !ids.length) {
    return;
  }
  const errorElement = $("batch-category-error");
  const button = $("batch-category-confirm");
  button.disabled = true;
  errorElement.classList.add("d-none");
  api("/api/records/batch/category", jsonOptions("PUT", { ids: ids, category: category }))
    .then(function (data) {
      toast("已把 " + (data.updated || ids.length) + " 笔账单改为「" + category + "」", "success");
      if (batchCategoryModal) {
        batchCategoryModal.hide();
      }
      exitBatchMode();
      return refresh();
    })
    .catch(function (error) {
      errorElement.textContent = error.message;
      errorElement.classList.remove("d-none");
    })
    .then(function () {
      button.disabled = false;
    });
}

/* ---------- AI 自动建户提示 + 合并 ---------- */

function aiNewAccountInfo(data) {
  if (!data) {
    return null;
  }
  const layers = [data, data.payload, data.payload && data.payload.record, data.record];
  for (let i = 0; i < layers.length; i += 1) {
    const layer = layers[i];
    if (layer && (layer.is_new_account || layer.new_account_name)) {
      const name = layer.new_account_name || "";
      if (name) {
        return name;
      }
    }
  }
  return null;
}

function attachNewAccountHint(bubble, data) {
  const name = aiNewAccountInfo(data);
  if (!name || !bubble || !bubble.element) {
    return;
  }
  bubbleAppendNote(bubble, "已为您自动创建新账户：" + name);
  const main = bubble.element.querySelector(".bubble-main");
  if (!main || main.querySelector(".bubble-merge-btn")) {
    return;
  }
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn btn-sm btn-outline-primary bubble-merge-btn";
  button.textContent = "合并到已有账户";
  button.addEventListener("click", function (event) {
    event.stopPropagation();
    openAiMergeModal(name);
  });
  main.appendChild(button);
}

function openAiMergeModal(sourceName) {
  const element = $("ai-merge-modal");
  const select = $("ai-merge-target");
  if (!element || !select || !window.bootstrap) {
    return;
  }
  const others = (state.accounts || []).filter(function (item) {
    return item.name !== sourceName;
  });
  if (!others.length) {
    toast("还没有其它账户可以合并，先去新增一个账户", "warn");
    return;
  }
  select.innerHTML = others
    .map(function (item) {
      return '<option value="' + escapeHtml(item.name) + '">' + escapeHtml(item.name) + "</option>";
    })
    .join("");
  $("ai-merge-source-text").textContent =
    "AI 自动创建的账户「" + sourceName + "」可以合并到下面某个已有账户：余额相加、账目一起迁移，然后删除这个新账户。";
  $("ai-merge-error").classList.add("d-none");
  $("ai-merge-error").textContent = "";
  mergeSourceName = sourceName;
  if (!aiMergeModal) {
    aiMergeModal = new window.bootstrap.Modal(element);
  }
  aiMergeModal.show();
}

function submitAiMerge() {
  const select = $("ai-merge-target");
  const target = select ? select.value : "";
  if (!mergeSourceName || !target) {
    return;
  }
  const button = $("ai-merge-confirm");
  const errorElement = $("ai-merge-error");
  button.disabled = true;
  errorElement.classList.add("d-none");
  api("/api/accounts/merge", jsonOptions("POST", { source: mergeSourceName, target: target }))
    .then(function () {
      toast("已把「" + mergeSourceName + "」合并到「" + target + "」", "success");
      if (aiMergeModal) {
        aiMergeModal.hide();
      }
      mergeSourceName = "";
      return loadAccounts().then(function () {
        return refresh();
      });
    })
    .catch(function (error) {
      errorElement.textContent = error.message;
      errorElement.classList.remove("d-none");
    })
    .then(function () {
      button.disabled = false;
    });
}

/* ---------- v0.11.6 事件接线 ---------- */

function initV0116Ui() {
  const accountsToggle = $("accounts-batch-toggle");
  if (accountsToggle) {
    accountsToggle.addEventListener("click", function () {
      if (state.batchMode === "accounts") {
        exitBatchMode();
      } else {
        enterBatchMode("accounts");
      }
    });
  }
  const billsToggle = $("bills-batch-toggle");
  if (billsToggle) {
    billsToggle.addEventListener("click", function () {
      if (state.batchMode === "records") {
        exitBatchMode();
      } else {
        enterBatchMode("records");
      }
    });
  }
  const themeChoice = $("theme-choice");
  if (themeChoice) {
    themeChoice.addEventListener("change", function (event) {
      const radio = event.target.closest('input[name="dsh-theme"]');
      if (radio) {
        applyTheme(radio.value);
      }
    });
  }
  const saveBtn = $("settings-save-btn");
  if (saveBtn) {
    saveBtn.addEventListener("click", saveSettings);
  }
  const resetBtn = $("settings-reset-btn");
  if (resetBtn) {
    resetBtn.addEventListener("click", resetSettings);
  }
  const confirmOk = $("batch-confirm-ok");
  if (confirmOk) {
    confirmOk.addEventListener("click", runPendingBatchConfirm);
  }
  const batchCategoryConfirm = $("batch-category-confirm");
  if (batchCategoryConfirm) {
    batchCategoryConfirm.addEventListener("click", submitBatchCategory);
  }
  const mergeConfirm = $("ai-merge-confirm");
  if (mergeConfirm) {
    mergeConfirm.addEventListener("click", submitAiMerge);
  }
  const billsBody = $("bills-tbody");
  if (billsBody) {
    // 批量态下点整行 = 勾选，拦截掉原来的「打开详情」
    billsBody.addEventListener(
      "click",
      function (event) {
        if (state.batchMode !== "records") {
          return;
        }
        const row = event.target.closest("tr[data-record-id]");
        if (!row) {
          return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        const rawId = row.getAttribute("data-record-id");
        // v0.11.7：Ctrl/Command + 点击 = 追加多选；普通点击 = 只选这一行
        if (event.ctrlKey || event.metaKey) {
          toggleBatchRecord(rawId);
        } else {
          state.batchRecordIds = [Number(rawId)];
          updateBatchBar();
          renderBillsTable();
        }
      },
      true
    );
  }
  // v0.11.7：批量态下 Ctrl+A 全选当前列表，Esc 退出批量
  document.addEventListener("keydown", function (event) {
    if (!state.batchMode) {
      return;
    }
    if (event.key === "Escape") {
      exitBatchMode();
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "a") {
      return;
    }
    if (typeof isTypingTarget === "function" && isTypingTarget(event.target)) {
      return;
    }
    event.preventDefault();
    if (state.batchMode === "accounts") {
      state.batchAccountNames = (state.accounts || [])
        .map(function (account) { return account && account.name; })
        .filter(Boolean);
      updateBatchBar();
      renderAccountGroups();
    } else {
      state.batchRecordIds = Array.prototype.slice
        .call(document.querySelectorAll("#bills-tbody tr[data-record-id]"))
        .map(function (row) { return Number(row.getAttribute("data-record-id")); })
        .filter(Boolean);
      updateBatchBar();
      renderBillsTable();
    }
  });
  renderCardVisibility();
  applyCardVisibility();
  syncThemeSetting();
  initThemeSystemWatcher();
}

/* ==================== 三栏看板：主卡 / 预算 / 近 7 天 ==================== */

/** 今天所在自然月的账单（主卡固定展示「本月」，不随日历导航变化） */
function currentMonthRecords() {
  const today = new Date();
  return recordsOfMonth(today.getFullYear(), today.getMonth());
}

/** 本月已过天数（含今天），算日均用；至少 1，避免除 0 */
function monthDaysElapsed() {
  return Math.max(1, new Date().getDate());
}

/** 中栏主卡：本月支出最大，收入 / 结余做陪衬 */
function renderHero() {
  const today = new Date();
  // B7: 离线且本次未读到账单时汇总显示破折号；不写 ¥ 文本，并用 data-cur-skip 避开多币种覆写。
  if (state.recordsUnloaded) {
    const hero = $("home-hero-card");
    if (hero) { hero.setAttribute("data-cur-skip", "1"); }
    ["hero-expense", "hero-income", "hero-net"].forEach(function (id) {
      const el = $(id);
      if (el) {
        el.textContent = "—";
        el.setAttribute("data-cur-skip", "1");
      }
    });
    return;
  }
  const heroCard = $("home-hero-card");
  if (heroCard) { heroCard.removeAttribute("data-cur-skip"); }
  ["hero-expense", "hero-income", "hero-net"].forEach(function (id) {
    const el = $(id);
    if (el) { el.removeAttribute("data-cur-skip"); }
  });
  const summary = summarize(currentMonthRecords());

  const label = $("hero-month-label");
  if (label) {
    label.textContent = today.getFullYear() + " 年 " + (today.getMonth() + 1) + " 月";
  }

  // v0.13.2：本月收支三个核心数字走滚动（值没变则直接落值，不闪烁）
  setAmountAnimated("hero-expense", $("hero-expense"), summary.expense);
  setAmountAnimated("hero-income", $("hero-income"), summary.income);
  if ($("hero-net")) {
    $("hero-net").classList.toggle("is-negative", summary.net < 0);
  }
  setAmountAnimated("hero-net", $("hero-net"), summary.net);
}

/** 预算上限：localStorage 里没有（或被改坏了）就用默认 3000 */
function readBudget() {
  const saved = Number(localStorage.getItem(LS_BUDGET));
  return Number.isFinite(saved) && saved > 0 ? saved : DEFAULT_BUDGET;
}

/** 预算卡：环形进度 + 日均 + 剩余日均额度。超支时进度条与数字标红 */
function renderBudget() {
  const summary = summarize(currentMonthRecords());
  const spent = summary.expense;
  const limit = state.budget;
  const ratio = limit > 0 ? Math.min(1, spent / limit) : 0;

  const arc = $("budget-ring-arc");
  if (arc) {
    // stroke-dashoffset 越小，画出来的圆弧越长：满额时偏移 0
    arc.setAttribute(
      "stroke-dashoffset",
      String(BUDGET_RING_CIRCUMFERENCE * (1 - ratio))
    );
  }

  if ($("budget-percent")) {
    $("budget-percent").textContent = Math.round(ratio * 100) + "%";
  }
  if ($("budget-spent")) {
    $("budget-spent").textContent = money(spent);
  }
  if ($("budget-limit")) {
    $("budget-limit").textContent = money(limit);
  }

  const today = new Date();
  const daysElapsed = monthDaysElapsed();
  const daysInMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
  const daysLeft = Math.max(0, daysInMonth - daysElapsed);

  const daily = spent / daysElapsed;
  const leftDaily = daysLeft > 0 ? Math.max(0, limit - spent) / daysLeft : 0;
  if ($("budget-daily")) {
    $("budget-daily").textContent = money(daily);
  }
  if ($("budget-left")) {
    $("budget-left").textContent = money(leftDaily);
  }

  const fill = $("budget-bar-fill");
  if (fill) {
    // v0.16.21：由 width 改成 scaleX —— 只走合成层，不触发布局重排。
    // ratio 上面已经 Math.min(1, ...) 钳过，超支时也就是铺满 100%，不会溢出。
    fill.style.transform = "scaleX(" + ratio + ")";
    // v0.18：微光只在预算数据变化时扫一遍（原来无限循环让 GPU 常驻，见 style.css）
    const ratioKey = String(Math.round(ratio * 10000) / 10000);
    if (fill.dataset.shimmerRatio !== ratioKey) {
      const firstPaint = fill.dataset.shimmerRatio === undefined;
      fill.dataset.shimmerRatio = ratioKey;
      fill.classList.remove("is-shimmer");
      if (!firstPaint) {
        void fill.offsetWidth; // 强制重排，保证同一次会话内可重复播放
      }
      fill.classList.add("is-shimmer");
    }
  }

  const card = document.querySelector(".budget-card");
  if (card) {
    card.classList.toggle("is-over", spent > limit);
  }
}

/* ==================== 数据可视化（ECharts，本地 vendor 引入） ==================== */

let pieChart = null;
let trendChart = null;

/** 当前是否深色主题（data-theme 为主，兼容 data-mode 写法），禁止用 hex 反推 */
function isDarkMode() {
  const root = document.documentElement;
  return (
    root.getAttribute("data-theme") === "dark" || root.getAttribute("data-mode") === "dark"
  );
}

/*
 * ===== v0.13.1 语义色唯一出口 =====
 * 支出 = 红 / 收入 = 绿 / 转账·结余 = 灰。
 * 真实值只在 static/style.css 的 :root / [data-theme="dark"] 里定义，
 * 其它地方（图表、饼图、热力图）一律从这里读，保证「改一处、全站同步」。
 */
const CHART_COLOR_FALLBACK = {
  expense: "#dc2626",
  expenseSoft: "#fef2f2",
  income: "#047857",
  incomeSoft: "#ecfdf5",
  transfer: "#64748b",
  transferSoft: "#f1f5f9",
};

/** 读 CSS 变量真实值，空串 / 读取失败时用兜底，避免图表拿到 undefined 变全黑 */
function cssColorVar(name, fallback) {
  let raw = "";
  try {
    raw = getComputedStyle(document.documentElement).getPropertyValue(name) || "";
  } catch (error) {
    raw = "";
  }
  const value = raw.trim();
  return value || fallback;
}

/** hex（#rgb / #rrggbb）→ [r, g, b]；解析失败返回 null */
function hexToRgbTriplet(hex) {
  let value = String(hex || "").trim().replace("#", "");
  if (value.length === 3) {
    value = value[0] + value[0] + value[1] + value[1] + value[2] + value[2];
  }
  if (!/^[0-9a-fA-F]{6}$/.test(value)) {
    return null;
  }
  return [
    parseInt(value.slice(0, 2), 16),
    parseInt(value.slice(2, 4), 16),
    parseInt(value.slice(4, 6), 16),
  ];
}

/** hex → rgba(...)；解析失败时用 fallbackRgb 兜底，保证渐变永远有颜色 */
function rgbaFromHex(hex, alpha, fallbackRgb) {
  const rgb = hexToRgbTriplet(hex) || fallbackRgb || [37, 99, 235];
  return "rgba(" + rgb.join(", ") + ", " + alpha + ")";
}

/** 中性色（文字 / 线条 / 卡片底）——只跟主题有关，不含语义色 */
function neutralPalette(dark) {
  return {
    text: dark ? "#cbd5e1" : "#475569",
    strong: dark ? "#e2e8f0" : "#1e293b",
    line: dark ? "#24334a" : "#e6ebf2",
    surface: dark ? "#131c2b" : "#ffffff",
    brand: dark ? "#3b82f6" : "#2563eb",
  };
}

/**
 * 图表 / 热力图 / 图例的取色出口。
 * 每次调用都重新读 CSS 变量，所以切换主题后直接重绘即可生效，不需要刷新页面。
 */
window.__chartColors = function () {
  const dark = isDarkMode();
  const neutral = neutralPalette(dark);
  return {
    expense: cssColorVar("--color-expense", CHART_COLOR_FALLBACK.expense),
    income: cssColorVar("--color-income", CHART_COLOR_FALLBACK.income),
    transfer: cssColorVar("--color-transfer", CHART_COLOR_FALLBACK.transfer),
    expenseSoft: cssColorVar("--color-expense-soft", CHART_COLOR_FALLBACK.expenseSoft),
    incomeSoft: cssColorVar("--color-income-soft", CHART_COLOR_FALLBACK.incomeSoft),
    transferSoft: cssColorVar("--color-transfer-soft", CHART_COLOR_FALLBACK.transferSoft),
    text: neutral.text,
    strong: neutral.strong,
    line: neutral.line,
    surface: neutral.surface,
    brand: neutral.brand,
    dark: dark,
  };
};

/** 图表中性色。v0.13.1 起保留为 __chartColors() 的薄封装，避免遗漏历史调用点 */
function chartPalette() {
  const colors = window.__chartColors();
  return {
    text: colors.text,
    strong: colors.strong,
    line: colors.line,
    surface: colors.surface,
    brand: colors.brand,
    expense: colors.expense,
    income: colors.income,
    transfer: colors.transfer,
    dark: colors.dark,
  };
}

/**
 * 分类维度调色板（不是收支语义色）。
 * 本月支出饼图的切片全部是支出，若切片全红会失去区分度，
 * 因此保留色相区分，但首色固定为语义支出红，让饼图与列表的「红=支出」语言一致。
 * 刻意避开语义收入绿（#10b981 系），避免误读成「收入切片」。
 */
function pieColors() {
  const colors = window.__chartColors();
  return [
    colors.expense,
    "#f59e0b",
    "#8b5cf6",
    "#06b6d4",
    "#ec4899",
    "#14b8a6",
    "#6366f1",
    colors.transfer,
  ];
}

/**
 * 本月支出按分类汇总。
 * 类别多于 8 个时，前 7 名单独成片，剩下的合并成「其他」，避免饼图碎成渣。
 */
function monthExpenseByCategory() {
  const now = new Date();
  const groups = {};
  let count = 0;
  recordsOfMonth(now.getFullYear(), now.getMonth()).forEach(function (record) {
    if (record.type !== "expense") {
      return;
    }
    // X1 收口：笔数照全量（和账单页「笔数不变」一致），金额只算计入统计的账
    count += 1;
    if (Number(record.exclude_from_stats || 0) === 1) {
      return;
    }
    const name = record.category || "未分类";
    groups[name] = (groups[name] || 0) + Number(record.amount || 0);
  });

  let list = Object.keys(groups).map(function (name) {
    return { name: name, value: cents(groups[name]) };
  });
  list.sort(function (a, b) {
    return b.value - a.value;
  });

  if (list.length > 8) {
    const rest = list.slice(7).reduce(function (sum, item) {
      return sum + item.value;
    }, 0);
    list = list.slice(0, 7).concat([{ name: "其他", value: cents(rest) }]);
  }
  return { list: list, count: count };
}

/** 近 N 天每天的支出合计（没有账单的日子补 0，折线才连续） */
/** 近 N 天趋势（v0.11.3）：每天分别算支出 / 收入 / 结余（收入减支出） */
function dailyTrendSeries(days) {
  const todayKey = todayText();
  const startKey = shiftDateKey(todayKey, -(days - 1));
  const expense = {};
  const income = {};
  let expenseTotal = 0;
  let incomeTotal = 0;

  state.calendarRecords.forEach(function (record) {
    const key = dateKeyOf(record);
    if (key < startKey || key > todayKey) {
      return;
    }
    // X1 收口：不计入收支统计的账不进趋势 / 合计，但仍在下方明细列表里可见
    if (Number(record.exclude_from_stats || 0) === 1) {
      return;
    }
    const amount = Number(record.amount || 0);
    if (record.type === "expense") {
      expense[key] = (expense[key] || 0) + amount;
      expenseTotal += amount;
    } else if (record.type === "income") {
      income[key] = (income[key] || 0) + amount;
      incomeTotal += amount;
    }
  });

  const labels = [];
  const expenseValues = [];
  const incomeValues = [];
  const netValues = [];
  for (let i = 0; i < days; i += 1) {
    const key = shiftDateKey(startKey, i);
    labels.push(key.slice(5).replace("-", "/"));
    const dayExpense = cents(expense[key] || 0);
    const dayIncome = cents(income[key] || 0);
    expenseValues.push(dayExpense);
    incomeValues.push(dayIncome);
    netValues.push(cents(dayIncome - dayExpense));
  }
  return {
    labels: labels,
    expense: expenseValues,
    income: incomeValues,
    net: netValues,
    total: cents(expenseTotal + incomeTotal),
    expenseTotal: cents(expenseTotal),
    incomeTotal: cents(incomeTotal),
  };
}

/** Toolbox：保存图片 + 刷新（restore），按需求两件都开 */
function chartToolbox() {
  const palette = chartPalette();
  return {
    right: 4,
    top: 0,
    itemSize: 13,
    itemGap: 10,
    iconStyle: { borderColor: palette.text },
    feature: {
      saveAsImage: {
        title: "保存为图片",
        name: "智汇账-图表",
        pixelRatio: 2,
        backgroundColor: palette.surface,
      },
      restore: { title: "刷新图表" },
    },
  };
}

function pieOption(list, count) {
  const palette = chartPalette();
  const sliceColors = pieColors();
  const empty = !list.length;
  const total = money(list.reduce(function (sum, item) { return sum + item.value; }, 0));

  return {
    tooltip: {
      trigger: "item",
      formatter: function (params) {
        return (
          params.marker +
          params.name +
          "：" +
          money(params.value) +
          "（" +
          params.percent +
          "%）"
        );
      },
      backgroundColor: palette.surface,
      borderColor: palette.line,
      textStyle: { color: palette.strong },
    },
    toolbox: chartToolbox(),
    title: empty
      ? {
          text: "本月还没有支出记录",
          left: "center",
          top: "44%",
          textStyle: { color: palette.text, fontSize: 12, fontWeight: "normal" },
        }
      : undefined,
    color: sliceColors,
    legend: {
      type: "scroll",
      bottom: 0,
      icon: "circle",
      itemWidth: 8,
      itemHeight: 8,
      textStyle: { color: palette.text, fontSize: 11 },
      pageIconColor: palette.text,
      pageTextStyle: { color: palette.text },
    },
    series: [
      {
        name: "本月支出",
        type: "pie",
        radius: ["56%", "74%"],
        center: ["50%", "42%"],
        avoidLabelOverlap: true,
        itemStyle: {
          borderColor: palette.surface,
          borderWidth: 2,
          borderRadius: 4,
        },
        label: {
          color: palette.text,
          fontSize: 11,
          formatter: "{b} {d}%",
        },
        labelLine: { length: 8, length2: 8, lineStyle: { color: palette.line } },
        emphasis: {
          label: { fontSize: 12, fontWeight: "bold", color: palette.strong },
          itemStyle: { shadowBlur: 10, shadowColor: "rgba(15, 23, 42, .2)" },
        },
        data: empty
          ? []
          : list.map(function (item, index) {
              return {
                name: item.name,
                value: item.value,
                itemStyle: { color: sliceColors[index % sliceColors.length] },
              };
            }),
      },
    ],
    graphic: empty
      ? []
      : [
          {
            type: "text",
            left: "center",
            top: "36%",
            style: {
              text: total,
              fill: palette.strong,
              fontSize: total.length > 10 ? 10 : total.length > 7 ? 12 : 15,
              fontWeight: 600,
            },
            silent: true,
          },
          {
            type: "text",
            left: "center",
            top: "45%",
            style: { text: count + " 笔支出", fill: palette.text, fontSize: 11 },
            silent: true,
          },
        ],
  };
}

/**
 * 桌面端显示优化（D1）：近 30 天趋势的「稳健 Y 轴上限」
 * ------------------------------------------------------------------
 * 背景：实测 2026-12-14 首页数据 —— 11/16 有一笔收入 13962.82 元、结余 12451.82 元，
 *       其余日常波动只有 0～100 元。ECharts 自适应把上限顶到 15k，
 *       结果 30 天里有 29 天的折线全被压在 0 线附近（像素高度 < 2px），趋势完全看不出。
 * 做法：Tukey 上须（Q3 + 1.5×IQR）先判「异常点」；只有真的存在异常点时才封顶，
 *       封顶值 = 非异常样本最大值 ×1.12，再向上取整到 1/2/2.5/5×10^n 的整齐刻度。
 *       数据一律不动，取值不变，超限点靠 tooltip 显示真实金额（另在图上标一个峰值点）。
 *       没有异常点时返回 null，仍交给 ECharts 自适应，常规月份零变化。
 */
function trendNiceCeil(value) {
  if (!(value > 0)) {
    return 0;
  }
  const exp = Math.pow(10, Math.floor(Math.log10(value)));
  const steps = [1, 2, 2.5, 5, 10];
  for (let i = 0; i < steps.length; i += 1) {
    const candidate = steps[i] * exp;
    if (candidate >= value - 1e-9) {
      return Math.round(candidate * 100) / 100;
    }
  }
  return Math.round(10 * exp * 100) / 100;
}

function trendAxisCap(values) {
  if (!Array.isArray(values) || values.length < 4) {
    // 样本太少时 IQR 不可靠，直接交给 ECharts
    return null;
  }
  const sorted = values.slice().sort(function (a, b) {
    return a - b;
  });
  const at = function (p) {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))));
    return sorted[idx];
  };
  const q1 = at(0.25);
  const q3 = at(0.75);
  const fence = q3 + 1.5 * (q3 - q1);
  let innerMax = 0;
  sorted.forEach(function (v) {
    if (v <= fence && v > innerMax) {
      innerMax = v;
    }
  });
  // 没有超出上须的异常点 → 不封顶
  if (!(innerMax > 0) || innerMax >= sorted[sorted.length - 1]) {
    return null;
  }
  return trendNiceCeil(innerMax * 1.12);
}

function trendAxisBounds(series) {
  const positive = [];
  const negative = [];
  [series.expense, series.income, series.net, series.forecast].forEach(function (list) {
    (Array.isArray(list) ? list : []).forEach(function (v) {
      const n = Number(v);
      if (isFinite(n) && n > 0) {
        positive.push(n);
      } else if (isFinite(n) && n < 0) {
        negative.push(-n);
      }
    });
  });
  const max = trendAxisCap(positive);
  const negCap = trendAxisCap(negative);
  // 负向只在它真的会压扁图形时才封底（占正向刻度 40% 以上），
  // 否则保持 ECharts 自适应的整齐负刻度（如 -1000 / 0 / 1000 / 2000）
  const min = max && negCap && negCap > max * 0.4 ? -negCap : undefined;
  return { max: max, min: min };
}

function trendOption(series) {
  const palette = chartPalette();
  // v0.13.1：三条线的颜色全部走语义色出口（支出红 / 收入绿 / 结余灰），不再写死 hex
  const semantic = window.__chartColors();
  const dark = semantic.dark;
  const empty = series.total <= 0;
  const colors = {
    expense: semantic.expense,
    income: semantic.income,
    net: semantic.transfer,
  };
  const expenseAreaRgb = hexToRgbTriplet(semantic.expense) || [220, 38, 38];
  const netAreaRgb = hexToRgbTriplet(semantic.transfer) || [148, 163, 184];
  // v0.11.4：图例独占一行（top:30），toolbox 退到右上角（top:4），
  // grid.top 再让出两条标题带，保证图例 / 工具栏 / 折线三者不重叠
  const toolbox = chartToolbox();
  toolbox.right = 8;
  toolbox.top = 4;

  // 桌面端显示优化（D1）：有异常点时封顶 Y 轴，日常波动才看得出高低差
  const axisBounds = trendAxisBounds(series);
  const axisCap = axisBounds.max;
  let clippedPeak = null;
  if (axisCap) {
    [
      ["收入", series.income],
      ["结余", series.net],
      ["支出", series.expense],
    ].forEach(function (row) {
      (Array.isArray(row[1]) ? row[1] : []).forEach(function (v, i) {
        const n = Number(v);
        if (isFinite(n) && n > axisCap && (!clippedPeak || n > clippedPeak.value)) {
          clippedPeak = { name: row[0], value: n, index: i };
        }
      });
    });
  }
  // 封顶后超限点会被画到网格外，用一枚峰值标注把真实金额留在图上（tooltip 里也有）
  const peakMarkPoint = function (name, color) {
    if (!clippedPeak || clippedPeak.name !== name) {
      return undefined;
    }
    const labels = series.labels || [];
    const label = labels[clippedPeak.index] || "";
    // 峰值点靠右时标注放左边，避免文字被网格右缘裁掉
    const toRight = clippedPeak.index <= labels.length * 0.7;
    const amount =
      Math.abs(clippedPeak.value) >= 10000
        ? String(Math.round((clippedPeak.value / 1000)) / 10) + "万"
        : String(Math.round(clippedPeak.value * 100) / 100);
    return {
      symbol: "circle",
      symbolSize: 6,
      itemStyle: { color: color },
      label: {
        show: true,
        position: toRight ? "right" : "left",
        align: toRight ? "left" : "right",
        distance: 5,
        fontSize: 9,
        color: palette.strong,
        backgroundColor: palette.surface,
        padding: [1, 3],
        borderRadius: 3,
        formatter: label + " 峰值 " + amount,
      },
      data: [{ xAxis: label, yAxis: axisCap }],
    };
  };

  return {
    tooltip: {
      trigger: "axis",
      formatter: function (params) {
        const list = Array.isArray(params) ? params : [params];
        const lines = [list[0] ? list[0].axisValue : ""];
        list.forEach(function (point) {
          if (!point) {
            return;
          }
          lines.push(
            point.marker + point.seriesName + " " + money(point.value || 0)
          );
        });
        return lines.join("<br/>");
      },
      backgroundColor: palette.surface,
      borderColor: palette.line,
      textStyle: { color: palette.strong },
    },
    legend: {
      top: 30,
      right: 44,
      itemWidth: 14,
      itemHeight: 8,
      textStyle: { color: palette.text, fontSize: 10 },
      data: ["支出", "收入", "结余"],
    },
    toolbox: toolbox,
    title: empty
      ? {
          text: "近 30 天还没有收支",
          left: "center",
          top: "44%",
          textStyle: { color: palette.text, fontSize: 12, fontWeight: "normal" },
        }
      : undefined,
    grid: { left: 8, right: 12, top: 60, bottom: 6, containLabel: true },
    xAxis: {
      type: "category",
      boundaryGap: false,
      data: series.labels,
      axisLine: { lineStyle: { color: palette.line } },
      axisTick: { show: false },
      axisLabel: {
        color: palette.text,
        fontSize: 10,
        interval: 4,
        formatter: function (value) {
          return value;
        },
      },
    },
    yAxis: {
      type: "value",
      splitNumber: 3,
      // 未检测到异常点时保持 undefined，仍由 ECharts 自适应
      max: axisBounds.max,
      min: axisBounds.min,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: palette.text,
        fontSize: 10,
        formatter: function (value) {
          return value >= 1000 ? value / 1000 + "k" : value;
        },
      },
      splitLine: { lineStyle: { color: palette.line, type: "dashed" } },
    },
    series: [
      {
        name: "支出",
        type: "line",
        smooth: true,
        showSymbol: false,
        symbolSize: 6,
        data: series.expense,
        // 支出 / 收入实线，80% 不透明度让三条线叠在一起也能看清
        lineStyle: { width: 2.2, color: colors.expense, type: "solid", opacity: 0.8 },
        itemStyle: { color: colors.expense, opacity: 0.8 },
        markPoint: peakMarkPoint("支出", colors.expense),
        areaStyle: {
          color: {
            type: "linear",
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              {
                offset: 0,
                color: rgbaFromHex(semantic.expense, dark ? 0.22 : 0.18, expenseAreaRgb),
              },
              { offset: 1, color: rgbaFromHex(semantic.expense, 0.02, expenseAreaRgb) },
            ],
          },
        },
        emphasis: { focus: "series" },
      },
      {
        name: "收入",
        type: "line",
        smooth: true,
        showSymbol: false,
        symbolSize: 6,
        data: series.income,
        lineStyle: { width: 2.2, color: colors.income, type: "solid", opacity: 0.8 },
        itemStyle: { color: colors.income, opacity: 0.8 },
        markPoint: peakMarkPoint("收入", colors.income),
        emphasis: { focus: "series" },
      },
      {
        name: "结余",
        type: "line",
        smooth: true,
        showSymbol: false,
        symbolSize: 6,
        data: series.net,
        // 结余用虚线 + 半透明面积，压在最底层，不遮挡支出 / 收入
        z: 1,
        lineStyle: { width: 1.8, color: colors.net, type: "dashed", opacity: 0.8 },
        itemStyle: { color: colors.net, opacity: 0.8 },
        markPoint: peakMarkPoint("结余", colors.net),
        areaStyle: {
          color: {
            type: "linear",
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              {
                offset: 0,
                color: rgbaFromHex(semantic.transfer, dark ? 0.18 : 0.16, netAreaRgb),
              },
              { offset: 1, color: rgbaFromHex(semantic.transfer, 0.01, netAreaRgb) },
            ],
          },
        },
        emphasis: { focus: "series" },
      },
    ],
  };
}

/** 第一次真正画图时才 init，避免页面还没有数据就建实例 */
/** 旧版：窗口尺寸变化时同步重算 ECharts 画布，避免图表错位 */
let chartResizeTimer = null;
function scheduleChartResize() {
  window.clearTimeout(chartResizeTimer);
  chartResizeTimer = window.setTimeout(function () {
    if (pieChart) {
      pieChart.resize();
    }
    if (trendChart) {
      trendChart.resize();
    }
  }, 100);
}

function initCharts() {
  const mini = window.__zhzMiniCharts;
  if (!mini) {
    return false;
  }
  const pieEl = $("chart-pie");
  const trendEl = $("chart-trend");
  if (!pieEl || !trendEl) {
    return false;
  }

  if (!pieChart) {
    pieChart = mini.init(pieEl);
    if (!pieChart) {
      return false;
    }
    // Toolbox 的「刷新」会把图回到初始 option，这里重新喂一次最新数据
    pieChart.on("restore", function () {
      renderCharts();
    });
  }
  if (!trendChart) {
    trendChart = mini.init(trendEl);
    if (!trendChart) {
      return false;
    }
    trendChart.on("restore", function () {
      renderCharts();
    });
  }
  watchChartResize();
  // v0.10.2：图表容器 CSS 高度落定后再量一次，避免首屏按旧高度渲染
  window.setTimeout(function () {
    resizeCharts();
  }, 100);
  return true;
}

/**
 * 容器宽度变化时自己 resize。
 * 只靠 window.resize 不够：侧栏折叠、媒体查询换栏、窗口缩放后的回流都在
 * resize 事件之后才落定，图表会停在旧宽度上。
 */
let chartResizeObserver = null;
let chartResizeFrame = 0;

function watchChartResize() {
  if (chartResizeObserver || !("ResizeObserver" in window)) {
    return;
  }
  chartResizeObserver = new ResizeObserver(function () {
    window.cancelAnimationFrame(chartResizeFrame);
    chartResizeFrame = window.requestAnimationFrame(resizeCharts);
  });
  [pieChart, trendChart].forEach(function (chart) {
    if (chart && chart.getDom()) {
      chartResizeObserver.observe(chart.getDom());
    }
  });
}

function renderCharts() {
  if (!initCharts()) {
    return;
  }
  const pie = monthExpenseByCategory();
  const trend = dailyTrendSeries(30);

  pieChart.setOption(pieOption(pie.list, pie.count), true);
  trendChart.setOption(trendOption(trend), true);

  if ($("charts-sub")) {
    $("charts-sub").textContent =
      "本月支出 " +
      pie.count +
      " 笔 · 近 30 天 支出 " +
      money(trend.expenseTotal) +
      " · 收入 " +
      money(trend.incomeTotal);
  }
}

function resizeCharts() {
  [pieChart, trendChart].forEach(function (chart) {
    if (!chart) {
      return;
    }
    const dom = chart.getDom();
    // 首页被切走时容器宽 0，这时候 resize 会把画布压成 0，等它显示回来再量
    if (!dom || !dom.clientWidth) {
      return;
    }
    try {
      chart.resize();
    } catch (error) {
      // 容器被隐藏时 resize 可能失败，忽略即可
    }
  });
}

/* ---------- 全局搜索 ---------- */

/** 一条账单是否命中搜索词：分类名、备注、账户、金额、日期、类型都算 */
function matchesQuery(record, query) {
  if (!query) {
    return true;
  }
  const text = [
    record.category,
    record.note,
    record.account,
    record.to_account,
    String(record.amount),
    String(record.fee || 0),
    displayDate(record.date),
    TYPE_LABELS[record.type] || "",
  ]
    .join(" ")
    .toLowerCase();
  return text.indexOf(query) !== -1;
}

/** 首页「全部账单」表格用的数据：账户筛选由后端做，搜索在本地做 */
function filteredRecords() {
  const query = state.searchQuery.trim().toLowerCase();
  return state.allRecords.filter(function (record) {
    return matchesQuery(record, query);
  });
}

/* ---------- 近 7 天分组卡片 ---------- */

/** 在 YYYY-MM-DD 上加减天数，返回同样格式。不碰时区，纯字符串进 / 字符串出 */
function shiftDateKey(dateKey, delta) {
  const parts = dateKey.split("-").map(Number);
  const date = new Date(parts[0], parts[1] - 1, parts[2]);
  date.setDate(date.getDate() + delta);
  return (
    date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate())
  );
}

function weekdayText(dateKey) {
  const parts = dateKey.split("-").map(Number);
  const names = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return names[new Date(parts[0], parts[1] - 1, parts[2]).getDay()];
}

/** 近 7 天里的一条账单（点击整行 → 详情弹窗） */
function recentRowHtml(record) {
  const timeText = displayDate(record.date).slice(11) || "00:00";
  const note = record.note
    ? '<span class="recent-note">' + escapeHtml(record.note) + "</span>"
    : "";
  return (
    '<button class="recent-row" type="button" data-id="' +
    record.id +
    '">' +
    '<span class="recent-meta">' +
    '<span class="recent-time">' +
    escapeHtml(timeText) +
    "</span>" +
    '<span class="recent-label">' +
    categoryLabel(record) +
    "</span>" +
    note +
    "</span>" +
    '<span class="recent-amount">' +
    amountCellHtml(record) +
    "</span>" +
    "</button>"
  );
}

/** 近 7 天账单：按天分组，今天 / 昨天优先，日期新的在上 */
function renderRecentGroups() {
  const box = $("recent-groups");
  if (!box) {
    return;
  }

  // B7: 近 7 天没有数据源时不显示「还没有记账」，明确提示联网后加载。
  if (state.recordsUnloaded) {
    if ($("recent-summary")) {
      $("recent-summary").textContent = "需要联网加载";
    }
    box.innerHTML = emptyBlockHtml("请联网后加载账单", "当前离线");
    return;
  }

  const query = state.searchQuery.trim().toLowerCase();
  const todayKey = todayText();
  const startKey = shiftDateKey(todayKey, -6);
  const yesterdayKey = shiftDateKey(todayKey, -1);

  const recent = state.calendarRecords.filter(function (record) {
    const key = dateKeyOf(record);
    return key >= startKey && key <= todayKey && matchesQuery(record, query);
  });

  const groups = [];
  const index = {};
  recent.forEach(function (record) {
    const key = dateKeyOf(record);
    if (!index[key]) {
      index[key] = { key: key, records: [] };
      groups.push(index[key]);
    }
    index[key].records.push(record);
  });
  groups.sort(function (a, b) {
    return b.key.localeCompare(a.key);
  });

  if ($("recent-summary")) {
    $("recent-summary").textContent = query
      ? "搜索「" + state.searchQuery.trim() + "」命中的近 7 天账单"
      : countText({
          count: recent.length,
          scope: "近 7 天",
          keepZero: true,
          suffix: "，点任意一条看详情",
        });
  }

  if (!groups.length) {
    box.innerHTML = !query && !state.calendarRecords.length
      ? ledgerEmptyHtml()
      : emptyBlockHtml(query ? "近 7 天没有匹配的账单" : "近 7 天还没有记账，点右上角「+ 记一笔」");
    return;
  }

  box.innerHTML = groups
    .map(function (group) {
      const summary = summarize(group.records);
      let dayLabel;
      if (group.key === todayKey) {
        dayLabel = "今天";
      } else if (group.key === yesterdayKey) {
        dayLabel = "昨天";
      } else {
        dayLabel = group.key.slice(5).replace("-", " 月 ") + " 日";
      }

      const rows = group.records
        .slice()
        .sort(function (a, b) {
          return String(displayDate(b.date)).localeCompare(String(displayDate(a.date)));
        })
        .map(recentRowHtml)
        .join("");

      return (
        '<section class="recent-group">' +
        '<div class="recent-group-head">' +
        '<span class="recent-day">' +
        dayLabel +
        "<em>" +
        group.key.slice(5) +
        " " +
        weekdayText(group.key) +
        "</em></span>" +
        '<span class="recent-day-total">支 ' +
        money(summary.expense) +
        " / 收 " +
        money(summary.income) +
        "</span>" +
        "</div>" +
        '<div class="recent-rows">' +
        rows +
        "</div>" +
        "</section>"
      );
    })
    .join("");
}

/** 数据都拉回来之后，一次性刷新三栏看板 */
function renderDashboard() {
  renderHero();
  renderBudget();
  renderCharts();
  renderRecentGroups();
  renderFab();
}

/* ---------- v0.14.0-TST：近 7 天账单的刷新与折叠 ---------- */

/** 记账成功后清掉全局搜索词，否则近 7 天会按旧关键词过滤，看起来像没刷新 */
function clearSearchForNewRecord() {
  const box = $("global-search");
  if (!state.searchQuery && !(box && box.value)) {
    return;
  }
  state.searchQuery = "";
  if (box) {
    box.value = "";
  }
}

/** 强制重渲染近 7 天账单：手动 / AI / 截图记账成功后都会显式调一次 */
function refreshRecentPanel() {
  if ($("recent-groups")) {
    renderRecentGroups();
  }
}

const LS_RECENT_COLLAPSED = "ai-accounting-recent-collapsed";

function readRecentCollapsed() {
  try {
    return localStorage.getItem(LS_RECENT_COLLAPSED) === "1";
  } catch (error) {
    return false;
  }
}

/** 默认展开：只有用户手动收起来过才隐藏（折叠状态按浏览器记住，不跨设备） */
function applyRecentCollapsed(collapsed) {
  const box = $("recent-groups");
  const button = $("recent-toggle");
  if (box) {
    box.hidden = collapsed;
  }
  if (button) {
    button.textContent = collapsed ? "展开" : "收起";
    button.setAttribute("aria-expanded", collapsed ? "false" : "true");
  }
}

function toggleRecentPanel() {
  const box = $("recent-groups");
  if (!box) {
    return;
  }
  const collapsed = !box.hidden;
  applyRecentCollapsed(collapsed);
  try {
    localStorage.setItem(LS_RECENT_COLLAPSED, collapsed ? "1" : "0");
  } catch (error) {
    // 隐私模式写不进 localStorage 时只影响「记住状态」，本次折叠照常生效
  }
}

/* ==================== 账单列表 ==================== */

/** 旧版：金额语义色——收入绿、支出红、转账等资金流转深灰 */
function amountCellHtml(record) {
  const text = mascotRecordAmountText(record);
  if (record.type === "income") {
    return '<span class="amt-income">+' + text + "</span>";
  }
  if (record.type === "transfer") {
    const fee = Number(record.fee || 0);
    const feeTip = fee > 0 ? '<div class="fee-note">含手续费 ' + money(fee) + "</div>" : "";
    return '<span class="amt-neutral">' + text + "</span>" + feeTip;
  }
  return '<span class="amt-expense">-' + text + "</span>";
}

function feedAmountHtml(record) {
  const text = mascotRecordAmountText(record);
  if (record.type === "income") {
    return '<span class="amt-income">+' + text + "</span>";
  }
  if (record.type === "transfer") {
    return '<span class="amt-neutral">' + text + "</span>";
  }
  return '<span class="amt-expense">-' + text + "</span>";
}

/** 只取时间 HH:MM，列表左侧灰色小字用 */
function timeOf(record) {
  const match = String(displayDate(record.date) || "").match(/(\d{1,2}:\d{2})/);
  return match ? match[1] : "";
}

/**
 * 旧版：当时余额快照。
 * 账单没有存历史余额，这里从账户当前余额出发，按时间倒着把每笔的影响减回去，
 * 得到「这一笔记完之后」的余额。借贷没有账单行，跨过借贷日期时会有一点误差。
 */
function balanceSnapshots(records) {
  const balances = {};
  state.accounts.forEach(function (account) {
    balances[account.name] = Number(account.balance || 0);
  });
  const snapshots = {};
  records.forEach(function (record) {
    if (record.account && Object.prototype.hasOwnProperty.call(balances, record.account)) {
      snapshots[record.id] = balances[record.account];
    }
    reverseBalanceEffects(balances, record);
  });
  return snapshots;
}

function reverseBalanceEffects(balances, record) {
  const account = record.account;
  const amount = Number(record.amount || 0);
  if (record.type === "expense") {
    if (Object.prototype.hasOwnProperty.call(balances, account)) {
      balances[account] += amount;
    }
  } else if (record.type === "income") {
    if (Object.prototype.hasOwnProperty.call(balances, account)) {
      balances[account] -= amount;
    }
  } else if (record.type === "transfer") {
    if (Object.prototype.hasOwnProperty.call(balances, account)) {
      balances[account] += amount + Number(record.fee || 0);
    }
    if (record.to_account && Object.prototype.hasOwnProperty.call(balances, record.to_account)) {
      balances[record.to_account] -= amount;
    }
  }
}

/** App 列表流的一行：时间 · 分类/备注 · 金额 + 余额快照 */
function feedRowHtml(record, snapshots, options) {
  options = options || {};
  const snapshot = snapshots ? snapshots[record.id] : undefined;
  const sub = [];
  if (record.note) {
    sub.push(escapeHtml(record.note));
  }
  if (options.showAccount) {
    sub.push(escapeHtml(record.account || ""));
  }
  const meta = escapeHtml(timeOf(record)) + (sub.length ? " · " + sub.join(" · ") : "");
  const iconName = record.type === "transfer" ? "转账" : record.category;
  return (
    '<div class="feed-row" role="button" tabindex="0" data-id="' +
    record.id +
    '">' +
    '<span class="feed-badge">' + entityIconHtml("category", iconName, 38) + "</span>" +
    '<span class="feed-main">' +
    '<span class="feed-cat">' + categoryLabel(record) + "</span>" +
    '<span class="feed-note">' + meta + "</span>" +
    "</span>" +
    '<span class="feed-right">' +
    '<span class="feed-amount">' + feedAmountHtml(record) + "</span>" +
    (snapshot === undefined
      ? ""
      : '<span class="feed-balance">余额 ' + money(snapshot) + "</span>") +
    "</span></div>"
  );
}

/**
 * 按「月表头 → 日表头 → 明细」渲染整段账单流。
 * totalRecords 用于月表头汇总（分页时仍然显示整月总额）。
 */
function feedGroupsHtml(records, snapshots, options) {
  options = options || {};
  if (!records.length) {
    return feedEmptyHtml(options.emptyHint || "这里还没有账单");
  }
  // v0.16.68：分段渲染支持——aggregateRecords 用全量账单算年/月/日汇总（分段时表头金额不缩水），
  // carry / carryOut 把上一段末尾的 年/月/日 游标带进下一段，跨段不重复输出表头。
  const aggregate = options.aggregateRecords || records;
  const monthTotals = new Map();
  const dayTotals = new Map();
  const yearTotals = new Map();
  aggregate.forEach(function (record) {
    const key = dateKeyOf(record);
    const monthKey = key.slice(0, 7);
    const yearKey = key.slice(0, 4);
    const amount = Number(record.amount || 0);
    [
      [monthTotals, monthKey],
      [dayTotals, key],
      [yearTotals, yearKey],
    ].forEach(function (pair) {
      const bucket = pair[0].get(pair[1]) || { income: 0, expense: 0, count: 0 };
      bucket.count += 1;
      if (record.type === "income") {
        bucket.income += amount;
      } else if (record.type === "expense") {
        bucket.expense += amount;
      }
      pair[0].set(pair[1], bucket);
    });
  });

  let html = "";
  const carry = options.carry || null;
  let currentYear = carry ? carry.year || "" : "";
  let currentMonth = carry ? carry.month || "" : "";
  let currentDay = carry ? carry.day || "" : "";
  let yearCollapsed = currentYear ? isCollapsed(LS_FEED_COLLAPSE, "year:" + currentYear) : false;
  let monthCollapsed = currentMonth ? isCollapsed(LS_FEED_COLLAPSE, "month:" + currentMonth) : false;
  let dayCollapsed = currentDay ? isCollapsed(LS_FEED_COLLAPSE, "day:" + currentDay) : false;

  records.forEach(function (record) {
    const key = dateKeyOf(record);
    const yearKey = key.slice(0, 4);
    const monthKey = key.slice(0, 7);

    if (yearKey !== currentYear) {
      currentYear = yearKey;
      currentMonth = "";
      currentDay = "";
      yearCollapsed = isCollapsed(LS_FEED_COLLAPSE, "year:" + yearKey);
      const totals = yearTotals.get(yearKey) || { income: 0, expense: 0, count: 0 };
      html +=
        '<div class="feed-year' + (yearCollapsed ? " is-collapsed" : "") +
        '" data-collapse="year" data-collapse-key="year:' + yearKey + '" role="button" tabindex="0">' +
        '<span class="feed-year-main">' + escapeHtml(yearKey) + " 年</span>" +
        '<span class="feed-year-sub">' + totals.count + " 笔 · 收 " + money(totals.income) +
        " · 支 " + money(totals.expense) + "</span></div>";
    }
    if (yearCollapsed) {
      return;
    }

    if (monthKey !== currentMonth) {
      currentMonth = monthKey;
      currentDay = "";
      monthCollapsed = isCollapsed(LS_FEED_COLLAPSE, "month:" + monthKey);
      const totals = monthTotals.get(monthKey) || { income: 0, expense: 0, count: 0 };
      html +=
        '<div class="feed-month' + (monthCollapsed ? " is-collapsed" : "") +
        '" data-collapse="month" data-collapse-key="month:' + monthKey + '" role="button" tabindex="0">' +
        "<span>" + escapeHtml(yearKey) + "年" + Number(monthKey.slice(5, 7)) + "月</span>" +
        '<span class="feed-month-sub">收 ' + money(totals.income) + " · 支 " + money(totals.expense) +
        "</span></div>";
    }
    if (monthCollapsed) {
      return;
    }

    if (key !== currentDay) {
      currentDay = key;
      dayCollapsed = isCollapsed(LS_FEED_COLLAPSE, "day:" + key);
      const totals = dayTotals.get(key) || { income: 0, expense: 0, count: 0 };
      html +=
        '<div class="feed-day' + (dayCollapsed ? " is-collapsed" : "") +
        '" data-collapse="day" data-collapse-key="day:' + key + '" role="button" tabindex="0">' +
        "<span>" + Number(key.slice(8, 10)) + "日</span>" +
        '<span class="feed-day-sub">' + totals.count + " 笔 · 收 " + money(totals.income) +
        " · 支 " + money(totals.expense) + "</span></div>";
    }
    if (dayCollapsed) {
      return;
    }

    html += feedRowHtml(record, snapshots, options);
  });

  if (options.carryOut) {
    options.carryOut.year = currentYear;
    options.carryOut.month = currentMonth;
    options.carryOut.day = currentDay;
  }
  return html;
}

function ledgerEmptyHtml() {
  return '<div class="ledger-empty">' +
    '<div class="ledger-empty-art" aria-hidden="true">' +
    '<span class="ledger-empty-book"></span>' + mascotSvgHtml(64) + '</div>' +
    '<p>还没有账单</p>' +
    '<button type="button" class="btn btn-sm btn-outline-primary" data-ledger-first-record>记一笔</button>' +
    '</div>';
}

function feedEmptyHtml(hint, title) {
  return '<div class="feed-empty">' + emptyStateInner(hint, title) + "</div>";
}

/* ---------- 分页 / 滚动加载（v0.06.3） ---------- */

/** 每页条数：localStorage 里只认 20 / 50 / 100 / 0（0 = 不分页）；没存过就是 20 */
function readPageSize() {
  const raw = localStorage.getItem(LS_PAGE_SIZE);
  if (raw === null || raw === "") {
    return 20;
  }
  const saved = Number(raw);
  return PAGE_SIZE_OPTIONS.indexOf(saved) >= 0 ? saved : 20;
}

/** 搜索 / 切账户 / 换每页条数后回到第一页 */
function resetPaging() {
  state.pageIndex = 1;
  state.renderedCount = state.pageSize === 0 ? INFINITE_STEP : 0;
}

function pageCountOf(total) {
  if (!state.pageSize) {
    return 1;
  }
  return Math.max(1, Math.ceil(total / state.pageSize));
}

/** 页码按钮：首页、末页、当前页 ±1，中间用 … 省略 */
function pageButtonsHtml(pageCount) {
  const current = state.pageIndex;
  const wanted = [1, current - 1, current, current + 1, pageCount];
  const pages = [];
  wanted.forEach(function (number) {
    if (number >= 1 && number <= pageCount && pages.indexOf(number) === -1) {
      pages.push(number);
    }
  });
  pages.sort(function (a, b) {
    return a - b;
  });

  let html =
    '<button class="pager-btn" type="button" data-page="' +
    (current - 1) +
    '"' +
    (current <= 1 ? " disabled" : "") +
    ' aria-label="上一页">‹</button>';

  let previous = 0;
  pages.forEach(function (number) {
    if (previous && number - previous > 1) {
      html += '<span class="pager-ellipsis">…</span>';
    }
    html +=
      '<button class="pager-btn' +
      (number === current ? " is-active" : "") +
      '" type="button" data-page="' +
      number +
      '" aria-current="' +
      (number === current ? "page" : "false") +
      '">' +
      number +
      "</button>";
    previous = number;
  });

  html +=
    '<button class="pager-btn" type="button" data-page="' +
    (current + 1) +
    '"' +
    (current >= pageCount ? " disabled" : "") +
    ' aria-label="下一页">›</button>';

  return html;
}

/**
 * 统一计数文案口径（B2-06）。
 *
 * 全站出现的「共 N 笔」家族以前是散在各处手拼字符串，口径容易走偏（有的带
 * 「当前筛选」前缀、有的用「账单」、有的用「近 7 天」）。这里收成一个出口：
 *
 *   countText({count: 12})                        → "共 12 笔"
 *   countText({count: 12, filtered: true})        → "当前筛选共 12 笔"
 *   countText({count: 12, scope: "账单"})          → "账单共 12 笔"
 *   countText({count: 0, filtered: true})         → "当前筛选无账单"
 *   countText({count: 0})                         → "共 0 笔"
 *
 * 纯重构：所有调用点的输出与改造前逐字一致，不改变任何用户可见文案。
 *
 * @param {Object} opts
 * @param {number} opts.count 条数
 * @param {string} [opts.scope] 计数范围前缀，如「账单」「近 7 天」（不计入筛选态）
 * @param {boolean} [opts.filtered] 是否筛选态，优先级高于 scope
 * @param {string} [opts.empty] 空态文案覆盖（默认按筛选态取「当前筛选无账单」/「共 0 笔」）
 * @param {boolean} [opts.keepZero] 数量为 0 也走计数句式（如「账单共 0 笔」）
 * @param {string} [opts.countMarkup] 数字位的 HTML 覆盖，如 "<b>12</b>"
 * @param {string} [opts.suffix] 追加后缀，如「，点任意一条看详情」
 * @returns {string}
 */
function countText(opts) {
  opts = opts || {};
  const total = Number(opts.count || 0);
  const filtered = Boolean(opts.filtered);
  const suffix = opts.suffix || "";

  if (!total && !opts.keepZero) {
    const empty = typeof opts.empty === "string"
      ? opts.empty
      : filtered
      ? "当前筛选无账单"
      : "共 0 笔";
    return empty + suffix;
  }

  // 筛选态一律用「当前筛选共」，不看 scope，避免出现「当前筛选近 7 天共」这种怪组合
  const label = filtered ? "当前筛选共 " : (opts.scope || "") + "共 ";
  const number = opts.countMarkup != null ? opts.countMarkup : total;
  return label + number + " 笔" + suffix;
}

/** 计数空态口径：筛选后无结果要明说，别让用户误以为库里一条账单都没有 */
function emptyCountText(filtered) {
  return countText({ count: 0, filtered: filtered });
}

/** 首页账单流是否处于筛选态（搜索词为本地过滤，账户筛选由后端做） */
function hasRecordFilter() {
  const account = $("filter-account");
  return Boolean(
    (state.searchQuery && state.searchQuery.trim()) ||
      (account && account.value)
  );
}

function renderPager(total, filtered) {
  const info = $("pager-info");
  const pages = $("pager-pages");
  const sizeSelect = $("page-size");
  if (sizeSelect && Number(sizeSelect.value) !== state.pageSize) {
    sizeSelect.value = String(state.pageSize);
  }
  if (!info || !pages) {
    return;
  }
  if (typeof filtered !== "boolean") {
    filtered = hasRecordFilter();
  }

  // 一条都没有：区分「筛选后无结果」与「确实没有任何账单」，别摆空的第 1/1 页
  if (!total) {
    info.textContent = emptyCountText(filtered);
    pages.innerHTML = "";
    return;
  }

  if (!state.pageSize) {
    const shown = Math.min(state.renderedCount, total);
    info.textContent =
      countText({ count: total, filtered: filtered }) +
      " · 已展示 " +
      shown +
      " 笔" +
      (shown < total ? "（滚动到底自动加载）" : "");
    pages.innerHTML = "";
    return;
  }

  const pageCount = pageCountOf(total);
  state.pageIndex = Math.min(Math.max(1, state.pageIndex), pageCount);
  const start = total ? (state.pageIndex - 1) * state.pageSize + 1 : 0;
  const end = Math.min(total, state.pageIndex * state.pageSize);
  info.textContent =
    countText({ count: total, filtered: filtered }) +
    " · 第 " +
    start +
    "–" +
    end +
    " 条 · " +
    state.pageIndex +
    "/" +
    pageCount +
    " 页";
  pages.innerHTML = pageButtonsHtml(pageCount);
}

function sentinelText(rendered, total) {
  const filtered = hasRecordFilter();
  if (!total) {
    return countText({ count: 0, filtered: filtered });
  }
  const left = Math.max(0, total - rendered);
  return left
    ? "继续往下滚，自动加载剩余 " + left + " 条…"
    : "已经到底啦，" + countText({ count: total, filtered: filtered });
}

function sentinelRowHtml(rendered, total) {
  return (
    '<tr class="sentinel-row"><td colspan="6" class="sentinel-cell" id="scroll-sentinel">' +
    sentinelText(rendered, total) +
    "</td></tr>"
  );
}

/** 旧版：列表流的滚动哨兵（div 版） */
function sentinelFeedHtml(rendered, total) {
  return (
    '<div class="feed-sentinel" id="scroll-sentinel">' + sentinelText(rendered, total) + "</div>"
  );
}

let recordObserver = null;

function stopRecordObserver() {
  if (recordObserver) {
    recordObserver.disconnect();
    recordObserver = null;
  }
}

/** 不分页模式：监听表格底部的哨兵行，进入视口就追加 20 条 */
function observeScrollSentinel() {
  const sentinel = $("scroll-sentinel");
  if (!sentinel || !("IntersectionObserver" in window)) {
    return;
  }
  stopRecordObserver();
  recordObserver = new IntersectionObserver(
    function (entries) {
      const hit = entries.some(function (entry) {
        return entry.isIntersecting;
      });
      if (hit) {
        appendMoreRecords();
      }
    },
    { rootMargin: "180px 0px", threshold: 0 }
  );
  recordObserver.observe(sentinel);
}

/**
 * 滚动兜底：某些环境（老浏览器 / 隐藏容器）IntersectionObserver 不触发，
 * 就在 scroll 事件里按哨兵行的位置判断一次，保证「滚到底自动加载」一定生效。
 */
function maybeAppendOnScroll() {
  if (state.pageSize !== 0) {
    return;
  }
  const sentinel = $("scroll-sentinel");
  if (!sentinel) {
    return;
  }
  const rect = sentinel.getBoundingClientRect();
  const viewport =
    window.innerHeight || document.documentElement.clientHeight || 0;
  if (viewport > 0 && rect.top - viewport < 160 && rect.bottom > -160) {
    appendMoreRecords();
  }
}

/** 追加下一批 20 条：只往表格尾部插，不重建已有行 */
function appendMoreRecords() {
  if (state.pageSize !== 0) {
    return;
  }
  const records = filteredRecords();
  const total = records.length;
  if (state.renderedCount >= total) {
    return;
  }
  if (!$("scroll-sentinel")) {
    return;
  }

  // 旧版：列表流按「月/日表头 + 明细」整段渲染，追加时整体重绘前缀保持一致
  state.renderedCount = Math.min(total, state.renderedCount + INFINITE_STEP);
  renderRecords();
  renderPager(total);
  if (state.renderedCount >= total) {
    stopRecordObserver();
  }
}

/* v0.18：首页「全部账单」面板（#home-records-panel）已被全局样式永久隐藏，
   首屏不再白渲染 230+ 节点；若未来有入口把它显示出来，监听属性变化补渲染。 */
let recordsPanelObserver = null;
function watchRecordsPanelVisibility() {
  const host = $("home-records-panel");
  if (!host || recordsPanelObserver || !window.MutationObserver) {
    return;
  }
  recordsPanelObserver = new MutationObserver(function () {
    if (!host.hidden && getComputedStyle(host).display !== "none" && state.recordsRenderDirty) {
      renderRecords();
    }
  });
  recordsPanelObserver.observe(host, {
    attributes: true,
    attributeFilter: ["hidden", "class", "style"],
  });
}

function renderRecords() {
  const box = $("record-list");
  if (!box) {
    return;
  }
  const panelHost = $("home-records-panel");
  if (panelHost && (panelHost.hidden || getComputedStyle(panelHost).display === "none")) {
    state.recordsRenderDirty = true;
    watchRecordsPanelVisibility();
    return;
  }
  state.recordsRenderDirty = false;

  // B7: 全部账单没有数据源时不再显示「还没有记录」，避免把离线说成空账本。
  if (state.recordsUnloaded) {
    stopRecordObserver();
    state.renderedCount = 0;
    box.innerHTML = feedEmptyHtml("请联网后加载账单", "当前离线");
    renderPager(0);
    return;
  }

  // 搜索词在本地过滤，账户筛选已经由后端做过
  const records = filteredRecords();
  const query = state.searchQuery.trim();
  const total = records.length;

  if (!total) {
    stopRecordObserver();
    state.renderedCount = 0;
    box.innerHTML = query
      ? feedEmptyHtml("没有匹配「" + query + "」的账单，换个关键词试试")
      : feedEmptyHtml("还没有记录，点右上角「+ 记一笔」开始吧");
    renderPager(0);
    return;
  }

  const showAccount = !($("filter-account") && $("filter-account").value);
  const snapshots = balanceSnapshots(records);

  // 不分页：先渲染 20 条，之后交给 IntersectionObserver 追加
  if (!state.pageSize) {
    state.renderedCount = Math.min(
      Math.max(state.renderedCount, INFINITE_STEP),
      total
    );
    box.innerHTML =
      feedGroupsHtml(records.slice(0, state.renderedCount), snapshots, {
        showAccount: showAccount,
        totalRecords: records,
      }) + sentinelFeedHtml(state.renderedCount, total);
    renderPager(total);
    observeScrollSentinel();
    return;
  }

  // 分页：只渲染当前页
  stopRecordObserver();
  const pageCount = pageCountOf(total);
  state.pageIndex = Math.min(Math.max(1, state.pageIndex), pageCount);
  const start = (state.pageIndex - 1) * state.pageSize;
  box.innerHTML = feedGroupsHtml(records.slice(start, start + state.pageSize), snapshots, {
    showAccount: showAccount,
    totalRecords: records,
  });
  renderPager(total);
}

/** 账户流水的一行（5 列：时间 / 类型 / 分类 / 金额 / 备注） */
function accountRowHtml(record) {
  return (
    '<tr data-id="' +
    record.id +
    '" tabindex="0">' +
    '<td class="col-time">' +
    escapeHtml(displayDate(record.date)) +
    "</td>" +
    '<td class="col-type">' +
    (TYPE_BADGES[record.type] || TYPE_BADGES.expense) +
    "</td>" +
    "<td>" +
    categoryLabel(record) +
    "</td>" +
    '<td class="text-end col-amount">' +
    amountCellHtml(record) +
    "</td>" +
    '<td class="note-cell" title="' +
    (record.note ? escapeHtml(record.note) : "") +
    '">' +
    (record.note ? escapeHtml(record.note) : "-") +
    "</td>" +
    "</tr>"
  );
}

/* v0.16.68：账户流水增量渲染。
   旧实现一次性把该账户全部流水塞进 #account-records（线上账户 500+ 条 ≈ 6000 节点），
   每次切到资产页这些节点都要重新算样式（桌面实测单次样式重算约 230ms）。
   现在首屏只渲染 24 条左右（按天边界对齐），滚到接近底部再追加下一批；
   表头汇总仍按全量账单计算、跨段不重复表头，外观与滚动体验和旧版一致。 */
const ACCOUNT_FEED_STEP = 24;
let accountFeedShown = 0;
let accountFeedCarry = null;
let accountFeedScrollBound = false;

function accountFeedSentinel() {
  return document.getElementById("account-feed-sentinel");
}

function removeAccountFeedSentinel() {
  const old = accountFeedSentinel();
  if (old && old.parentNode) {
    old.parentNode.removeChild(old);
  }
}

function accountFeedEndIndex(records, from, limit) {
  let end = Math.min(records.length, from + limit);
  if (end < records.length) {
    const lastDay = dateKeyOf(records[end - 1]);
    while (end < records.length && dateKeyOf(records[end]) === lastDay) {
      end += 1;
    }
  }
  return end;
}

function accountFeedSentinelHtml(shown, total) {
  return '<div class="feed-sentinel" id="account-feed-sentinel">' + sentinelText(shown, total) + "</div>";
}

function appendAccountRecordsChunk() {
  const box = $("account-records");
  const records = state.detailRecords || [];
  if (!box || accountFeedShown >= records.length) {
    removeAccountFeedSentinel();
    return;
  }
  const end = accountFeedEndIndex(records, accountFeedShown, ACCOUNT_FEED_STEP);
  const carryOut = {};
  const html = feedGroupsHtml(records.slice(accountFeedShown, end), balanceSnapshots(records), {
    aggregateRecords: records,
    carry: accountFeedCarry,
    carryOut: carryOut,
    emptyHint: "这个账户还没有流水",
  });
  removeAccountFeedSentinel();
  box.insertAdjacentHTML(
    "beforeend",
    html + (end < records.length ? accountFeedSentinelHtml(end, records.length) : "")
  );
  accountFeedCarry = carryOut;
  accountFeedShown = end;
}

function fillAccountFeedViewport() {
  const box = $("account-records");
  const records = state.detailRecords || [];
  if (!box || !box.clientHeight || box.hidden) {
    return;
  }
  let guard = 0;
  while (
    accountFeedShown < records.length &&
    box.scrollHeight <= box.clientHeight + 80 &&
    guard < 8
  ) {
    appendAccountRecordsChunk();
    guard += 1;
  }
}

function bindAccountFeedScroll() {
  if (accountFeedScrollBound) {
    return;
  }
  const box = $("account-records");
  if (!box) {
    return;
  }
  accountFeedScrollBound = true;
  box.addEventListener(
    "scroll",
    function () {
      if (accountFeedShown >= (state.detailRecords || []).length) {
        return;
      }
      if (box.scrollTop + box.clientHeight >= box.scrollHeight - 240) {
        appendAccountRecordsChunk();
      }
    },
    { passive: true }
  );
}

function renderAccountRecords(options) {
  const box = $("account-records");
  if (!box) {
    return;
  }
  const records = state.detailRecords || [];

  if (!records.length) {
    accountFeedShown = 0;
    accountFeedCarry = null;
    box.innerHTML = feedEmptyHtml("这个账户还没有流水");
    return;
  }

  if (options && options.reset) {
    accountFeedShown = 0;
    accountFeedCarry = null;
  }
  if (!accountFeedShown) {
    accountFeedShown = accountFeedEndIndex(records, 0, ACCOUNT_FEED_STEP);
  }
  accountFeedShown = Math.min(accountFeedShown, records.length);

  // 旧版：月表头 → 日表头 → 流水行；右侧金额带当时余额快照
  // v0.13.2：默认全展开（不读历史缓存），但点表头仍可收起 / 再展开，会话内保持
  const snapshots = balanceSnapshots(records);
  const carryOut = {};
  const html = feedGroupsHtml(records.slice(0, accountFeedShown), snapshots, {
    aggregateRecords: records,
    carryOut: carryOut,
    emptyHint: "这个账户还没有流水",
  });
  accountFeedCarry = carryOut;
  box.innerHTML =
    html +
    (accountFeedShown < records.length ? accountFeedSentinelHtml(accountFeedShown, records.length) : "");
  bindAccountFeedScroll();
  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(fillAccountFeedViewport);
  } else {
    fillAccountFeedViewport();
  }
}

async function loadRecords() {
  const finish = beginTableLoad($("record-list"), 6);
  try {
    const account = $("filter-account").value;
    const query = account ? "?account=" + encodeURIComponent(account) : "";
    const data = await api("/api/records" + query);
    state.allRecords = data.records || [];
    state.recordsUnloaded = false;

    renderRecords();
    renderCategoryTree();
  } finally {
    finish();
  }
}

async function refreshDetail() {
  if (!state.detailAccount) {
    return;
  }
  // v0.13.3：投资账户的右栏是看板，账目变动交给看板自己刷新（只刷当前可见的视图）
  if (
    typeof window.isInvestmentAccount === "function" &&
    window.isInvestmentAccount(findAccount(state.detailAccount))
  ) {
    if (typeof window.investOnRecordChanged === "function") {
      window.investOnRecordChanged();
    }
    renderAccountBalanceCard();
    return;
  }
  const finish = beginTableLoad($("account-records"), 5);
  try {
    const data = await api("/api/records?account=" + encodeURIComponent(state.detailAccount));
    state.detailRecords = data.records || [];
    renderAccountRecords();
    renderAccountBalanceCard();
  } finally {
    finish();
  }
}

/* ==================== 日历 ==================== */

/* ==================== 日历 ==================== */

function pad2(value) {
  return String(value).padStart(2, "0");
}

/** 账单归属的日期，统一成 YYYY-MM-DD */
function dateKeyOf(record) {
  return displayDate(record.date).slice(0, 10);
}

function monthPrefix(year, month) {
  return year + "-" + pad2(month + 1) + "-";
}

/**
 * 收支统计统一口径（v0.16.21 X1 收口）：`exclude_from_stats === 1` 的账
 * 仍然留在账单明细里、也仍然动账户余额，但绝不再进任何收支金额合计。
 * 后端口径同式：`exclude_from_stats IS NULL OR exclude_from_stats = 0`。
 */
function countedRecords(records) {
  return (records || []).filter(function (record) {
    return Number((record && record.exclude_from_stats) || 0) !== 1;
  });
}

/**
 * 一组账单的收入 / 支出 / 结余（转账不算收入也不算支出）。
 * v0.16.21（X1 收口）：首页 hero / 预算 / 近 7 天分组 / 年度 12 个月格
 * 全都走这里，所以在函数入口统一剔除「不计入收支统计」的账 ——
 * 一处收口覆盖所有金额场景，避免再出现「账单页排除了、首页却照算」。
 * 只统计码（count）语义：计入统计的笔数；需要「全部笔数」的场景请用
 * summarizeStats()（它会把 count 覆盖回全量）。明细渲染不要用本函数计数。
 */
function summarize(records) {
  records = countedRecords(records);
  let income = 0;
  let expense = 0;
  let transfer = 0;
  records.forEach(function (record) {
    const amount = Number(record.amount || 0);
    if (record.type === "income") {
      income += amount;
    } else if (record.type === "expense") {
      expense += amount;
    } else {
      transfer += amount;
    }
  });
  return {
    income: cents(income),
    expense: cents(expense),
    net: cents(income - expense),
    transfer: cents(transfer),
    count: records.length,
  };
}

/**
 * 账单页统计口径（v0.16.20 U5）：「不计入收支」的账仍在明细/余额里，
 * 但不参与收/支/净/转账金额；笔数保持全部，避免用户以为账单丢了。
 * 只用于账单页顶部汇总与月分组小计，不改动其他页面的 summarize 语义。
 */
function summarizeStats(records) {
  const all = records || [];
  const counted = all.filter(function (record) {
    return Number(record.exclude_from_stats || 0) !== 1;
  });
  const summary = summarize(counted);
  summary.count = all.length;
  return summary;
}

function recordsOfMonth(year, month) {
  const prefix = monthPrefix(year, month);
  return state.calendarRecords.filter(function (record) {
    return dateKeyOf(record).indexOf(prefix) === 0;
  });
}

function recordsOfYear(year) {
  const prefix = year + "-";
  return state.calendarRecords.filter(function (record) {
    return dateKeyOf(record).indexOf(prefix) === 0;
  });
}

function recordsOfDay(key) {
  return state.calendarRecords.filter(function (record) {
    return dateKeyOf(record) === key;
  });
}

/** 按天汇总，给格子染色用 */
function dailySummaries(records) {
  const map = {};
  records.forEach(function (record) {
    const key = dateKeyOf(record);
    if (!map[key]) {
      map[key] = { income: 0, expense: 0 };
    }
    const amount = Number(record.amount || 0);
    if (record.type === "income") {
      map[key].income += amount;
    } else if (record.type === "expense") {
      map[key].expense += amount;
    }
  });
  Object.keys(map).forEach(function (key) {
    const item = map[key];
    item.income = cents(item.income);
    item.expense = cents(item.expense);
    item.net = cents(item.income - item.expense);
  });
  return map;
}

/** 顶部三张卡：收入 / 支出 / 结余 */
function renderCalendarStats(label, records) {
  const summary = summarize(records);
  $("cal-range-label").textContent = label;
  $("cal-stat-income").textContent = "收 " + money(summary.income);
  $("cal-stat-expense").textContent = "支 " + money(summary.expense);

  const net = $("cal-stat-net");
  net.textContent = money(summary.net);
  net.classList.remove("text-primary", "text-success", "text-danger");
  if (summary.net > 0) {
    net.classList.add("text-success");
  } else if (summary.net < 0) {
    net.classList.add("text-danger");
  } else {
    net.classList.add("text-primary");
  }
  return summary;
}

/** 日历「当日明细」一行（4 列：时间 / 分类 / 金额 / 备注） */
function listRowHtml(record) {
  return (
    '<td class="col-time">' +
    escapeHtml(displayDate(record.date)) +
    "</td>" +
    "<td>" +
    categoryLabel(record) +
    "</td>" +
    '<td class="text-end col-amount">' +
    amountCellHtml(record) +
    "</td>" +
    '<td class="note-cell" title="' +
    (record.note ? escapeHtml(record.note) : "") +
    '">' +
    (record.note ? escapeHtml(record.note) : "-") +
    "</td>"
  );
}

function renderDayRecords(records, emptyText) {
  const box = $("day-records");
  if (!box) {
    return;
  }

  if (!records.length) {
    box.innerHTML = feedEmptyHtml(emptyText);
    return;
  }

  // 同一天的账单按时间正序，看起来更符合直觉
  const ordered = records.slice().sort(function (a, b) {
    return String(displayDate(a.date)).localeCompare(String(displayDate(b.date)));
  });
  box.innerHTML = feedGroupsHtml(ordered, balanceSnapshots(ordered), {
    empty: emptyText,
  });
}

function setDetailHead(title, sub) {
  if ($("day-title")) {
    $("day-title").textContent = title;
  }
  if ($("day-sub")) {
    $("day-sub").textContent = sub;
  }
}

/* ==================== 日历热力图 ==================== */

// v0.13.1：热力图不再写死 RGB，正/负一律取语义色（正=收入绿、负=支出红）。
// 深色档由 CSS 变量的深色取值自动提亮，这里只管透明度。
/** 正结余 → 收入绿，负结余 → 支出红 */
function heatRgb(net) {
  const colors = window.__chartColors();
  const hex = net > 0 ? colors.income : colors.expense;
  return hexToRgbTriplet(hex) || (net > 0 ? [4, 120, 87] : [220, 38, 38]);
}
// v0.06.2：透明度上限压到 0.35。底色最深处也只是浅浅一层，
// 深色文字在任何格子上都看得清，不再出现「底色一深就把字刷白」的混搭。
const HEAT_MIN_ALPHA = 0.1;
const HEAT_MAX_ALPHA = 0.35;

/**
 * 当前视图里最大的 |结余|，热力深浅按它归一化。
 * 同样是 50 块，在「单日峰值 60」的月份里几乎是满色，
 * 在「单日峰值 5000」的月份里就只是浅浅一层——这样一个月内部的深浅才有可比性。
 */
function maxAbsNet(values) {
  let peak = 0;
  values.forEach(function (value) {
    const size = Math.abs(Number(value) || 0);
    if (size > peak) {
      peak = size;
    }
  });
  return peak;
}

/**
 * 一个格子的热力色：ratio = |结余| / 本视图峰值，越大颜色越深。
 * 返回 null 表示不上色（结余为 0，或整屏都没数据）。
 */
function heatTone(net, peak) {
  const amount = Number(net) || 0;
  if (!peak || amount === 0) {
    return null;
  }
  const ratio = Math.min(1, Math.abs(amount) / peak);
  return {
    alpha: HEAT_MIN_ALPHA + (HEAT_MAX_ALPHA - HEAT_MIN_ALPHA) * ratio,
    rgb: heatRgb(amount),
  };
}

/** 把热力色刷到格子 / 年卡上。文字颜色始终交给 CSS（收绿、支红、结余深灰），不随底色反转 */
function paintHeat(cell, net, peak) {
  const tone = heatTone(net, peak);
  if (!tone) {
    return;
  }
  cell.classList.add("has-heat");
  // 深色主题：语义色本身已提亮一档（--color-income/expense 的深色取值），这里只提透明度
  const dark = isDarkMode();
  const alpha = dark ? Math.min(0.62, tone.alpha * 1.35) : tone.alpha;
  cell.style.backgroundColor =
    "rgba(" + tone.rgb.join(", ") + ", " + alpha.toFixed(3) + ")";
}

/** 日格里的 收 / 支 / 结 三行（中屏只留结余、极小屏只留底色，由 CSS 控制） */
function dayFiguresHtml(info) {
  const netClass = info.net > 0 ? "is-plus" : info.net < 0 ? "is-minus" : "";
  return (
    '<span class="cal-figures">' +
    '<span class="cal-fig is-plus"><span class="cal-fig-label">收</span>' +
    money(info.income) +
    "</span>" +
    '<span class="cal-fig is-minus"><span class="cal-fig-label">支</span>' +
    money(info.expense) +
    "</span>" +
    '<span class="cal-fig is-net ' +
    netClass +
    '"><span class="cal-fig-label">结</span>' +
    (info.net > 0 ? "+" : "") +
    money(info.net) +
    "</span>" +
    "</span>"
  );
}

/** 月视图格子 */
function renderMonthCells() {
  const grid = $("calendar-grid");
  if (!grid) {
    return;
  }
  const year = state.calYear;
  const month = state.calMonth;
  const daily = dailySummaries(recordsOfMonth(year, month));
  // 本月单日峰值：所有格子共用一个基准，深浅才横向可比
  const peak = maxAbsNet(
    Object.keys(daily).map(function (key) {
      return daily[key].net;
    })
  );
  const todayKey = todayText();
  const firstDay = new Date(year, month, 1);
  // 手机星期栏以周日开头，桌面以周一开头。在渲染时排好，保留触屏命中的节点。
  const sundayFirst = window.matchMedia("(max-width: 768px)").matches;
  const lead = (firstDay.getDay() + (sundayFirst ? 0 : 6)) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  grid.innerHTML = "";

  for (let i = 0; i < lead; i += 1) {
    const blank = document.createElement("div");
    blank.className = "cal-cell is-empty";
    grid.appendChild(blank);
  }

  for (let day = 1; day <= daysInMonth; day += 1) {
    const key = year + "-" + pad2(month + 1) + "-" + pad2(day);
    const info = daily[key] || { income: 0, expense: 0, net: 0 };
    const weekday = (firstDay.getDay() + day - 1) % 7;

    // 底色不再看「有没有收入/支出」，只看当天结余的正负与大小（v0.06.1 起废弃斜切）
    let cls = "cal-cell";
    if (weekday === 0 || weekday === 6) {
      cls += " is-weekend";
    }
    if (key === todayKey) {
      cls += " is-today";
    }
    if (key === state.calSelectedDate) {
      cls += " is-selected";
    }

    const cell = document.createElement("button");
    cell.type = "button";
    cell.className = cls;
    cell.setAttribute("data-date", key);
    cell.setAttribute("aria-pressed", String(key === state.calSelectedDate));
    cell.setAttribute("aria-label", year + "年" + (month + 1) + "月" + day + "日");

    const hasData = info.income > 0 || info.expense > 0;
    let inner = '<span class="cal-day">' + day + "</span>";
    if (hasData) {
      inner += dayFiguresHtml(info);
    }
    cell.innerHTML = inner;
    // 结余正好为 0 时 paintHeat 内部会跳过，只留白底 + 三行 0
    paintHeat(cell, info.net, peak);
    grid.appendChild(cell);
  }

  // 补空格子，保证最后一行也是整 7 列
  while (grid.children.length % 7 !== 0) {
    const blank = document.createElement("div");
    blank.className = "cal-cell is-empty";
    grid.appendChild(blank);
  }

  $("calendar-title").textContent = year + " 年 " + (month + 1) + " 月";
}

/** 年视图：12 个月汇总格子，底色按 |单月结余| / 全年单月峰值 上热力色 */
function renderYearCells() {
  const grid = $("calendar-year-grid");
  if (!grid) {
    return;
  }
  grid.innerHTML = "";

  if (window.matchMedia("(max-width: 768px)").matches) {
    const totals = dailySummaries(recordsOfYear(state.calYear));
    const peak = maxAbsNet(Object.values(totals).map(function (day) { return day.net; }));
    for (let month = 0; month < 12; month += 1) {
      const cell = document.createElement("button");
      cell.type = "button";
      cell.className = "year-cell year-mini-month" + (month === state.calMonth ? " is-current" : "");
      cell.dataset.month = String(month);
      cell.setAttribute("aria-label", state.calYear + "年" + (month + 1) + "月，打开月历");
      const heading = document.createElement("strong");
      heading.className = "year-mini-heading";
      heading.textContent = (month + 1) + "月";
      const days = document.createElement("span");
      days.className = "year-mini-days";
      days.setAttribute("aria-hidden", "true");
      const start = new Date(state.calYear, month, 1).getDay();
      const count = new Date(state.calYear, month + 1, 0).getDate();
      for (let index = 0; index < 42; index += 1) {
        const day = index - start + 1;
        const tile = document.createElement("span");
        if (day > 0 && day <= count) {
          tile.textContent = day;
          const key = monthPrefix(state.calYear, month) + String(day).padStart(2, "0");
          if (totals[key]) paintHeat(tile, totals[key].net, peak);
        }
        days.append(tile);
      }
      cell.append(heading, days);
      grid.append(cell);
    }
    $("calendar-title").textContent = state.calYear + " 年";
    return;
  }

  // 先把 12 个月都算出来：既用于取峰值，也避免下面重复统计
  const months = [];
  for (let month = 0; month < 12; month += 1) {
    months.push(summarize(recordsOfMonth(state.calYear, month)));
  }
  const peak = maxAbsNet(
    months.map(function (summary) {
      return summary.net;
    })
  );

  months.forEach(function (summary, month) {
    const cell = document.createElement("button");
    cell.type = "button";
    cell.className = "year-cell" + (month === state.calMonth ? " is-current" : "");
    cell.setAttribute("data-month", String(month));
    cell.innerHTML =
      '<div class="year-head">' +
      state.calYear +
      " 年 " +
      (month + 1) +
      " 月</div>" +
      '<div class="year-line"><span>收入</span><strong class="is-plus">' +
      money(summary.income) +
      "</strong></div>" +
      '<div class="year-line"><span>支出</span><strong class="is-minus">' +
      money(summary.expense) +
      "</strong></div>" +
      '<div class="year-line"><span>结余</span><strong class="' +
      (summary.net < 0 ? "is-minus" : "is-plus") +
      '">' +
      (summary.net > 0 ? "+" : "") +
      money(summary.net) +
      "</strong></div>";
    paintHeat(cell, summary.net, peak);
    grid.appendChild(cell);
  });

  $("calendar-title").textContent = state.calYear + " 年";
}

/** 日历总渲染：负责月/年视图切换、三张卡、下方明细 */
function renderCalendar() {
  const monthView = $("calendar-month");
  const yearView = $("calendar-year");
  const yearButton = $("cal-year-btn");
  const byYear = state.calMode === "year";

  if (monthView) {
    monthView.classList.toggle("d-none", byYear);
  }
  if (yearView) {
    yearView.classList.toggle("d-none", !byYear);
  }
  if (yearButton) {
    yearButton.textContent = byYear ? "回到月历" : "按年查看";
    yearButton.classList.toggle("btn-primary", !byYear);
    yearButton.classList.toggle("btn-outline-primary", byYear);
  }

  if (byYear) {
    renderYearCells();
    const yearLabel = state.calYear + " 年";
    renderCalendarStats(yearLabel, recordsOfYear(state.calYear));
    const monthRecords = recordsOfMonth(state.calYear, state.calMonth);
    setDetailHead(
      state.calYear + " 年 " + (state.calMonth + 1) + " 月账单",
      "点上面任意月份，进入那个月的月视图"
    );
    renderDayRecords(monthRecords, "这个月还没有账单");
    return;
  }

  renderMonthCells();

  const monthLabel = state.calYear + " 年 " + (state.calMonth + 1) + " 月";
  if (state.calSelectedDate) {
    const dayRecords = recordsOfDay(state.calSelectedDate);
    renderCalendarStats(state.calSelectedDate, dayRecords);
    setDetailHead(state.calSelectedDate + " 的账单", "点日历上的其他日期可以切换");
    renderDayRecords(dayRecords, "这一天没有账单");
  } else {
    const monthRecords = recordsOfMonth(state.calYear, state.calMonth);
    renderCalendarStats(monthLabel, monthRecords);
    setDetailHead(monthLabel + " 账单", "点日历上的某一天，只看那一天的账单");
    renderDayRecords(monthRecords, "这个月还没有账单");
  }
}

/** 上 / 下一月（年视图下是上 / 下一年） */
function moveCalendar(delta) {
  if (state.calMode === "year") {
    state.calYear += delta;
    renderCalendar();
    return;
  }
  let year = state.calYear;
  let month = state.calMonth + delta;
  if (month < 0) {
    month = 11;
    year -= 1;
  } else if (month > 11) {
    month = 0;
    year += 1;
  }
  state.calYear = year;
  state.calMonth = month;
  state.calSelectedDate = "";
  renderCalendar();
}

/**
 * 顶部 << / >> ：按年快切（月视图里平移整年且保留月份，年视图里直接换年）。
 * 钳在 1970–2100，防手滑点到离谱年份后日历一片空白。
 */
function moveCalendarYear(delta) {
  const target = state.calYear + delta;
  if (target < 1970 || target > 2100) {
    return;
  }
  state.calYear = target;
  state.calSelectedDate = "";
  renderCalendar();
}

function selectCalendarDay(key) {
  state.calSelectedDate = key;
  renderCalendar();
}

function selectCalendarMonth(month) {
  state.calMonth = month;
  state.calMode = "month";
  state.calSelectedDate = "";
  renderCalendar();
}

function toggleCalendarMode() {
  state.calMode = state.calMode === "year" ? "month" : "year";
  renderCalendar();
}

/** 日历数据源：全量账单，不受首页账户筛选影响 */
async function loadCalendarRecords() {
  const finish = beginTableLoad($("day-records"), 7);
  try {
    const data = await api("/api/records");
    state.calendarRecords = data.records || [];
    renderCalendar();
  } finally {
    finish();
  }
}

/* ==================== 表单校验 ==================== */

/**
 * 记账表单：一边收集字段，一边记下不合格的项。
 * 校验只在提交时跑，输入过程中不弹任何红字（公式静默）。
 */
function collectRecordValues() {
  const issues = [];
  const type = currentType();
  const parsed = amountFromInput($("amount").value);

  const values = {
    type: type,
    amount: parsed.ok ? parsed.value : null,
    formula: parsed.formula || "",
    account: $("account").value,
    note: $("note").value.trim(),
    date: $("record-time").value,
    to_account: "",
    fee: 0,
    category_id: null,
    exclude_from_stats: $("exclude-from-stats") && $("exclude-from-stats").checked ? 1 : 0,
  };

  if (!parsed.ok) {
    issues.push({ field: $("amount"), label: "金额", message: parsed.message });
  }
  if (!values.account) {
    issues.push({ field: $("account"), label: "账户", message: "请选择账户" });
  }
  if (!values.date) {
    issues.push({ field: $("record-time"), label: "时间", message: "请选择时间" });
  }

  if (type === "transfer") {
    values.to_account = $("to-account").value;
    if (!values.to_account) {
      issues.push({ field: $("to-account"), label: "转入账户", message: "请选择转入账户" });
    } else if (values.to_account === values.account) {
      issues.push({ field: $("to-account"), label: "转入账户", message: "转出与转入账户不能相同" });
    }

    const feeText = String($("fee").value || "").trim();
    const fee = Number(feeText === "" ? 0 : feeText);
    if (!Number.isFinite(fee) || fee < 0) {
      issues.push({ field: $("fee"), label: "手续费", message: "手续费必须是不小于 0 的数字" });
    }
    values.fee = Number.isFinite(fee) && fee > 0 ? cents(fee) : 0;
  } else if (type === "debt") {
    const contactId = Number($("contact-select").value);
    values.contact_id = Number.isFinite(contactId) && contactId > 0 ? contactId : null;
    values.debt_type = document.querySelector('input[name="debt-direction"]:checked').value;
    values.due_date = String($("debt-due").value || "").trim();
    const interestText = String($("debt-interest").value || "").trim();
    const interest = Number(interestText === "" ? 0 : interestText);
    if (!Number.isFinite(interest) || interest < 0) {
      issues.push({ field: $("debt-interest"), label: "利息", message: "利息必须是不小于 0 的数字" });
    }
    values.interest = Number.isFinite(interest) ? cents(interest) : 0;
    const voucherInput = $("debt-voucher");
    values.voucher_file = voucherInput && voucherInput.files.length ? voucherInput.files[0] : null;
    if (!values.contact_id) {
      issues.push({
        field: $("contact-select"),
        label: "联系人",
        message: state.contacts.length
          ? "请选择联系人"
          : "还没有联系人，先去「我的 → 通讯录」添加一个",
      });
    }
  } else {
    values.category_id = selectedCategoryId();
    if (!values.category_id) {
      issues.push({
        field: $("category"),
        label: "分类",
        message: state.categories.length ? "请选择分类" : "还没有分类，先去「分类管理」添加一个",
      });
    }
  }

  if (type === "expense" && !state.editingId && $("record-reimb-contact").value) {
    const contactId = Number($("record-reimb-contact").value);
    const total = $("record-reimb-total").value === "" ? values.amount : cents(Number($("record-reimb-total").value));
    if (!(total > 0) || total > values.amount) {
      issues.push({ field: $("record-reimb-total"), label: "报销金额", message: "报销金额必须大于零且不超过支出金额" });
    } else {
      values.reimbursement = { is_reimbursable: true, contact_id: contactId, total_reimbursement: total, reimbursed_amount: 0 };
    }
  }

  return { issues: issues, values: values };
}

/**
 * 账户大类 → 账户类型 的双向联动。
 *
 * - 大类选「投资账户」→ 类型切成 investment（替用户补上，省一步）
 * - 大类改成其它任何值 → 类型复位成 normal
 *
 * 复位是必须的：大类改回「资金账户」后如果类型还停在 investment，存下来的就是一个
 * 「大类=资金账户、却带投资角标、有投资看板、还自动建了『默认』子平台」的自相矛盾账户。
 * 大类是用户的显式动作，改了大类应该把上一次联动的结果一并撤掉。
 *
 * 「大类=资金账户 + 类型=投资账户」这种组合没有实际意义，不为它保留逃生通道。
 */
function syncAccountTypeFromGroup() {
  const group = $("new-account-group");
  const type = $("new-account-type");
  if (!group || !type) {
    return;
  }
  type.value = group.value === "投资账户" ? "investment" : "normal";
}

function collectAccountValues() {
  const issues = [];
  const name = $("new-account-name").value.trim();
  const group = $("new-account-group").value;
  const balanceText = String($("new-account-balance").value || "").trim();
  const balance = Number(balanceText === "" ? 0 : balanceText);
  // v0.13.3：账户类型（normal / investment）。投资账户会在后端幂等补一个「默认」子平台。
  const typeSelect = $("new-account-type");
  const type = typeSelect && typeSelect.value === "investment" ? "investment" : "normal";

  if (!name) {
    issues.push({ field: $("new-account-name"), label: "账户名称", message: "请填写账户名称" });
  }
  if (!group) {
    issues.push({ field: $("new-account-group"), label: "账户大类", message: "请选择账户大类" });
  }
  if (!Number.isFinite(balance)) {
    issues.push({ field: $("new-account-balance"), label: "初始余额", message: "初始余额必须是数字" });
  }

  return {
    issues: issues,
    values: {
      name: name,
      group: group,
      balance: cents(Number.isFinite(balance) ? balance : 0),
      type: type,
    },
  };
}

function collectCategoryValues() {
  const issues = [];
  const name = $("new-category-name").value.trim();
  const parentValue = $("new-category-parent").value;
  const typeValue = $("new-category-type")
    ? $("new-category-type").value || "expense"
    : "expense";

  if (!name) {
    issues.push({ field: $("new-category-name"), label: "分类名称", message: "请填写分类名称" });
  }

  return {
    issues: issues,
    values: {
      name: name,
      parentId: parentValue ? Number(parentValue) : null,
      type: typeValue,
    },
  };
}

/* ==================== 通讯录与借贷（v0.07 Step 2） ==================== */

let contactModal = null;
let editingContactId = null;
let pendingConfirmKey = "";

/** 危险操作不用 confirm 弹窗：第一次点给提示，3 秒内再点一次才真删 */
function askConfirm(key, message) {
  if (pendingConfirmKey === key) {
    pendingConfirmKey = "";
    return true;
  }
  pendingConfirmKey = key;
  toastValidation(message + "，3 秒内再点一次确认");
  window.setTimeout(function () {
    if (pendingConfirmKey === key) {
      pendingConfirmKey = "";
    }
  }, 3000);
  return false;
}

function contactById(contactId) {
  const id = Number(contactId);
  return state.contacts.find(function (contact) {
    return Number(contact.id) === id;
  }) || null;
}

function fillContactSelect() {
  const select = $("contact-select");
  if (!select) {
    return;
  }
  const keep = select.value;
  if (!state.contacts.length) {
    select.innerHTML = '<option value="">还没有联系人，先去「我的 → 通讯录」添加</option>';
    return;
  }
  select.innerHTML = state.contacts
    .map(function (contact) {
      const suffix = contact.identity ? " · " + escapeHtml(contact.identity) : "";
      return '<option value="' + contact.id + '">' + escapeHtml(contact.name) + suffix + "</option>";
    })
    .join("");
  if (keep) {
    select.value = keep;
  }
}

function renderContacts() {
  const list = $("contacts-list");
  if (!list) {
    return;
  }
  if (!state.contacts.length) {
    list.innerHTML = '<div class="empty-cell">通讯录还是空的，点上方「+ 新增联系人」把常来往的人记下来。</div>';
    $("contact-detail").innerHTML = '<div class="empty-cell">新增联系人后，这里会显示你们之间的借贷明细。</div>';
    return;
  }
  if (!contactById(state.selectedContactId)) {
    state.selectedContactId = state.contacts[0].id;
  }
  list.innerHTML = state.contacts
    .map(function (contact) {
      const active = Number(contact.id) === Number(state.selectedContactId);
      return (
        '<button type="button" class="contact-item' + (active ? " is-active" : "") +
        '" data-contact-id="' + contact.id + '">' +
        '<span class="contact-avatar">' + escapeHtml(String(contact.name || "?").slice(0, 1)) + "</span>" +
        '<span class="contact-main">' +
        '<span class="contact-name">' + escapeHtml(contact.name) + "</span>" +
        '<span class="contact-sub">' + escapeHtml(contact.identity || "未填写关系") + "</span>" +
        "</span>" +
        '<span class="contact-count">' + (contact.debt_count || 0) + " 笔</span>" +
        "</button>"
      );
    })
    .join("");
  renderContactDetail();
}

async function loadContacts() {
  try {
    const data = await api("/api/contacts");
    state.contacts = data.contacts || [];
  } catch (error) {
    state.contacts = [];
    toast("通讯录加载失败：" + error.message, "error");
  }
  fillContactSelect();
  renderContacts();
}

function debtRowHtml(debt) {
  const lend = debt.type === "lend";
  const paid = debt.status === "paid";
  const extras = [];
  if (debt.due_date) {
    extras.push("还款日 " + escapeHtml(debt.due_date));
  }
  if (Number(debt.interest) > 0) {
    extras.push("利息 " + money(debt.interest));
  }
  return (
    '<div class="debt-row' + (paid ? " is-paid" : "") + '" data-debt-open="' + debt.id + '">' +
    '<div class="debt-main">' +
    '<span class="debt-dir ' + (lend ? "is-lend" : "is-borrow") + '">' + (lend ? "借出" : "借入") + "</span>" +
    '<span class="debt-amount">' + (lend ? "-" : "+") + money(debt.amount) + "</span>" +
    '<span class="debt-meta">' + escapeHtml(debt.date || "") + " · " + escapeHtml(debt.account || "") +
    (extras.length ? " · " + extras.join(" · ") : "") + "</span>" +
    '<span class="debt-status">' + (paid ? "已结清" : "未结清") + "</span>" +
    "</div>" +
    '<div class="debt-actions">' +
    '<button type="button" class="btn btn-light btn-sm" data-debt-action="toggle" data-debt-id="' + debt.id +
    '" data-debt-status="' + (paid ? "unpaid" : "paid") + '">' + (paid ? "撤销结清" : "标记结清") + "</button>" +
    '<button type="button" class="btn btn-outline-danger btn-sm" data-debt-action="delete" data-debt-id="' + debt.id +
    '">删除</button>' +
    "</div>" +
    "</div>"
  );
}

async function renderContactDetail() {
  const box = $("contact-detail");
  if (!box) {
    return;
  }
  const contact = contactById(state.selectedContactId);
  if (!contact) {
    box.innerHTML = '<div class="empty-cell">选中一个联系人，这里会显示你们之间的借贷明细。</div>';
    return;
  }
  box.innerHTML =
    '<div class="contact-head">' +
    '<div class="contact-head-main">' +
    '<span class="contact-avatar is-lg">' + escapeHtml(String(contact.name || "?").slice(0, 1)) + "</span>" +
    "<div>" +
    '<h3 class="contact-name-lg">' + escapeHtml(contact.name) + "</h3>" +
    '<p class="contact-meta">' + escapeHtml(contact.identity || "未填写关系") +
    (contact.phone ? " · 电话 " + escapeHtml(contact.phone) : "") +
    (contact.wechat ? " · 微信 " + escapeHtml(contact.wechat) : "") +
    "</p>" +
    "</div>" +
    "</div>" +
    '<div class="contact-head-actions">' +
    '<button type="button" class="btn btn-light btn-sm" data-contact-action="edit">编辑</button>' +
    '<button type="button" class="btn btn-outline-danger btn-sm" data-contact-action="delete">删除</button>' +
    "</div>" +
    "</div>" +
    '<div class="contact-debts"><div class="empty-cell">正在加载借贷记录…</div></div>';

  let debts = [];
  try {
    const data = await api("/api/debts?contact_id=" + encodeURIComponent(contact.id));
    debts = data.debts || [];
    state.debtCache = debts;
  } catch (error) {
    toast(error.message, "error");
  }
  // 用户可能在请求期间切到了别人，过期响应直接丢掉
  if (Number(state.selectedContactId) !== Number(contact.id)) {
    return;
  }
  const hold = box.querySelector(".contact-debts");
  if (!hold) {
    return;
  }
  if (!debts.length) {
    hold.innerHTML = '<div class="empty-cell">还没有和 TA 的借贷记录，点「记一笔 → 借贷」就能记上。</div>';
    return;
  }
  let receivable = 0;
  let payable = 0;
  debts.forEach(function (debt) {
    if (debt.status === "paid") {
      return;
    }
    if (debt.type === "lend") {
      receivable += Number(debt.amount) || 0;
    } else {
      payable += Number(debt.amount) || 0;
    }
  });
  hold.innerHTML =
    '<div class="debt-summary">' +
    '<span>待收 <b class="is-lend">' + money(receivable) + "</b></span>" +
    '<span>待还 <b class="is-borrow">' + money(payable) + "</b></span>" +
    '<span>合计 <b>' + money(receivable - payable) + "</b></span>" +
    "</div>" +
    debts.map(debtRowHtml).join("");
}

function openContactModal(contact) {
  editingContactId = contact ? contact.id : null;
  $("contact-modal-title").textContent = contact ? "编辑联系人" : "新增联系人";
  $("contact-name").value = contact ? contact.name : "";
  $("contact-identity").value = contact ? contact.identity || "" : "";
  $("contact-phone").value = contact ? contact.phone || "" : "";
  $("contact-wechat").value = contact ? contact.wechat || "" : "";
  clearFormErrors($("contact-modal"));
  if (!contactModal) {
    contactModal = new window.bootstrap.Modal($("contact-modal"));
  }
  contactModal.show();
  window.setTimeout(function () {
    $("contact-name").focus();
  }, 200);
}

async function saveContact() {
  const name = $("contact-name").value.trim();
  if (!name) {
    $("contact-name").classList.add("is-invalid");
    toastValidation("联系人姓名不能为空");
    return;
  }
  const payload = {
    name: name,
    identity: $("contact-identity").value.trim(),
    phone: $("contact-phone").value.trim(),
    wechat: $("contact-wechat").value.trim(),
  };
  const button = $("contact-save-btn");
  setButtonBusy(button, true, "保存中…");
  try {
    let saved = null;
    if (editingContactId) {
      saved = await api("/api/contacts/" + editingContactId, jsonOptions("PUT", payload));
      toast("联系人已更新", "success");
    } else {
      saved = await api("/api/contacts", jsonOptions("POST", payload));
      toast("联系人已添加", "success");
    }
    if (saved && saved.id) {
      state.selectedContactId = saved.id;
    }
    if (contactModal) {
      contactModal.hide();
    }
    await loadContacts();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    setButtonBusy(button, false);
  }
}

async function deleteContact(contactId) {
  const contact = contactById(contactId);
  if (!contact) {
    return;
  }
  if (!askConfirm("contact-" + contactId, "删除联系人「" + contact.name + "」？")) {
    return;
  }
  try {
    await api("/api/contacts/" + contactId, { method: "DELETE" });
    toast("联系人已删除", "success");
    if (Number(state.selectedContactId) === Number(contactId)) {
      state.selectedContactId = null;
    }
    await loadContacts();
  } catch (error) {
    toast(error.message, "error");
  }
}

/* ---------- v0.12.3：借贷明细弹窗 ---------- */

let debtModalInstance = null;
let debtModalId = null;

function debtById(debtId) {
  const id = Number(debtId);
  const list = state.debtCache || [];
  for (let i = 0; i < list.length; i += 1) {
    if (Number(list[i].id) === id) {
      return list[i];
    }
  }
  return null;
}

function openDebtModal(debtId) {
  const debt = debtById(debtId);
  const modalElement = $("debt-modal");
  if (!debt || !modalElement) {
    return;
  }
  debtModalId = Number(debt.id);
  const lend = debt.type === "lend";
  const paid = debt.status === "paid";
  $("debt-modal-title").textContent = (lend ? "借出" : "借入") + "明细 · " + (debt.contact_name || "联系人");
  const rows = [
    ["金额", (lend ? "-" : "+") + money(debt.amount)],
    ["联系人", debt.contact_name || "—"],
    ["资金账户", debt.account || "—"],
    ["借出日期", debt.date || "—"],
    ["预计还款", debt.due_date || "未填写"],
    ["利息", Number(debt.interest) > 0 ? money(debt.interest) : "无"],
    ["状态", paid ? "已结清" : "未结清"],
  ];
  let html = '<dl class="debt-detail-list">';
  rows.forEach(function (pair) {
    html += "<div><dt>" + escapeHtml(pair[0]) + "</dt><dd>" + escapeHtml(String(pair[1])) + "</dd></div>";
  });
  html += "</dl>";
  if (debt.image_url) {
    html +=
      '<div class="debt-voucher"><span class="debt-voucher-label">凭证图片</span>' +
      '<a href="' + escapeHtml(debt.image_url) + '" target="_blank" rel="noopener">' +
      '<img src="' + escapeHtml(debt.image_url) + '" alt="借贷凭证"></a></div>';
  } else {
    html += '<p class="formula-hint">这笔借贷没有上传凭证。</p>';
  }
  $("debt-modal-body").innerHTML = html;
  $("debt-settle-btn").classList.toggle("d-none", paid);
  $("debt-settle-btn").textContent = Number(debt.interest) > 0 ? "提前结清（生成利息账单）" : "提前结清";
  if (window.bootstrap && bootstrap.Modal) {
    if (!debtModalInstance) {
      debtModalInstance = new bootstrap.Modal(modalElement);
    }
    debtModalInstance.show();
  }
}

async function settleDebt() {
  if (!debtModalId) {
    return;
  }
  const button = $("debt-settle-btn");
  setButtonBusy(button, true, "结清中…");
  try {
    const data = await api("/api/debts/" + debtModalId + "/settle", jsonOptions("POST", {}));
    const message = data.message || "已结清";
    toast(message, "success");
    if (debtModalInstance) {
      debtModalInstance.hide();
    }
    await loadContacts();
    await refresh();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    setButtonBusy(button, false);
  }
}

async function deleteDebtFromModal() {
  if (!debtModalId) {
    return;
  }
  if (!askConfirm("debt-modal-" + debtModalId, "删除这条借贷记录？余额会一起退回")) {
    return;
  }
  const id = debtModalId;
  try {
    await api("/api/debts/" + id, { method: "DELETE" });
    toast("借贷记录已删除，余额已回滚", "success");
    if (debtModalInstance) {
      debtModalInstance.hide();
    }
    await refresh();
  } catch (error) {
    toast(error.message, "error");
  }
}

async function toggleDebtStatus(debtId, status) {
  try {
    await api("/api/debts/" + debtId, jsonOptions("PUT", { status: status }));
    toast(status === "paid" ? "已标记结清" : "已撤销结清", "success");
    await loadContacts();
  } catch (error) {
    toast(error.message, "error");
  }
}

async function deleteDebt(debtId) {
  if (!askConfirm("debt-" + debtId, "删除这条借贷记录？账户余额会一起退回")) {
    return;
  }
  try {
    await api("/api/debts/" + debtId, { method: "DELETE" });
    toast("借贷记录已删除，余额已回滚", "success");
    // refresh 会重新拉账户，资产页和首页余额一起回到删除后的值
    await refresh();
  } catch (error) {
    toast(error.message, "error");
  }
}

/** 借贷保存：POST /api/debts，后端在同一事务里改账户余额 */
async function saveDebt(values) {
  if (!lockAction("record-save")) {
    return;
  }
  const button = $("save-btn");
  setButtonBusy(button, true, "保存中…");
  const payload = {
    contact_id: values.contact_id,
    amount: values.amount,
    type: values.debt_type,
    account: values.account,
  };
  if (values.date) {
    payload.date = values.date;
  }
  if (values.due_date) {
    payload.due_date = values.due_date;
  }
  if (values.interest) {
    payload.interest = values.interest;
  }
  try {
    if (values.voucher_file) {
      const compressed = await compressImageFile(values.voucher_file);
      payload.image = compressed.dataUrl;
      payload.mime = compressed.mime;
    }
    await api("/api/debts", jsonOptions("POST", payload));
    toast(values.debt_type === "lend" ? "已借出，资金账户余额已扣减" : "已借入，资金账户余额已增加", "success");
    closeRecordModal();
    // refresh 内部已经包含 loadContacts，借贷条数也会一起刷新
    await refresh();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    setButtonBusy(button, false);
    unlockAction("record-save");
  }
}

/* ==================== 记账弹窗 ==================== */

function resetRecordReceipt() {
  $("record-receipt").value = "";
  $("record-receipt-clear").hidden = true;
}

function resetRecordForm() {
  $("record-reimb-contact").innerHTML = '<option value="">不报销</option>' +
    state.contacts.map(contact => '<option value="' + Number(contact.id) + '">' +
      escapeHtml(contact.name) + "</option>").join("");
  $("record-reimb-total").value = "";
  resetRecordReceipt();
  $("record-receipt-col").hidden = false;
  state.editingId = null;
  state.presetAccount = "";
  // v0.13.1：新增态必须清空临时分类清单，这是「停用分类不漏进新增场景」的开关
  state.recordOnlyCategories = [];
  // 上一次保存如果还卡在「保存中…」，先还原按钮，再复位文案
  setButtonBusy($("save-btn"), false);
  // v0.16.3（B3-04）：连续记账每次打开弹窗都复位成关闭 —— 这就是「默认关闭」的唯一保证点，
  // 不写 localStorage，避免用户上次开着、这次没注意又把窗口留住了
  resetContinuousMode();
  clearFormErrors($("record-modal"));
  $("record-modal-title").textContent = "记一笔";
  $("save-btn").textContent = "保存";
  $("amount").value = "";
  $("note").value = "";
  $("fee").value = "0";
  // 新增一律默认计入统计；编辑态随后由 fillRecordForm() 回显原值
  if ($("exclude-from-stats")) {
    $("exclude-from-stats").checked = false;
  }
  $("record-time").value = nowInputValue();
  $("amount-hint").textContent = "";
  $("amount-hint").classList.remove("is-error");

  fillCategoryParent(null);
  fillCategoryChild($("category").value, "");
  hideCategoryFlyout();
  $("sub-category").value = "";

  setType("expense");
  $("debt-lend").checked = true;
  fillContactSelect();
  if (state.accounts.length) {
    $("account").value = state.accounts[0].name;
  }
  fillAccountSelects();
}

/**
 * v0.13.1：编辑态把账单自带、但正式分类树里已经没有的分类合成一个临时节点。
 * 只吃 record 上的字段（category / category_parent / category_parent_id），零请求。
 */
function adoptRecordCategory(record) {
  const id = Number(record.category_id);
  if (!id || findCategory(id)) {
    return;
  }
  const parentId = Number(record.category_parent_id) || 0;
  const node = {
    id: id,
    name: String(record.category || "").trim() || "已删除的分类",
    type: record.type === "income" ? "income" : "expense",
    parent_id: parentId > 0 ? parentId : null,
    parent_name: String(record.category_parent || "").trim(),
    is_disabled: true,
  };
  const exists = state.recordOnlyCategories.some(function (item) {
    return Number(item.id) === id;
  });
  if (!exists) {
    state.recordOnlyCategories.push(node);
  }
}

function fillRecordForm(record) {
  // 金额：有公式就回显公式，让用户还能接着改算式
  $("amount").value = record.formula ? record.formula : String(cents(record.amount));
  updateAmountHint();

  $("record-time").value = toInputValue(record.date);
  $("note").value = record.note || "";
  $("account").value = record.account || $("account").value;
  // 必须在 transfer 提前 return 之前回显，否则转账类编辑会丢掉这个字段
  if ($("exclude-from-stats")) {
    $("exclude-from-stats").checked = Number(record.exclude_from_stats || 0) === 1;
  }

  if (record.type === "transfer") {
    $("fee").value = String(cents(record.fee || 0));
    if (record.to_account) {
      $("to-account").value = record.to_account;
    }
    $("category").value = String($("category").value);
    return;
  }

  // 分类：先定位到一级，再把二级选上
  // v0.13.1：找不到（分类已被停用）时先把它合成进临时清单再回填，
  // 绝不留在「浏览器默认首项」上——那正是静默改分类的根因。
  adoptRecordCategory(record);
  const found = findCategory(record.category_id);
  if (found) {
    if (found.parent) {
      fillCategoryParent(found.parent.id);
      fillCategoryChild(found.parent.id, found.node.id);
    } else {
      fillCategoryParent(found.node.id);
      fillCategoryChild(found.node.id, "");
    }
  }
  renderCategoryGrid();
}

/* v0.16.65：当前是否正停在某个账户的「账户页」上，是则返回账户名，否则返回空串。
 * 手机端（≤1023.98px）：点开账户进入全屏详情层（#page-assets.is-account-open）；
 * 桌面端：资产页（#page-assets.active）右侧正在看某个账户的流水。
 * 只有在这两种场景下，记账默认账户才跟随当前账户；其他页面仍回到原默认（现金/第一个）。 */
function currentAccountPageName() {
  const name = String(state.detailAccount || "");
  if (!name) {
    return "";
  }
  const exists = (state.accounts || []).some(function (account) {
    return account.name === name;
  });
  if (!exists) {
    return "";
  }
  const assets = $("page-assets");
  if (!assets) {
    return "";
  }
  const mobile = window.matchMedia
    ? window.matchMedia("(max-width: 1023.98px)").matches
    : window.innerWidth <= 1023.98;
  if (mobile) {
    return assets.classList.contains("is-account-open") ? name : "";
  }
  return assets.classList.contains("active") ? name : "";
}

function openRecordModal(options) {
  resetRecordForm();

  // v0.16.3（B3-04）：每次打开都按 localStorage 重画快捷区（金额可能刚新增过）。
  // 必须在 resetRecordForm() 之后：resetRecordForm → setType → applyTypeUi 会先画一遍分类区。
  renderAmountShortcuts();
  renderRecentCategories();

  const record = options && options.record ? options.record : null;
  // v0.16.6：对话式记账「新建预填」——只填表单、不设 editingId（绝不进编辑态），
  // 也不在此写库；用户点保存才走 POST /api/records。
  const prefill = options && options.prefill ? options.prefill : null;
  if (record) {
    state.editingId = record.id;
    $("record-receipt-col").hidden = true;
    $("record-modal-title").textContent = "编辑记录 #" + record.id;
    $("save-btn").textContent = "保存修改";
    setType(record.type);
    fillRecordForm(record);
    applyTypeUi();
  } else if (prefill) {
    state.editingId = null; // 明确新建态，避免误进"编辑 #id"
    $("record-modal-title").textContent = "记一笔（对话草稿）";
    $("save-btn").textContent = "保存";
    setType(prefill.type || "expense");
    fillRecordForm(prefill);
    applyTypeUi();
  } else if (options?.debtDirection) {
    setType("debt");
    $("debt-" + options.debtDirection).checked = true;
    $("record-modal-title").textContent = options.debtDirection === "borrow" ? "添加借入" : "添加借出";
    applyTypeUi();
  } else {
    let presetAccount = options && options.account ? options.account : "";
    if (!presetAccount) {
      // v0.16.65：停在账户页时默认记到该账户，不再始终回到现金
      presetAccount = currentAccountPageName();
    }
    const presetValid = presetAccount && state.accounts.some(function (account) {
      return account.name === presetAccount;
    });
    if (presetValid) {
      // 快捷记账 / 账户页：只预选账户，不锁死，用户想改随时能改
      $("account").value = presetAccount;
      const other = state.accounts.find(function (account) {
        return account.name !== presetAccount;
      });
      if (other) {
        $("to-account").value = other.name;
      }
    }
  }

  if (recordModal) {
    recordModal.show();
  }
  if (!state.categories.length && navigator.onLine && !isTransferType() && !isDebtType()) {
    loadCategories().catch(error => toast(error.message, "error"));
  }
}

function closeRecordModal() {
  // v0.13.1：编辑结束后清掉临时分类清单，避免后续任何一次重绘把它带出来
  state.recordOnlyCategories = [];
  if (recordModal) {
    recordModal.hide();
  }
}

/* ==================== v0.16.3（B3-04）：常用金额 / 最近分类 / 连续记账 ====================
 *
 * 设计边界（重要）：
 *   本区块只做「填值 / 清值 / 记忆 / 开关」四件事，**不碰任何账务逻辑**。
 *   - 金额：只往 #amount 里写数字文本，解析、公式求值、>0 校验仍由原来的
 *     amountFromInput() / collectRecordValues() 负责，一条都没绕开。
 *   - 分类：只用 selectTopCategory() 走原来那套（写隐藏 select → 重建二级 →
 *     同步网格高亮），快捷区只做「一级分类」这一档。
 *   - 连续记账：只决定保存成功后要不要 closeRecordModal()，
 *     写库 / 余额联动 / 缓存清理 / refresh() 的调用序列一行未改。
 *
 * 持久化一律走 localStorage，读写失败（隐私模式、配额满、被改成脏数据）
 * 全部静默降级为空列表 —— 记忆功能坏掉不该拦住用户记账。
 */

// 固定提供的常用金额（元）。用户实际用过的金额会排在它们后面，见 renderAmountShortcuts()
const COMMON_AMOUNT_PRESETS = [10, 20, 50, 100];
// 记忆条数上限：常用金额最多 6 个、最近分类最多 5 个，防止 localStorage 越攒越长
const COMMON_AMOUNT_MAX = 6;
const RECENT_CATEGORY_MAX = 5;

/** 读一个「数组」型偏好；不存在 / 存坏 / 非数组 一律当空数组 */
function readPreferenceList(key) {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    return [];
  }
}

/** 写一个「数组」型偏好；写不进去只影响「记住」，不影响本次记账 */
function writePreferenceList(key, list) {
  try {
    localStorage.setItem(key, JSON.stringify(list));
  } catch (error) {
    // 隐私模式 / 配额满：静默跳过
  }
}

/** 分位比较：0.1 + 0.2 那类浮点尾巴不该被当成「两个不同的金额」 */
function sameAmount(a, b) {
  return Math.abs(Number(a) - Number(b)) < 0.005;
}

/** 快捷标签文案：整数不带 .00，「¥10」比「¥10.00」好扫，也和预设值写法一致 */
function amountChipText(value) {
  return money(value).replace(/\.00$/, "");
}

/* ---------- 常用金额 ---------- */

/** localStorage 里记过的金额（正数才有意义），按最近使用排序 */
function commonAmounts() {
  return readPreferenceList(LS_COMMON_AMOUNTS)
    .map(function (item) {
      return cents(item);
    })
    .filter(function (value) {
      return Number.isFinite(value) && value > 0;
    });
}

/** 保存成功后记一笔：去重 → 置顶 → 截断到 6 个 */
function rememberCommonAmount(amount) {
  const value = cents(amount);
  if (!Number.isFinite(value) || value <= 0) {
    return;
  }
  const kept = commonAmounts().filter(function (item) {
    return !sameAmount(item, value);
  });
  kept.unshift(value);
  writePreferenceList(LS_COMMON_AMOUNTS, kept.slice(0, COMMON_AMOUNT_MAX));
}

/** 渲染常用金额快捷行：固定预设在前，记忆金额在后（已存在的不重复出现） */
function renderAmountShortcuts() {
  const box = $("amount-shortcuts");
  if (!box) {
    return;
  }
  const presets = COMMON_AMOUNT_PRESETS.slice();
  const memory = commonAmounts().filter(function (value) {
    return !presets.some(function (preset) {
      return sameAmount(preset, value);
    });
  });
  const chips = presets
    .map(function (value) {
      return { value: value, recent: false };
    })
    .concat(
      memory.map(function (value) {
        return { value: value, recent: true };
      })
    );
  // 整行连同外层 col 一起收起：空的 col 还会占掉 .row.g-3 的 1rem 行间距
  const col = $("amount-shortcut-col");
  if (col) {
    col.classList.toggle("d-none", !chips.length);
  }
  if (!chips.length) {
    box.innerHTML = "";
    return;
  }
  box.innerHTML = chips
    .map(function (chip) {
      return (
        '<button type="button" class="amount-chip' +
        (chip.recent ? " is-recent" : "") +
        '" data-amount="' +
        escapeHtml(String(chip.value)) +
        '" title="' +
        (chip.recent ? "最近用过：" : "常用金额：") +
        escapeHtml(money(chip.value)) +
        '">' +
        escapeHtml(amountChipText(chip.value)) +
        "</button>"
      );
    })
    .join("");
}

/**
 * 点常用金额：把值写进 #amount，然后交给原有逻辑收尾。
 * 先派发 input 事件，让绑在 .form-control 上的「清红框」监听照常工作，
 * 再显式调 updateAmountHint()（它是公式提示的唯一出口）。
 */
function applyAmountShortcut(value) {
  const input = $("amount");
  if (!input) {
    return;
  }
  input.value = String(cents(value));
  input.dispatchEvent(new Event("input", { bubbles: true }));
  clearFieldError(input);
  updateAmountHint();
  input.focus();
  // 光标落到末尾，方便用户直接改末位数字
  try {
    input.setSelectionRange(input.value.length, input.value.length);
  } catch (error) {
    // 部分输入法 / 只读态下不支持选区，忽略
  }
}

/* ---------- 最近分类 ---------- */

/** localStorage 里记过的分类（只留 id / name / type 三个字段） */
function recentCategories() {
  return readPreferenceList(LS_RECENT_CATEGORIES)
    .filter(function (item) {
      return item && Number(item.id) > 0;
    })
    .map(function (item) {
      return {
        id: Number(item.id),
        name: String(item.name || ""),
        type: item.type === "income" ? "income" : "expense",
      };
    });
}

/**
 * 保存成功后记一笔分类。二级分类统一记到它的一级父级上：
 * 快捷区只做「选一级」这一档，避免用户以为能一键选到二级。
 */
function rememberRecentCategory(categoryId) {
  const found = findCategory(categoryId);
  if (!found) {
    return;
  }
  const top = found.parent ? found.parent : found.node;
  const id = Number(top.id);
  const name = String(top.name || "").trim();
  if (!id || !name) {
    return;
  }
  const kept = recentCategories().filter(function (item) {
    return item.id !== id;
  });
  kept.unshift({ id: id, name: name, type: (top.type || "expense") === "income" ? "income" : "expense" });
  writePreferenceList(LS_RECENT_CATEGORIES, kept.slice(0, RECENT_CATEGORY_MAX));
}

/**
 * 渲染「最近：」快捷区。
 * 只显示**当前收支类型下仍然存在**的分类：分类被停用 / 删除 / 收支类型对不上时
 * 直接不显示，绝不给用户一个点了选不中的按钮。
 */
function renderRecentCategories() {
  const wrap = $("recent-cats-wrap");
  const list = $("recent-cats-list");
  if (!wrap || !list) {
    return;
  }
  // 转账 / 借贷没有分类概念，整块跟着 #category-col 一起隐藏
  if (isTransferType() || isDebtType()) {
    wrap.classList.add("d-none");
    list.innerHTML = "";
    return;
  }
  const wantType = currentType() === "income" ? "income" : "expense";
  const usable = [];
  recentCategories().forEach(function (item) {
    const found = findCategory(item.id);
    if (!found) {
      return;
    }
    const top = found.parent ? found.parent : found.node;
    if (top.is_disabled || (top.type || "expense") !== wantType) {
      return;
    }
    if (
      usable.some(function (seen) {
        return seen.id === Number(top.id);
      })
    ) {
      return;
    }
    usable.push({ id: Number(top.id), name: String(top.name || "") });
  });
  if (!usable.length) {
    wrap.classList.add("d-none");
    list.innerHTML = "";
    return;
  }
  list.innerHTML = usable
    .map(function (item) {
      return (
        '<button type="button" class="recent-cat-chip" data-cat-top="' +
        item.id +
        '" title="选中分类：' +
        escapeHtml(item.name) +
        '">' +
        escapeHtml(item.name) +
        "</button>"
      );
    })
    .join("");
  wrap.classList.remove("d-none");
}

/** 点最近分类：复用 selectTopCategory，选完把二级浮层收起来（快捷区不该让它再弹） */
function applyRecentCategory(topId) {
  const found = findCategory(topId);
  if (!found) {
    return;
  }
  const top = found.parent ? found.parent : found.node;
  selectTopCategory(Number(top.id), null);
  hideCategoryFlyout();
}

/* ---------- 连续记账 ---------- */

/** 连续记账是否开启（默认关闭；每次打开弹窗由 resetRecordForm 复位成关闭） */
function isContinuousModeOn() {
  const input = $("continuous-mode");
  return Boolean(input && input.checked);
}

/** 复位成关闭状态 —— 「默认关闭」的唯一保证点 */
function resetContinuousMode() {
  const input = $("continuous-mode");
  if (input) {
    input.checked = false;
  }
}

/**
 * 连续记账的「清场」：只清金额（含公式提示），分类 / 账户 / 时间 / 手续费原样保留，
 * 光标回到 #amount 让用户直接敲下一笔。
 * 备注按需求规格「只清空金额」保留原值 —— 若产品希望连备注一起清，
 * 在这里加一行 $("note").value = "" 即可。
 */
function prepareNextContinuousRecord() {
  $("record-reimb-contact").value = "";
  $("record-reimb-total").value = "";
  $("record-reimb-contact").dispatchEvent(new Event("change", { bubbles: true }));
  resetRecordReceipt();
  const amount = $("amount");
  if (!amount) {
    return;
  }
  amount.value = "";
  const hint = $("amount-hint");
  if (hint) {
    hint.textContent = "";
    hint.classList.remove("is-error");
  }
  // 上一笔如果留下红框（例如中途校验失败过），这里一并清掉
  clearFormErrors($("record-modal"));
  focusAmountAfterContinuousSave();
}

/**
 * 连续记账保存后把光标送回金额框。
 *
 * 为什么不能直接 amount.focus()：
 *   1) saveRecord 的 finally 会重建保存按钮的 innerHTML，焦点若还停在按钮上会被打断；
 *   2) 走了「10 分钟相似账目」确认框时更麻烦 —— Bootstrap 的 FocusTrap 在确认框隐藏后
 *      还要约 160ms 才把焦点还原（实测：确认框 721ms 关闭 → 884ms 焦点掉到 body），
 *      同步 focus() 或单次延时 focus() 都会被这一次还原盖掉。
 * 所以这里做「落焦 → 校验 → 没落上就再试」：最多 8 次（约 1.2s），
 * 用户中途自己点了别处（pointerdown / keydown）就立刻收手，绝不抢焦点。
 */
function focusAmountAfterContinuousSave() {
  let tries = 0;
  let cancelled = false;
  const cancel = function () {
    cancelled = true;
  };
  const cleanup = function () {
    document.removeEventListener("pointerdown", cancel, true);
    document.removeEventListener("keydown", cancel, true);
  };
  const step = function () {
    const field = $("amount");
    const modal = $("record-modal");
    // 用户可能已经关窗 / 自己动手了，这两种情况都不该再抢焦点
    if (cancelled || !field || !modal || !modal.classList.contains("show")) {
      cleanup();
      return;
    }
    field.focus();
    try {
      field.setSelectionRange(field.value.length, field.value.length);
    } catch (error) {
      // 个别输入法 / 只读态不支持选区，忽略
    }
    if (document.activeElement === field || tries >= 8) {
      cleanup();
      return;
    }
    tries += 1;
    window.setTimeout(step, 150);
  };
  document.addEventListener("pointerdown", cancel, true);
  document.addEventListener("keydown", cancel, true);
  window.setTimeout(step, 60);
}

/** 绑定快捷区事件 —— 只绑一次，innerHTML 重绘不影响（事件挂在容器上） */
function bindRecordShortcuts() {
  const amountBox = $("amount-shortcuts");
  if (amountBox && amountBox.dataset.bound !== "1") {
    amountBox.dataset.bound = "1";
    amountBox.addEventListener("click", function (event) {
      const chip = event.target.closest(".amount-chip");
      if (!chip) {
        return;
      }
      const value = Number(chip.getAttribute("data-amount"));
      if (Number.isFinite(value) && value > 0) {
        applyAmountShortcut(value);
      }
    });
  }

  const catBox = $("recent-cats-list");
  if (catBox && catBox.dataset.bound !== "1") {
    catBox.dataset.bound = "1";
    catBox.addEventListener("click", function (event) {
      const chip = event.target.closest("[data-cat-top]");
      if (!chip) {
        return;
      }
      applyRecentCategory(Number(chip.getAttribute("data-cat-top")));
    });
  }

  // 开关本身不是提交按钮：焦点停在它上面按回车，别被弹窗级的 Enter=保存 抢走
  const toggle = $("continuous-mode");
  if (toggle && toggle.dataset.bound !== "1") {
    toggle.dataset.bound = "1";
    toggle.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
      }
    });
  }
}

async function saveRecord() {
  // v0.17.1：金额里写了算式但公式库还在按需加载 → 先等它到位再校验
  const pendingAmount = String(($("amount") && $("amount").value) || "").trim();
  if (looksLikeFormula(pendingAmount) && !window.math) {
    await ensureMathLib().catch(function () {});
  }
  // 1) 先校验：空项 / 写了一半的公式都在这里拦下来，用 Toast + 字段红框说清楚
  const check = collectRecordValues();
  if (reportIssues($("record-modal"), check.issues)) {
    return;
  }

  // 2) 并发锁：连点几下也只有第一次真的发请求
  // 借贷走 /api/debts 且自己加锁，必须在 records 的并发锁之前分流
  if (check.values.type === "debt") {
    await saveDebt(check.values);
    return;
  }

  if (!lockAction("record-save")) {
    return;
  }

  const values = check.values;

  const payload = {
    amount: values.amount,
    formula: values.formula,
    account: values.account,
    type: values.type,
    note: values.note,
    exclude_from_stats: values.exclude_from_stats,
  };
  if (values.date) {
    payload.date = values.date;
  }
  if (values.type === "transfer") {
    payload.to_account = values.to_account;
    payload.fee = values.fee;
  } else {
    payload.category_id = values.category_id;
  }

  // 3) 按钮内嵌 Spinner，不 disabled，避免按钮突然发灰
  // v0.16.3（B3-04）：连续记账只对「新增」生效 —— 编辑态保存完必须关窗回到账单，
  // 否则同一个 editingId 会被反复提交成「改同一条」。
  const continuousNext = !state.editingId && isContinuousModeOn();
  const button = $("save-btn");
  setButtonBusy(button, true, "保存中…");
  try {
    if (state.editingId) {
      await api("/api/records/" + state.editingId, jsonOptions("PUT", payload));
      toast("已保存修改", "success");
    } else {
      // v0.11.4 防重复：保存前先查 10 分钟内有没有相似账目，确认后才真正写入
      if (values.type !== "transfer") {
        const duplicateData = await checkDuplicateBeforeSave(values);
        if (duplicateData) {
          const categorySelect = $("category");
          const categoryName =
            categorySelect && categorySelect.selectedOptions && categorySelect.selectedOptions[0]
              ? String(categorySelect.selectedOptions[0].textContent || "").trim()
              : "";
          const accepted = await openDuplicateModal(
            duplicateData.duplicate,
            duplicateData.parsed || {
              amount: values.amount,
              note: values.note,
              category: categoryName,
              account: values.account,
              date: values.date,
            }
          );
          if (!accepted) {
            // 取消：finally 会复位保存按钮与并发锁，这笔账不保存
            return;
          }
        }
      }
      const receipt = $("record-receipt").files[0];
      if (receipt) {
        payload.image = (await compressImageFile(receipt)).dataUrl;
      }
      const created = await api("/api/records", jsonOptions("POST", payload));
      if (values.reimbursement) {
        try {
          await api("/api/records/" + created.id + "/reimbursement", jsonOptions("PUT", values.reimbursement));
        } catch (error) {
          toast("账单已保存，报销设置未成功，请在账单详情中补充", "error");
          closeRecordModal();
          await refresh();
          return;
        }
      }
      // v0.14.0-TST：手动记账与 AI 气泡彻底解绑。
      // 气泡里那个「哪里不对直接说，比如：改成微信」的输入框只属于「AI 快记」；
      // 手动填表成功后只给一条普通 Toast，避免用户以为还得再跟 AI 对话一轮。
      toast(continuousNext ? "已记一笔，可以接着记下一笔" : "记账成功", "success");
      // 新账目按时间倒序排在第一页，回到首页才看得见
      resetPaging();
      void created;
    }
    // v0.16.3（B3-04）：先记住这笔的金额与分类，喂给下一次的快捷区。
    // 纯前端偏好（localStorage），不写库、不参与账务计算，读写失败静默跳过。
    rememberCommonAmount(values.amount);
    if (values.category_id) {
      rememberRecentCategory(values.category_id);
    }
    // 连续记账开启时：不关窗，弹窗原地等下一笔；关闭时保持历史版本「保存即关窗」
    if (!continuousNext) {
      closeRecordModal();
    }
    await refresh();
    // v0.14.0-TST：强制重渲染「近 7 天账单」。
    // refresh() → renderDashboard() 里已经渲染过一次，这里再显式补一次并清空搜索词：
    // 搜索框里有残留关键词时近 7 天会按关键词过滤，新记的账看起来像「没刷新」。
    clearSearchForNewRecord();
    refreshRecentPanel();
    if (continuousNext) {
      // 写库 / 余额联动 / 缓存清理 / refresh() 都已按原样走完，这里只做「清场 + 重画快捷区」
      prepareNextContinuousRecord();
      renderAmountShortcuts();
      renderRecentCategories();
    }
  } catch (error) {
    toast(error.message, "error");
  } finally {
    setButtonBusy(button, false);
    unlockAction("record-save");
  }
}

/**
 * v0.13：全站危险操作统一确认弹窗，替代原生 window.confirm。
 * 返回 Promise<boolean>：点「确认」true，取消 / 关闭 / 按 Esc 都是 false。
 */
let pendingConfirm = null;

function confirmAction(options) {
  const opts = typeof options === "string" ? { text: options } : options || {};
  const modalElement = $("action-confirm-modal");
  const titleElement = $("action-confirm-title");
  const textElement = $("action-confirm-text");
  const extraElement = $("action-confirm-extra");
  const okButton = $("action-confirm-ok");
  // 极端兜底：弹窗节点或 Bootstrap 缺失时退回原生确认，绝不静默执行删除
  if (!modalElement || !titleElement || !textElement || !okButton || !window.bootstrap) {
    return Promise.resolve(window.confirm(opts.text || "确定继续吗？"));
  }
  // 上一个还没决断的确认直接当取消处理，避免两个 Promise 互相覆盖
  if (pendingConfirm) {
    pendingConfirm(false);
  }
  titleElement.textContent = opts.title || "确认操作";
  textElement.textContent = opts.text || "确定继续吗？";
  if (extraElement) {
    extraElement.hidden = !opts.extra;
    extraElement.textContent = opts.extra || "";
  }
  okButton.textContent = opts.confirmText || "确认删除";
  okButton.className = "btn " + (opts.danger === false ? "btn-primary" : "btn-danger");

  const modal = window.bootstrap.Modal.getOrCreateInstance(modalElement);
  return new Promise(function (resolve) {
    let settled = false;
    function finish(result) {
      if (settled) {
        return;
      }
      settled = true;
      pendingConfirm = null;
      okButton.removeEventListener("click", onOk);
      modalElement.removeEventListener("hidden.bs.modal", onHidden);
      modalElement.removeEventListener("keydown", onKeydown);
      resolve(result);
    }
    function onOk(event) {
      if (event) {
        event.preventDefault();
      }
      finish(true);
      modal.hide();
    }
    function onHidden() {
      finish(false);
    }
    function onKeydown(event) {
      if (event.key !== "Enter") {
        return;
      }
      const tag = String(event.target.tagName || "").toLowerCase();
      if (tag === "textarea" || tag === "button") {
        return;
      }
      event.preventDefault();
      onOk(event);
    }
    pendingConfirm = finish;
    okButton.addEventListener("click", onOk);
    modalElement.addEventListener("hidden.bs.modal", onHidden);
    modalElement.addEventListener("keydown", onKeydown);
    modal.show();
    window.setTimeout(function () {
      okButton.focus();
    }, 180);
  });
}

/**
 * v0.13：记账成功气泡（含「哪里不对直接说」修订输入框）。
 *
 * v0.14.0-TST 起**手动记账不再调用本函数**：填表保存后只弹普通 Toast，
 * 气泡与修订输入框只属于「AI 快记」。函数保留，供 AI 侧需要「保存后再修订」
 * 的复合场景复用；任何手动入口都不要再接它。
 */
function showRecordSuccessBubble(data, values) {
  const record = (data && data.record) || data || {};
  const recordId = (data && data.id) || record.id || null;
  const bubble = createBubble("record");
  if (!bubble) {
    toast("记账成功", "success");
    return;
  }
  let summary = aiRecordSummary(record);
  if (!summary || summary === "已写入账本") {
    const categoryName =
      (values && values.category_id ? categoryNameOf(values.category_id) : "") ||
      record.category ||
      "";
    const parts = [];
    const amount = values && values.amount !== undefined ? values.amount : record.amount;
    if (amount !== undefined && amount !== null) {
      parts.push(money(amount));
    }
    if (categoryName) {
      parts.push(categoryName);
    }
    if (values && values.account) {
      parts.push(values.account);
    }
    summary = parts.length ? parts.join(" · ") : "已写入账本";
  }
  bubbleFinish(bubble, {
    title: "记账成功",
    message: "已记入 " + summary,
    recordId: recordId,
  });
  // v0.16：气泡本身已是账小幽在说话（左侧头像），这里补一句它的口吻，避免再叠一个气泡。
  // 注意不能走 bubbleAppendNote：它复用同一个 .bubble-note 节点，会把下面的修订提示覆盖掉。
  if (
    typeof mascotShowEnabled === "function" &&
    mascotShowEnabled() &&
    typeof mascotPickLine === "function" &&
    typeof MASCOT_LINES === "object"
  ) {
    const main = bubble.element ? bubble.element.querySelector(".bubble-main") : null;
    const quip = mascotPickLine("record_ok", MASCOT_LINES.record_ok);
    if (main && quip) {
      const quipEl = document.createElement("p");
      quipEl.className = "bubble-quip";
      quipEl.textContent = quip;
      main.appendChild(quipEl);
    }
  }
  bubbleAppendNote(bubble, "哪里不对直接说，比如：改成微信");
  if (recordId) {
    attachBubbleRevise(bubble, recordId);
  }
}

async function removeRecord(recordId) {
  const accepted = await confirmAction({
    title: "删除这条账单",
    text: "确定删除这条记录吗？",
    extra: "删除后账户余额会一起退回去，操作不可撤销。",
    confirmText: "删除账单",
  });
  if (!accepted) {
    return;
  }
  const lockKey = "record-delete-" + recordId;
  if (!lockAction(lockKey)) {
    return;
  }
  try {
    await api("/api/records/" + recordId, { method: "DELETE" });
    toast("已删除", "success");
    if (typeof mascotSay === "function") {
      mascotSay("bill_delete", { delay: 200 });
    }
    await refresh();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    unlockAction(lockKey);
  }
}

/* ==================== 账单详情弹窗（v0.06.2） ==================== */

/** 从任意一份缓存里找账单：首页表格 / 账户流水 / 日历 / 近 7 天共用 */
function findRecordById(recordId) {
  const pools = [state.allRecords, state.detailRecords, state.calendarRecords];
  for (let i = 0; i < pools.length; i += 1) {
    const found = pools[i].find(function (item) {
      // v0.13.8：data-* 里取出来的是字符串，接口返回的 id 是数字，统一按字符串比对
      return String(item.id) === String(recordId);
    });
    if (found) {
      return found;
    }
  }
  return null;
}

function detailRowHtml(key, valueHtml, extraClass) {
  return (
    '<span class="detail-key">' +
    key +
    "</span>" +
    '<span class="detail-val' +
    (extraClass ? " " + extraClass : "") +
    '">' +
    valueHtml +
    "</span>"
  );
}

/** 详情弹窗的正文：一条账单的全部字段 */
function buildDetailBody(record) {
  const amount = cents(record.amount);
  const sign = record.type === "income" ? "+" : record.type === "expense" ? "-" : "";
  let amountClass = "";
  if (record.type === "income") {
    amountClass = "is-plus";
  } else if (record.type === "expense") {
    amountClass = "is-minus";
  }

  let html = "";
  html += detailRowHtml("类型", TYPE_BADGES[record.type] || "-");
  html += detailRowHtml("金额", sign + money(amount), "is-amount " + amountClass);
  html += detailRowHtml("分类", categoryLabel(record));
  html += detailRowHtml("账户", escapeHtml(record.account || "-"));
  if (record.type === "transfer") {
    html += detailRowHtml("转入", escapeHtml(record.to_account || "-"));
    html += detailRowHtml("手续费", money(record.fee || 0));
  }
  html += detailRowHtml("时间", escapeHtml(displayDate(record.date)));
  html += detailRowHtml("备注", record.note ? escapeHtml(record.note) : "—");
  if (record.is_reimbursable) {
    const total = money(record.total_reimbursement || record.amount);
    const paidText =
      Number(record.reimbursed_amount || 0) > 0
        ? '<span class="reimb-flag">已报销 ' + money(record.reimbursed_amount) + "</span>"
        : '<span class="reimb-flag">待报销</span>';
    html += detailRowHtml(
      "报销",
      escapeHtml(record.reimbursement_contact_name || "未指定") +
        " · " +
        total +
        " · " +
        paidText
    );
  }
  html += detailRowHtml("编号", "#" + record.id);
  html += '<span class="detail-tip">按 Esc 关闭，按 Enter 直接编辑这条账单</span>';
  return html;
}

function openRecordDetail(recordId) {
  const record = findRecordById(Number(recordId));
  if (!record) {
    toastValidation("找不到这条账单，可能已经被删除了");
    return;
  }
  showRecordDetail(record);
}

/** 详情弹窗附加状态（v0.16.20 U5）：统计开关回填 + 手动账隐藏 AI 纠错 */
function renderDetailExtras(record) {
  const toggle = $("exclude-stats-toggle");
  if (toggle) {
    toggle.checked = Number(record.exclude_from_stats || 0) === 1;
    toggle.disabled = false;
  }
  const correctBtn = $("detail-correct-btn");
  if (correctBtn) {
    // 只隐藏手动记账；AI 文字/语音/截图与 source 缺失的老数据保留原入口
    correctBtn.hidden = String(record.source || "") === "manual";
  }
}

/** v0.11.8：拿整条记录直接开详情弹窗（全局搜索浮窗的结果可能不在首页列表里） */
function showRecordDetail(record) {
  state.detailRecordId = record.id;
  if ($("detail-body")) {
    $("detail-body").innerHTML = buildDetailBody(record);
  }
  renderReimbBlock(record);
  renderDetailExtras(record);
  renderDetailImage(record);
  if ($("record-detail-title")) {
    $("record-detail-title").textContent = "账单详情 #" + record.id;
  }
  if (recordDetailModal) {
    recordDetailModal.show();
  }
}

function closeRecordDetail() {
  hideRecordDetail();
}

/** Bootstrap 在弹窗开/关动画进行中会忽略 hide()；保存后立刻关闭时补一次重试 */
function hideRecordDetail() {
  hideModalSafe(recordDetailModal, $("record-detail-modal"));
}

/** Bootstrap 动画进行中 hide() 会被忽略；补一次延时 hide 兜底（弹窗内的保存按钮常被连点） */
function hideModalSafe(instance, element) {
  if (!instance || !element) {
    return;
  }
  instance.hide();
  let tries = 0;
  const timer = window.setInterval(function () {
    tries += 1;
    if (!element.classList.contains("show") || tries > 15) {
      window.clearInterval(timer);
      return;
    }
    instance.hide();
  }, 200);
}

/** Enter / 点「编辑」：关掉详情，直接进记账弹窗的编辑态 */
function editFromDetail() {
  const record = state.detailRecordId ? findRecordById(state.detailRecordId) : null;
  if (!record) {
    return;
  }
  closeRecordDetail();
  openRecordModal({ record: record });
}

function deleteFromDetail() {
  const recordId = state.detailRecordId;
  if (!recordId) {
    return;
  }
  // 先收起详情再确认，避免两层遮罩叠在一起
  closeRecordDetail();
  removeRecord(recordId);
}

/** 表格整行 / 列表流一行点击 → 详情；行内真有按钮时让它自己处理 */
function onRowClick(event) {
  if (event.target.closest("button, a, input, select, label")) {
    return;
  }
  const row = event.target.closest(".feed-row[data-id], tr[data-id]");
  if (!row) {
    return;
  }
  openRecordDetail(row.getAttribute("data-id"));
}

/** 键盘可达性：行有 tabindex，Enter / 空格也能打开详情 */
function onRowKeydown(event) {
  if (event.key !== "Enter" && event.key !== " ") {
    return;
  }
  const row = event.target.closest(".feed-row[data-id], tr[data-id]");
  if (!row || event.target !== row) {
    return;
  }
  event.preventDefault();
  openRecordDetail(row.getAttribute("data-id"));
}

/** 近 7 天卡片列表：整条按钮就是一行账单 */
function onRecentClick(event) {
  const row = event.target.closest(".recent-row[data-id]");
  if (!row) {
    return;
  }
  openRecordDetail(row.getAttribute("data-id"));
}

/* ==================== 分类增删 ==================== */

async function addCategory() {
  const check = collectCategoryValues();
  if (reportIssues($("category-modal"), check.issues)) {
    return;
  }
  if (!lockAction("category-add")) {
    return;
  }

  const payload = { name: check.values.name, type: check.values.type || "expense" };
  if (check.values.parentId) {
    payload.parent_id = check.values.parentId;
  }

  const button = $("add-category-btn");
  setButtonBusy(button, true, "添加中…");
  try {
    await api("/api/categories", jsonOptions("POST", payload));
    $("new-category-name").value = "";
    clearFormErrors($("category-modal"));
    toast("分类已添加", "success");
    await loadCategories();
    await loadRecords();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    setButtonBusy(button, false);
    unlockAction("category-add");
  }
}

async function removeCategory(categoryId) {
  const accepted = await confirmAction({
    title: "删除分类",
    text: "删除这个分类？",
    extra: "有子分类或已有账目时不允许删。",
    confirmText: "删除分类",
  });
  if (!accepted) {
    return;
  }
  const lockKey = "category-delete-" + categoryId;
  if (!lockAction(lockKey)) {
    return;
  }
  try {
    await api("/api/categories/" + categoryId, { method: "DELETE" });
    toast("分类已删除", "success");
    await loadCategories();
    await loadRecords();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    unlockAction(lockKey);
  }
}

/* ==================== v0.13.1：分类停用 / 恢复 / 合并 ==================== */

/** 最近一次 include_disabled=1 拉到的全量分类树（「已停用」管理区专用） */
let disabledCategoryTree = null;
/** 合并弹窗当前操作的源分类 id */
let mergeSourceId = null;

function categoryCountsOrEmpty() {
  return countRecordsByCategory();
}

/**
 * 停用 / 恢复一个分类。
 * 后端把「恢复子分类但父级仍停用」拦成 400「请先恢复上级分类」，
 * 这里原样把后端文案 Toast 出来，不自己编提示。
 */
async function setCategoryDisabled(categoryId, disabled) {
  const lockKey = "category-disabled-" + categoryId;
  if (!lockAction(lockKey)) {
    return;
  }
  try {
    await api(
      "/api/categories/" + categoryId + "/disabled",
      jsonOptions("PATCH", { disabled: disabled })
    );
    toast(disabled ? "分类已停用，新增记账不再显示它" : "分类已恢复", "success");
    await loadCategories();
    await loadRecords();
    await loadDisabledCategories();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    unlockAction(lockKey);
  }
}

/** 「已停用」管理区折叠 / 展开；展开时顺手刷新一次（停用状态可能被别处改过） */
function toggleDisabledZone() {
  const body = $("disabled-zone-body");
  const toggle = $("disabled-zone-toggle");
  if (!body || !toggle) {
    return;
  }
  const open = body.hidden;
  body.hidden = !open;
  toggle.setAttribute("aria-expanded", open ? "true" : "false");
  toggle.classList.toggle("is-open", open);
  if (open) {
    loadDisabledCategories();
  }
}

/** 拉全量分类（含停用），只渲染 is_disabled=1 的项 */
async function loadDisabledCategories() {
  const list = $("disabled-category-tree");
  const empty = $("disabled-empty");
  const countEl = $("disabled-zone-count");
  if (!list) {
    return;
  }
  try {
    const data = await api("/api/categories?include_disabled=1");
    disabledCategoryTree = data.categories || [];
  } catch (error) {
    disabledCategoryTree = [];
    toast(error.message, "error");
  }

  // 展平成一行一条：一级停用的单独成行，二级停用的也单独成行（各自单独恢复）
  const rows = [];
  disabledCategoryTree.forEach(function (top) {
    if (top.is_disabled) {
      rows.push({ node: top, isTop: true });
    }
    (top.children || []).forEach(function (child) {
      if (child.is_disabled) {
        rows.push({ node: child, isTop: false });
      }
    });
  });

  const counts = categoryCountsOrEmpty();
  list.innerHTML = rows
    .map(function (item) {
      return (
        '<li data-category-id="' +
        item.node.id +
        '">' +
        categoryRowHtml(item.node, counts, item.isTop) +
        "</li>"
      );
    })
    .join("");
  if (empty) {
    empty.hidden = rows.length > 0;
  }
  if (countEl) {
    countEl.textContent = String(rows.length);
  }
}

/** 打开合并弹窗：目标只列「同 type、未停用、不是自己」的分类 */
function openMergeModal(categoryId) {
  const found = findCategory(categoryId);
  const modalElement = $("category-merge-modal");
  const select = $("merge-target");
  const sourceText = $("merge-source-text");
  const errorBox = $("merge-error");
  const confirmButton = $("merge-confirm-btn");
  if (!found || !modalElement || !select || !sourceText) {
    toastValidation("分类不存在，请刷新后重试");
    return;
  }

  mergeSourceId = Number(categoryId);
  const label = found.parent ? found.parent.name + " / " + found.node.name : found.node.name;
  sourceText.textContent = "把「" + label + "」合并到：";
  if (errorBox) {
    errorBox.hidden = true;
    errorBox.textContent = "";
  }

  const type = found.node.type || "expense";
  const options = [];
  state.categories.forEach(function (top) {
    if ((top.type || "expense") !== type || top.is_disabled) {
      return;
    }
    if (Number(top.id) !== Number(categoryId)) {
      options.push({ id: top.id, label: top.name });
    }
    (top.children || []).forEach(function (child) {
      if (child.is_disabled || Number(child.id) === Number(categoryId)) {
        return;
      }
      options.push({ id: child.id, label: top.name + " / " + child.name });
    });
  });

  if (!options.length) {
    select.innerHTML = '<option value="">没有可合并的目标分类</option>';
    select.disabled = true;
    if (confirmButton) {
      confirmButton.disabled = true;
    }
  } else {
    select.disabled = false;
    if (confirmButton) {
      confirmButton.disabled = false;
    }
    select.innerHTML = options
      .map(function (item) {
        return '<option value="' + item.id + '">' + escapeHtml(item.label) + "</option>";
      })
      .join("");
  }

  if (window.bootstrap) {
    window.bootstrap.Modal.getOrCreateInstance(modalElement).show();
  }
}

/** 确认合并：先走项目统一的 confirmAction，再调后端 */
async function submitMergeCategory() {
  const select = $("merge-target");
  const errorBox = $("merge-error");
  const targetId = select ? Number(select.value) : 0;
  if (!mergeSourceId || !targetId) {
    if (errorBox) {
      errorBox.textContent = "请先选择要合并到的目标分类";
      errorBox.hidden = false;
    }
    return;
  }
  const found = findCategory(mergeSourceId);
  const sourceLabel = found
    ? found.parent
      ? found.parent.name + " / " + found.node.name
      : found.node.name
    : "该分类";
  const targetLabel = select.selectedOptions.length
    ? select.selectedOptions[0].textContent
    : "目标分类";

  const accepted = await confirmAction({
    title: "合并分类",
    text: "确定把「" + sourceLabel + "」合并到「" + targetLabel + "」吗？",
    extra: "源分类下的子分类会被一并停用，其账目不会自动迁移，需单独合并。",
    confirmText: "确认合并",
    danger: false,
  });
  if (!accepted) {
    return;
  }

  const lockKey = "category-merge-" + mergeSourceId;
  if (!lockAction(lockKey)) {
    return;
  }
  const confirmButton = $("merge-confirm-btn");
  setButtonBusy(confirmButton, true);
  try {
    const data = await api(
      "/api/categories/" + mergeSourceId + "/merge",
      jsonOptions("POST", { target_id: targetId })
    );
    // 后端返回最新完整分类树，整体覆盖，前端不自己拼装
    if (Array.isArray(data.categories)) {
      applyCategoryTree(data.categories);
    } else {
      await loadCategories();
    }
    if (window.bootstrap && $("category-merge-modal")) {
      window.bootstrap.Modal.getOrCreateInstance($("category-merge-modal")).hide();
    }
    toast(
      "已合并 " + (data.migrated_records || 0) + " 笔账目到「" + targetLabel + "」",
      "success"
    );
    await refresh();
    await loadDisabledCategories();
  } catch (error) {
    if (errorBox) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
    } else {
      toast(error.message, "error");
    }
  } finally {
    setButtonBusy(confirmButton, false);
    unlockAction(lockKey);
  }
}

/* ==================== 账户增删 ==================== */

async function addAccount() {
  const check = collectAccountValues();
  if (reportIssues($("account-modal"), check.issues)) {
    return;
  }
  if (!lockAction("account-add")) {
    return;
  }

  const button = $("save-account-btn");
  setButtonBusy(button, true, "保存中…");
  try {
    await api(
      "/api/accounts",
      jsonOptions("POST", {
        name: check.values.name,
        group_name: check.values.group,
        balance: check.values.balance,
        type: check.values.type,
      })
    );
    $("new-account-name").value = "";
    $("new-account-balance").value = "0";
    if ($("new-account-type")) {
      $("new-account-type").value = "normal";
    }
    clearFormErrors($("account-modal"));
    toast(
      check.values.type === "investment" ? "投资账户已添加，已自动建「默认」平台" : "账户已添加",
      "success"
    );
    if (accountModal) {
      accountModal.hide();
    }
    await refresh();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    setButtonBusy(button, false);
    unlockAction("account-add");
  }
}

async function removeAccount(name) {
  const accepted = await confirmAction({
    title: "删除账户",
    text: "删除账户「" + name + "」？",
    extra: "账户下还有账目时不允许删。",
    confirmText: "删除账户",
  });
  if (!accepted) {
    return;
  }
  const lockKey = "account-delete-" + name;
  if (!lockAction(lockKey)) {
    return;
  }
  try {
    await api("/api/accounts/" + encodeURIComponent(name), { method: "DELETE" });
    toast("账户已删除", "success");
    if (state.detailAccount === name) {
      clearDetail();
    }
    await refresh();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    unlockAction(lockKey);
  }
}

/* ==================== 切页 ==================== */

/* v0.13.2：页面切入动效。
 * 用 setTimeout 收尾而不是监听 animationend —— 系统开启「减少动态效果」时
 * CSS 里动画被置为 none，animationend 永远不会触发，类名就会永久留在节点上，
 * 反而让 will-change 长期生效、白白占一层合成层。 */
const pageEnterTimers = new WeakMap();

function playPageEnterAnimation(pageName, replay) {
  const pageEl = document.getElementById("page-" + pageName);
  if (!pageEl) {
    return;
  }
  const pending = pageEnterTimers.get(pageEl);
  if (pending) {
    window.clearTimeout(pending);
  }
  pageEl.classList.remove("is-entering");
  // 读一次布局属性，逼浏览器先把「移除类」结算掉，连续切同一页才能重放动画。
  // v0.16.62：只有「本来就在当前页、再点一次同一导航项」才需要强制重排；
  // 从别的页面切过来时 display:none → block 本身就会重放动画，
  // 再读 offsetWidth 只会把刚显示页面的布局同步结算一遍（账单页 50ms+ 长任务）。
  if (replay) {
    void pageEl.offsetWidth;
  }
  pageEl.classList.add("is-entering");
  pageEnterTimers.set(
    pageEl,
    window.setTimeout(function () {
      pageEl.classList.remove("is-entering");
      pageEnterTimers.delete(pageEl);
    }, 300)
  );
  // v0.16.26（T2）：切页后球底下换了一整屏内容 —— 等入场动画（250ms）跑完再判一次静止态避让。
  // 放在这里而不是 switchPage：不改切页主流程，且只在手机生效。
  window.setTimeout(function () {
    if (fabScrollFadeActive()) {
      mascotUpdateYieldSoon();
    }
  }, 320);
}

/* v0.13.9-FIX：页面级骨架屏已废弃，彻底移除遮罩逻辑，仅保留组件级 sk-shimmer / skeletonRowsHtml，
 * 杜绝「幽灵灰块」永久遮挡真实数据。 */

function switchPage(page) {
  const target = PAGE_TITLES[page] ? page : "home";
  // v0.16.68：当前页写进 body class，替代 CSS 里的 body:has(#page-xxx.active)。
  // :has() 会让每次切页把整棵 BODY 子树（实测 7000+ 节点）标记为待重算（样式重算 230ms+）。
  document.body.classList.toggle("zhz-page-bills", target === "bills");
  document.body.classList.toggle("zhz-page-assets", target === "assets");
  if (!$("page-" + target)?.classList.contains("active")) closeFab();
  $("page-title").textContent = PAGE_TITLES[target];

  document.querySelectorAll(".nav-item").forEach(function (item) {
    item.classList.toggle("active", item.getAttribute("data-page") === target);
  });
  // v0.13.7 终极补丁：移动端底栏的高亮跟着同一份页面状态走
  document.querySelectorAll(".mtab-item").forEach(function (item) {
    item.classList.toggle("active", item.getAttribute("data-page") === target);
  });

  // v0.16.62：滚动复位提到页面显隐切换之前。
  // 旧顺序是「先显示新页、再写 scrollTop=0」，写 scrollTop 会强制浏览器立刻结算
  // 刚显示页面的整页布局（账单页 6000+ 节点约 50ms 同步阻塞）；此时旧页还在显示、
  // 布局是干净的，先复位滚动几乎零成本，新页直接以顶部状态显示。
  var mainScroll = document.querySelector(".main");
  if (mainScroll && mainScroll.scrollTop) {
    mainScroll.scrollTop = 0;
  }
  var contentScroll = document.querySelector(".content");
  if (contentScroll && contentScroll.scrollTop) {
    contentScroll.scrollTop = 0;
  }

  const targetWasActive = !!$("page-" + target)?.classList.contains("active");
  document.querySelectorAll(".page").forEach(function (section) {
    section.classList.toggle("active", section.id === "page-" + target);
  });

  // v0.13.2：目标页做一次 fadeSlideUp 切入（250ms、ease-out）。
  // 连续点同一个导航项也要能重放：先移除类 → 强制重排 → 再加回。
  playPageEnterAnimation(target, targetWasActive);

  // v0.13.3：核心数字在页面隐藏时就渲染完了，所以每次切入都补一次 0 → 当前值的滚动
  rollAmountsOnEnter(target);
  // 切页收尾补扫：略大于 COUNT_UP_DURATION(500)，覆盖不在动画列表里、但刚可见的金额节点。
  window.setTimeout(function () {
    if (window.__curV028 && typeof window.__curV028.scanNow === "function") {
      window.__curV028.scanNow(document.getElementById("page-" + target));
    }
  }, 520);

  if (target === "bills") {
    renderBillsPage();
  }

  // v0.13：图表看板独立脚本，切到该页才懒加载数据并重绘
  // v0.13.1 X2-b：这里必须走 reloadChartsPage()（会先把 pageState.records 置 null 再强制重取）。
  // 原来调 renderChartsPage() 不带 force，会命中 charts-v013.js 里的陈旧缓存 ——
  // 首页新增一笔后进图表页，本月支出还是旧数字。只派发 records:changed 也没用：
  // 那边的监听器只在图表页 active 时才重取，从首页切过来的这一刻永远错过。
  if (target === "charts") {
    if (typeof window.reloadChartsPage === "function") {
      window.reloadChartsPage();
    } else if (typeof window.renderChartsPage === "function") {
      window.renderChartsPage(true);
    }
  }

  // 首页从隐藏变回可见时 ECharts 需要重新量一次容器宽度
  if (target === "home") {
    window.setTimeout(resizeCharts, 40);
  }

  // 资产页可见后，若增量渲染的流水不足一屏，补到能滚动为止
  if (target === "assets") {
    window.setTimeout(fillAccountFeedViewport, 60);
  }

  // v0.16：账小幽的主动问候（同页 10 分钟一次、全局每小时 8 条，可在设置里关掉）
  if (typeof mascotOnPageEnter === "function") {
    mascotOnPageEnter(target);
  }
}

/* ==================== 主题（深色模式） ==================== */

function readTheme() {
  const saved = localStorage.getItem(LS_THEME);
  // v0.11.6：支持三态，system 表示跟随系统
  if (saved === "dark" || saved === "light" || saved === "system") {
    return saved;
  }
  // 没存过就按「跟随系统」处理
  return "system";
}

function applyTheme(theme) {
  // 任何显式套主题（初始化 / 设置页 / 顶栏按钮 / 系统主题变化）都清掉临时覆盖
  themeTempOverride = false;
  const setting =
    theme === "dark" || theme === "light" || theme === "system"
      ? theme
      : "system";
  const systemDark =
    window.matchMedia &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const dark = setting === "dark" || (setting === "system" && systemDark);
  document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
  // v0.11.6：持久化的是「设置值」（light/dark/system），而不是解析后的主题
  localStorage.setItem(LS_THEME, setting);

  const moon = document.querySelector(".icon-moon");
  const sun = document.querySelector(".icon-sun");
  if (moon) {
    moon.classList.toggle("d-none", dark);
  }
  if (sun) {
    sun.classList.toggle("d-none", !dark);
  }
  syncThemeSetting();

  // 提示文案统一用中性的「切换深色 / 浅色模式」（见 index.html），
  // 这里绝不 dispose / 重建 Tooltip：淡出过程中销毁实例会让 Bootstrap 的
  // _activeTrigger 变成 undefined，残留回调再调 _isWithActiveTrigger 就抛 TypeError。

  // 图表配色跟着换肤（还没初始化过就什么都不做，等 renderDashboard 再画）
  if (pieChart || trendChart) {
    renderCharts();
  }
}

function toggleTheme() {
  const current = document.documentElement.getAttribute("data-theme") === "dark";
  applyTheme(current ? "light" : "dark");
  // v0.14.1-FIX：主题切换只用专属文案，exclusive 确保不叠加任何记账类随机颜文字
  toast("主题已切换并保存", "success", { exclusive: true });
}

/* ==================== v0.14.1：Shift + D 主题切换进阶逻辑 ====================
 * 显式设置（light / dark）：走 applyTheme() 写 localStorage，持久保存、下次登录保持。
 * 跟随系统（system）：只改当前页面的 data-theme，绝不写 localStorage、绝不改单选；
 *   刷新或下次打开网页时 boot() 调 applyTheme(readTheme()) 自动恢复跟随系统。
 * 注意：applyTheme() 内部会写盘，所以 system 分支必须绕开它，用 applyThemeTransient()。
 */
function applyThemeTransient(dark) {
  document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
  const moon = document.querySelector(".icon-moon");
  const sun = document.querySelector(".icon-sun");
  if (moon) {
    moon.classList.toggle("d-none", dark);
  }
  if (sun) {
    sun.classList.toggle("d-none", !dark);
  }
  // 故意不调 syncThemeSetting()：设置值仍是「跟随系统」，单选按钮不能被改成浅/深色
  if (pieChart || trendChart) {
    renderCharts();
  }
}

function toggleThemeAdvanced() {
  const setting = readTheme();
  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  if (setting === "system") {
    themeTempOverride = true;
    applyThemeTransient(!isDark);
    toast("已临时切换主题：「跟随系统」设置保持不变，刷新后恢复", "success", { exclusive: true });
    return;
  }
  // light / dark 是用户显式选的，切换后持久化，下次登录照旧
  applyTheme(isDark ? "light" : "dark");
  toast("主题已切换并保存，下次登录保持", "success", { exclusive: true });
}

/* ==================== 侧栏折叠 ==================== */

function readSidebarPref() {
  const saved = localStorage.getItem(LS_SIDEBAR);
  return saved === "collapsed" || saved === "expanded" ? saved : "";
}

/** 用户手动选过就听用户的；没选过则 <1200px 自动收成纯图标
 *  v0.14.0-TST：按钮改成纯图标，这里**不再**改文字与 Tooltip 文案
 *  （HTML 也不再维护文字节点），只负责折叠状态与无障碍属性。
 */
function applySidebar() {
  const pref = readSidebarPref();
  const collapsed = pref ? pref === "collapsed" : window.innerWidth < 1200;
  const app = $("app");
  if (app) {
    app.classList.toggle("is-collapsed", collapsed);
  }
  /* 项目真实折叠态是 #app.is-collapsed。这里同步补两个兼容类名，
   * 让 CSS 里 body.is-sidebar-collapsed / .sidebar.collapsed 选择器也命中。 */
  document.body.classList.toggle("is-sidebar-collapsed", collapsed);
  const sidebar = document.querySelector(".sidebar");
  if (sidebar) {
    sidebar.classList.toggle("collapsed", collapsed);
  }
  const button = $("sidebar-toggle");
  if (button) {
    button.setAttribute("aria-expanded", collapsed ? "false" : "true");
  }
}

function toggleSidebar() {
  const app = $("app");
  if (!app) {
    return;
  }
  const collapsed = app.classList.contains("is-collapsed");
  localStorage.setItem(LS_SIDEBAR, collapsed ? "expanded" : "collapsed");
  applySidebar();
}

/* ==================== 全局搜索 ==================== */

function onSearchInput() {
  const input = $("global-search");
  const query = input ? input.value || "" : "";
  state.searchQuery = query;
  resetPaging();
  renderRecords();
  renderRecentGroups();
  scheduleGlobalSearch(query);
}

/* ==================== 全局搜索浮窗（v0.11.8） ==================== */

const SEARCH_BATCH_SIZE = 10;
const SEARCH_DEBOUNCE_MS = 300;

const searchPop = {
  // 输入防抖定时器 / 请求序号 / 已渲染条数 / 全部结果 / 当前关键词
  timer: null,
  seq: 0,
  rendered: 0,
  items: [],
  query: "",
  observer: null,
};

function ensureSearchPopover() {
  let pop = $("search-popover");
  if (pop) {
    return pop;
  }
  pop = document.createElement("div");
  pop.id = "search-popover";
  pop.className = "search-popover";
  pop.hidden = true;
  pop.setAttribute("aria-label", "账单搜索结果");
  pop.innerHTML =
    '<div class="search-pop-list" id="search-pop-list"></div>' +
    '<div class="search-pop-foot" id="search-pop-foot" hidden></div>' +
    '<div class="search-pop-sentinel" id="search-pop-sentinel" aria-hidden="true"></div>';
  document.body.appendChild(pop);
  return pop;
}

function closeSearchPopover() {
  searchPop.seq += 1;
  window.clearTimeout(searchPop.timer);
  searchPop.timer = null;
  const pop = $("search-popover");
  if (pop) {
    pop.hidden = true;
  }
  if (searchPop.observer) {
    searchPop.observer.disconnect();
    searchPop.observer = null;
  }
}

/** Position the results inside the visible viewport, including when the keyboard is open. */
function positionSearchPopover() {
  const input = $("global-search");
  const pop = $("search-popover");
  if (!input || !pop || pop.hidden) return;

  const topbar = input.closest(".topbar-search.is-open")?.closest(".topbar");
  const anchor = (topbar || input).getBoundingClientRect();
  const viewport = window.visualViewport;
  const viewportLeft = viewport?.offsetLeft || 0;
  const viewportTop = viewport?.offsetTop || 0;
  const viewportWidth = viewport?.width || window.innerWidth;
  const viewportHeight = viewport?.height || window.innerHeight;
  const gutter = 8;
  const width = Math.min(Math.max(anchor.width, 300), Math.max(0, viewportWidth - gutter * 2));
  const left = Math.min(Math.max(anchor.right - width, viewportLeft + gutter),
    viewportLeft + viewportWidth - width - gutter);
  const top = Math.max(anchor.bottom + 6, viewportTop + gutter);

  pop.style.left = left + "px";
  pop.style.top = top + "px";
  pop.style.width = width + "px";
  pop.style.maxHeight = Math.min(400, Math.max(0, viewportTop + viewportHeight - top - gutter)) + "px";
}

function searchResultRow(item) {
  const typeLabel = item.type === "income" ? "收入" : item.type === "transfer" ? "转账" : "支出";
  const sign = item.type === "income" ? "+" : item.type === "transfer" ? "" : "-";
  const category = item.category || "未分类";
  const note = item.note || category;
  return (
    '<button type="button" class="search-pop-item" data-search-id="' + item.id + '">' +
      '<span class="search-pop-main">' +
        '<span class="search-pop-note">' + escapeHtml(note) + "</span>" +
        '<span class="search-pop-meta">' + escapeHtml(category) + " · " +
          escapeHtml(item.account || "") + " · " +
          escapeHtml(String(item.date || "").slice(0, 10)) + "</span>" +
      "</span>" +
      '<span class="search-pop-side">' +
        '<span class="search-pop-amount is-' + escapeHtml(item.type || "expense") + '">' +
          sign + "¥" + Number(item.amount || 0).toFixed(2) +
        "</span>" +
        '<span class="search-pop-type">' + typeLabel + "</span>" +
      "</span>" +
    "</button>"
  );
}

function renderSearchBatch() {
  const list = $("search-pop-list");
  if (!list) {
    return;
  }
  const start = searchPop.rendered;
  const next = searchPop.items.slice(start, start + SEARCH_BATCH_SIZE);
  if (next.length) {
    list.insertAdjacentHTML("beforeend", next.map(searchResultRow).join(""));
    searchPop.rendered = start + next.length;
  }
  const foot = $("search-pop-foot");
  if (foot) {
    if (searchPop.items.length === 0) {
      foot.hidden = false;
      foot.textContent = "没有找到匹配的账单";
    } else if (searchPop.rendered < searchPop.items.length) {
      foot.hidden = false;
      foot.textContent = "已加载 " + searchPop.rendered + " 条，继续下滑加载更多…";
    } else {
      foot.hidden = false;
      foot.textContent = "已加载 " + searchPop.rendered + " / 共 " +
        searchPop.items.length + " 条结果";
    }
  }
}

function watchSearchSentinel() {
  const sentinel = $("search-pop-sentinel");
  const pop = $("search-popover");
  if (!sentinel || !pop) {
    return;
  }
  if (searchPop.observer) {
    searchPop.observer.disconnect();
  }
  if (!("IntersectionObserver" in window)) {
    // 老浏览器兜底：监听浮窗滚动，快到底就追加一批
    pop.addEventListener("scroll", function () {
      if (pop.scrollTop + pop.clientHeight >= pop.scrollHeight - 24) {
        if (searchPop.rendered < searchPop.items.length) {
          renderSearchBatch();
        }
      }
    }, { passive: true });
    return;
  }
  searchPop.observer = new IntersectionObserver(
    function (entries) {
      if (!entries[0] || !entries[0].isIntersecting) {
        return;
      }
      if (searchPop.rendered < searchPop.items.length) {
        renderSearchBatch();
      }
    },
    { root: pop, rootMargin: "40px" }
  );
  searchPop.observer.observe(sentinel);
}

function runGlobalSearch(query) {
  const keyword = String(query || "").trim();
  if (!keyword) {
    closeSearchPopover();
    return;
  }
  const seq = ++searchPop.seq;
  api("/api/search?q=" + encodeURIComponent(keyword) + "&limit=200")
    .then(function (data) {
      // 输入很快时旧请求可能后到：只认最后一次，避免把过期结果画上去
      if (seq !== searchPop.seq) {
        return;
      }
      const field = $("global-search");
      if (window.matchMedia("(max-width: 768px)").matches && !field?.closest(".topbar-search.is-open")) return;
      searchPop.query = keyword;
      searchPop.items = (data && data.items) || [];
      searchPop.rendered = 0;
      const list = $("search-pop-list");
      if (list) {
        list.innerHTML = "";
      }
      const pop = ensureSearchPopover();
      pop.hidden = false;
      pop.scrollTop = 0;
      positionSearchPopover();
      renderSearchBatch();
      watchSearchSentinel();
    })
    .catch(function () {
      if (seq !== searchPop.seq) {
        return;
      }
      closeSearchPopover();
    });
}

function scheduleGlobalSearch(query) {
  if (!String(query || "").trim()) {
    closeSearchPopover();
    return;
  }
  searchPop.seq += 1;
  if (searchPop.timer) {
    window.clearTimeout(searchPop.timer);
  }
  searchPop.timer = window.setTimeout(function () {
    searchPop.timer = null;
    runGlobalSearch(query);
  }, SEARCH_DEBOUNCE_MS);
}

function initGlobalSearchPopover() {
  const input = $("global-search");
  if (!input) {
    return;
  }
  const pop = ensureSearchPopover();

  pop.addEventListener("click", function (event) {
    const button = event.target.closest("[data-search-id]");
    if (!button) {
      return;
    }
    const id = Number(button.getAttribute("data-search-id"));
    const record = searchPop.items.filter(function (item) {
      return Number(item.id) === id;
    })[0];
    closeSearchPopover();
    if (record) {
      showRecordDetail(record);
    }
  });

  function navigateResults(event) {
    if (pop.hidden || event.isComposing) return;
    if (event.key === "Escape" && pop.contains(event.target)) {
      event.stopPropagation();
      input.focus({ preventScroll: true });
      closeSearchPopover();
      return;
    }
    const direction = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!direction) return;
    const items = Array.from(pop.querySelectorAll(".search-pop-item"));
    if (!items.length) return;
    const index = items.indexOf(document.activeElement);
    const next = index < 0 ? (direction > 0 ? 0 : items.length - 1) : index + direction;
    event.preventDefault();
    if (next < 0) input.focus({ preventScroll: true });
    else items[next]?.focus();
  }

  input.addEventListener("keydown", navigateResults);
  pop.addEventListener("keydown", navigateResults);
  document.addEventListener("pointerdown", function (event) {
    if (!pop.contains(event.target) && !input.closest(".topbar-search")?.contains(event.target) &&
        !event.target.closest?.('#topbar-search-btn, #zhz-topbar-pill [data-nav-key="search"]')) {
      closeSearchPopover();
    }
  });

  window.addEventListener("resize", positionSearchPopover, { passive: true });
  // v0.16.68：捕获阶段滚动监听改 passive，避免每次滚动都走阻塞式事件路径
  window.addEventListener("scroll", positionSearchPopover, { capture: true, passive: true });
  window.visualViewport?.addEventListener("resize", positionSearchPopover, { passive: true });
  window.visualViewport?.addEventListener("scroll", positionSearchPopover, { passive: true });
  const searchBox = input.closest(".topbar-search");
  if (searchBox && typeof ResizeObserver === "function") {
    new ResizeObserver(positionSearchPopover).observe(searchBox);
  }
}

/* ==================== 预算 ==================== */

function editBudget() {
  if (!budgetModal) {
    return;
  }
  const input = $("budget-input");
  if (input) {
    input.value = String(cents(state.budget));
    input.classList.remove("is-invalid");
  }
  budgetModal.show();
  window.setTimeout(function () {
    if (input) {
      input.focus();
      input.select();
    }
  }, 200);
}

/** 预算弹窗「保存」：校验大于 0 的数字，写 localStorage 并重绘预算/悬浮球 */
function saveBudget() {
  const input = $("budget-input");
  if (!input) {
    return;
  }
  const value = Number(String(input.value).trim());
  if (!Number.isFinite(value) || value <= 0) {
    input.classList.add("is-invalid");
    toastValidation("预算要填一个大于 0 的数字");
    input.focus();
    return;
  }
  state.budget = cents(value);
  localStorage.setItem(LS_BUDGET, String(state.budget));
  input.classList.remove("is-invalid");
  renderBudget();
  renderFab();
  hideModalSafe(budgetModal, $("budget-modal"));
  toast("本月预算已改为 " + money(state.budget), "success");
  // v0.16.34（E2 遗留 P2）：首页预算卡写入时同步 POST /api/budgets，两套预算不再各说各话。
  // 失败（离线 / 未登录 / 旧后端）静默保留 localStorage 口径，不打断用户。
  syncBudgetToServer(state.budget);
}

/** v0.16.34：预算双源同步用 —— 当月 period（与后端 _p2_period 的 YYYY-MM 一致） */
function budgetPeriodKey() {
  const now = new Date();
  return now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0");
}

/** v0.16.34：把首页预算卡的金额写进服务端 budgets 表（scope=total，幂等覆盖） */
async function syncBudgetToServer(amountYuan) {
  try {
    const value = Number(amountYuan);
    if (!Number.isFinite(value) || value <= 0) {
      return false;
    }
    await api(
      "/api/budgets",
      jsonOptions("POST", { scope: "total", period: budgetPeriodKey(), amount: cents(value) }),
      8000
    );
    return true;
  } catch (error) {
    return false; /* 离线/未登录：保留 localStorage 口径 */
  }
}

/** v0.16.34：读取预算时优先服务端 /api/budgets/status（total.has_budget），
 *  服务端有值就覆盖 localStorage 并重绘；没有则继续用 localStorage（兼容老数据）。 */
async function syncBudgetFromServer() {
  if (!navigator.onLine) {
    return false;
  }
  try {
    const data = await api(
      "/api/budgets/status?period=" + encodeURIComponent(budgetPeriodKey()),
      { method: "GET" },
      6000
    );
    const total = data && data.status && data.status.total;
    if (!total || !total.has_budget) {
      return false;
    }
    const amount = Number(total.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return false;
    }
    const next = cents(amount);
    if (next !== state.budget) {
      state.budget = next;
      localStorage.setItem(LS_BUDGET, String(next));
      renderBudget();
      renderFab();
    }
    return true;
  } catch (error) {
    return false;
  }
}

/* ==================== 右下角悬浮球（钢笔 + 三向菜单，旧版） ==================== */

let fabAutoTimer = null;
// 鼠标离开悬浮球区域后，等这么久自动收回（v0.11：只有离开才开始计时）
const FAB_AUTO_CLOSE_MS = 3000;
// U14：触屏没有 mouseleave（手指移开不会触发），菜单展开后只能靠「点空白处」收起，
// 用户没点空白处就一直占屏。给触屏一个 5 秒兜底：实测 390×844 上从展开到看清四枚按钮
// 并点中目标约 1.5~3s，5s 留出足够余量，又不会永久挡内容。
const FAB_TOUCH_AUTO_CLOSE_MS = 5000;

/** U14：触屏环境判定。手机 / 平板 / 触摸屏笔记本的触摸模式都会命中任一条；
    桌面鼠标 (hover: hover) and (pointer: fine) 两条都不命中 → 行为完全不变。 */
function fabIsTouchEnv() {
  if (!window.matchMedia) {
    return false;
  }
  return window.matchMedia("(hover: none), (pointer: coarse)").matches;
}

/** U14：触屏展开后启动 5 秒兜底收起；桌面仍由 mouseleave → scheduleFabAutoClose（3 秒）负责 */
function scheduleFabTouchAutoClose() {
  if (!fabIsTouchEnv()) {
    return;
  }
  window.clearTimeout(fabAutoTimer);
  fabAutoTimer = window.setTimeout(function () {
    closeFab();
  }, FAB_TOUCH_AUTO_CLOSE_MS);
}

/** 悬浮球不再承载预算面板（预算改由 #budget-btn 弹窗管理），保留函数兼容旧调用点 */
function renderFab() {
  const fab = $("fab");
  if (fab) {
    fab.classList.remove("is-over");
  }
}

function openFab() {
  const fab = $("fab");
  if (!fab) {
    return;
  }
  fab.classList.add("is-open");
  document.body.classList.add("zhz-fab-open");
  $("fab-actions")?.removeAttribute("inert");
  $("fab-actions")?.setAttribute("aria-hidden", "false");
  const ball = $("fab-ball");
  if (ball) {
    ball.setAttribute("aria-expanded", "true");
  }
  // v0.11：点开不再设时限，只有鼠标移出悬浮球区域才由 mouseleave 启动倒计时
  window.clearTimeout(fabAutoTimer);
  // v0.16.6（C3 P0）：首次展开菜单时显示一次性手势提示条
  mascotShowGestureHint();
  // v0.16.10：展开瞬间按当前可见球体尺寸排布四入口与聊天胶囊
  mascotLayoutFabMenu();
  // U14：触屏展开后 5 秒自动收起（触屏没有 mouseleave，否则菜单永久占屏）
  scheduleFabTouchAutoClose();
}

function closeFab() {
  window.clearTimeout(fabAutoTimer);
  const fab = $("fab");
  if (!fab) {
    return;
  }
  fab.classList.remove("is-open");
  document.body.classList.remove("zhz-fab-open");
  const actions = $("fab-actions");
  if (actions?.contains(document.activeElement)) {
    $("fab-ball")?.focus({ preventScroll: true });
  }
  actions?.setAttribute("inert", "");
  actions?.setAttribute("aria-hidden", "true");
  const ball = $("fab-ball");
  if (ball) {
    ball.setAttribute("aria-expanded", "false");
  }
  // v0.16.6：收起菜单时隐藏提示条（不写 done，下次展开仍可提示）
  mascotDismissGestureHint(false);
}

/** 鼠标离开悬浮球（含所有子图标）后才开始 3 秒倒计时；移回由 mouseenter 取消 */
function scheduleFabAutoClose() {
  window.clearTimeout(fabAutoTimer);
  fabAutoTimer = window.setTimeout(function () {
    closeFab();
  }, FAB_AUTO_CLOSE_MS);
}

function toggleFab() {
  const fab = $("fab");
  if (!fab) {
    return;
  }
  if (fab.classList.contains("is-open")) {
    closeFab();
  } else {
    openFab();
  }
}

/* ==================== v0.16.26（T2）：滚动时悬浮球淡出让位 ==================== */

/**
 * 用户反馈（独立验收 M2 实测）：手机端**滚动途中**吉祥物 + 记账键会压住金额——
 * assets 页压 ¥412,357.26、bills 页压 +¥900.00、charts 页压整行数据。
 * 根因不是 padding（M1 已给每页尾部补了 161px，只解决「滚到底」），
 * 而是 .fab 走 position:fixed：内容在滚、球不动，永远钉在同一个屏幕位置。
 *
 * 做法：滚动进行中把 #fab 淡到 0 并放开点击，松手 500ms 后淡回。
 * 全程只写 opacity / pointer-events 两个属性，
 * 绝不碰 M1 用 !important 内联锁死的 left / top / right / bottom 与样式表里的 transform。
 *
 * 三条护栏（少一条就出事故）：
 *  1) 只在 <=768px 生效 —— 桌面 1920 悬浮球本来就挨不到金额，改它只有副作用；
 *  2) 菜单展开 / 聊天面板打开 / 正在拖拽或抚摸时一律不淡出，否则用户下一步点不到；
 *  3) 淡出期间 pointer-events:none，手指划过那个位置直接落到下面的金额上。
 */
const FAB_SCROLL_FADE_MEDIA = "(max-width: 768px)";
/** 停止滚动后多久淡回：太短会在惯性滚动里一顿一顿地闪，太长又像卡住了 */
const FAB_SCROLL_FADE_RESTORE_MS = 500;

/**
 * 一起淡出的悬浮件：
 *  - fab：吉祥物本体 + 四入口 + 聊天胶囊（都在 #fab 里）
 *  - mtab-add-record：右下角记账键（用户原话「吉祥物/记账键压住金额」里的记账键）
 */
const FAB_SCROLL_FADE_TARGETS = ["mtab-add-record"];

const fabScrollFadeState = {
  timer: 0,
  hidden: false,
  applied: 0, // 真正触发过淡出的次数（验收用）
  held: 0, // 因为交互而被护栏拦下的次数（验收用）
  skippedDesktop: 0, // 桌面端滚动被跳过的次数（验收用）
};

function fabScrollFadeActive() {
  return Boolean(window.matchMedia && window.matchMedia(FAB_SCROLL_FADE_MEDIA).matches);
}

/** 写 / 撤淡出状态；只动 opacity 与 pointer-events，不碰定位 */
function fabScrollFadeWrite(hidden) {
  const targets = [];
  for (let i = 0; i < FAB_SCROLL_FADE_TARGETS.length; i += 1) {
    const el = $(FAB_SCROLL_FADE_TARGETS[i]);
    if (el) {
      targets.push(el);
    }
  }
  if (!targets.length) {
    return false;
  }
  targets.forEach(function (el) {
    if (hidden) {
      el.style.setProperty("opacity", "0");
      // 透明之后不能再吃点击，否则金额虽然看见了却点不动
      el.style.setProperty("pointer-events", "none");
    } else {
      el.style.removeProperty("opacity");
      el.style.removeProperty("pointer-events");
    }
  });
  fabScrollFadeState.hidden = hidden;
  return true;
}

/** 此刻是否必须让悬浮球保持可见可点（交互优先级高于让位） */
function fabScrollFadeHold() {
  const fab = $("fab");
  if (!fab) {
    return true;
  }
  if (fab.classList.contains("is-open")) {
    return true; // 四入口展开中：用户下一步就是点它，淡掉等于把菜单吃掉
  }
  if (fab.classList.contains("is-dragging")) {
    return true; // 手指正拖着球
  }
  if (fab.classList.contains("is-petting")) {
    return true; // 抚摸动画中
  }
  if (mascotIsChatOpen()) {
    return true; // 聊天面板开着，悬浮胶囊还要能点
  }
  if (document.body.classList.contains("mascot-off")) {
    return true; // 用户关掉了账小幽，别再自作主张改它的样式
  }
  return false;
}

function fabScrollFadeRestore() {
  window.clearTimeout(fabScrollFadeState.timer);
  fabScrollFadeState.timer = 0;
  fabScrollFadeWrite(false);
  // v0.16.26（T2）：停手后悬浮件回来，这时才知道它落点压着什么 —— 重算静止态避让
  if (fabScrollFadeActive()) {
    mascotUpdateYield();
  }
}

function fabScrollFadeOnScroll() {
  if (!fabScrollFadeActive()) {
    fabScrollFadeState.skippedDesktop += 1;
    // 桌面 / 窗口被拉宽：必须保证不留下 opacity:0 的残影
    if (fabScrollFadeState.hidden) {
      fabScrollFadeRestore();
    }
    return;
  }
  // 每收到一次滚动就重置淡回计时，等价于「滚动停止后再淡回」
  window.clearTimeout(fabScrollFadeState.timer);
  if (fabScrollFadeHold()) {
    fabScrollFadeState.held += 1;
    if (fabScrollFadeState.hidden) {
      fabScrollFadeWrite(false); // 滚到一半展开菜单：立刻还回来
    }
  } else if (!fabScrollFadeState.hidden) {
    fabScrollFadeWrite(true);
    fabScrollFadeState.applied += 1;
  }
  fabScrollFadeState.timer = window.setTimeout(fabScrollFadeRestore, FAB_SCROLL_FADE_RESTORE_MS);
}

/**
 * 绑定滚动淡出。
 * 注意滚动容器：style.css 末尾（v0.13.9-FIX）把 .main 定成权威滚动容器、
 * .page.active 改成 overflow:visible，所以真正产生滚动事件的是 .main。
 * scroll 事件不冒泡，但**捕获阶段**照样从 window 往下走，
 * 因此 window + capture 是唯一能同时覆盖 .main 与 document 滚动的挂法。
 */
function initFabScrollFade() {
  const fab = $("fab");
  if (!fab) {
    return;
  }
  // 过渡只作用在 opacity：M1 的 transform（左移 72px）不在列表里，位置不会漂
  for (let i = 0; i < FAB_SCROLL_FADE_TARGETS.length; i += 1) {
    const el = $(FAB_SCROLL_FADE_TARGETS[i]);
    if (el) {
      el.style.setProperty("transition", "opacity 0.18s ease");
    }
  }
  window.addEventListener("scroll", fabScrollFadeOnScroll, { capture: true, passive: true });
  // v0.16.26（T2）：#fab 的状态类（is-open / is-dragging / is-petting / is-fab-dim…）一变，
  // 静止态避让的护栏结论就变了 —— 用 MutationObserver 重算，这样不必去改已验收的
  // openFab()/closeFab()/mascotInitGesture()。is-auto-yield 由 mascotUpdateYield 自己 toggle，
  // 值不变时 class 属性不会变，不会自激。
  if (window.MutationObserver) {
    fabScrollFadeState.observer = new window.MutationObserver(function () {
      // v0.16.62：让位采样延后到渲染后，避免在切页/气泡说话改 class 的同一任务里强制同步布局
      mascotUpdateYieldSoon();
    });
    fabScrollFadeState.observer.observe(fab, { attributes: true, attributeFilter: ["class"] });
  }
  // 视口跨过 768px 时兜底复位，避免从手机拖到桌面留下一个透明的球
  if (window.matchMedia) {
    const query = window.matchMedia(FAB_SCROLL_FADE_MEDIA);
    const onChange = function () {
      fabScrollFadeRestore();
    };
    if (query.addEventListener) {
      query.addEventListener("change", onChange);
    } else if (query.addListener) {
      query.addListener(onChange);
    }
  }
  if (window.__zhzMascot) {
    window.__zhzMascot.fabScrollFade = {
      active: fabScrollFadeActive,
      hold: fabScrollFadeHold,
      state: function () {
        return {
          hidden: fabScrollFadeState.hidden,
          applied: fabScrollFadeState.applied,
          held: fabScrollFadeState.held,
          skippedDesktop: fabScrollFadeState.skippedDesktop,
        };
      },
    };
  }
}

/**
 * v0.14.1：右下角问号悬浮球 / Alt + H 的统一入口。
 * 打开「系统设置」弹窗 → 切到「帮助与反馈」Tab → scrollIntoView 平滑定位到「快捷键」区。
 * 必须等 shown.bs.modal：弹窗入场动画期间 pane 还是 hidden，此时滚动拿不到正确位置
 * （历史坑：Bootstrap 动画期间对弹窗的操作会被吞掉）。
 */
function openSettingsHelpTab() {
  const modal = $("settings-modal");
  if (!modal || !window.bootstrap) {
    openHelpModal();
    return;
  }
  const settingsContent = () => document.querySelector("#zhz-subpage-root .settings-page-dialog") || modal;
  const reveal = function () {
    const tab = settingsContent().querySelector('[data-settings-tab="help"]');
    if (tab) {
      // auth-v012.js 的 bindSettingsTabs() 已给所有 Tab 绑了 click，复用它切 pane
      tab.click();
    }
    const block = $("help-block-shortcuts");
    if (block) {
      block.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };
  if (modal.classList.contains("show") || settingsContent() !== modal) {
    reveal();
  } else {
    modal.addEventListener("shown.bs.modal", reveal, { once: true });
    window.bootstrap.Modal.getOrCreateInstance(modal).show();
  }
  closeFab();
}

/** 四个分支：普通记账 / AI 文本快记 / 帮助与反馈 / AI 截图识别 */
function handleFabAction(action) {
  const option = Array.from($("fab-actions")?.querySelectorAll("[data-fab-action]") || [])
    .find(button => button.dataset.fabAction === action);
  const blockedReason = option?.getAttribute("data-zhz-ai-off");
  if (blockedReason) {
    toast(blockedReason, "info", { exclusive: true });
    return;
  }
  if (action === "record") {
    openRecordModal();
    return;
  }
  if (action === "ai") {
    openAiModal();
    return;
  }
  if (action === "chat") {
    mascotOpenChat();
    return;
  }
  if (action === "shot") {
    const input = $("fab-shot-file");
    if (input) {
      input.click();
    }
  }
}

function onFabShotPicked(event) {
  const input = event.target;
  const files = input.files ? Array.from(input.files) : [];
  // 立刻清空，同一张图再选一次也能触发 change
  input.value = "";
  if (!files.length) {
    return;
  }
  uploadShotQueue(files);
}

/** 多图串行队列（v0.11.4）：一张一张识别，绝不 Promise.all 并发轰接口 */
async function uploadShotQueue(files) {
  const list = Array.from(files || []).filter(function (file) {
    return /^image\//.test(String((file && file.type) || ""));
  });
  if (!list.length) {
    toastValidation("只能选图片文件（jpg / png / webp）");
    return;
  }
  let successCount = 0;
  // 串行：上一张识别完再压下一张，每张各自一个气泡，单张失败不影响后面的
  for (let i = 0; i < list.length; i += 1) {
    try {
      const ok = await uploadShotForAi(list[i], i + 1, list.length);
      if (ok) {
        successCount += 1;
      }
    } catch (error) {
      // uploadShotForAi 内部已兜底，这里再兜一层，保证队列一定往下走
      const message = (error && error.message) || "这一张识别失败，已跳过";
      toast("第 " + (i + 1) + " 张：" + message, "error");
    }
  }
  await refresh();
  // 相册正开着就顺手刷新，免得用户看到旧图
  if ($("album-modal") && $("album-modal").classList.contains("show")) {
    loadAlbum();
  }
  if (list.length > 1) {
    toast("共 " + list.length + " 张，成功识别 " + successCount + " 张", successCount ? "success" : "warn");
  }
}

/** 用 Canvas 把用户选的图等比缩到最长边 800px（小图不放大） */
function compressImageFile(file) {
  return new Promise(function (resolve, reject) {
    const reader = new FileReader();
    reader.onerror = function () {
      reject(new Error("读取图片失败，请重新选择"));
    };
    reader.onload = function () {
      const image = new Image();
      image.onerror = function () {
        reject(new Error("这张图片打不开，请换一张截图"));
      };
      image.onload = function () {
        const width = image.naturalWidth || image.width;
        const height = image.naturalHeight || image.height;
        if (!width || !height) {
          reject(new Error("图片尺寸异常，请换一张截图"));
          return;
        }
        // 等比缩放，只缩不放
        const scale = Math.min(1, SHOT_MAX_SIDE / Math.max(width, height));
        const targetWidth = Math.max(1, Math.round(width * scale));
        const targetHeight = Math.max(1, Math.round(height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = targetWidth;
        canvas.height = targetHeight;
        const context = canvas.getContext("2d");
        if (!context) {
          reject(new Error("当前浏览器不支持图片压缩，请换用 Chrome / Edge"));
          return;
        }
        // JPEG 没有透明通道：先铺白底，否则截图里的透明区域会变成黑块
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, targetWidth, targetHeight);
        context.drawImage(image, 0, 0, targetWidth, targetHeight);
        try {
          resolve({
            dataUrl: canvas.toDataURL("image/jpeg", SHOT_JPEG_QUALITY),
            mime: "image/jpeg",
            width: targetWidth,
            height: targetHeight,
          });
        } catch (error) {
          reject(new Error("图片压缩失败，请换一张截图"));
        }
      };
      image.src = String(reader.result || "");
    };
    reader.readAsDataURL(file);
  });
}

// 旧前端压缩参数：只供借贷凭证上传继续复用；AI 截图识别已改为原图直传 + 服务端压缩。
const SHOT_MAX_SIDE = 800;
const SHOT_JPEG_QUALITY = 0.82;

/**
 * v0.15：AI 截图记账改为【原图直传】——不再走 Canvas 缩放/重编码，
 * 直接把用户选中的 File 读成 dataURL（保留原始 dataURL 前缀与 MIME），
 * 让视觉模型看到未损失文字细节的原图；压缩推迟到服务端识别成功后进行。
 */
function readOriginalImageFile(file) {
  return new Promise(function (resolve, reject) {
    const reader = new FileReader();
    reader.onerror = function () {
      reject(new Error("读取图片失败，请重新选择"));
    };
    reader.onload = function () {
      const dataUrl = String(reader.result || "");
      if (!dataUrl) {
        reject(new Error("图片内容为空，请重新选择"));
        return;
      }
      // 只读取尺寸用于「识别中」气泡提示，绝不做 canvas.toDataURL 重编码
      const image = new Image();
      image.onload = function () {
        resolve({
          dataUrl: dataUrl,
          mime: file.type || "image/jpeg",
          width: image.naturalWidth || image.width,
          height: image.naturalHeight || image.height,
        });
      };
      image.onerror = function () {
        // 尺寸读不到也照样上传原图，不能因为预览失败阻断识别
        resolve({ dataUrl: dataUrl, mime: file.type || "image/jpeg", width: 0, height: 0 });
      };
      image.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

/** 截图识别接口：force=true 表示用户已确认「仍然记账」，跳过 10 分钟防重 */
function postShotImage(original, force, signal) {
  const body = { image: original.dataUrl, mime: original.mime };
  if (force) {
    body.force = true;
  }
  return apiRecordRequest("/api/records/ai/image", jsonOptions("POST", body), SHOT_REQUEST_TIMEOUT_MS, signal);
}

/**
 * 识别一张截图（v0.11.4）
 * @param {File} file 用户选的图
 * @param {number} index 第几张（从 1 开始）
 * @param {number} total 一共几张
 * @returns {Promise<boolean>} 是否记账成功
 */
async function uploadShotForAi(file, index, total) {
  const count = Math.max(1, Number(total) || 1);
  const position = Math.min(count, Math.max(1, Number(index) || 1));
  const progressText = count > 1 ? " " + position + "/" + count : "";
  // 每张图各自一个气泡：先建立「识别中」气泡，识别完原地变成成功/失败气泡
  const bubble = createBubble("shot");
  if (bubble) {
    bubbleStatus(bubble, "识别中" + progressText + "…");
  }
  try {
    const original = await readOriginalImageFile(file);
    if (bubble) {
      const sizeText = original.width ? "（原图 " + original.width + "×" + original.height + "）" : "";
      bubbleStatus(bubble, "识别中" + progressText + sizeText + "…");
    }
    let data = await postShotImage(original, false);
    // 防重：后端判定 10 分钟内相似账目时不保存，弹窗确认后带 force 重发同一张图
    if (data && data.status === "duplicate") {
      const accepted = await openDuplicateModal(data.duplicate, data.parsed);
      if (!accepted) {
        if (bubble) {
          bubbleFinish(bubble, { title: "已取消截图记账", message: "这张截图没有保存", error: true });
        }
        return false;
      }
      if (bubble) {
        bubbleStatus(bubble, "已确认，重新识别" + progressText + "…");
      }
      data = await postShotImage(original, true);
      if (data && data.status === "duplicate") {
        throw new Error("后端仍判定为重复账目，请稍后再试");
      }
    }
    const record = (data && data.record) || {};
    const recordId = (data && data.id) || record.id;
    const confidence = aiConfidenceOf(data);
    const warn = confidence !== null && confidence < AI_CONFIDENCE_WARN;
    const summary = aiRecordSummary(record);
    if (bubble) {
      bubbleFinish(bubble, {
        title: warn ? "识别成功，请核对" : "截图记账成功",
        message:
          summary +
          (warn ? "，置信度 " + confidence + "%，请核对分类与金额" : "") +
          "，点这里看账单详情",
        recordId: recordId,
        warn: warn,
      });
      attachBubbleRevise(bubble, recordId);
      bubbleAppendNote(bubble, aiAutoCorrectedMsg(data));
      attachNewAccountHint(bubble, data);
    } else {
      toast("截图记账成功：" + summary, warn ? "warn" : "success");
    }
    return true;
  } catch (error) {
    const message = (error && error.message) || "截图识别失败，请重试";
    if (bubble) {
      bubbleFinish(bubble, {
        title: count > 1 ? "第 " + position + " 张无法识别" : "无法识别该截图",
        message: message,
        error: true,
      });
    } else {
      toast(message, "error");
    }
    return false;
  }
}

/* ==================== 相册（v0.11）：所有截图凭证 ==================== */

function recordImageUrl(record) {
  const path = record && (record.image_url || record.image_path);
  return path ? String(path) : "";
}

async function loadAlbum() {
  const grid = $("album-grid");
  if (!grid) {
    return;
  }
  grid.innerHTML = '<p class="album-empty">正在读取相册…</p>';
  try {
    const data = await api("/api/records/images");
    state.albumRecords = data && Array.isArray(data.records) ? data.records : [];
  } catch (error) {
    grid.innerHTML = '<p class="album-empty">' + escapeHtml(error.message) + "</p>";
    return;
  }
  renderAlbum();
}

function renderAlbum() {
  const grid = $("album-grid");
  if (!grid) {
    return;
  }
  if (!state.albumRecords.length) {
    grid.innerHTML =
      '<p class="album-empty">相册还是空的：点右下角钢笔 → 截图，选择小票或支付截图就会自动识别记账，并把原图存在这里。</p>';
    return;
  }
  grid.innerHTML = state.albumRecords
    .map(function (record) {
      const url = recordImageUrl(record);
      const typeText = record.type === "income" ? "收入" : record.type === "transfer" ? "转账" : "支出";
      return (
        '<div class="album-item" data-record-id="' +
        record.id +
        '">' +
        '<button class="album-thumb" type="button" data-album-open="' +
        record.id +
        '" title="查看对应账单">' +
        '<img src="' +
        escapeHtml(url) +
        '" alt="' +
        escapeHtml(record.note || "账单截图") +
        '" loading="lazy">' +
        "</button>" +
        '<button class="album-del" type="button" data-album-delete="' +
        record.id +
        '" title="删除这张图片">×</button>' +
        '<div class="album-meta">' +
        '<span class="album-money' +
        (record.type === "income" ? " is-income" : "") +
        '">' +
        money(record.amount) +
        "</span>" +
        '<span class="album-cat">' +
        escapeHtml(typeText + " · " + (record.category || "其他")) +
        "</span>" +
        '<span class="album-date">' +
        escapeHtml(displayDate(record.date)) +
        "</span>" +
        "</div>" +
        "</div>"
      );
    })
    .join("");
}

async function openAlbumRecord(recordId) {
  // 先收起相册再开详情，两层遮罩叠一起会很糊
  if (albumModal) {
    hideModalSafe(albumModal, $("album-modal"));
  }
  let record = findRecordById(recordId);
  if (!record) {
    try {
      await refresh();
    } catch (error) {
      record = null;
    }
    record = findRecordById(recordId);
  }
  if (!record) {
    toastValidation("找不到这条账单，可能已经被删除了");
    return;
  }
  window.setTimeout(function () {
    openRecordDetail(record.id);
  }, 300);
}

async function deleteAlbumImage(recordId) {
  const record = findRecordById(recordId);
  const label = record ? money(record.amount) + " · " + (record.category || "其他") : "这条账单";
  const accepted = await confirmAction({
    title: "删除凭证截图",
    text: "确定删除" + label + "的截图？",
    extra: "只删图片，账单本身保留。",
    confirmText: "删除图片",
  });
  if (!accepted) {
    return;
  }
  try {
    await api("/api/records/" + recordId + "/image", { method: "DELETE" });
    toast("图片已删除", "success");
    await loadAlbum();
    await refresh();
  } catch (error) {
    toast(error.message, "error");
  }
}

/** 详情弹窗里的截图凭证：有图才显示，没图直接 hidden */
function renderDetailImage(record) {
  const box = $("detail-image");
  const thumb = $("detail-image-thumb");
  if (!box || !thumb) {
    return;
  }
  const url = recordImageUrl(record);
  if (!url) {
    box.hidden = true;
    thumb.removeAttribute("src");
    return;
  }
  thumb.src = url;
  box.hidden = false;
}

function openImagePreview(url) {
  const current = $("detail-image-thumb") && $("detail-image-thumb").getAttribute("src");
  const target = String(url || current || "");
  if (!target) {
    toastValidation("这条账单没有截图");
    return;
  }
  if ($("image-preview-img")) {
    $("image-preview-img").src = target;
  }
  if (imagePreviewModal) {
    // Bootstrap 关弹窗时会无条件撤掉 body 的 modal-open 并重置滚动锁，
    // 而这里关完原图后详情还开着，所以先记下打开前的锁状态，关闭时按原样恢复。
    const bodyLock = {
      open: document.body.classList.contains("modal-open"),
      paddingRight: document.body.style.paddingRight,
      overflow: document.body.style.overflow,
    };
    imagePreviewModal.show();
    // v0.16.68：给 body 挂状态类，替代 CSS 里的 body:has(#image-preview-modal.show)
    document.body.classList.add("zhz-image-preview-open");
    /* ------------------------------------------------------------------
     * v0.16.23.2（U12）：原图必须压在账单详情之上。
     * Bootstrap 5.3 不像 BS4 那样给第二个 modal 递增 z-index（都是 1055），
     * z-index 相同时由 DOM 顺序决定，#record-detail-modal 在原图弹窗之后，
     * 于是详情把原图盖住了。这里显式抬层级，不靠 CSS 选择器猜 backdrop：
     *   原图弹窗 1290 / 它自己那层 .modal-backdrop 1285
     * 见 style.css 末尾「弹窗叠层（z-index）规范」。
     * ------------------------------------------------------------------ */
    const previewElement = $("image-preview-modal");
    if (previewElement) {
      previewElement.__zhzBodyLock = bodyLock;
      const raisePreviewLayer = function () {
        previewElement.style.zIndex = "1290";
        // Bootstrap 把 backdrop 动态 append 到 body 末尾，最后那层就是本次的
        const backdrops = [];
        Array.prototype.forEach.call(document.body.children, function (node) {
          if (node && node.classList && node.classList.contains("modal-backdrop")) {
            backdrops.push(node);
          }
        });
        if (backdrops.length) {
          backdrops[backdrops.length - 1].style.zIndex = "1285";
        }
      };
      raisePreviewLayer();
      // 入场动画期间 backdrop / 类名可能刚插进来，再补两拍
      window.requestAnimationFrame(raisePreviewLayer);
      if (!previewElement.dataset.zhzLayerBound) {
        previewElement.dataset.zhzLayerBound = "1";
        previewElement.addEventListener("shown.bs.modal", raisePreviewLayer);
        // 关闭后清掉内联值，回到 CSS 默认，避免影响下一次/其它弹窗
        previewElement.addEventListener("hidden.bs.modal", function () {
          previewElement.style.zIndex = "";
          document.body.classList.remove("zhz-image-preview-open");
          // 底下还有弹窗开着（通常是账单详情）→ 把背景滚动锁恢复回去
          const lock = previewElement.__zhzBodyLock;
          if (lock && lock.open && document.querySelector(".modal.show")) {
            document.body.classList.add("modal-open");
            document.body.style.paddingRight = lock.paddingRight;
            document.body.style.overflow = lock.overflow;
          }
        });
        /* Esc 只关原图，不连带关掉底下的详情：
           各弹窗都通过 bindEscClose() 在 document 上挂了隐藏逻辑，
           这里用捕获阶段先一步拦下 Esc（与意见反馈弹窗同一套做法）。 */
        document.addEventListener("keydown", function (event) {
          if (event.key !== "Escape" || event.isComposing) {
            return;
          }
          if (!previewElement.classList.contains("show")) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          imagePreviewModal.hide();
        }, true);
      }
    }
  }
}


/* ---------- 全局快捷键：N 记一笔、Ctrl + K 搜索 ---------- */

function isTypingTarget(target) {
  if (!target || !target.tagName) {
    return false;
  }
  const tag = String(target.tagName).toUpperCase();
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable === true
  );
}

/* v0.14.1：数字键 1~5 与侧栏 data-page 的顺序严格一一对应 */
const KEY_NAV_PAGES = ["home", "assets", "bills", "charts", "profile"];

/* ==========================================================================
 * v0.16.21（U2）：翻页快捷键（鼠标侧键 3/4 + 键盘 PageUp/PageDown）
 *
 * 设计原则：不新造一套页面状态，页面顺序直接读侧栏 .nav-item[data-page] 的 DOM 次序，
 * 跳转复用 switchPage()；移动端账户二级页开着时，后退键先退这一层栈，不让底层页面
 * 从二级页底下偷偷切走。到首尾不循环，只吞掉这次按键。
 * ========================================================================== */
function pageNavOrder() {
  const order = [];
  document.querySelectorAll(".nav-item[data-page]").forEach(function (item) {
    const page = item.getAttribute("data-page");
    if (PAGE_TITLES[page] && order.indexOf(page) === -1) {
      order.push(page);
    }
  });
  return order;
}

function currentPageNav() {
  const active = document.querySelector(".page.active");
  return active && active.id && active.id.indexOf("page-") === 0
    ? active.id.slice(5)
    : "";
}

/**
 * @param {number} delta -1 上一页 / +1 下一页
 * @returns {boolean} 是否已消费这次翻页（调用方据此 preventDefault）
 */
function stepPageNav(delta) {
  // 弹窗打开时切页会让焦点和遮罩错位，和数字键 1~5 保持同一套约束
  if (document.querySelector(".modal.show")) {
    return true;
  }
  const stack = window.__zhzMobileStack;
  if (stack && typeof stack.isOpen === "function" && stack.isOpen()) {
    if (delta < 0 && typeof stack.close === "function") {
      stack.close();
    }
    return true;
  }
  const order = pageNavOrder();
  const index = order.indexOf(currentPageNav());
  if (!order.length || index < 0) {
    return false;
  }
  const target = index + delta;
  // 首尾边界：吞掉按键，既不循环也不让浏览器用 PageUp/PageDown 滚屏
  if (target < 0 || target >= order.length) {
    return true;
  }
  switchPage(order[target]);
  return true;
}

let pageNavSideBound = false;
function bindPageNavSideButtons() {
  if (pageNavSideBound) {
    return;
  }
  pageNavSideBound = true;
  const last = { button: 0, at: 0 };
  const onSideButton = function (event) {
    const button = Number(event.button);
    if (button !== 3 && button !== 4) {
      return; // 普通左键/中键原样交给业务，不拦不截
    }
    // Chrome 的浏览器级「后退/前进」默认动作要在捕获阶段拦住；
    // 实测只在冒泡阶段 preventDefault 会先被浏览器导航走，页面直接离开 SPA。
    if (typeof event.preventDefault === "function") {
      event.preventDefault();
    }
    // 同一次侧键会依次派发 mousedown / mouseup / auxclick，只在 mousedown 翻一页
    if (event.type !== "mousedown") {
      return;
    }
    // 手机（粗指针）没有鼠标侧键；触屏设备上 CDP/辅助工具派发的 mousedown 一律忽略
    if (window.matchMedia && window.matchMedia("(pointer: coarse)").matches &&
        !(window.matchMedia("(pointer: fine)").matches)) {
      return;
    }
    // 600ms 内同一颗键只认一次，避免快速连击把两页一起翻掉
    const now = Date.now();
    if (last.button === button && now - last.at < 600) {
      return;
    }
    last.button = button;
    last.at = now;
    stepPageNav(button === 3 ? -1 : 1);
  };
  // 捕获阶段：先于业务处理器，也先于浏览器默认导航
  ["mousedown", "mouseup", "auxclick"].forEach(function (type) {
    document.addEventListener(type, onSideButton, true);
  });
}

/* 验收/后续模块复用：只读诊断 + 与快捷键同一入口 */
window.__zhzPageNav = {
  order: pageNavOrder,
  current: currentPageNav,
  step: stepPageNav,
};

function onGlobalKeydown(event) {
  const key = String(event.key || "").toLowerCase();
  const typing = isTypingTarget(event.target);

  // Ctrl / ⌘ + K：不管焦点在哪都跳到全局搜索
  if ((event.ctrlKey || event.metaKey) && key === "k") {
    event.preventDefault();
    const search = $("global-search");
    if (search) {
      search.focus();
      search.select();
    }
    return;
  }

  if (event.key === "Escape") {
    closeSearchPopover();
    closeCtxMenu();
    if ($("fab")) {
      closeFab();
    }
  }

  /* v0.14.1：Alt + A / Alt + H。必须放在下面那条 altKey 拦截之前，
   * 但输入框聚焦时不抢键（用户正在打的字不能被吃掉）。 */
  if (event.altKey && !event.ctrlKey && !event.metaKey && !typing) {
    if (key === "a") {
      event.preventDefault();
      openAiModal();
      return;
    }
    if (key === "h") {
      event.preventDefault();
      openSettingsHelpTab();
      return;
    }
    // v0.16.6（C4）：Alt + R 小幽回默认位（与 Alt+A/Alt+H 同族，无占用）
    if (key === "r") {
      event.preventDefault();
      mascotResetPos();
      return;
    }
  }

  // 其它带修饰键的组合、以及输入框内的普通按键，一律不接管
  if (event.ctrlKey || event.metaKey || event.altKey || typing) {
    return;
  }

  /* v0.16.21（U2）：PageUp / PageDown 切上一页 / 下一页。
   * 上面的 typing 判断已经挡住输入框、textarea、select 与 contentEditable，
   * 所以打字时按翻页键只会走浏览器默认行为，不会被抢去切页。 */
  if (event.key === "PageUp" || event.key === "PageDown") {
    if (stepPageNav(event.key === "PageUp" ? -1 : 1)) {
      event.preventDefault(); // 别再让 .main 跟着滚一屏
    }
    return;
  }

  /* v0.14.1：Shift + D 主题切换（浅 / 深持久保存；跟随系统只临时切本页） */
  if (event.shiftKey && key === "d") {
    event.preventDefault();
    toggleThemeAdvanced();
    return;
  }

  /* v0.14.1：1 ~ 5 快速切换主导航；弹窗开着时不切，避免焦点被抢 */
  if (/^[1-5]$/.test(event.key) && !document.querySelector(".modal.show")) {
    event.preventDefault();
    switchPage(KEY_NAV_PAGES[Number(event.key) - 1]);
    return;
  }

  // N：记一笔（有弹窗开着就不抢，避免叠出第二个框）
  if (key === "n" && !document.querySelector(".modal.show")) {
    event.preventDefault();
    openRecordModal();
  }

  /* v0.14.1：? 唤出快捷键提示弹窗。旧版在 12266 行另挂了一个监听，
   * 已移除并统一收口到这里，否则一次按键会 show() 两次。 */
  if (event.key === "?") {
    event.preventDefault();
    openHelpModal();
  }
}

/* ==================== 通知中心 ==================== */

function readReadIds() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_NOTIFY_READ) || "[]");
    return Array.isArray(raw) ? raw : [];
  } catch (error) {
    return [];
  }
}

function saveReadIds(ids) {
  // 只留最近 200 个，防止 localStorage 越攒越大
  localStorage.setItem(LS_NOTIFY_READ, JSON.stringify(ids.slice(-200)));
}

/**
 * v0.14.0-TST 安全加固（S4）：通知正文一律转成纯文本。
 * DOMParser 创建的是 inert document，不执行脚本、不加载外部资源；
 * 块级标签与 <br> 还原成换行后只取 textContent，渲染侧也用 textContent。
 */
function noticePlainText(raw) {
  const text = String(raw || "");
  if (!text) {
    return "";
  }
  const doc = new DOMParser().parseFromString("<div>" + text + "</div>", "text/html");
  const root = doc.body.firstChild;
  if (!root) {
    return "";
  }
  // 危险元素连同内部文本一起丢弃，避免「标签没了、载荷文字还在」
  root
    .querySelectorAll("script, style, iframe, object, embed, template, svg, math")
    .forEach(function (node) {
      node.remove();
    });
  root.querySelectorAll("br").forEach(function (node) {
    node.replaceWith(doc.createTextNode("\n"));
  });
  root.querySelectorAll("div, p, li, h1, h2, h3, h4, h5, h6, tr").forEach(function (node) {
    node.appendChild(doc.createTextNode("\n"));
  });
  return (root.textContent || "").replace(/\n{3,}/g, "\n\n").trim();
}

function notificationsUnreadCount() {
  const readIds = readReadIds();
  return (state.notifications || []).filter(function (item) {
    return readIds.indexOf(item.id) === -1;
  }).length;
}

function updateNotifyDot() {
  const dot = $("notify-dot");
  if (!dot) {
    return;
  }
  dot.classList.toggle("d-none", notificationsUnreadCount() === 0);
}

function renderNotifications() {
  const box = $("notification-list");
  if (!box) {
    return;
  }
  const list = state.notifications || [];
  if (!list.length) {
    box.innerHTML = emptyBlockHtml("还没有通知，管理员在 /admin 发布后会出现在这里");
    return;
  }

  const readIds = readReadIds();
  const plainContents = [];
  // v0.12.1：默认只展开最新 3 条，第 4 条起折叠成「标题 + 小字时间」，点标题平滑展开
  box.innerHTML = list
    .map(function (item, index) {
      const isNew = readIds.indexOf(item.id) === -1;
      const dateText = item.publish_date ? String(item.publish_date).slice(0, 16) : "";
      const content = noticePlainText(item.content);
      plainContents[index] = content;
      const cover = item.image_url
        ? '<img class="notice-cover" src="' +
          escapeHtml(item.image_url) +
          '" alt="通知配图" loading="lazy">'
        : "";
      const collapsed = index >= 3;

      return (
        '<article class="notice-item' +
        (isNew ? " is-new" : "") +
        (collapsed ? " is-collapsed" : "") +
        '">' +
        '<div class="notice-item-head" data-notice-toggle role="button" tabindex="0" ' +
        'aria-expanded="' + (collapsed ? "false" : "true") + '">' +
        '<span class="notice-title">' +
        escapeHtml(item.title) +
        "</span>" +
        '<span class="notice-side">' +
        '<span class="notice-date">' +
        escapeHtml(dateText) +
        "</span>" +
        '<span class="notice-toggle">' + (collapsed ? "展开" : "收起") + "</span>" +
        "</span>" +
        "</div>" +
        '<div class="notice-body">' +
        (content
          ? '<div class="notice-content" data-notice-text="' + index + '"></div>'
          : "") +
        cover +
        "</div>" +
        "</article>"
      );
    })
    .join("");

  // 正文一律用 textContent 写入，绝不把用户内容交给 innerHTML
  box.querySelectorAll("[data-notice-text]").forEach(function (node) {
    node.textContent = plainContents[Number(node.getAttribute("data-notice-text"))] || "";
    node.removeAttribute("data-notice-text");
  });

  if (!box.dataset.toggleBound) {
    box.dataset.toggleBound = "1";
    const toggle = function (head) {
      const article = head.closest(".notice-item");
      if (!article) {
        return;
      }
      const collapsed = article.classList.toggle("is-collapsed");
      head.setAttribute("aria-expanded", collapsed ? "false" : "true");
      const label = head.querySelector(".notice-toggle");
      if (label) {
        label.textContent = collapsed ? "展开" : "收起";
      }
    };
    box.addEventListener("click", function (event) {
      const head = event.target.closest("[data-notice-toggle]");
      if (head) {
        toggle(head);
      }
    });
    box.addEventListener("keydown", function (event) {
      if (event.key !== "Enter" && event.key !== " ") {
        return;
      }
      const head = event.target.closest("[data-notice-toggle]");
      if (head) {
        event.preventDefault();
        toggle(head);
      }
    });
  }
}

async function loadNotifications() {
  try {
    const data = await api("/api/notifications");
    state.notifications = data.notifications || [];
  } catch (error) {
    state.notifications = [];
  }
  renderNotifications();
  updateNotifyDot();
}

function openNotifications() {
  const panel = $("notification-panel");
  const backdrop = $("notification-backdrop");
  if (panel) {
    panel.classList.add("is-open");
    panel.setAttribute("aria-hidden", "false");
  }
  if (backdrop) {
    backdrop.classList.remove("d-none");
    window.requestAnimationFrame(function () {
      backdrop.classList.add("is-open");
    });
  }
  renderNotifications();
  markNotificationsRead();
}

function closeNotifications() {
  const panel = $("notification-panel");
  const backdrop = $("notification-backdrop");
  if (panel) {
    panel.classList.remove("is-open");
    panel.setAttribute("aria-hidden", "true");
  }
  if (backdrop) {
    backdrop.classList.remove("is-open");
    window.setTimeout(function () {
      backdrop.classList.add("d-none");
    }, 220);
  }
}

/** 打开面板就算已读：红点消失，localStorage 记住 */
function markNotificationsRead() {
  const readIds = readReadIds();
  (state.notifications || []).forEach(function (item) {
    if (readIds.indexOf(item.id) === -1) {
      readIds.push(item.id);
    }
  });
  saveReadIds(readIds);
  updateNotifyDot();
}

/* ==================== 全站 Tooltip ==================== */

function initTooltips() {
  if (!window.bootstrap || !bootstrap.Tooltip) {
    return;
  }
  document.querySelectorAll('[data-bs-toggle="tooltip"]').forEach(function (element) {
    if (bootstrap.Tooltip.getInstance(element)) {
      return;
    }
    // 契约要求：悬停 0.5s 才出现，移开很快就收
    // 侧栏导航只用 hover 触发：focus 触发会在点击后重新弹出，造成 Tooltip 残留
    const isNav = element.classList.contains("nav-item");
    new bootstrap.Tooltip(element, {
      delay: { show: 500, hide: 80 },
      trigger: isNav ? "hover" : "hover focus",
      customClass: "zhz-tooltip",
    });
  });
}

/* v0.10.1：可见文本框 + 全尺寸原生日期选择器覆盖层，保证中文占位与选择回显 */
function initDateFields() {
  document.querySelectorAll(".date-native[data-date-for]").forEach(function (native) {
    const target = $(native.getAttribute("data-date-for"));
    if (!target) {
      return;
    }
    native.addEventListener("change", function () {
      target.value = native.value || "";
      target.dispatchEvent(new Event("change", { bubbles: true }));
    });
  });
}

function clearNativeDateFor(id) {
  const native = document.querySelector('.date-native[data-date-for="' + id + '"]');
  if (native) {
    native.value = "";
  }
}

function notifyComingSoon(name) {
  toast(name + "功能还在开发中，后续版本见", "success");
}

/**
 * 点掉的按钮立刻把它的 Tooltip 收起来。
 * 不处理的话：hover 触发的浮窗要等 hide 延时（还叠了 Bootstrap 的淡出），
 * 用户点了按钮，浮窗会「卡」在页面上好几秒，还会盖住刚打开的弹窗。
 */
function hideTooltipOf(element) {
  if (!element || !element.closest || !window.bootstrap || !bootstrap.Tooltip) {
    return;
  }
  const trigger = element.closest('[data-bs-toggle="tooltip"]');
  if (!trigger) {
    return;
  }
  const instance = bootstrap.Tooltip.getInstance(trigger);
  // tip 为空 = 这个实例还没弹过 / 刚被 dispose 又重建，此时它内部的状态还没建好，
  // 直接调 hide() 会在 Bootstrap 里抛 TypeError，所以先看一眼再说
  if (!instance || !instance.tip) {
    return;
  }
  try {
    instance.hide();
  } catch (error) {
    // 浮窗已经没了就无所谓，绝不能因为收提示把按钮点击搞崩
  }
}

/* ==================== 刷新 ==================== */

async function refresh() {
  // B7: 离线时只重绘现有状态（未读到数据就显示占位），不再发起必然失败的请求。
  if (!navigator.onLine) {
    renderDashboard();
    renderRecords();
    return;
  }
  // 首页三栏都靠这几份数据，拉完一起重绘，避免主卡先渲染出 0 再跳数字
  await Promise.all([
    loadAccounts(),
    loadRecords(),
    loadCalendarRecords(),
    loadContacts(),
    loadReimbSummary(),
    loadDebtSummary(),
  ]);
  await refreshDetail();
  renderDashboard();
  // v0.16.34：预算以服务端 /api/budgets/status 为准（无则沿用 localStorage），不阻塞渲染
  syncBudgetFromServer();
  renderReimbCards();
  renderAssetsHero();
  // v0.14.0-TST：所有记账入口（手动 / AI 文字 / AI 截图 / 云同步）最终都走 refresh()，
  // 这里兜底再刷一次近 7 天，保证「刚记的账」一定出现在首页那一栏里。
  refreshRecentPanel();
  if ($("page-bills") && $("page-bills").classList.contains("active")) {
    renderBillsPage();
  }
  /* v0.16.27.4（性能）：所有写操作最终都会走 refresh()，用它统一宣告「图表缓存脏了」。
     charts-v013.js 只在脏标记存在时才 force 重取洞察接口；纯切页复用缓存。 */
  try {
    window.dispatchEvent(new Event("records:changed"));
  } catch (error) {
    /* 老浏览器不支持 Event 构造器时保持旧行为：切图表页仍会 force 刷新 */
  }
}

/* ==================== v0.13.7 终极补丁：云同步 ==================== */

/**
 * 云同步按钮的真实语义：**强制刷新云端数据、覆盖本地显示**。
 *
 * 为什么不需要「上传」：
 *   这套 Web 架构的写操作（记一笔 / 改账户 / 换分类）在提交那一刻就已经落库到服务端，
 *   所以本地从来没有一份「等着推上去」的脏数据。这个按钮要解决的是反方向的问题：
 *   另一台设备（或多开一个窗口）改了账本，当前页面还停在旧快照上。
 *
 * 流程：图标旋转 → 重取分类 → 重取全部业务数据并重绘 → 重绘当前激活页 → Toast。
 */
let cloudSyncing = false;

function setSyncButtonsBusy(busy) {
  document.querySelectorAll("[data-sync-trigger]").forEach(function (button) {
    button.classList.toggle("is-syncing", busy);
    if (busy) {
      button.setAttribute("aria-busy", "true");
      button.setAttribute("disabled", "disabled");
    } else {
      button.removeAttribute("aria-busy");
      button.removeAttribute("disabled");
    }
  });
}

async function forceCloudSync() {
  if (cloudSyncing) {
    return; // 连点只发一轮请求，避免叠着刷同一份数据
  }
  cloudSyncing = true;
  setSyncButtonsBusy(true);
  try {
    // 分类 / 账户名可能被别的端改过，先重取分类再拉账单，重绘时标签才是新的
    await loadCategories();
    await refresh();

    // 当前停在图表页时单独重绘一次：图表有独立缓存，refresh() 不管它
    if ($("page-charts") && $("page-charts").classList.contains("active")) {
      if (typeof window.reloadChartsPage === "function") {
        window.reloadChartsPage();
      } else if (typeof window.renderChartsPage === "function") {
        window.renderChartsPage(true);
      }
    }

    // 通知属于「云端最新」，失败也不该让同步整体报错
    loadNotifications().catch(function () {});

    toast("云端数据已强制刷新并覆盖本地显示。", "success");
  } catch (error) {
    toast((error && error.message) || "云同步失败，请检查网络后重试", "error");
  } finally {
    cloudSyncing = false;
    setSyncButtonsBusy(false);
  }
}

/* ==================== 事件绑定 ==================== */

function bindDebtModalButtons() {
  const settle = $("debt-settle-btn");
  const remove = $("debt-delete-btn");
  if (settle) {
    settle.addEventListener("click", settleDebt);
  }
  if (remove) {
    remove.addEventListener("click", deleteDebtFromModal);
  }
}

/* ---------- v0.12.3：用户图标个性化 ---------- */

let iconLib = [];
let userIcons = { category: {}, account: {} };

function iconFor(kind, name) {
  const bucket = userIcons[kind] || {};
  return bucket[name] || null;
}

// v0.12.7：系统默认图标改用矢量 SVG（不再用 emoji 字形），并配圆形浅色底/品牌色圆底。
const ICON_PATHS = {
  food: '<path d="M6 3v7a2 2 0 0 0 2 2v9"/><path d="M10 3v7a2 2 0 0 1-2 2"/><path d="M5 3v5"/><path d="M10 3v5"/><path d="M15.5 3c-1.6 1.4-2.5 3.3-2.5 5.2 0 1.7.9 2.9 2.5 3.1V21"/>',
  transport: '<rect x="5" y="3" width="14" height="15" rx="3"/><path d="M5 10h14"/><path d="M8 18v2"/><path d="M16 18v2"/><circle cx="9" cy="14" r="1"/><circle cx="15" cy="14" r="1"/>',
  shopping: '<path d="M5 8h14l-1 12H6L5 8Z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>',
  home: '<path d="M4 11 12 4l8 7"/><path d="M6 10v10h12V10"/><path d="M10 20v-5h4v5"/>',
  fun: '<rect x="3" y="7" width="18" height="11" rx="5"/><path d="M8 11v4"/><path d="M6 13h4"/><circle cx="16" cy="12" r="1"/><circle cx="18" cy="14" r="1"/>',
  medical: '<circle cx="12" cy="12" r="8.5"/><path d="M12 8v8"/><path d="M8 12h8"/>',
  study: '<path d="M12 6.5C10.5 5 8.5 4.5 6 4.5v13c2.5 0 4.5.5 6 2 1.5-1.5 3.5-2 6-2v-13c-2.5 0-4.5.5-6 2Z"/><path d="M12 6.5v13"/>',
  gift: '<path d="M4 11h16v9H4z"/><path d="M3 7h18v4H3z"/><path d="M12 7v13"/><path d="M12 7C10 7 8 6 8 4.5S9.5 3 10.5 4 12 7 12 7Zm0 0c2 0 4-1 4-2.5S14.5 3 13.5 4 12 7 12 7Z"/>',
  salary: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5h6v2"/><path d="M3 12h18"/>',
  invest: '<path d="M4 19h16"/><path d="m5 15 4-4 3 3 6-7"/><path d="M18 7h3v3"/>',
  refund: '<path d="M9 7H5v4"/><path d="M5 11a8 8 0 1 1 2 6"/>',
  tag: '<path d="M4 4h8l8 8-8 8-8-8V4Z"/><circle cx="8.5" cy="8.5" r="1.2"/>',
  transfer: '<path d="M4 8h13"/><path d="m13 4 4 4-4 4"/><path d="M20 16H7"/><path d="m11 12-4 4 4 4"/>',
  wechat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 21l1.9-5.4A8 8 0 1 1 21 12Z"/><path d="M9 12h.01"/><path d="M12 12h.01"/><path d="M15 12h.01"/>',
  alipay: '<text x="12" y="16.5" text-anchor="middle" font-size="13" font-weight="700" fill="currentColor" stroke="none">支</text>',
  bank: '<path d="m3 9 9-5 9 5"/><path d="M5 9v9"/><path d="M9 9v9"/><path d="M15 9v9"/><path d="M19 9v9"/><path d="M3 21h18"/>',
  cash: '<rect x="3" y="6" width="18" height="12" rx="2"/><circle cx="12" cy="12" r="3"/><path d="M7 9v.01"/><path d="M17 15v.01"/>',
  card: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18"/><path d="M7 15h4"/>',
  coin: '<ellipse cx="12" cy="7" rx="7" ry="3"/><path d="M5 7v5c0 1.7 3.1 3 7 3s7-1.3 7-3V7"/><path d="M5 12v5c0 1.7 3.1 3 7 3s7-1.3 7-3v-5"/>',
  wallet: '<path d="M4 7a2 2 0 0 1 2-2h12v14H6a2 2 0 0 1-2-2V7Z"/><path d="M16 12h4v4h-4a2 2 0 0 1 0-4Z"/>',
  cloud: '<path d="M7 18a4 4 0 0 1-.5-8A5.5 5.5 0 0 1 17 9.5 4 4 0 0 1 17 18H7Z"/>',
};

/* v0.15.2 · 分类关键词 → key（具体长词在前，避免被短词抢先命中）。
   iconKeyOf 仍返回字符串 key，categories.icon_key 语义与表结构不变。 */
const CATEGORY_ICON_RULES = [
  /* v0.16.33.2：新增分类关键词（放在最前，避免被后面的泛词抢走） */
  ["办公用品", "shopping"], ["打印复印", "shopping"], ["快递物流", "transport"], ["团建聚餐", "social"], ["办公", "shopping"],
  ["保洁", "home"], ["搬家", "home"], ["保姆月嫂", "home"], ["家政", "home"],
  ["家装", "renovation"], ["家具", "home"], ["家电", "digital"],
  ["香烟", "tobacco"], ["酒水", "tobacco"], ["茶叶", "tobacco"], ["烟酒", "tobacco"],
  ["果汁饮品", "milktea"], ["咖啡饮品", "coffee"],
  ["利息支出", "fee"], ["金融", "fee"], ["交通罚款", "fee"], ["违约金", "fee"], ["罚款", "fee"],
  ["收藏", "shopping"], ["潮玩手办", "shopping"], ["邮票钱币", "shopping"], ["艺术品", "shopping"],
  ["婚恋", "social"], ["婚礼", "social"], ["彩礼", "gift"], ["婚戒", "gift"], ["随礼", "gift"],
  ["密室桌游", "game"], ["网吧", "game"], ["游泳", "sports"], ["球类", "sports"],
  ["牙科", "medical"], ["眼科", "medical"], ["住院", "medical"], ["考试报名", "study"], ["文具", "study"],
  ["美甲", "beauty"], ["香水", "beauty"], ["平板", "digital"], ["耳机", "digital"],
  ["车贷", "car"], ["签证", "travel"], ["旅行装备", "travel"], ["增值税", "tax"], ["消费税", "tax"],
  ["家财险", "insurance"], ["产检", "baby"], ["月子中心", "baby"], ["儿童教育", "baby"],
  ["经营所得", "salary"], ["稿费版权", "bonus"], ["退税", "refund"],
  ["早餐", "breakfast"], ["早饭", "breakfast"], ["午餐", "lunch"], ["午饭", "lunch"], ["晚餐", "dinner"], ["晚饭", "dinner"], ["夜宵", "dinner"],
  ["外卖", "takeout"], ["咖啡", "coffee"], ["星巴克", "coffee"], ["奶茶", "milktea"], ["茶饮", "milktea"],
  ["零食", "snack"], ["生鲜", "fresh"], ["水果", "fresh"], ["蔬菜", "fresh"], ["超市", "supermarket"], ["便利店", "supermarket"],
  ["餐饮", "food"], ["美食", "food"], ["餐厅", "food"], ["吃饭", "food"], ["食品", "food"], ["三餐", "food"], ["下馆子", "food"], ["正餐", "food"],
  ["打车", "taxi"], ["滴滴", "taxi"], ["出租车", "taxi"], ["地铁", "subway"], ["公交", "bus"], ["巴士", "bus"],
  ["加油", "gas"], ["油费", "gas"], ["停车", "parking"], ["车位", "parking"], ["过路费", "parking"], ["高速费", "parking"],
  ["交通", "transport"], ["车票", "transport"], ["高铁", "transport"], ["火车", "transport"],
  ["服饰", "clothing"], ["服装", "clothing"], ["衣服", "clothing"], ["数码", "digital"], ["电器", "digital"], ["电脑", "digital"], ["手机", "digital"], ["影音", "digital"],
  ["购物", "shopping"], ["日用", "shopping"], ["网购", "shopping"],
  ["房租", "rent"], ["租金", "rent"], ["水电", "utilities"], ["水费", "utilities"], ["电费", "utilities"], ["燃气", "gasbill"], ["煤气", "gasbill"], ["物业", "property"],
  ["居住", "home"], ["住房", "home"], ["房贷", "home"], ["家居", "home"],
  ["游戏", "game"], ["电影", "movie"], ["影院", "movie"], ["旅游", "travel"], ["旅行", "travel"], ["住宿", "hotel"], ["酒店", "hotel"], ["民宿", "hotel"],
  ["娱乐", "fun"], ["KTV", "fun"], ["健身", "fitness"], ["运动", "sports"], ["体育", "sports"],
  /* v0.15.3：二级子分类关键词——必须排在「医疗/美容/酒店」等泛词之前，否则会被抢先命中。
     例：「宠物医疗」要落 pet（不是 medical）、「洗车美容」要落 car（不是 beauty）。 */
  ["宠物", "pet"], ["演出", "show"], ["展览", "show"], ["场馆", "sports"], ["医美", "beauty"],
  ["洗车", "car"], ["改装", "car"], ["年检", "car"], ["宽带", "telecom"], ["流量", "telecom"],
  ["软件", "subscription"], ["云存储", "cloud"], ["机票", "travel"], ["景点", "travel"], ["门票", "travel"],
  ["纸尿裤", "baby"], ["玩具", "baby"], ["所得税", "tax"], ["印花税", "tax"],
  ["药品", "medicine"], ["买药", "medicine"], ["药店", "medicine"], ["医疗", "medical"], ["医院", "medical"], ["挂号", "medical"], ["体检", "medical"], ["健康", "medical"],
  ["书籍", "books"], ["图书", "books"], ["课程", "course"], ["培训", "course"], ["学费", "course"], ["学习", "study"], ["教育", "study"],
  ["红包", "redpacket"], ["礼物", "gift"], ["送礼", "gift"], ["人情", "social"], ["请客", "social"],
  ["工资", "salary"], ["薪资", "salary"], ["奖金", "bonus"], ["年终奖", "bonus"], ["报销", "reimburse"],
  ["手续费", "fee"], ["服务费", "fee"], ["税费", "tax"], ["退款", "refund"], ["退货", "refund"], ["转账", "transfer"], ["还款", "transfer"],
  ["基金", "fund"], ["投资", "invest"], ["收益", "invest"], ["分红", "invest"], ["保险", "insurance"],
  ["宠物", "pet"], ["母婴", "baby"], ["奶粉", "baby"], ["美容", "beauty"], ["护肤", "beauty"], ["理发", "beauty"],
  ["汽车", "car"], ["车险", "car"], ["维修", "repair"], ["装修", "renovation"], ["建材", "renovation"],
  ["订阅", "subscription"], ["会员", "subscription"], ["话费", "telecom"], ["通讯", "telecom"], ["烟酒", "tobacco"], ["捐赠", "donation"], ["公益", "donation"],
];
/* v0.15.2 · 账户关键词 → key。银行具体行名在前，统称在后；京东无官方矢量归 wallet。 */
const ACCOUNT_ICON_RULES = [
  ["微信", "wechat"], ["亲属卡", "wechat"], ["支付宝", "alipay"], ["余额宝", "coin"], ["零钱通", "coin"], ["朝朝盈", "coin"], ["蚂蚁财富", "fund"], ["中金财富", "stock"],
  ["花呗", "creditcard"], ["借呗", "creditcard"], ["白条", "creditcard"], ["信用卡", "creditcard"],
  ["证券", "stock"], ["股票", "stock"], ["场内", "stock"], ["基金", "fund"],
  ["公积金", "insurance"], ["医保", "insurance"], ["社保", "insurance"], ["保险", "insurance"],
  ["招商", "bank"], ["招行", "bank"], ["工商", "bank"], ["建设", "bank"], ["建行", "bank"], ["农业银行", "bank"], ["中国银行", "bank"], ["交通银行", "bank"], ["邮储", "bank"], ["邮政储蓄", "bank"], ["银行", "bank"], ["储蓄", "bank"],
  ["云闪付", "unionpay"], ["银联", "unionpay"], ["美团", "meituan"], ["饿了么", "meituan"],
  ["paypal", "paypal"], ["抖音", "tiktok"], ["QQ", "qq"], ["京东", "wallet"],
  ["现金", "cash"], ["理财", "coin"], ["钱包", "wallet"],
];
/* v0.15.2 · 分类配色：覆盖全部 CATEGORY_ICON_RULES key，杜绝回落灰 tag。 */
const CATEGORY_TONES = {
  breakfast: ["#f59e0b", "#fef3c7"], lunch: ["#ea580c", "#ffedd5"], dinner: ["#dc2626", "#fee2e2"],
  takeout: ["#f97316", "#fff7ed"], coffee: ["#92400e", "#fef3c7"], milktea: ["#d97706", "#fef3c7"],
  snack: ["#eab308", "#fefce8"], fresh: ["#16a34a", "#dcfce7"], supermarket: ["#dc2626", "#fee2e2"],
  food: ["#f97316", "#fff1e6"], taxi: ["#eab308", "#fefce8"], subway: ["#7c3aed", "#ede9fe"],
  bus: ["#0284c7", "#e0f2fe"], gas: ["#ea580c", "#ffedd5"], parking: ["#475569", "#f1f5f9"],
  transport: ["#2563eb", "#e8f0fe"], clothing: ["#db2777", "#fdf2f8"], digital: ["#8b5cf6", "#f1ebfe"],
  shopping: ["#ec4899", "#fce7f3"], rent: ["#7c3aed", "#ede9fe"], utilities: ["#0ea5e9", "#e0f2fe"],
  gasbill: ["#f97316", "#fff7ed"], property: ["#6366f1", "#eef2ff"], home: ["#8b5cf6", "#f1ebfe"],
  game: ["#7c3aed", "#ede9fe"], movie: ["#e11d48", "#ffe4e6"], travel: ["#0ea5e9", "#e0f2fe"],
  hotel: ["#0891b2", "#cffafe"], fun: ["#a855f7", "#f5ecff"], fitness: ["#059669", "#d1fae5"],
  sports: ["#16a34a", "#dcfce7"], medicine: ["#dc2626", "#fecaca"], medical: ["#ef4444", "#fee2e2"],
  books: ["#2563eb", "#dbeafe"], course: ["#4f46e5", "#e0e7ff"], study: ["#0ea5e9", "#e0f2fe"],
  redpacket: ["#dc2626", "#fef2f2"], gift: ["#f43f5e", "#ffe4e6"], social: ["#f43f5e", "#ffe4e6"],
  salary: ["#16a34a", "#dcfce7"], bonus: ["#65a30d", "#ecfccb"], reimburse: ["#0d9488", "#ccfbf1"],
  fee: ["#64748b", "#f1f5f9"], tax: ["#b45309", "#fef3c7"], refund: ["#0d9488", "#ccfbf1"],
  transfer: ["#6366f1", "#eef2ff"], fund: ["#ca8a04", "#fef9c3"], invest: ["#d97706", "#fef3c7"],
  insurance: ["#2563eb", "#dbeafe"], pet: ["#f97316", "#ffedd5"], baby: ["#ec4899", "#fce7f3"],
  beauty: ["#d946ef", "#fae8ff"], car: ["#475569", "#f1f5f9"], repair: ["#78716c", "#f5f5f4"],
  renovation: ["#ea580c", "#ffedd5"], subscription: ["#8b5cf6", "#ede9fe"], telecom: ["#0284c7", "#e0f2fe"],
  tobacco: ["#92400e", "#f5f5f4"], donation: ["#e11d48", "#ffe4e6"], tag: ["#64748b", "#f1f5f9"],
  show: ["#c026d3", "#fae8ff"], cloud: ["#0284c7", "#e0f2fe"],
};
/* v0.15.2 · 账户品牌色：覆盖全部 ACCOUNT_ICON_RULES key。 */
const ICON_ACCOUNT_COLORS = {
  wechat: "#07c160", alipay: "#1677ff", unionpay: "#e60012", meituan: "#ffd100", paypal: "#003087",
  qq: "#12b7f5", tiktok: "#161823", bank: "#2f6bff", creditcard: "#e11d48", cash: "#f59e0b",
  wallet: "#64748b", coin: "#d97706", fund: "#ca8a04", stock: "#dc2626", insurance: "#2563eb",
};

/* v0.15.2 · 本地实体图标文件映射：账户走品牌 logo，分类走 twemoji。
   文件缺失时 iconSrcOf 返回 null，自动回落到 ICON_PATHS 内联描边图（防白屏）。 */
const ENTITY_ICON_FILES = {
  account: {
    wechat: "wechat", alipay: "alipay", unionpay: "unionpay", creditcard: "creditcard",
    meituan: "meituan", paypal: "paypal", qq: "qq", tiktok: "tiktok", bank: "bank",
    cash: "cash", wallet: "wallet", coin: "coin", fund: "fund", stock: "stock", insurance: "insurance",
  },
  category: {
    food: "food", breakfast: "breakfast", lunch: "lunch", dinner: "dinner", takeout: "takeout",
    coffee: "coffee", milktea: "milktea", snack: "snack", fresh: "fresh", supermarket: "supermarket",
    transport: "transport", taxi: "taxi", subway: "subway", bus: "bus", gas: "gas", parking: "parking",
    shopping: "shopping", clothing: "clothing", digital: "digital", home: "home", rent: "rent",
    utilities: "utilities", gasbill: "gasbill", property: "property", fun: "fun", game: "game",
    movie: "movie", travel: "travel", hotel: "hotel", medical: "medical", medicine: "medicine",
    fitness: "fitness", sports: "sports", study: "study", books: "books", course: "course",
    social: "social", gift: "gift", redpacket: "redpacket", salary: "salary", bonus: "bonus",
    reimburse: "reimburse", invest: "invest", fund: "fund", refund: "refund", transfer: "transfer",
    fee: "fee", tax: "tax", insurance: "insurance", pet: "pet", baby: "baby", beauty: "beauty",
    car: "car", repair: "repair", renovation: "renovation", subscription: "subscription",
    telecom: "telecom", tobacco: "tobacco", donation: "donation", tag: "tag",
    show: "show", cloud: "cloud",
  },
};
const CATEGORY_ICON_STYLE_KEY = "zhz_category_icon_style";
const CATEGORY_ICON_STYLES = ["classic", "ink", "tech", "line", "sticker"];

function normalizeCategoryIconStyle(style) {
  return CATEGORY_ICON_STYLES.includes(style) ? style : "classic";
}

let categoryIconStyle = "classic";
try {
  categoryIconStyle = normalizeCategoryIconStyle(localStorage.getItem(CATEGORY_ICON_STYLE_KEY));
} catch (error) {
  // Storage can be blocked in embedded or private sessions.
}

function iconSrcOf(kind, key, style = categoryIconStyle) {
  const map = ENTITY_ICON_FILES[kind];
  const file = map && map[key];
  if (!file) return null;
  const folder = kind === "category" && style ? normalizeCategoryIconStyle(style) + "/" : "";
  return "/static/icons/entity/" + kind + "/" + folder + file + ".svg";
}

function categoryIconData(kind, key) {
  return kind === "category" ? ' data-category-icon="' + key + '"' : "";
}

function restoreOriginalCategoryIcon(img) {
  const original = iconSrcOf("category", img.dataset.categoryIcon, "");
  if (!original || img.getAttribute("src") === original) return false;
  img.src = original;
  return true;
}

function bindCategoryIconStyles() {
  const cards = $("category-icon-styles");
  if (!cards) return;
  const choices = cards.querySelectorAll('input[name="category-icon-style"]');
  choices.forEach(function (input) {
    input.checked = input.value === categoryIconStyle;
  });
  $("settings-open-icons")?.addEventListener("click", function () {
    const tab = $("settings-subtab-icons");
    tab?.click();
    tab?.focus();
  });
  cards.addEventListener("change", function (event) {
    if (event.target.name !== "category-icon-style" || !event.target.checked) return;
    categoryIconStyle = normalizeCategoryIconStyle(event.target.value);
    try {
      localStorage.setItem(CATEGORY_ICON_STYLE_KEY, categoryIconStyle);
    } catch (error) {
      // The active style still applies to this session.
    }
    document.querySelectorAll("img[data-category-icon]:not([data-preview-style])").forEach(function (img) {
      img.src = iconSrcOf("category", img.dataset.categoryIcon);
    });
    renderIconPreview();
  });
}

document.addEventListener("error", function (event) {
  const img = event.target;
  if (img instanceof HTMLImageElement && img.dataset.categoryIcon && restoreOriginalCategoryIcon(img)) {
    event.stopPropagation();
  }
}, true);

function iconKeyOf(kind, name) {
  const text = String(name || "");
  const rules = kind === "account" ? ACCOUNT_ICON_RULES : CATEGORY_ICON_RULES;
  for (const pair of rules) {
    if (text.indexOf(pair[0]) >= 0) {
      return pair[1];
    }
  }
  return kind === "account" ? "wallet" : "tag";
}

function iconToneOf(kind, key) {
  if (kind === "account") {
    return { solid: ICON_ACCOUNT_COLORS[key] || ICON_ACCOUNT_COLORS.wallet, bg: "#f8fafc", fg: ICON_ACCOUNT_COLORS[key] || ICON_ACCOUNT_COLORS.wallet };
  }
  const tone = CATEGORY_TONES[key] || CATEGORY_TONES.tag;
  return { solid: tone[0], bg: tone[1], fg: tone[0] };
}

function iconVectorSvg(key) {
  return '<svg class="entity-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    (ICON_PATHS[key] || ICON_PATHS.tag) + "</svg>";
}

/**
 * 账单/账户列表统一图标：圆形底 + 矢量图标；用户自定义图标优先显示为图片。
 * variant="solid" 用于账户列表（品牌色圆底 + 白色图标），默认是浅色圆底。
 */
function entityIconHtml(kind, name, size, variant, useDefault) {
  const px = Math.max(18, Number(size) || 38);
  const icon = useDefault ? null : iconFor(kind, name); // 系统默认预览时跳过已应用的自定义图标
  const key = iconKeyOf(kind, name);
  const tone = iconToneOf(kind, key);
  const solid = variant === "solid";
  const hasImage = !!(icon && icon.path);
  const localSrc = hasImage ? null : iconSrcOf(kind, key); // 本地 SVG 文件（次优先）
  const hasLogo = !!localSrc;
  const tiny = px <= 24;
  const bg = hasImage ? "#f8fafc" : solid ? tone.solid : tone.bg;
  const fg = hasImage ? "#334155" : solid ? "#ffffff" : tone.fg;
  const inner = hasImage
    ? '<img src="' + escapeHtml(icon.path) + '" alt="" loading="lazy">'
    : hasLogo
      ? '<img src="' + escapeHtml(localSrc) + '" alt="" loading="lazy"' + categoryIconData(kind, key) + '>'
      : iconVectorSvg(key);                 // 文件缺失时内联兜底，防白屏
  return '<span class="entity-badge' + (solid ? " is-solid" : "") +
    (hasImage ? " has-image" : "") + (hasLogo ? " has-logo" : "") + (hasLogo && tiny ? " is-tiny" : "") +
    '" style="--badge-size:' + px + "px;background:" + bg + ";color:" + fg + '">' + inner + "</span>";
}

// 兼容旧调用点：返回裸图标（不带圆形底）。优先级同 entityIconHtml。
function iconImgHtml(kind, name, size) {
  const px = Math.max(14, Number(size) || 18);
  const icon = iconFor(kind, name);
  if (icon && icon.path) {
    return '<img class="entity-icon" src="' + escapeHtml(icon.path) + '" alt="" style="width:' + px +
      "px;height:" + px + 'px">';
  }
  const key = iconKeyOf(kind, name);
  const localSrc = iconSrcOf(kind, key);
  if (localSrc) {
    return '<img class="entity-icon" src="' + escapeHtml(localSrc) + '" alt=""' +
      categoryIconData(kind, key) + ' style="width:' + px +
      "px;height:" + px + 'px;object-fit:contain">';
  }
  return '<svg class="entity-icon" viewBox="0 0 24 24" width="' + px + '" height="' + px +
    '" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    (ICON_PATHS[key] || ICON_PATHS.tag) + "</svg>";
}

async function loadIconLibrary() {
  try {
    const data = await api("/api/icons");
    iconLib = data.items || [];
  } catch (error) {
    iconLib = [];
  }
  try {
    const icons = await api("/api/user-icons");
    userIcons = icons.icons || { category: {}, account: {} };
  } catch (error) {
    userIcons = { category: {}, account: {} };
  }
  // v0.18：图标设置面板（约 570 节点）延迟到系统设置弹窗打开时再渲染
  if (settingsModalVisible()) {
    renderIconSettings();
  } else {
    iconSettingsDirty = true;
  }
}

/* v0.18：设置弹窗内部面板延迟构建的状态 */
let iconSettingsDirty = true;
function settingsModalVisible() {
  const modal = $("settings-modal");
  return !!(modal && modal.classList.contains("show"));
}

function categoryIconOptions() {
  return (state.categories || []).flatMap(function (parent) {
    return [
      { id: parent.id, name: parent.name, label: parent.name },
      ...(parent.children || []).map(function (child) {
        return { id: child.id, name: child.name, label: parent.name + " / " + child.name };
      }),
    ];
  });
}

function setIconCategoryOptions(select, categories, placeholder) {
  const previous = select.selectedOptions[0];
  const options = categories.map(function (category) {
    const option = new Option(category.label, category.name);
    option.dataset.categoryId = String(category.id);
    return option;
  });
  if (placeholder) options.unshift(new Option(placeholder, ""));
  select.replaceChildren(...options);
  if (!previous) return;
  const index = options.findIndex(function (option) {
    return previous.dataset.categoryId
      ? option.dataset.categoryId === previous.dataset.categoryId
      : option.value === previous.value;
  });
  if (index >= 0) select.selectedIndex = index;
}

/* ==================== 预览区分类选择（独立 id，不复用记账网格） ==================== */

/** 预览选中的分类名；空串表示「跟随编辑对象」。一级/二级用 parent/child 二段存储。 */
let previewCatParent = "";
let previewCatChild = "";

function setPreviewCategory(parentName, childName) {
  previewCatParent = parentName || "";
  previewCatChild = childName || "";
  const select = $("icon-preview-category");
  if (select) {
    const parent = (state.categories || []).find(function (node) { return node.name === previewCatParent; });
    const category = previewCatChild
      ? parent?.children?.find(function (node) { return node.name === previewCatChild; })
      : parent;
    const index = Array.from(select.options).findIndex(function (option) {
      return category && option.dataset.categoryId === String(category.id);
    });
    select.selectedIndex = index >= 0 ? index : 0;
  }
  renderPreviewCategoryGrid();
  renderIconPreview();
}

/** 一级网格：默认只显示一级，有二级的右上角带数量角标；选中态按 parent/child 回溯。 */
function renderPreviewCategoryGrid() {
  const grid = $("preview-cat-grid");
  if (!grid) return;
  grid.innerHTML = (state.categories || []).map(function (top) {
    const active = top.name === previewCatParent;
    const childCount = (top.children || []).length;
    return (
      '<button type="button" class="cat-item preview-cat-item' +
      (active ? " is-active" : "") +
      '" data-preview-cat-id="' + escapeHtml(String(top.id)) +
      '" data-preview-cat-name="' + escapeHtml(top.name) +
      '" role="option" aria-selected="' + (active ? "true" : "false") +
      '" title="' + escapeHtml(top.name) + '">' +
      '<span class="cat-item-icon">' + entityIconHtml("category", top.name, 42) + "</span>" +
      '<span class="cat-item-name">' + escapeHtml(top.name) + "</span>" +
      (childCount ? '<span class="cat-item-more">' + childCount + "</span>" : "") +
      "</button>"
    );
  }).join("");
  updatePreviewCategoryHint();
}

function updatePreviewCategoryHint() {
  const text = $("preview-cat-hint-text");
  const follow = $("preview-cat-follow");
  if (!text) return;
  if (previewCatParent) {
    text.textContent = "正在预览：" + previewCatParent + (previewCatChild ? " / " + previewCatChild : "（一级）");
  } else {
    text.textContent = "跟随编辑对象，点一级分类可切换";
  }
  follow?.classList.toggle("d-none", !previewCatParent);
}

function hidePreviewFlyout() {
  const flyout = $("preview-cat-flyout");
  if (flyout) {
    flyout.classList.add("d-none");
    flyout.removeAttribute("data-parent");
  }
}

/** 点一级：展开二级浮层，同时立即预览一级图标（不细分）。 */
function openPreviewFlyout(parentName, itemElement) {
  const flyout = $("preview-cat-flyout");
  const list = $("preview-cat-flyout-list");
  const title = $("preview-cat-flyout-title");
  const parent = (state.categories || []).find(function (top) { return top.name === parentName; });
  if (!flyout || !list || !itemElement || !parent || !(parent.children || []).length) {
    hidePreviewFlyout();
    return;
  }
  if (title) title.textContent = parentName + " 的二级分类";
  list.innerHTML = parent.children.map(function (child) {
    return (
      '<button type="button" class="cat-flyout-item' +
      (child.name === previewCatChild ? " is-active" : "") +
      '" data-preview-cat-child="' + escapeHtml(String(child.id)) +
      '" data-preview-child-name="' + escapeHtml(child.name) + '">' +
      '<span class="cat-flyout-icon">' + entityIconHtml("category", child.name, 32) + "</span>" +
      '<span class="cat-flyout-name">' + escapeHtml(child.name) + "</span>" +
      "</button>"
    );
  }).join("");
  flyout.dataset.parent = parentName;
  flyout.classList.remove("d-none");
  const picker = $("preview-cat-picker");
  const pickerRect = picker.getBoundingClientRect();
  const itemRect = itemElement.getBoundingClientRect();
  const paneRect = $("settings-pane-personal").getBoundingClientRect();
  const gap = 7;
  const width = flyout.offsetWidth;
  const height = flyout.offsetHeight;
  const center = itemRect.left + itemRect.width / 2 - pickerRect.left;
  const left = Math.max(0, Math.min(center - width / 2, picker.clientWidth - width));
  const above = itemRect.bottom + gap + height > Math.min(paneRect.bottom, window.innerHeight) &&
    itemRect.top - gap - height >= Math.max(0, paneRect.top);
  flyout.classList.toggle("is-below", !above);
  flyout.classList.toggle("is-above", above);
  flyout.style.left = left + "px";
  flyout.style.top = (above ? itemRect.top - pickerRect.top - height - gap : itemRect.bottom - pickerRect.top + gap) + "px";
  flyout.style.setProperty("--preview-arrow-x", Math.max(10, Math.min(width - 16, center - left - 5)) + "px");
}

function selectPreviewParent(parentName) {
  const grid = $("preview-cat-grid");
  const scrollTop = grid.scrollTop;
  setPreviewCategory(parentName, "");
  grid.scrollTop = scrollTop;
  const selected = grid.querySelector(".is-active");
  selected?.focus({ preventScroll: true });
  openPreviewFlyout(parentName, selected);
}

function selectPreviewChild(childName) {
  setPreviewCategory(previewCatParent, childName);
  hidePreviewFlyout();
}

function bindPreviewCategoryPicker() {
  const grid = $("preview-cat-grid");
  if (!grid || grid.dataset.bound === "1") return;
  grid.dataset.bound = "1";
  grid.addEventListener("click", function (event) {
    const item = event.target.closest("[data-preview-cat-id]");
    if (!item) return;
    selectPreviewParent(item.getAttribute("data-preview-cat-name"));
  });
  const list = $("preview-cat-flyout-list");
  list?.addEventListener("click", function (event) {
    const item = event.target.closest("[data-preview-child-name]");
    if (!item) return;
    selectPreviewChild(item.getAttribute("data-preview-child-name"));
  });
  $("preview-cat-flyout-skip")?.addEventListener("click", function () {
    setPreviewCategory(previewCatParent, "");
    hidePreviewFlyout();
  });
  $("preview-cat-follow")?.addEventListener("click", function () {
    setPreviewCategory("", "");
    hidePreviewFlyout();
  });
  document.addEventListener("click", function (event) {
    const picker = $("preview-cat-picker");
    if (picker && document.documentElement.contains(event.target) && !picker.contains(event.target)) {
      hidePreviewFlyout();
    }
  });
}

function renderIconSettings() {
  iconSettingsDirty = false;
  // 预览分类网格与编辑区同属设置弹窗，首次渲染时一并补齐
  renderPreviewCategoryGrid();
  const categories = categoryIconOptions();
  const preview = $("icon-preview-category");
  if (preview) setIconCategoryOptions(preview, categories, "跟随编辑对象");
  const target = $("icon-target");
  const choice = $("icon-choice");
  if (!target || !choice) {
    return;
  }
  // 先同步图标选项，让对象列表仍在加载时也能选择并预览图标。
  const keepChoice = choice.value;
  choice.innerHTML = '<option value="">默认图标</option>' + iconLib.map(function (icon) {
    return '<option value="' + escapeHtml(String(icon.id)) + '">' + escapeHtml(icon.name) + (icon.is_system ? "（系统）" : "") + "</option>";
  }).join("");
  choice.value = iconById(keepChoice) ? keepChoice : "";
  const accounts = $("icon-kind").value === "account" ? state.accounts || [] : null;
  const options = accounts || categories;
  // Keep the last populated list while account or category data is arriving.
  if (!options.length) {
    renderIconChoiceGrid();
    renderIconPreview();
    return;
  }
  if (accounts) {
    const previous = target.value;
    target.replaceChildren(...accounts.map(function (account) {
      return new Option(account.name, account.name);
    }));
    if (accounts.some(function (account) { return account.name === previous; })) target.value = previous;
  } else {
    setIconCategoryOptions(target, categories);
  }
  // v0.14.0：默认把「当前对象已应用的图标」选上，预览面板才和左侧列表一致
  syncIconChoiceToApplied();
  renderIconChoiceGrid();
  renderIconPreview();
}

/**
 * v0.13.1：图标缩略图退化保护。
 *
 * 根因说明：图标库里的 path 可能指向一张 1×1 占位图（历史测试上传的 70 字节 PNG），
 * 也可能指向已被清理/损坏的文件。CSS 把 img 拉成 30×30 后，
 * 1×1 像素会被放大成一整块实心色（看起来就是「红块」），
 * 裂图则只剩一个破图标。所以这里统一判退化并切到占位图形。
 */
const ICON_FALLBACK_SVG =
  '<svg class="icon-choice-fallback" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
  'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M4 7.5A2.5 2.5 0 0 1 6.5 5h4l1.6 2H17.5A2.5 2.5 0 0 1 20 9.5v7A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5z"/>' +
  '<path d="M9 13.5h6"/></svg>';

// v0.14.0：图标实时预览槽的「系统默认」图形——和网格兜底图同一个 SVG，
// 只把 class 换成 icon-preview-fallback，让 style.css 能单独控制尺寸 / 颜色。
const ICON_PREVIEW_FALLBACK_SVG = ICON_FALLBACK_SVG.replace(
  'class="icon-choice-fallback"',
  'class="icon-preview-fallback"'
);

/** 一张图是否"等于没有"：加载失败（naturalWidth 0）或只有 1~2 px 的占位图 */
function isDegenerateIcon(img) {
  const width = Number(img.naturalWidth) || 0;
  const height = Number(img.naturalHeight) || 0;
  if (!width || !height) {
    return true;
  }
  return width <= 2 && height <= 2;
}

/** 给图标缩略图挂退化保护：坏了/占位图就显示占位图形，绝不放大成纯色块 */
function guardIconImage(img, onDegrade) {
  if (!img) {
    return;
  }
  const degrade = function () {
    img.classList.add("is-degenerate");
    img.setAttribute("aria-hidden", "true");
    if (onDegrade) onDegrade();
  };
  const verify = function () {
    if (isDegenerateIcon(img)) {
      degrade();
    }
  };
  if (img.complete) {
    verify();
    return;
  }
  img.addEventListener("load", verify, { once: true });
  img.addEventListener("error", degrade, { once: true });
}

/** 网格里的一个图标格子：缩略图 + 占位图形（二选一显示）+ 名称 */
function iconTileThumbHtml(path) {
  const fallback = ICON_FALLBACK_SVG;
  if (!path) {
    return '<span class="icon-choice-thumb is-empty">' + fallback + "</span>";
  }
  return (
    '<span class="icon-choice-thumb"><img src="' +
    escapeHtml(path) +
    '" alt="">' +
    fallback +
    "</span>"
  );
}

/** v0.12.4：把下拉框换成可点选的图标网格，选中的绿框高亮 */
function renderIconChoiceGrid() {
  const grid = $("icon-choice-grid");
  const choice = $("icon-choice");
  if (!grid || !choice) {
    return;
  }
  const current = choice.value;
  // v0.14.1：「系统默认」格不再塞纯文字「默认」，直接渲染真实占位 SVG
  const tiles = ['<button type="button" class="icon-choice-tile' + (current === "" ? " is-active" : "") +
    '" data-icon-id="" role="option" aria-selected="' + (current === "" ? "true" : "false") + '">' +
    '<span class="icon-choice-thumb is-empty is-default">' + ICON_FALLBACK_SVG + '</span>' +
    '<span class="icon-choice-label">系统默认</span></button>'];
  iconLib.forEach(function (icon) {
    const active = String(current) === String(icon.id);
    tiles.push(
      '<button type="button" class="icon-choice-tile' + (active ? " is-active" : "") +
      '" data-icon-id="' + icon.id + '" role="option" aria-selected="' + (active ? "true" : "false") +
      '" title="' + escapeHtml(icon.name) + '">' +
      iconTileThumbHtml(icon.path) +
      '<span class="icon-choice-label">' + escapeHtml(icon.name) + "</span></button>"
    );
  });
  grid.innerHTML = tiles.join("");
  // 图片是异步解码的，统一在插入 DOM 后挂退化保护（含缓存命中、已是裂图的场景）
  Array.prototype.forEach.call(grid.querySelectorAll(".icon-choice-thumb img"), guardIconImage);
}

// v0.14.0：图标库里按 id 找 path / 名称（实时预览用）
function iconById(iconId) {
  if (iconId === "" || iconId === null || iconId === undefined) {
    return null;
  }
  for (let i = 0; i < iconLib.length; i += 1) {
    if (String(iconLib[i].id) === String(iconId)) {
      return iconLib[i];
    }
  }
  return null;
}

/** 渲染单个预览槽，图片损坏时只替换仍属于本轮选项的节点。 */
function fillIconPreviewSlot(slot, markup, fallback, onDegrade) {
  if (!slot) return;
  slot.innerHTML = markup;
  const img = slot.querySelector("img");
  guardIconImage(img, function () {
    if (!slot.contains(img)) return;
    slot.innerHTML = fallback;
    onDegrade();
  });
}

/** 选中对象变化时，把「已应用图标」同步到 #icon-choice，避免预览还是上一个对象的图标 */
function syncIconChoiceToApplied() {
  const kindSelect = $("icon-kind");
  const targetSelect = $("icon-target");
  const choice = $("icon-choice");
  if (!kindSelect || !targetSelect || !choice) {
    return;
  }
  const applied = iconFor(kindSelect.value, targetSelect.value);
  choice.value = applied && applied.icon_id !== null && applied.icon_id !== undefined ? String(applied.icon_id) : "";
}

function renderIconPreview() {
  const kindSelect = $("icon-kind");
  const targetSelect = $("icon-target");
  const choice = $("icon-choice");
  const kind = kindSelect ? kindSelect.value : "category";
  const name = targetSelect ? targetSelect.value : "";
  const choiceId = choice ? choice.value : "";
  // 左侧为待应用图标，右侧选择了分类时则展示该分类当前实际图标。
  const selected = iconById(choiceId);
  const previewCategory = kind === "category" ? $("icon-preview-category")?.value || "" : "";
  const sampleKey = previewCategory || (kind === "category" && name)
    ? iconKeyOf("category", previewCategory || name)
    : "food";
  $("category-icon-styles")?.querySelectorAll("[data-preview-style]").forEach(function (img) {
    const src = iconSrcOf("category", sampleKey, img.dataset.previewStyle);
    if (img.dataset.categoryIcon === sampleKey) return;
    img.dataset.categoryIcon = sampleKey;
    img.src = src;
  });
  const previewKind = previewCategory ? "category" : kind;
  const previewName = previewCategory || name;
  const previewSelect = $("icon-preview-category");
  const previewOption = previewCategory ? previewSelect?.selectedOptions[0] : null;
  const previewLabel = previewOption
    ? previewOption.textContent
    : targetSelect?.selectedOptions[0]?.textContent || previewName;
  const fallback = previewName ? iconVectorSvg(iconKeyOf(previewKind, previewName)) : ICON_PREVIEW_FALLBACK_SVG;
  const hint = $("icon-preview-hint");
  function showBrokenHint() {
    if (!hint) return;
    hint.textContent = "图标无法显示，已预览该对象的系统默认图标";
    hint.dataset.state = "is-broken";
  }
  if (hint) {
    delete hint.dataset.state;
    if (previewCategory) {
      hint.textContent = "正在预览「" + previewLabel + "」当前使用的图标";
    } else if (selected) {
      hint.textContent = "已选中「" + (selected.name || "自定义") + "」图标，点「应用图标」保存到列表";
    } else {
      hint.textContent = "当前预览系统默认图标，点图标库中的图标可查看其他效果";
    }
  }
  const markup = !previewCategory && selected?.path
    ? '<img src="' + escapeHtml(selected.path) + '" alt="">'
    : previewName
      ? entityIconHtml(previewKind, previewName, 52, undefined, !previewCategory)
      : fallback;
  fillIconPreviewSlot($("icon-preview-sample-icon"), markup, fallback, showBrokenHint);
  if (!previewCategory && selected && !selected.path) showBrokenHint();
  const sampleText = $("icon-preview-sample-text");
  if (sampleText) {
    sampleText.textContent = previewLabel || (kind === "account" ? "示例账户" : "示例分类");
  }
  // 下面保留「当前已应用」的说明，和预览面板互不冲突
  const box = $("icon-preview");
  if (!box) {
    return;
  }
  const applied = iconFor(kind, name);
  const hasSharedName = kind === "category" && Array.from(targetSelect?.options || [])
    .filter(function (option) { return option.value === name; }).length > 1;
  const sharedNameHint = hasSharedName ? '<span class="settings-hint">同名分类共用自定义图标</span>' : "";
  if (applied && applied.path) {
    box.innerHTML =
      '<span class="icon-preview-thumb"><img src="' + escapeHtml(applied.path) + '" alt="">' +
      ICON_FALLBACK_SVG +
      "</span><span>" + escapeHtml(name) + " 正在使用自定义图标</span>" + sharedNameHint;
    guardIconImage(box.querySelector("img"));
    return;
  }
  box.innerHTML = '<span class="settings-hint">' + escapeHtml(name || "未选择") + " 正在使用系统默认图标</span>" + sharedNameHint;
}

function iconError(message) {
  const box = $("icon-error");
  if (box) {
    box.textContent = message || "";
    box.hidden = !message;
  }
}

async function saveUserIcon() {
  const kind = $("icon-kind").value;
  const name = $("icon-target").value;
  const iconId = $("icon-choice").value;
  if (!name || !iconId) {
    iconError("先选要改的名称和图标");
    return;
  }
  try {
    await api("/api/user-icons", jsonOptions("PUT", { kind: kind, name: name, icon_id: Number(iconId) }));
    await loadIconLibrary();
    await refresh();
    renderIconPreview();
    toast("图标已更新，左侧账户与账单列表已同步", "success");
  } catch (error) {
    iconError(error.message);
  }
}

async function resetUserIcon() {
  const kind = $("icon-kind").value;
  const name = $("icon-target").value;
  if (!name) {
    return;
  }
  try {
    await api("/api/user-icons?kind=" + encodeURIComponent(kind) + "&name=" + encodeURIComponent(name), {
      method: "DELETE",
    });
    await loadIconLibrary();
    await refresh();
    renderIconPreview();
    toast("已恢复默认图标", "success");
  } catch (error) {
    iconError(error.message);
  }
}

function uploadUserIcon(file) {
  if (!file) {
    return;
  }
  if (file.size > 1024 * 1024) {
    iconError("图标超过 1MB，请换一张小图");
    return;
  }
  const reader = new FileReader();
  reader.onload = function () {
    api("/api/icons", jsonOptions("POST", {
      name: file.name.replace(/\.[^.]+$/, "").slice(0, 24) || "自定义图标",
      image: String(reader.result || ""),
      mime: file.type || "image/png",
    }))
      .then(function () {
        return loadIconLibrary();
      })
      .then(function () {
        toast("图标已上传，可以在图标列表中选择", "success");
      })
      .catch(function (error) {
        iconError(error.message);
      });
  };
  reader.readAsDataURL(file);
}

function bindIconSettings() {
  if (!$("icon-kind")) {
    return;
  }
  $("icon-kind").addEventListener("change", renderIconSettings);
  $("icon-preview-category")?.addEventListener("change", renderIconPreview);
  bindPreviewCategoryPicker();
  $("icon-target").addEventListener("change", function () {
    syncIconChoiceToApplied();
    renderIconChoiceGrid();
    renderIconPreview();
  });
  $("icon-choice").addEventListener("change", function () {
    renderIconChoiceGrid();
    renderIconPreview();
  });
  $("icon-choice-grid").addEventListener("click", function (event) {
    const tile = event.target.closest("[data-icon-id]");
    if (!tile) {
      return;
    }
    $("icon-choice").value = tile.getAttribute("data-icon-id") || "";
    renderIconChoiceGrid();
    renderIconPreview();
  });
  $("icon-save").addEventListener("click", saveUserIcon);
  $("icon-reset").addEventListener("click", resetUserIcon);
  $("icon-upload").addEventListener("change", function (event) {
    uploadUserIcon(event.target.files && event.target.files[0]);
  });
  loadIconLibrary();
}

function bindEvents() {
  bindV010Events();

  // v0.17 暂停线上服务公告已改为纯 CSS 单行滚动条，无需 JS 展开/收起或高度同步。
  // 页面让位由 :root 的 --zhz-service-notice-h: 32px 固定值负责。

  // 顶部按钮
  $("add-record-btn").addEventListener("click", function () {
    openRecordModal({});
  });

  // v0.17 移动端底栏中央记账键。
  // v0.16.26（T2-S）改：它平时不出现（CSS 只在 body.mascot-off 时显示），
  // 而且它的职责不是「开记一笔弹窗」，而是**在账小幽关闭后替代它**——
  // 点一下要像电脑端点钢笔那样展开同样的四入口菜单（记账 / AI / 截图 / 帮助），
  // 而不是只做一次普通记账。所以这里直接把点击委托给 toggleFab()。
  var mtabAdd = $("mtab-add-record");
  if (mtabAdd) {
    mtabAdd.addEventListener("click", function (event) {
      // 必须在捕获后立刻掐断冒泡：document 上有一条「点 #fab 外面就收起菜单」的监听，
      // 不拦的话刚展开就被自己关掉。
      event.stopPropagation();
      toggleFab();
    });
  }

  // 侧边栏
  document.querySelectorAll(".nav-item").forEach(function (item) {
    item.addEventListener("click", function (event) {
      event.preventDefault();
      if (typeof hideNavTooltips === "function") {
        hideNavTooltips();
      }
      switchPage(item.getAttribute("data-page"));
    });
  });

  // v0.13.7 终极补丁：移动端底部 Tab Bar，和侧边栏共用 switchPage()，不维护第二套页面状态
  document.querySelectorAll(".mtab-item").forEach(function (item) {
    item.addEventListener("click", function (event) {
      event.preventDefault();
      const page = item.getAttribute("data-page");
      switchPage(page);
      // 切页后回到顶部：手机端整页自然滚动，留在上一页的滚动位置会看见半截内容
      const mainScroll = document.querySelector(".main");
      if (mainScroll) {
        mainScroll.scrollTop = 0;
      }
      const content = document.querySelector(".content");
      if (content) {
        content.scrollTop = 0;
      }
      window.scrollTo(0, 0);
    });
  });

  // 类型切换
  document.querySelectorAll('input[name="record-type"]').forEach(function (radio) {
    radio.addEventListener("change", applyTypeUi);
  });

  // 金额公式实时计算
  $("amount").addEventListener("input", updateAmountHint);

  // 一级分类变了，二级跟着变
  $("category").addEventListener("change", function () {
    fillCategoryChild($("category").value, "");
  });

  // 账户筛选
  $("filter-account").addEventListener("change", function () {
    resetPaging();
    loadRecords().catch(function (error) {
      toast(error.message, "error");
    });
  });

  // 分页：换每页条数 / 点页码
  if ($("page-size")) {
    $("page-size").addEventListener("change", function (event) {
      const size = Number(event.target.value);
      state.pageSize = PAGE_SIZE_OPTIONS.indexOf(size) >= 0 ? size : 20;
      localStorage.setItem(LS_PAGE_SIZE, String(state.pageSize));
      resetPaging();
      renderRecords();
      renderPager(filteredRecords().length);
    });
  }
  if ($("pager-pages")) {
    $("pager-pages").addEventListener("click", function (event) {
      const button = event.target.closest("[data-page]");
      if (!button || button.disabled) {
        return;
      }
      const pageCount = pageCountOf(filteredRecords().length);
      const page = Number(button.getAttribute("data-page"));
      if (!Number.isFinite(page)) {
        return;
      }
      state.pageIndex = Math.min(Math.max(1, page), pageCount);
      renderRecords();
    });
  }

  // 悬浮球（v0.11）：点钢笔展开不设时限；点菜单功能保持展开；
  // 只有鼠标移出整个悬浮球（含子图标）区域，才开始 3 秒倒计时，移回立即取消。
  if ($("fab")) {
    if ($("fab-ball")) {
      $("fab-ball").addEventListener("click", function (event) {
        event.stopPropagation();
        // v0.16：单击 / 双击 / 长按 / 拖拽统一由账小幽手势仲裁（initMascotGesture）负责，
        // 这条老通道只在仲裁模块没起来时兜底，避免一次点击展开两次
        if (window.__zhzMascotGesture) {
          if ($("fab")?.dataset.shortcut === "shot" && !mascotSuppressClick()) {
            handleFabAction("shot");
          }
          return;
        }
        toggleFab();
      });
    }
    if ($("fab-actions")) {
      $("fab-actions").addEventListener("click", function (event) {
        const action = event.target.closest("[data-fab-action]");
        if (!action) {
          return;
        }
        event.stopPropagation();
        mascotSelectShortcut(action.dataset.fabAction, true);
        closeFab();
        $("fab-ball")?.focus({ preventScroll: true });
      });
    }
    if ($("fab-shot-file")) {
      $("fab-shot-file").addEventListener("change", onFabShotPicked);
    }
    // v0.15.5：点击主球时让账小幽转一圈。独立监听，不动上面的展开 / 收起逻辑；
    // 移除 → 强制重排 → 再加 class，保证连点也能每次重放；animationend 后移除，恢复待机漂浮。
    const fabMascot = document.querySelector("#fab-ball .fab-mascot");
    if (fabMascot) {
      $("fab-ball").addEventListener("click", function () {
        // 拖拽松手 / 长按开聊天 / 抚摸这些场景不要顺手转一圈；钢笔模式下也不转
        if (window.__zhzMascotGesture && typeof mascotSuppressClick === "function" && mascotSuppressClick()) {
          return;
        }
        if ($("fab") && ($("fab").classList.contains("is-petting") || document.body.classList.contains("mascot-off"))) {
          return;
        }
        fabMascot.classList.remove("is-spin");
        fabMascot.getBoundingClientRect(); // 强制一次样式/布局刷新
        fabMascot.classList.add("is-spin");
      });
      fabMascot.addEventListener("animationend", function (event) {
        if (event.animationName === "fabMascotSpin") {
          fabMascot.classList.remove("is-spin");
        }
      });
    }
    document.addEventListener("click", function (event) {
      if ($("fab") && !$("fab").contains(event.target) && !mascotSuppressClick()) {
        closeFab();
      }
    });
    // U14：触屏「点任意处收起」补 touchstart 通道。
    // 手机上 click 要等手势判定（双击/长按窗口）结束才发，手指按下的瞬间菜单还挡着；
    // touchstart 更早、更贴合直觉。只关菜单，不 preventDefault、不 stopPropagation，
    // 不碰账小幽的 pointerdown 手势仲裁，也不拦滚动。
    document.addEventListener(
      "touchstart",
      function (event) {
        const fab = $("fab");
        if (!fab || !fab.classList.contains("is-open")) {
          return;
        }
        if (fab.contains(event.target)) {
          return;
        }
        // v0.16.26（T2-S）：加号现在是「账小幽关闭后的替代入口」，点它要能开 / 收菜单，
        // 不能被这条「点外部收起」抢先关掉（否则第二次点只会「关了又开」，永远收不起来）。
        if (event.target.closest && event.target.closest("#mtab-add-record")) {
          return;
        }
        closeFab();
      },
      { passive: true }
    );
    // U14：手指一滑就收 —— 手机上展开菜单后最常见的下一步是「滑页面看内容」，
    // 菜单和标签会压在卡片文字上（用户截图里正压在日期/预算行）。
    // 滚动即收起比等 5 秒更贴合直觉；桌面不用（mouseleave 已在滑出时接管）。
    window.addEventListener(
      "scroll",
      function () {
        if (fabIsTouchEnv() && $("fab") && $("fab").classList.contains("is-open") && mascotGesture.pointerId === null && !mascotSuppressClick()) {
          closeFab();
        }
      },
      { passive: true }
    );
  }

  // 相册：点图看对应账单，点 × 只删图片
  if ($("album-grid")) {
    $("album-grid").addEventListener("click", function (event) {
      const removeBtn = event.target.closest("[data-album-delete]");
      if (removeBtn) {
        deleteAlbumImage(Number(removeBtn.getAttribute("data-album-delete")));
        return;
      }
      const openBtn = event.target.closest("[data-album-open]");
      if (openBtn) {
        openAlbumRecord(Number(openBtn.getAttribute("data-album-open")));
      }
    });
  }
  if ($("detail-image-btn")) {
    $("detail-image-btn").addEventListener("click", function () {
      openImagePreview();
    });
  }

  // 资产页：小眼睛隐藏金额、上传背景图、统计卡点开明细
  if ($("hero-eye-btn")) {
    $("hero-eye-btn").addEventListener("click", function (event) {
      event.stopPropagation();
      state.amountHidden = !state.amountHidden;
      renderAssetsHero();
      renderReimbCards();
      renderAccountGroups();
      renderAccountRecords();
    });
  }
  if ($("hero-bg-btn") && $("hero-bg-file")) {
    $("hero-bg-btn").addEventListener("click", function (event) {
      event.stopPropagation();
      $("hero-bg-file").click();
    });
    $("hero-bg-file").addEventListener("change", onHeroBgPick);
  }
  if (document.querySelector(".asset-stats")) {
    document.querySelector(".asset-stats").addEventListener("click", function (event) {
      const stat = event.target.closest("[data-stat]");
      if (!stat) {
        return;
      }
      openStatDetail(stat.getAttribute("data-stat"));
    });
  }
  if ($("stat-detail-filters")) {
    $("stat-detail-filters").addEventListener("click", function (event) {
      const chip = event.target.closest("[data-reimb-view]");
      if (!chip) {
        return;
      }
      statDetailReimbView = chip.getAttribute("data-reimb-view");
      openStatDetail(statDetailReimbView === "archived" ? "archived" : statDetailReimbView, true).catch(function (error) {
        toast(error.message || "加载失败", "error");
      });
    });
  }
  if ($("stat-detail-list")) {
    $("stat-detail-list").addEventListener("click", function (event) {
      // v0.13.8：明细卡片优先处理业务按钮（还款 / 报销 / 编辑 / 删除）
      const action = event.target.closest("[data-stat-action]");
      if (action) {
        event.stopPropagation();
        onStatDetailAction(
          action.getAttribute("data-stat-action"),
          action.getAttribute("data-id")
        ).catch(function (error) {
          toast(error.message || "操作失败", "error");
        });
        return;
      }
      const row = event.target.closest("[data-record-id]");
      if (!row) {
        return;
      }
      const record = findRecordById(row.getAttribute("data-record-id"));
      if (record) {
        hideModalSafe(statDetailModal, $("stat-detail-modal"));
        openRecordDetail(record);
      }
    });
  }

  // v0.16.2 借贷管理台账：入口 / 列表业务按钮 / 汇总卡切换与状态筛选
  if ($("open-debt-manager-btn")) {
    $("open-debt-manager-btn").addEventListener("click", openDebtManager);
  }
  // v0.16.56：手机端子页会把 .modal-dialog 搬出 #debt-manager-modal（zhz-subpage-v031.js），
  // 事件委托必须挂在 document 上，否则手机端借贷台账的归档/结清/编辑/删除都点不动。
  document.addEventListener("click", function (event) {
    const action = event.target.closest("#debt-manager-list [data-stat-action]");
    if (action) {
      event.stopPropagation();
      onDebtManagerAction(
        action.getAttribute("data-stat-action"),
        action.getAttribute("data-id")
      ).catch(function (error) {
        toast(error.message || "操作失败", "error");
      });
      return;
    }
    const typeCard = event.target.closest("#debt-summary [data-debt-type]");
    if (typeCard) {
      const nextType = typeCard.getAttribute("data-debt-type");
      // 再点一次当前卡回到默认分组视图，Toggle 语义与 aria-pressed 一致
      debtManagerType = debtManagerType === nextType ? "grouped" : nextType;
      syncDebtManagerFilterUi();
      renderDebtManagerList();
      return;
    }
    const statusChip = event.target.closest(".debt-filter-chip[data-debt-status]");
    if (statusChip) {
      debtManagerStatus = statusChip.getAttribute("data-debt-status");
      syncDebtManagerFilterUi();
      renderDebtManagerList();
    }
  });
  // 汇总卡支持键盘 Enter / Space 切换，与鼠标点击走同一条委托逻辑
  if ($("debt-summary")) {
    $("debt-summary").addEventListener("keydown", function (event) {
      if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") {
        return;
      }
      const card = event.target.closest("[data-debt-type]");
      if (!card) {
        return;
      }
      event.preventDefault();
      card.click();
    });
  }
  // 还款 / 编辑弹窗关闭后，若台账仍打开则刷新，保证数字与列表一致
  ["debt-repay-modal", "debt-edit-modal"].forEach(function (modalId) {
    const modalEl = $(modalId);
    if (!modalEl) {
      return;
    }
    modalEl.addEventListener("hidden.bs.modal", function () {
      const manager = $("debt-manager-modal");
      if (manager && manager.classList.contains("show")) {
        loadDebtManager();
      }
    });
  });

  // v0.16.5 投资总览：我的页入口 + 弹窗刷新
  if ($("open-invest-overview-btn")) {
    $("open-invest-overview-btn").addEventListener("click", openInvestOverview);
  }
  if ($("invest-overview-refresh")) {
    $("invest-overview-refresh").addEventListener("click", loadInvestOverview);
  }

  // v0.16.3 定存管理：入口 / 新增·取消·提交 / 列表编辑·取出·删除 / 利息实时预览
  if ($("open-fixed-deposit-btn")) {
    $("open-fixed-deposit-btn").addEventListener("click", openFixedDeposit);
  }
  if ($("fd-add-btn")) {
    $("fd-add-btn").addEventListener("click", function () {
      openFdForm(null);
    });
  }
  if ($("fd-cancel-btn")) {
    $("fd-cancel-btn").addEventListener("click", closeFdForm);
  }
  if ($("fd-form")) {
    $("fd-form").addEventListener("submit", submitFdForm);
  }
  ["fd-principal", "fd-rate", "fd-term"].forEach(function (id) {
    const el = $(id);
    if (el) {
      el.addEventListener("input", updateFdHint);
    }
  });
  if ($("fd-list")) {
    $("fd-list").addEventListener("click", function (event) {
      const edit = event.target.closest("[data-fd-edit]");
      if (edit) {
        const id = edit.getAttribute("data-fd-edit");
        const deposit = fdCache.find(function (item) {
          return Number(item.id) === Number(id);
        });
        if (deposit) {
          openFdForm(deposit);
        }
        return;
      }
      const statusBtn = event.target.closest("[data-fd-status]");
      if (statusBtn) {
        markFdWithdrawn(statusBtn.getAttribute("data-fd-status"));
        return;
      }
      const del = event.target.closest("[data-fd-del]");
      if (del) {
        deleteFd(del.getAttribute("data-fd-del"));
      }
    });
  }

  // v0.16.4 发票管理：入口 / 新增·取消·提交 / 列表编辑·归档·删除
  if ($("open-invoice-btn")) {
    $("open-invoice-btn").addEventListener("click", openInvoiceModal);
  }
  if ($("inv-add-btn")) {
    $("inv-add-btn").addEventListener("click", function () {
      openInvForm(null);
    });
  }
  if ($("inv-cancel-btn")) {
    $("inv-cancel-btn").addEventListener("click", closeInvForm);
  }
  if ($("inv-form")) {
    $("inv-form").addEventListener("submit", submitInvForm);
  }
  if ($("inv-image-pick")) {
    $("inv-image-pick").addEventListener("click", function () {
      if ($("inv-image-input")) {
        $("inv-image-input").click();
      }
    });
  }
  if ($("inv-image-input")) {
    $("inv-image-input").addEventListener("change", function () {
      const file = this.files && this.files[0];
      if (file) {
        uploadInvImage(file);
      }
    });
  }
  if ($("inv-image-clear")) {
    $("inv-image-clear").addEventListener("click", function () {
      renderInvImagePreview("");
      if ($("inv-image-input")) {
        $("inv-image-input").value = "";
      }
    });
  }
  if ($("inv-image-preview")) {
    $("inv-image-preview").addEventListener("click", function () {
      const path = ($("inv-image-path") || {}).value || "";
      if (path) {
        openImagePreview(path);
      }
    });
  }
  if ($("inv-list")) {
    $("inv-list").addEventListener("click", function (event) {
      const thumb = event.target.closest("[data-inv-image]");
      if (thumb) {
        openImagePreview(thumb.getAttribute("data-inv-image"));
        return;
      }
      const edit = event.target.closest("[data-inv-edit]");
      if (edit) {
        const id = edit.getAttribute("data-inv-edit");
        const invoice = invCache.find(function (item) {
          return Number(item.id) === Number(id);
        });
        if (invoice) {
          openInvForm(invoice);
        }
        return;
      }
      const archBtn = event.target.closest("[data-inv-archive]");
      if (archBtn) {
        archiveInvoice(archBtn.getAttribute("data-inv-archive"));
        return;
      }
      const restoreBtn = event.target.closest("[data-inv-restore]");
      if (restoreBtn) {
        restoreInvoice(restoreBtn.getAttribute("data-inv-restore"));
        return;
      }
      const del = event.target.closest("[data-inv-del]");
      if (del) {
        deleteInvoice(del.getAttribute("data-inv-del"));
      }
    });
  }

  // v0.13.8：三个业务弹窗的确认按钮
  if ($("repay-confirm")) {
    $("repay-confirm").addEventListener("click", submitRepay);
  }
  if ($("reimburse-confirm")) {
    $("reimburse-confirm").addEventListener("click", submitReimburse);
  }
  if ($("debt-edit-confirm")) {
    $("debt-edit-confirm").addEventListener("click", submitDebtEdit);
  }

  // 全局快捷键（N 记一笔、Ctrl + K 搜索、PageUp/PageDown 翻页、鼠标侧键翻页）
  document.addEventListener("keydown", onGlobalKeydown);
  bindPageNavSideButtons();
  if (pieChart || trendChart) {
    window.addEventListener("resize", scheduleChartResize);
  }

  // 保存
  $("save-btn").addEventListener("click", saveRecord);
  $("app").addEventListener("click", function (event) {
    if (event.target.closest("[data-ledger-first-record]")) openRecordModal();
  });
  $("record-receipt").addEventListener("change", function () {
    $("record-receipt-clear").hidden = !this.files.length;
  });
  $("record-receipt-clear").addEventListener("click", resetRecordReceipt);
  // v0.16.3（B3-04）：常用金额 / 最近分类 / 连续记账开关的事件（只绑一次）
  bindRecordShortcuts();

  // 弹窗内 Enter = 提交；Esc 关闭交给 Bootstrap 的 data-bs-keyboard
  $("record-form").addEventListener("submit", function (event) {
    event.preventDefault();
    saveRecord();
  });
  bindEnterSubmit($("record-modal"), saveRecord);
  bindEnterSubmit($("account-modal"), addAccount);
  bindEnterSubmit($("category-modal"), addCategory);

  // 一开始输入 / 切换选项，就把这个字段的红框清掉
  bindErrorClearing($("record-modal"));
  bindErrorClearing($("account-modal"));
  bindErrorClearing($("category-modal"));

  // 记账弹窗关掉时复位，免得下次打开还带着上次的编辑态
  const modalElement = $("record-modal");
  if (modalElement) {
    modalElement.addEventListener("hidden.bs.modal", resetRecordForm);
  }

  // v0.06.2：表格里不再有编辑 / 删除按钮，改成「点整行 → 详情弹窗」
  ["record-list", "account-records", "day-records"].forEach(function (id) {
    const tbody = $(id);
    if (tbody) {
      tbody.addEventListener("click", onRowClick);
      tbody.addEventListener("keydown", onRowKeydown);
    }
  });

  // 右键菜单只绑主账单表；账户流水与当日明细保留浏览器默认菜单
  if ($("record-list")) {
    $("record-list").addEventListener("contextmenu", function (event) {
      const row = event.target.closest(".feed-row[data-id], tr[data-id]");
      if (!row) {
        return;
      }
      event.preventDefault();
      openCtxMenu(event, recordById(Number(row.getAttribute("data-id"))));
    });
  }
  if ($("ctx-menu")) {
    $("ctx-menu").addEventListener("click", onCtxMenuClick);
    $("ctx-menu").addEventListener("keydown", function (event) {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
        return;
      }
      event.preventDefault();
      const items = Array.prototype.slice.call(
        $("ctx-menu").querySelectorAll(".ctx-item")
      );
      const index = items.indexOf(document.activeElement);
      const next =
        event.key === "ArrowDown"
          ? (index + 1) % items.length
          : (index - 1 + items.length) % items.length;
      items[next].focus();
    });
  }
  // 点菜单外任意处 / 滚动页面 / 窗口失焦都收掉右键菜单
  document.addEventListener("click", function (event) {
    const menu = $("ctx-menu");
    if (menu && menu.classList.contains("is-open") && !event.target.closest("#ctx-menu")) {
      closeCtxMenu();
    }
  });
  // v0.17.2（性能）：滚动监听改为 passive，避免浏览器滚动前等待主线程回调
  window.addEventListener("scroll", closeCtxMenu, { capture: true, passive: true });
  window.addEventListener("blur", closeCtxMenu);

  // 导出 CSV：顶栏与「我的」页两个入口共用一套下载逻辑
  ["export-btn", "export-btn-profile"].forEach(function (id) {
    const button = $(id);
    if (button) {
      button.addEventListener("click", function () {
        exportCsv(button);
      });
    }
  });

  // AI 快记：点按钮开弹窗，Ctrl + Enter 发送（Esc 由 bindEscClose 处理）
  if ($("ai-open-btn")) {
    $("ai-open-btn").addEventListener("click", openAiModal);
  }
  if ($("ai-send-btn")) {
    $("ai-send-btn").addEventListener("click", sendAiQuick);
  }
  if ($("ai-input")) {
    $("ai-input").addEventListener("keydown", function (event) {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        sendAiQuick();
      }
    });
  }

  // 报销：开关展开字段，保存只改报销设置
  if ($("reimb-toggle")) {
    $("reimb-toggle").addEventListener("change", onReimbToggle);
  }
  if ($("reimb-save-btn")) {
    $("reimb-save-btn").addEventListener("click", saveReimb);
  }

  // 不计入收支统计：开关即改即存，只传字段本身，不覆盖整条记录
  if ($("exclude-stats-toggle")) {
    $("exclude-stats-toggle").addEventListener("change", onExcludeStatsToggle);
  }

  // 预算弹窗：保存按钮 + 输入框 Enter 提交（Esc 由 bindEscClose 处理）
  if ($("budget-save-btn")) {
    $("budget-save-btn").addEventListener("click", saveBudget);
  }
  if ($("budget-input")) {
    $("budget-input").addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        saveBudget();
      }
    });
  }

  // 回收站：点卡片开弹窗时拉一次列表；恢复 / 彻底删除都在列表内委托
  if ($("open-trash-btn")) {
    $("open-trash-btn").addEventListener("click", function () {
      loadTrash();
    });
  }
  if ($("trash-list")) {
    $("trash-list").addEventListener("click", function (event) {
      const restoreBtn = event.target.closest("[data-restore]");
      if (restoreBtn) {
        restoreTrashRecord(Number(restoreBtn.getAttribute("data-restore")));
        return;
      }
      const purgeBtn = event.target.closest("[data-purge]");
      if (purgeBtn) {
        purgeTrashRecord(Number(purgeBtn.getAttribute("data-purge")));
      }
    });
  }

  // 近 7 天卡片列表同样点一条弹详情
  if ($("recent-groups")) {
    $("recent-groups").addEventListener("click", onRecentClick);
  }
  // v0.14.0-TST：近 7 天折叠开关
  if ($("recent-toggle")) {
    $("recent-toggle").addEventListener("click", toggleRecentPanel);
  }

  // 详情弹窗底部两个幽灵按钮
  if ($("detail-edit-btn")) {
    $("detail-edit-btn").addEventListener("click", editFromDetail);
  }
  if ($("detail-delete-btn")) {
    $("detail-delete-btn").addEventListener("click", deleteFromDetail);
  }
  // v0.11.4：详情里的 AI 纠错
  if ($("detail-correct-btn")) {
    $("detail-correct-btn").addEventListener("click", openRecordCorrectModal);
  }

  // 日历：上/下月（年视图里是上/下一年）、按年查看、点某天、点某月
  $("cal-prev").addEventListener("click", function () {
    moveCalendar(-1);
  });
  $("cal-next").addEventListener("click", function () {
    moveCalendar(1);
  });
  // << / >> 快切年份：月视图里整年平移，年视图里直接换年
  $("cal-prev-year").addEventListener("click", function () {
    moveCalendarYear(-1);
  });
  $("cal-next-year").addEventListener("click", function () {
    moveCalendarYear(1);
  });
  $("cal-year-btn").addEventListener("click", toggleCalendarMode);
  $("calendar-grid").addEventListener("click", function (event) {
    const cell = event.target.closest("[data-date]");
    if (cell) {
      const keepFocus = event.detail === 0 && document.activeElement === cell;
      selectCalendarDay(cell.getAttribute("data-date"));
      if (keepFocus) {
        $("calendar-grid").querySelector(".cal-cell.is-selected")?.focus({ preventScroll: true });
      }
    }
  });
  $("calendar-year-grid").addEventListener("click", function (event) {
    const cell = event.target.closest("[data-month]");
    if (cell) {
      selectCalendarMonth(Number(cell.getAttribute("data-month")));
    }
  });

  // 资产页：点卡片看流水、点 × 删账户、点铅笔行内编辑、批量勾选
  // v0.13.1：点分组标题整行折叠 / 展开；标题里若有按钮（重命名、删除等）则让位给按钮
  $("account-groups").addEventListener("click", function (event) {
    const head = event.target.closest(".account-group-head");
    if (head) {
      if (event.target.closest("button, a, input, select, textarea, form, label")) {
        return;
      }
      event.stopPropagation();
      toggleAccountGroup(head);
      return;
    }
    const del = event.target.closest("[data-del-account]");
    if (del) {
      event.stopPropagation();
      removeAccount(del.getAttribute("data-del-account"));
      return;
    }
    // v0.14.0-TST：快捷改余额（¥ 图标），必须在行点击之前拦下，否则会切账户
    const adjustBtn = event.target.closest("[data-adjust-balance]");
    if (adjustBtn) {
      event.stopPropagation();
      event.preventDefault();
      openBalanceAdjustModal(adjustBtn.getAttribute("data-adjust-balance"));
      return;
    }
    const editBtn = event.target.closest("[data-edit-account]");
    if (editBtn) {
      event.stopPropagation();
      startAccountEdit(editBtn.getAttribute("data-edit-account"));
      return;
    }
    const cancelBtn = event.target.closest(".account-edit-cancel");
    if (cancelBtn) {
      event.stopPropagation();
      cancelAccountEdit();
      return;
    }
    const saveBtn = event.target.closest(".account-edit-save");
    if (saveBtn) {
      event.stopPropagation();
      const form = saveBtn.closest(".account-edit-form");
      if (form) {
        saveAccountEdit(form);
      }
      return;
    }
    if (event.target.closest(".account-edit-form")) {
      return; // 编辑表单内部点击不冒泡成行点击
    }
    const check = event.target.closest("[data-batch-account]");
    if (check) {
      event.stopPropagation();
      toggleBatchAccount(check.getAttribute("data-batch-account"));
      return;
    }
    const card = event.target.closest(".account-card, .account-row");
    if (!card) {
      return;
    }
    // v0.11.6：批量管理态下点击行 = 勾选 / 取消勾选，不再切换流水账户
    if (state.batchMode === "accounts") {
      event.preventDefault();
      const name = card.getAttribute("data-account");
      // v0.11.7：Ctrl/Command + 点击 = 追加多选；普通点击 = 只选这一项
      if (event.ctrlKey || event.metaKey) {
        toggleBatchAccount(name);
      } else {
        state.batchAccountNames = name ? [name] : [];
        updateBatchBar();
        renderAccountGroups();
      }
      return;
    }
    selectAccount(card.getAttribute("data-account")).catch(function (error) {
      toast(error.message, "error");
    });
  });

  // v0.13.1：分组标题支持键盘 Enter / 空格折叠（行内编辑有自己的 keydown，互不干扰）
  $("account-groups").addEventListener("keydown", function (event) {
    if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") {
      return;
    }
    const head = event.target.closest(".account-group-head");
    if (!head || state.editingAccount) {
      return;
    }
    event.preventDefault();
    toggleAccountGroup(head);
  });

  // 行内编辑：Enter 保存、Esc 取消（表单内键盘事件）
  $("account-groups").addEventListener("keydown", function (event) {
    if (!state.editingAccount) {
      return;
    }
    const form = event.target.closest(".account-edit-form");
    if (!form) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      cancelAccountEdit();
    } else if (event.key === "Enter") {
      event.preventDefault();
      saveAccountEdit(form);
    }
  });

  // v0.14.0-TST：大卡片右上角快捷改余额 + 弹窗确认 / 回车提交
  if ($("balance-adjust-confirm")) {
    $("balance-adjust-confirm").addEventListener("click", submitBalanceAdjust);
  }
  if ($("balance-adjust-modal")) {
    $("balance-adjust-modal").addEventListener("keydown", function (event) {
      if (event.key === "Enter" && event.target && event.target.tagName === "INPUT") {
        event.preventDefault();
        submitBalanceAdjust();
      }
    });
    $("balance-adjust-modal").addEventListener("hidden.bs.modal", function () {
      balanceAdjustTarget = "";
    });
  }

  // 快捷记账
  $("quick-add-btn").addEventListener("click", function () {
    if (!state.detailAccount) {
      toastValidation("先点一个账户");
      return;
    }
    openRecordModal({ account: state.detailAccount });
  });

  // 新增账户：先把「已有账户」排序列表按最新顺序重画，再开弹窗
  $("open-account-btn").addEventListener("click", function () {
    renderAccountSortList();
    // v0.13.3：类型下拉每次开弹窗都回到「普通账户」，避免上一次选了投资账户被带进来
    if ($("new-account-type")) {
      $("new-account-type").value = "normal";
    }
    syncAccountTypeFromGroup();
    if (accountModal) {
      accountModal.show();
    }
  });

  // v0.13.3：大类选「投资账户」时自动把类型切成 investment。
  // 两个下拉里都有「投资账户」，只在大类选了、类型留默认的话，建出来其实是普通账户
  // （没有角标、没有看板），用户会以为是自己没选上。用联动而不是删选项 —— 迁移回填
  // 正是按 group_name='投资账户' 认老账户的，删了会把既有语义打断。
  $("new-account-group").addEventListener("change", syncAccountTypeFromGroup);
  $("save-account-btn").addEventListener("click", addAccount);

  // 分类管理
  $("open-category-btn").addEventListener("click", function () {
    if (categoryModal) {
      categoryModal.show();
    }
    // v0.13.1：打开分类管理就同步一次「已停用」清单，折叠状态下也能显示准确计数
    loadDisabledCategories();
  });
  $("add-category-btn").addEventListener("click", addCategory);
  $("category-tree").addEventListener("click", function (event) {
    const disabledButton = event.target.closest("[data-toggle-disabled]");
    if (disabledButton) {
      setCategoryDisabled(
        Number(disabledButton.getAttribute("data-toggle-disabled")),
        disabledButton.getAttribute("data-disabled") !== "1"
      );
      return;
    }
    const mergeButton = event.target.closest("[data-merge-category]");
    if (mergeButton) {
      openMergeModal(Number(mergeButton.getAttribute("data-merge-category")));
      return;
    }
    const button = event.target.closest("[data-del-category]");
    if (button) {
      removeCategory(Number(button.getAttribute("data-del-category")));
    }
  });

  // v0.13.1：已停用分类管理区（折叠块 + 懒加载）
  if ($("disabled-zone-toggle")) {
    $("disabled-zone-toggle").addEventListener("click", function () {
      toggleDisabledZone();
    });
  }
  if ($("disabled-category-tree")) {
    $("disabled-category-tree").addEventListener("click", function (event) {
      const restoreButton = event.target.closest("[data-toggle-disabled]");
      if (restoreButton) {
        setCategoryDisabled(
          Number(restoreButton.getAttribute("data-toggle-disabled")),
          restoreButton.getAttribute("data-disabled") !== "1"
        );
        return;
      }
      const deleteButton = event.target.closest("[data-del-category]");
      if (deleteButton) {
        removeCategory(Number(deleteButton.getAttribute("data-del-category")));
      }
    });
  }
  if ($("merge-confirm-btn")) {
    $("merge-confirm-btn").addEventListener("click", function () {
      submitMergeCategory();
    });
  }

  /* ---------- v0.06.2 顶栏 / 侧栏 / 搜索 / 通知 / 预算 ---------- */

  if ($("theme-toggle")) {
    $("theme-toggle").addEventListener("click", toggleTheme);
  }

  if ($("sidebar-toggle")) {
    $("sidebar-toggle").addEventListener("click", toggleSidebar);
  }

  if ($("global-search")) {
    $("global-search").addEventListener("input", onSearchInput);
    $("global-search").addEventListener("focus", function () {
      if (String($("global-search").value || "").trim()) {
        runGlobalSearch($("global-search").value);
      }
    });
    initGlobalSearchPopover();
  }

  if ($("budget-edit-btn")) {
    $("budget-edit-btn").addEventListener("click", editBudget);
  }

  if ($("notification-btn")) {
    $("notification-btn").addEventListener("click", function () {
      openNotifications();
      // 打开时顺手拉一次最新，保证刚发布的通知能立刻看到
      loadNotifications().catch(function () {});
    });
  }
  if ($("notification-close")) {
    $("notification-close").addEventListener("click", closeNotifications);
  }
  if ($("notification-backdrop")) {
    $("notification-backdrop").addEventListener("click", closeNotifications);
  }

  // v0.13.7 终极补丁：云同步不再弹「开发中」，改成强制刷新云端数据。
  // 桌面在侧边栏底部、手机在顶栏，两个入口共用一个 data-sync-trigger 选择器。
  document.querySelectorAll("[data-sync-trigger]").forEach(function (button) {
    button.addEventListener("click", function (event) {
      event.preventDefault();
      forceCloudSync();
    });
  });
  if ($("settings-btn")) {
    $("settings-btn").addEventListener("click", function () {
      // v0.13：点击设置图标先来一个 180° 旋转微动效
      const button = $("settings-btn");
      button.classList.remove("is-spinning");
      // 读一次 offsetWidth 强制重排，连点也能重新播动画
      void button.offsetWidth;
      button.classList.add("is-spinning");
      window.setTimeout(function () {
        button.classList.remove("is-spinning");
      }, 620);
      // v0.11.7：顶栏齿轮直接打开独立「系统设置」弹窗
      const modalElement = $("settings-modal");
      if (modalElement && window.bootstrap) {
        window.bootstrap.Modal.getOrCreateInstance(modalElement).show();
      }
    });
  }

  // v0.13.1：每次真正显示时重排一次图标选择器，
  // 避免「分类/账户还在加载时就点开设置」导致「对象」下拉是空的。
  if ($("settings-modal")) {
    $("settings-modal").addEventListener("shown.bs.modal", function () {
      renderIconSettings();
      // v0.14.0：帮助内容首屏没拉到（或后台刚改过）时补拉一次；已有则直接重绘
      if (!state.help) {
        loadHelpContent();
      } else {
        renderHelpContent();
      }
      // v0.13.6：品牌图标主题网格（4×2）+ 当前选中态
      if (window.ZHAccountBrandLogo) {
        window.ZHAccountBrandLogo.buildGrid();
        window.ZHAccountBrandLogo.apply();
      }
    });
  }

  // 详情弹窗：Enter = 编辑（按钮 / 输入框自己的 Enter 不抢）
  const detailElement = $("record-detail-modal");
  if (detailElement) {
    detailElement.addEventListener("keydown", function (event) {
      if (event.key !== "Enter") {
        return;
      }
      const tag = String(event.target.tagName || "").toLowerCase();
      if (tag === "button" || tag === "textarea" || tag === "input" || tag === "select") {
        return;
      }
      event.preventDefault();
      editFromDetail();
    });
  }

  // Esc：先关通知面板（弹窗的 Esc 交给 Bootstrap data-bs-keyboard）
  document.addEventListener("keydown", function (event) {
    if (event.key !== "Escape") {
      return;
    }
    const panel = $("notification-panel");
    if (panel && panel.classList.contains("is-open")) {
      closeNotifications();
    }
  });

  // 窗口变窄 / 变宽：按 1200px 阈值自动折叠侧栏（用户手动选过则以用户为准），图表跟着重排
  window.addEventListener("resize", function () {
    applySidebar();
    resizeCharts();
  });

  // 不分页模式下，任何滚动容器滚动都检查一次哨兵行（IntersectionObserver 的兜底）
  // v0.17.2（性能）：passive，不阻塞滚动合成
  window.addEventListener("scroll", maybeAppendOnScroll, { capture: true, passive: true });

  // 点击任何带 Tooltip 的按钮：立刻收掉浮窗，绝不卡在屏幕上
  // 用捕获阶段，保证先收浮窗、再走按钮自己的逻辑（打开弹窗 / 切主题 / 折叠侧栏）
  document.addEventListener(
    "click",
    function (event) {
      hideTooltipOf(event.target);
      // 点击会让按钮获得焦点，hover/focus 触发可能在同一帧又把浮窗拉起来，收尾再收一次
      window.setTimeout(function () {
        hideTooltipOf(event.target);
      }, 0);
    },
    true
  );

  // 通讯录：旧版 起按钮走 data-bs-toggle 打开弹窗，内容在 #contacts-modal 内
  const addContact = $("add-contact-btn");
  if (addContact) {
    addContact.addEventListener("click", function () {
      openContactModal(null);
    });
  }
  // v0.16.21：通讯录弹窗内也能直接新增联系人（原来只有「我的」页卡片上有按钮，
  // 用户打开弹窗后看不到入口，以为不能添加）。
  const contactsAddInModal = $("contacts-add-btn");
  if (contactsAddInModal) {
    contactsAddInModal.addEventListener("click", function () {
      openContactModal(null);
    });
  }
  const contactListBox = $("contacts-list");
  if (contactListBox) {
    contactListBox.addEventListener("click", function (event) {
      const item = event.target.closest("[data-contact-id]");
      if (!item) {
        return;
      }
      state.selectedContactId = Number(item.getAttribute("data-contact-id"));
      renderContacts();
    });
  }
  const contactDetailBox = $("contact-detail");
  if (contactDetailBox) {
    contactDetailBox.addEventListener("click", function (event) {
      const action = event.target.closest("[data-contact-action]");
      const debtOpen = event.target.closest("[data-debt-open]");
      if (debtOpen && !event.target.closest("[data-debt-action]")) {
        openDebtModal(debtOpen.getAttribute("data-debt-open"));
        return;
      }
      const debtButton = event.target.closest("[data-debt-action]");
      if (action) {
        const kind = action.getAttribute("data-contact-action");
        const contact = contactById(state.selectedContactId);
        if (!contact) {
          return;
        }
        if (kind === "edit") {
          openContactModal(contact);
        } else if (kind === "delete") {
          deleteContact(contact.id);
        }
        return;
      }
      if (debtButton) {
        const debtId = Number(debtButton.getAttribute("data-debt-id"));
        if (debtButton.getAttribute("data-debt-action") === "toggle") {
          toggleDebtStatus(debtId, debtButton.getAttribute("data-debt-status"));
        } else {
          deleteDebt(debtId);
        }
      }
    });
  }
  const contactSave = $("contact-save-btn");
  if (contactSave) {
    contactSave.addEventListener("click", saveContact);
  }
  $("contact-name").addEventListener("input", function () {
    clearFieldError($("contact-name"));
  });
  const contactElement = $("contact-modal");
  if (contactElement) {
    contactElement.addEventListener("hidden.bs.modal", function () {
      editingContactId = null;
      clearFormErrors(contactElement);
    });
  }
}

/* ==================== 版本 / 导出 / 网络 / 右键菜单（v0.06.3 终极补丁） ==================== */

let ctxRecordId = null;
let netBannerTimer = 0;

async function loadVersion() {
  try {
    const data = await api("/api/version");
    const version = String((data && data.version) || "").trim();
    if (!version) {
      return;
    }
    if ($("sidebar-version")) {
      $("sidebar-version").textContent = version;
    }
    if ($("profile-version")) {
      $("profile-version").textContent = version;
    }
  } catch (error) {
    // 版本号读不到不影响任何功能，模板里的静态文字就是兜底
  }
}

/* ==================== AI 快记弹窗（v0.08.1） ==================== */

let aiModal = null;

/** 打开 AI 快记弹窗：不主动清空，用户上次没发出去的文字还在 */
function openAiModal() {
  clearAiImage();
  if (aiModal) {
    aiModal.show();
  }
  window.setTimeout(function () {
    if ($("ai-input")) {
      $("ai-input").focus();
    }
  }, 200);
}

function setAiSending(sending) {
  const button = $("ai-send-btn");
  const spinner = $("ai-send-spinner");
  const label = $("ai-send-label");
  if (button) {
    button.disabled = sending;
  }
  if (spinner) {
    spinner.classList.toggle("d-none", !sending);
  }
  if (label) {
    label.textContent = sending ? "识别中" : "发送";
  }
}

/** 发送一句话（v0.10）：先极速本地拦截，否则关弹窗、走 SSE 气泡 */
async function sendAiQuick() {
  const input = $("ai-input");
  if (!input) {
    return;
  }
  const text = String(input.value || "").trim();
  const imageFiles = aiPendingImages.slice();
  if (!text && !imageFiles.length) {
    return;
  }
  // v0.16.20 U5：语音标记要在 aiQuickCommand 包装删掉 dataset.voiceFilled 之前取，
  // 同时兼容点发送（__v017VoiceSendMarked）与 Ctrl+Enter（dataset）两条路。
  const voiceSource = Boolean(
    window.__v017VoiceSendMarked || input.dataset.voiceFilled === "1"
  );
  if (voiceSource) {
    window.__v017VoiceSendMarked = false;
    delete input.dataset.voiceFilled;
  }
  input.value = "";
  if (aiModal) {
    hideModalSafe(aiModal, $("ai-modal"));
  }
  // 带图时优先按图识别：截图里已经有金额和商户，文本只当作备注不提交
  if (imageFiles.length) {
    clearAiImage();
    uploadShotQueue(imageFiles);
    return;
  }
  const quick = aiQuickCommand(text);
  if (quick) {
    runFastRecord(quick);
    return;
  }
  runAiStream(text, false, voiceSource ? "ai_voice" : undefined);
}

/* ==================== AI 快记：图片识别（v0.11.1） ==================== */

// 待识别的图片文件列表（v0.11.4 支持一次选多张）：弹窗里选好就存在这，点发送时按队列逐张识别
var aiPendingImages = [];

function clearAiImage() {
  aiPendingImages = [];
  const preview = $("ai-image-preview");
  const grid = $("ai-image-preview-grid");
  const meta = $("ai-image-meta");
  const fileInput = $("ai-image-file");
  if (preview) {
    preview.classList.remove("is-show");
  }
  if (grid) {
    grid.innerHTML = "";
  }
  if (meta) {
    meta.textContent = "";
  }
  if (fileInput) {
    fileInput.value = "";
  }
}

/** 多图预览：每张一个小缩略图 + 序号，文案里告诉用户会逐张识别 */
function renderAiImagePreview() {
  const preview = $("ai-image-preview");
  const grid = $("ai-image-preview-grid");
  const meta = $("ai-image-meta");
  if (!grid) {
    return;
  }
  grid.innerHTML = "";
  aiPendingImages.forEach(function (file, index) {
    const cell = document.createElement("div");
    cell.className = "ai-thumb-cell";
    cell.innerHTML =
      '<img alt="第 ' + (index + 1) + ' 张截图"><span class="ai-thumb-index">' + (index + 1) + "</span>";
    const image = cell.querySelector("img");
    const reader = new FileReader();
    reader.onload = function () {
      if (image) {
        image.src = String(reader.result || "");
      }
    };
    reader.readAsDataURL(file);
    grid.appendChild(cell);
  });
  if (meta) {
    const totalKb = aiPendingImages.reduce(function (sum, file) {
      return sum + Math.max(1, Math.round(Number((file && file.size) || 0) / 1024));
    }, 0);
    meta.textContent = aiPendingImages.length
      ? "已选 " +
        aiPendingImages.length +
        " 张 · 约 " +
        totalKb +
        " KB；发送后逐张识别，自动压到最长边 800px"
      : "";
  }
  if (preview) {
    preview.classList.toggle("is-show", aiPendingImages.length > 0);
  }
}

/** 追加选择的图片（再次点「图片」不会覆盖上一次选的） */
function appendAiImages(files) {
  const list = Array.from(files || []).filter(function (file) {
    return /^image\//.test(String((file && file.type) || ""));
  });
  if (!list.length) {
    toastValidation("只能选图片文件（jpg / png / webp）");
    return;
  }
  list.forEach(function (file) {
    aiPendingImages.push(file);
  });
  renderAiImagePreview();
}

function onAiImagePicked(event) {
  const input = event.target;
  const files = input.files ? Array.from(input.files) : [];
  // 立刻清空，下一张同名图也能重新触发 change
  input.value = "";
  if (files.length) {
    appendAiImages(files);
  }
}

(function bindAiImageUi() {
  const button = $("ai-image-btn");
  const fileInput = $("ai-image-file");
  const clearButton = $("ai-image-clear");
  if (button && fileInput) {
    button.addEventListener("click", function () {
      fileInput.click();
    });
  }
  if (fileInput) {
    fileInput.addEventListener("change", onAiImagePicked);
  }
  if (clearButton) {
    clearButton.addEventListener("click", function () {
      clearAiImage();
    });
  }
})();

/* ==================== v0.15：对外刷新入口 ==================== */

/*
 * 跑马灯（static/marquee-v0143.js）在三种时机要跟服务端对齐一次：
 *   服务器 version 变了 / 断网恢复 / 顶部通知滚完消失。
 * 本文件是 IIFE，refresh() 不是全局函数，所以只暴露这一个薄壳。
 * 传 reason 只为排查用，refresh() 本身不关心。
 */
window.__zhRefresh = function (reason) {
  // 登录 / 注册页没有账本数据，未登录时直接跳过，避免刷出一批 401 噪声；
  // 后台页面没有本文件的 refresh()，也会自然走下面的「无函数」分支。
  var token = "";
  try {
    token = window.localStorage.getItem("ai_accounting_token") || "";
  } catch (error) {
    token = "";
  }
  if (!token) {
    try {
      document.dispatchEvent(new CustomEvent("zh:data-refresh", { detail: { reason: reason } }));
    } catch (error) {
      // 忽略不支持 CustomEvent 构造器的老浏览器
    }
    return Promise.resolve();
  }
  try {
    return Promise.resolve(refresh()).catch(function (error) {
      console.warn("[v0.15] 全量刷新失败", reason || "", error);
    });
  } catch (error) {
    console.warn("[v0.15] 全量刷新失败", reason || "", error);
    return Promise.resolve();
  }
};

/* ==================== 报销（旧版） ==================== */

/** 资产页顶部汇总：待报销 = 应报未报，已报销 = 已经收回的；优先用统计接口，不受账户筛选影响 */
function renderReimbCards() {
  let pending = 0;
  let done = 0;
  if (state.reimbSummary) {
    pending = state.reimbSummary.pending;
    done = state.reimbSummary.done;
  } else {
    state.allRecords.forEach(function (record) {
      if (!record.is_reimbursable) {
        return;
      }
      const total = Number(record.total_reimbursement || 0);
      const paid = Number(record.reimbursed_amount || 0);
      done += paid;
      if (total > paid) {
        pending += total - paid;
      }
    });
  }
  // v0.13.2：待报销 / 已报销两张卡也走数字滚动
  setAmountAnimated("reimb-pending", $("reimb-pending"), pending);
  setAmountAnimated("reimb-done", $("reimb-done"), done);
}

async function loadReimbSummary() {
  try {
    const data = await api("/api/statistics");
    state.reimbSummary = {
      pending: Number(data.reimbursement_pending || 0),
      done: Number(data.reimbursement_done || 0),
    };
  } catch (error) {
    state.reimbSummary = null;
  }
}

/* ==================== 资产页：净资产 / 借入借出（旧版） ==================== */

/** 未结清借贷汇总：borrow=我欠别人的，lend=别人欠我的 */
async function loadDebtSummary() {
  try {
    const data = await api("/api/debts?status=unpaid");
    let borrow = 0;
    let lend = 0;
    (data.debts || []).forEach(function (debt) {
      // v0.13.8：部分还款后，卡片上应该显示剩余未还/未收，而不是原始本金
      const amount = Number(
        debt.remaining === undefined || debt.remaining === null
          ? debt.amount || 0
          : debt.remaining
      );
      if (debt.type === "borrow") {
        borrow += amount;
      } else {
        lend += amount;
      }
    });
    state.debtSummary = { borrow: cents(borrow), lend: cents(lend) };
  } catch (error) {
    state.debtSummary = null;
  }
}

/** 顶部净资产卡：总资产=正余额账户+待收借出；总负债=负余额账户+待还借入 */
/** 资产页金额显示：开启小眼睛后统一替换成圆点 */
function assetMoney(value) {
  return state.amountHidden ? "¥••••" : money(value);
}

/**
 * v0.14.0-TST：账户对外可见总额 = 可用资金 + 持仓市值。
 * 后端 /api/accounts 已下发 market_value / total；这里再兜一层，
 * 兼容「老接口没有这两个字段」和「前端本地改过 balance 但没重拉」的情况，
 * 否则投资账户的持仓市值在总资产里会被漏算。
 */
function accountTotalValue(account) {
  if (!account) {
    return 0;
  }
  const balance = Number(account.balance || 0);
  const market = Number(account.market_value || 0);
  return Math.round((balance + market) * 100) / 100;
}

/* ==================== v0.16.23（C1）卡片封面：uid + 卡片 id 双重隔离 ====================
 * 只改这一段（旧 HERO_BG_KEY / applyHeroBg / onHeroBgPick 三处），不碰其它业务区域。
 * 旧 key "dsh.assetsHeroBg" 不含 uid → 首次读到时迁移到 "dsh.assetsHeroBg.u<uid>.<cardId>" 并删除旧 key。
 */
const HERO_BG_KEY = "dsh.assetsHeroBg";
const COVER_CARD_IDS = ["assets-hero", "home-hero-card"];
const COVER_SCRIM = "linear-gradient(rgba(9,14,30,0.62),rgba(9,14,30,0.62))";

/** 封面存储键：必须带 uid 与卡片 id，严禁跨账号串封面 */
function coverStorageKey(cardId) {
  return "dsh.assetsHeroBg.u" + currentUserId() + "." + cardId;
}

/** 一次性迁移旧 key（幂等）：旧图挂到资产卡的新 uid key 上，随后清掉旧 key */
function migrateLegacyHeroBg() {
  let legacy = "";
  try {
    legacy = window.localStorage.getItem(HERO_BG_KEY) || "";
  } catch (error) {
    return;
  }
  if (!legacy) {
    return;
  }
  try {
    const key = coverStorageKey("assets-hero");
    if (!window.localStorage.getItem(key)) {
      window.localStorage.setItem(key, JSON.stringify({
        v: 1, kind: "custom", id: "legacy", name: "原自定义背景",
        image: COVER_SCRIM + ', url("' + legacy + '")',
        size: "cover", position: "center", repeat: "no-repeat", ts: Date.now()
      }));
    }
  } catch (error) {
    /* 写不进去就不迁移，保留旧 key 待下次重试 */
    return;
  }
  try {
    window.localStorage.removeItem(HERO_BG_KEY);
  } catch (error) {
    /* ignore */
  }
}

function readCover(cardId) {
  migrateLegacyHeroBg();
  try {
    const raw = window.localStorage.getItem(coverStorageKey(cardId));
    if (!raw) {
      return null;
    }
    const cover = JSON.parse(raw);
    return cover && cover.image ? cover : null;
  } catch (error) {
    return null;
  }
}

function writeCover(cardId, cover) {
  try {
    window.localStorage.setItem(coverStorageKey(cardId), JSON.stringify(cover));
    return true;
  } catch (error) {
    toastValidation("本地空间不足，换一张小一点的图片");
    return false;
  }
}

function removeCover(cardId) {
  try {
    window.localStorage.removeItem(coverStorageKey(cardId));
  } catch (error) {
    /* ignore */
  }
}

/** 把某个卡片的封面应用到 DOM；无封面时清掉内联样式，回落到主题默认渐变 */
function applyCoverTo(cardId) {
  const el = $(cardId);
  if (!el) {
    return;
  }
  const cover = readCover(cardId);
  if (!cover) {
    el.style.backgroundImage = "";
    el.style.backgroundSize = "";
    el.style.backgroundPosition = "";
    el.style.backgroundRepeat = "";
    el.classList.remove("zhz-cover-applied");
    return;
  }
  el.style.backgroundImage = cover.image;
  el.style.backgroundSize = cover.size || "cover";
  el.style.backgroundPosition = cover.position || "center";
  el.style.backgroundRepeat = cover.repeat || "no-repeat";
  el.classList.add("zhz-cover-applied");
}

/** 兼容旧调用点（renderAssetsHero 末尾），同时把首页 hero 的封面也应用上 */
function applyHeroBg() {
  COVER_CARD_IDS.forEach(applyCoverTo);
}

/** 用户自选背景图：等比缩到 1600px 内再转 JPEG（≤300KB），存当前 uid + 当前卡片的 key */
function onHeroBgPick(event, cardId) {
  const targetCard = cardId || "assets-hero";
  const file = event.target.files && event.target.files[0];
  if (!file) {
    return;
  }
  if (!/^image\//.test(file.type)) {
    toastValidation("请选择图片文件");
    return;
  }
  const reader = new FileReader();
  reader.onload = function () {
    const img = new Image();
    img.onload = function () {
      const maxWidth = 1600;
      const scale = Math.min(1, maxWidth / (img.width || maxWidth));
      const width = Math.max(1, Math.round((img.width || maxWidth) * scale));
      const height = Math.max(1, Math.round((img.height || 900) * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0, width, height);
      let dataUrl = "";
      // 单图 ≤~300KB：质量从 0.82 逐级下调，仍超限则友好提示、不写入
      [0.82, 0.68, 0.55].forEach(function (quality) {
        if (dataUrl && dataUrl.length <= 300 * 1024) {
          return;
        }
        try {
          dataUrl = canvas.toDataURL("image/jpeg", quality);
        } catch (error) {
          dataUrl = "";
        }
      });
      if (!dataUrl) {
        toastValidation("图片读取失败，换一张试试");
        return;
      }
      if (dataUrl.length > 300 * 1024) {
        toastValidation("图片太大（压缩后仍超过 300KB），换一张小一点的");
        return;
      }
      const cover = {
        v: 1, kind: "custom", id: "custom", name: "自定义图片",
        image: COVER_SCRIM + ', url("' + dataUrl + '")',
        size: "cover", position: "center", repeat: "no-repeat", ts: Date.now()
      };
      if (!writeCover(targetCard, cover)) {
        return;
      }
      applyCoverTo(targetCard);
      toast("封面已更新", "success");
      window.dispatchEvent(new CustomEvent("zhz:coverchange", {
        detail: { cardId: targetCard, cover: cover }
      }));
    };
    img.onerror = function () {
      toastValidation("图片读取失败，换一张试试");
    };
    img.src = String(reader.result || "");
  };
  reader.readAsDataURL(file);
  event.target.value = "";
}

/** 暴露给独立封面选择器 cover-picker-v023.js，避免在其它行改 script.js */
window.ZhzCoverStore = {
  uid: currentUserId,
  keyOf: coverStorageKey,
  read: readCover,
  write: writeCover,
  remove: removeCover,
  apply: applyHeroBg,
  applyCard: applyCoverTo,
  pick: onHeroBgPick
};

function updateEyeButton() {
  const btn = $("hero-eye-btn");
  if (!btn) {
    return;
  }
  btn.classList.toggle("is-off", state.amountHidden);
  btn.setAttribute("aria-label", state.amountHidden ? "显示金额" : "隐藏金额");
  btn.setAttribute("title", state.amountHidden ? "显示金额" : "隐藏金额");
}

/** 顶部净资产卡：总资产=正余额账户+待收借出；总负债=负余额账户+待还借入
 *  v0.14.0-TST：账户按「可用资金 + 持仓市值」计入，否则投资账户的钱等于没算进总资产。
 */
function renderAssetsHero() {
  let assets = 0;
  let liabilities = 0;
  (state.accounts || []).forEach(function (account) {
    const total = accountTotalValue(account);
    if (total >= 0) {
      assets += total;
    } else {
      liabilities += -total;
    }
  });
  const borrow = state.debtSummary ? state.debtSummary.borrow : 0;
  const lend = state.debtSummary ? state.debtSummary.lend : 0;
  assets += lend;
  liabilities += borrow;

  // v0.13.2：用户真正看得见的「总资产」是这张大数字（净资产），走数字滚动。
  // 注意 #asset-total 自 v0.10 起已被 .visually-hidden 隐藏、只作数据承载，
  // 给它做动画没人看得见，仍按原样直接写入。
  setAmountAnimated("asset-net", $("asset-net"), cents(assets - liabilities));
  if ($("asset-total")) {
    $("asset-total").textContent = assetMoney(cents(assets));
  }
  if ($("asset-liability")) {
    $("asset-liability").textContent = assetMoney(cents(liabilities));
  }
  // v0.13.2：借入 / 借出两张卡也走数字滚动
  setAmountAnimated("asset-borrow", $("asset-borrow"), cents(borrow));
  setAmountAnimated("asset-lend", $("asset-lend"), cents(lend));
  updateEyeButton();
  applyHeroBg();
}

/* ==================== 资产统计明细弹窗（旧版） ==================== */

const STAT_DETAIL_TITLES = {
  borrow: "借入明细",
  lend: "借出明细",
  pending: "待报销明细",
  done: "已报销明细",
};

/* v0.13.8：借入/借出/报销明细改为业务卡片，卡片上直接完成还款、报销、编辑、删除 */

function statStatusBadge(label, cls) {
  return '<span class="stat-status ' + cls + '">' + escapeHtml(label) + "</span>";
}

function statCardActionsHtml(buttons) {
  let html = "";
  buttons.forEach(function (item) {
    html +=
      '<button type="button" class="btn btn-sm ' +
      item.cls +
      '" data-stat-action="' +
      item.action +
      '" data-id="' +
      item.id +
      '">' +
      escapeHtml(item.label) +
      "</button>";
  });
  return '<div class="stat-card-actions">' + html + "</div>";
}

function debtStatCardHtml(debt) {
  const lend = debt.type === "lend";
  const paid = debt.status === "paid";
  const archived = Boolean(debt.archived);
  const remaining = Number(
    debt.remaining === undefined || debt.remaining === null
      ? debt.amount
      : debt.remaining
  );
  const repaid = Number(debt.repaid || 0);
  const overdue =
    !paid &&
    !!debt.due_date &&
    String(debt.due_date).slice(0, 10) < todayText();
  const badge = archived
    ? statStatusBadge("已归档", "is-settled")
    : paid
    ? statStatusBadge("已结清", "is-paid")
    : overdue
    ? statStatusBadge("已逾期", "is-overdue")
    : statStatusBadge("未结清", "is-unpaid");
  const buttons = [];
  if (archived) {
    buttons.push({
      action: "unarchive-debt",
      id: debt.id,
      label: "取消归档",
      cls: "btn-outline-secondary",
    });
  } else {
    if (!paid) {
      buttons.push({
        action: "repay",
        id: debt.id,
        label: lend ? "收款结清" : "还款结清",
        cls: "btn-primary",
      });
    }
    if (paid) {
      buttons.push({
        action: "archive-debt",
        id: debt.id,
        label: "归档",
        cls: "btn-outline-secondary",
      });
    }
    buttons.push({
      action: "edit-debt",
      id: debt.id,
      label: "编辑",
      cls: "btn-outline-secondary",
    });
  }
  buttons.push({
    action: "delete-debt",
    id: debt.id,
    label: "删除",
    cls: "btn-outline-danger",
  });
  return (
    '<div class="stat-card' +
    (paid || archived ? " is-settled" : "") +
    '">' +
    '<div class="stat-card-head">' +
    '<span class="stat-card-title">' +
    escapeHtml(debt.contact_name || "未命名联系人") +
    "</span>" +
    badge +
    "</div>" +
    '<div class="stat-card-meta">' +
    "<span>" +
    escapeHtml(String(debt.date || "").slice(0, 10) || "未记日期") +
    "</span>" +
    "<span>本金 " +
    money(debt.amount) +
    "</span>" +
    "<span>账户 " +
    escapeHtml(debt.account || "—") +
    "</span>" +
    "</div>" +
    '<div class="stat-card-money">' +
    '<span class="stat-card-remain">剩余 ' +
    money(cents(remaining)) +
    "</span>" +
    (repaid > 0
      ? '<span class="stat-card-repaid">已还 ' + money(repaid) + "</span>"
      : "") +
    "</div>" +
    statCardActionsHtml(buttons) +
    "</div>"
  );
}

function reimburseStatCardHtml(record, kind) {
  const total = Number(record.total_reimbursement || 0);
  const paid = Number(record.reimbursed_amount || 0);
  const remaining = Math.max(total - paid, 0);
  const archived = Boolean(record.reimburse_archived);
  const done = archived || kind === "done" || kind === "archived" || remaining <= 0;
  const badge = archived
    ? statStatusBadge("已归档", "is-settled")
    : done
    ? statStatusBadge("已报销", "is-paid")
    : statStatusBadge("待报销", "is-unpaid");
  const buttons = [];
  if (archived) {
    buttons.push({
      action: "unarchive-reimb",
      id: record.id,
      label: "取消归档",
      cls: "btn-outline-secondary",
    });
  } else if (!done) {
    buttons.push({
      action: "reimburse",
      id: record.id,
      label: "标记为已报销",
      cls: "btn-primary",
    });
  } else {
    buttons.push({
      action: "archive-reimb",
      id: record.id,
      label: "归档",
      cls: "btn-outline-secondary",
    });
  }
  buttons.push({
    action: "edit-record",
    id: record.id,
    label: "编辑",
    cls: "btn-outline-secondary",
  });
  buttons.push({
    action: "delete-record",
    id: record.id,
    label: "删除",
    cls: "btn-outline-danger",
  });
  return (
    '<div class="stat-card' +
    (done ? " is-settled" : "") +
    '">' +
    '<div class="stat-card-head">' +
    '<span class="stat-card-title">' +
    escapeHtml(record.note || record.category || "支出") +
    "</span>" +
    badge +
    "</div>" +
    '<div class="stat-card-meta">' +
    "<span>" +
    escapeHtml(String(record.date || "").slice(0, 10) || "未记日期") +
    "</span>" +
    "<span>报销人 " +
    escapeHtml(record.reimbursement_contact_name || "未填写") +
    "</span>" +
    "<span>总额 " +
    money(total) +
    "</span>" +
    "</div>" +
    '<div class="stat-card-money">' +
    '<span class="stat-card-remain">' +
    (done ? "已报销 " : "待报销 ") +
    money(cents(done ? paid : remaining)) +
    "</span>" +
    (done && total > paid
      ? '<span class="stat-card-repaid">未报 ' + money(cents(total - paid)) + "</span>"
      : "") +
    "</div>" +
    statCardActionsHtml(buttons) +
    "</div>"
  );
}

let statDetailKind = "borrow";
let statDetailReimbView = "pending";
let statDetailReimbCache = [];
let repayTarget = null;
let reimburseTarget = null;
let debtEditTarget = null;
let repayModalInstance = null;
let reimburseModalInstance = null;
let debtEditModalInstance = null;

function fillAccountSelect(select, selected) {
  if (!select) {
    return;
  }
  const accounts = state.accounts || [];
  let html = "";
  accounts.forEach(function (account) {
    html +=
      '<option value="' +
      escapeHtml(account.name) +
      '"' +
      (account.name === selected ? " selected" : "") +
      ">" +
      escapeHtml(account.name) +
      "</option>";
  });
  select.innerHTML = html || '<option value="">无可用账户</option>';
}

function openRepayModal(debt) {
  if (!debt) {
    return;
  }
  repayTarget = debt;
  const lend = debt.type === "lend";
  $("debt-repay-title").textContent = lend ? "收款结清" : "还款结清";
  $("repay-summary").innerHTML =
    escapeHtml(debt.contact_name || "未命名联系人") +
    " · 剩余待" +
    (lend ? "收 " : "还 ") +
    "<strong>" +
    money(cents(debt.remaining)) +
    "</strong>";
  $("repay-amount").value = cents(debt.remaining).toFixed(2);
  $("repay-date").value = todayText();
  fillAccountSelect($("repay-account"), debt.account);
  $("repay-hint").textContent = lend
    ? "确认后账户余额增加，并生成一条「借出收款」收入流水。"
    : "确认后账户余额扣减，并生成一条「借入还款」支出流水。";
  $("repay-confirm").textContent = lend ? "确认收款" : "确认还款";
  if (!repayModalInstance) {
    repayModalInstance = new window.bootstrap.Modal($("debt-repay-modal"));
  }
  repayModalInstance.show();
}

async function submitRepay() {
  if (!repayTarget) {
    return;
  }
  const amount = Number($("repay-amount").value);
  if (!(amount > 0)) {
    toastValidation("请输入大于 0 的金额");
    return;
  }
  const button = $("repay-confirm");
  setButtonBusy(button, true, "处理中…");
  try {
    const data = await api(
      "/api/debts/" + repayTarget.id + "/repay",
      jsonOptions("POST", {
        amount: amount,
        account: $("repay-account").value,
        date: $("repay-date").value,
      })
    );
    toast(data.message || "已处理", "success");
    if (repayModalInstance) {
      repayModalInstance.hide();
    }
    repayTarget = null;
    await refresh();
    await reopenStatDetail();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    setButtonBusy(button, false);
  }
}

function openReimburseModal(record) {
  if (!record) {
    return;
  }
  reimburseTarget = record;
  const total = Number(record.total_reimbursement || 0);
  const paid = Number(record.reimbursed_amount || 0);
  const remaining = Math.max(total - paid, 0);
  $("reimburse-summary").innerHTML =
    escapeHtml(record.note || record.category || "支出") +
    " · 待报销 <strong>" +
    money(cents(remaining)) +
    "</strong>";
  $("reimburse-amount").value = cents(remaining).toFixed(2);
  $("reimburse-date").value = todayText();
  fillAccountSelect($("reimburse-account"), "");
  if (!reimburseModalInstance) {
    reimburseModalInstance = new window.bootstrap.Modal($("reimburse-modal"));
  }
  reimburseModalInstance.show();
}

async function submitReimburse() {
  if (!reimburseTarget) {
    return;
  }
  const amount = Number($("reimburse-amount").value);
  const account = $("reimburse-account").value;
  if (!(amount > 0)) {
    toastValidation("请输入大于 0 的金额");
    return;
  }
  if (!account) {
    toastValidation("请选择入账账户");
    return;
  }
  const button = $("reimburse-confirm");
  setButtonBusy(button, true, "处理中…");
  try {
    const data = await api(
      "/api/records/" + reimburseTarget.id + "/reimburse",
      jsonOptions("POST", {
        amount: amount,
        account: account,
        date: $("reimburse-date").value,
      })
    );
    toast(data.message || "已标记报销", "success");
    if (reimburseModalInstance) {
      reimburseModalInstance.hide();
    }
    reimburseTarget = null;
    await refresh();
    await reopenStatDetail();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    setButtonBusy(button, false);
  }
}

function openDebtEditModal(debt) {
  if (!debt) {
    return;
  }
  debtEditTarget = debt;
  $("debt-edit-amount").value = cents(debt.amount).toFixed(2);
  $("debt-edit-due").value = debt.due_date ? String(debt.due_date).slice(0, 10) : "";
  fillAccountSelect($("debt-edit-account"), debt.account);
  if (!debtEditModalInstance) {
    debtEditModalInstance = new window.bootstrap.Modal($("debt-edit-modal"));
  }
  debtEditModalInstance.show();
}

async function submitDebtEdit() {
  if (!debtEditTarget) {
    return;
  }
  const amount = Number($("debt-edit-amount").value);
  if (!(amount > 0)) {
    toastValidation("本金必须大于 0");
    return;
  }
  const button = $("debt-edit-confirm");
  setButtonBusy(button, true, "保存中…");
  try {
    await api(
      "/api/debts/" + debtEditTarget.id,
      jsonOptions("PUT", {
        amount: amount,
        account: $("debt-edit-account").value,
        due_date: $("debt-edit-due").value,
      })
    );
    toast("借贷已更新，余额已同步", "success");
    if (debtEditModalInstance) {
      debtEditModalInstance.hide();
    }
    debtEditTarget = null;
    await refresh();
    await reopenStatDetail();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    setButtonBusy(button, false);
  }
}

/* ============================================================================
 * v0.16.2 借贷管理台账（对标木木记账 LoanManagerPage）
 * 汇总卡即切换器：待收（借出）/ 待还（借入）/ 已结清，默认按借出、借入分组展示；
 * 另有状态筛选（全部/未结清/已结清），与汇总卡切换组合生效。
 * 完全复用现有 /api/debts、debtStatCardHtml、openRepayModal、openDebtEditModal
 * ========================================================================== */
// grouped（默认，借出/借入分组）| lend | borrow | settled
let debtManagerType = "grouped";
let debtManagerStatus = "all";
let debtManagerCache = [];
let debtManagerArchived = [];
let debtManagerInstance = null;

async function loadDebtManager() {
  const list = $("debt-manager-list");
  if (!list) {
    return;
  }
  list.innerHTML =
    '<div class="sk-feed-row"><span class="sk-line" style="width:60%"></span></div>';
  let debts = [];
  try {
    const data = await api("/api/debts?archived=all");
    debts = data.debts || [];
  } catch (error) {
    debts = [];
  }
  debtManagerArchived = debts.filter(function (debt) { return Boolean(debt.archived); });
  debtManagerCache = debts.filter(function (debt) { return !debt.archived; });
  // 汇总按全局口径（不受下方列表筛选影响），让用户始终看到总账
  let lendOpen = 0;
  let borrowOpen = 0;
  let paidCount = 0;
  debts.forEach(function (debt) {
    const remain = Number(
      debt.remaining === undefined || debt.remaining === null
        ? debt.amount
        : debt.remaining
    );
    if (debt.status === "paid") {
      paidCount += 1;
      return;
    }
    if (debt.type === "lend") {
      lendOpen += remain;
    } else if (debt.type === "borrow") {
      borrowOpen += remain;
    }
  });
  if ($("debt-sum-lend")) {
    $("debt-sum-lend").textContent = money(cents(lendOpen));
  }
  if ($("debt-sum-borrow")) {
    $("debt-sum-borrow").textContent = money(cents(borrowOpen));
  }
  if ($("debt-sum-paid")) {
    $("debt-sum-paid").textContent = paidCount + " 笔";
  }
  const archChip = document.querySelector('.debt-filter-chip[data-debt-status="archived"]');
  if (archChip) {
    archChip.textContent = "已归档" + (debtManagerArchived.length ? " " + debtManagerArchived.length : "");
  }
  renderDebtManagerList();
}

function debtManagerMatches(debt) {
  if (debtManagerStatus === "archived") {
    if (!debt.archived) {
      return false;
    }
    if (debtManagerType === "lend" || debtManagerType === "borrow") {
      return debt.type === debtManagerType;
    }
    return true;
  }
  if (debt.archived) {
    return false;
  }
  if (debtManagerStatus !== "all" && debt.status !== debtManagerStatus) {
    return false;
  }
  if (debtManagerType === "lend" || debtManagerType === "borrow") {
    return debt.type === debtManagerType;
  }
  if (debtManagerType === "settled") {
    return debt.status === "paid";
  }
  return true; // grouped：借出 / 借入都保留，稍后按类型分组渲染
}

function debtManagerGroupHtml(title, key, rows) {
  const body = rows.length
    ? '<div class="debt-group-list">' + rows.map(debtStatCardHtml).join("") + "</div>"
    : '<div class="debt-group-empty">暂无' + title + "记录</div>";
  return (
    '<section class="debt-group" data-debt-group="' + key + '">' +
    '<h3 class="debt-group-title">' + title +
    '<span class="debt-group-count">' + rows.length + " 笔</span></h3>" + body + "</section>"
  );
}

function renderDebtManagerList() {
  const list = $("debt-manager-list");
  if (!list) {
    return;
  }
  const source = debtManagerStatus === "archived" ? debtManagerArchived : debtManagerCache;
  const rows = source.filter(debtManagerMatches);
  if (debtManagerType === "grouped") {
    if (!source.length) {
      list.innerHTML = emptyBlockHtml(
        debtManagerStatus === "archived"
          ? "还没有归档的借贷；已结清的借贷可在卡片上点「归档」收起来"
          : "还没有借贷记录；在「记一笔」里选「借贷」即可记录"
      );
      return;
    }
    if (!rows.length) {
      list.innerHTML = emptyBlockHtml("当前筛选下没有借贷记录");
      return;
    }
    if (debtManagerStatus === "archived") {
      list.innerHTML = debtManagerGroupHtml("已归档", "archived", rows);
      return;
    }
    list.innerHTML =
      debtManagerGroupHtml("借出", "lend", rows.filter(function (d) { return d.type === "lend"; })) +
      debtManagerGroupHtml("借入", "borrow", rows.filter(function (d) { return d.type === "borrow"; }));
    return;
  }
  if (!rows.length) {
    list.innerHTML = emptyBlockHtml(
      source.length
        ? "当前筛选下没有借贷记录"
        : (debtManagerStatus === "archived"
          ? "还没有归档的借贷；已结清的借贷可在卡片上点「归档」收起来"
          : "还没有借贷记录；在「记一笔」里选「借贷」即可记录")
    );
    return;
  }
  const labels = { lend: "借出", borrow: "借入", settled: "已结清", archived: "已归档" };
  list.innerHTML = debtManagerGroupHtml(labels[debtManagerType] || "借贷", debtManagerType, rows);
}

function syncDebtManagerFilterUi() {
  const summary = $("debt-summary");
  if (summary) {
    Array.prototype.forEach.call(
      summary.querySelectorAll("[data-debt-type]"),
      function (card) {
        const active = card.getAttribute("data-debt-type") === debtManagerType;
        card.classList.toggle("is-active", active);
        card.setAttribute("aria-pressed", active ? "true" : "false");
      }
    );
  }
  // 手机端子页会把弹窗内容搬出 #debt-manager-modal，这里改为全局查筛选 chip
  Array.prototype.forEach.call(
    document.querySelectorAll(".debt-filter-chip[data-debt-status]"),
    function (chip) {
      chip.classList.toggle(
        "active",
        chip.getAttribute("data-debt-status") === debtManagerStatus
      );
    }
  );
}

function openDebtManager() {
  const el = $("debt-manager-modal");
  if (!el || !window.bootstrap) {
    return;
  }
  if (!debtManagerInstance) {
    debtManagerInstance = new window.bootstrap.Modal(el);
  }
  // 每次打开回到默认视图：借出 / 借入分组，状态不限
  debtManagerType = "grouped";
  debtManagerStatus = "all";
  syncDebtManagerFilterUi();
  loadDebtManager();
  debtManagerInstance.show();
}

async function onDebtManagerAction(action, id) {
  const debt = debtManagerCache.find(function (item) {
    return Number(item.id) === Number(id);
  });
  if (action === "repay") {
    if (debt) {
      openRepayModal(debt);
    }
    return;
  }
  if (action === "edit-debt") {
    if (debt) {
      openDebtEditModal(debt);
    }
    return;
  }
  if (action === "archive-debt" || action === "unarchive-debt") {
    const archived = action === "archive-debt";
    try {
      await api("/api/debts/" + id + (archived ? "/archive" : "/unarchive"), { method: "POST" });
      toast(archived ? "已归档" : "已取消归档", "success");
      await loadDebtManager();
    } catch (error) {
      toast(error.message, "error");
    }
    return;
  }
  if (action === "delete-debt") {
    if (!askConfirm("debtmgr-" + id, "删除这条借贷？关联账户余额会一起回退")) {
      return;
    }
    try {
      await api("/api/debts/" + id, { method: "DELETE" });
      toast("借贷记录已删除，余额已回滚", "success");
      await refresh();
      await loadDebtManager();
    } catch (error) {
      toast(error.message, "error");
    }
  }
}

/* ============================================================================
 * v0.16.3 定存管理（FixedDeposit）：本金/利率/存期/到期日 + 自动算预计利息
 * 后端 /api/fixed-deposits，表 fixed_deposits（纯新增，不动 records/accounts）
 * 取出只改本表状态，不自动生成账务流水，避免污染账本
 * ========================================================================== */
let fdCache = [];
let fdInstance = null;

const FD_STATUS_LABEL = { active: "存续中", matured: "已到期", withdrawn: "已取出" };

async function loadFixedDeposits() {
  const list = $("fd-list");
  if (!list) {
    return;
  }
  list.innerHTML =
    '<div class="sk-feed-row"><span class="sk-line" style="width:60%"></span></div>';
  let deposits = [];
  try {
    const data = await api("/api/fixed-deposits");
    deposits = data.deposits || [];
  } catch (error) {
    deposits = [];
  }
  fdCache = deposits;
  let principal = 0;
  let interest = 0;
  let matured = 0;
  deposits.forEach(function (d) {
    if (d.status === "active") {
      principal += Number(d.principal || 0);
      interest += Number(d.interest || 0);
      if (typeof d.days_left === "number" && d.days_left <= 0) {
        matured += 1;
      }
    } else if (d.status === "matured") {
      matured += 1;
    }
  });
  if ($("fd-sum-principal")) {
    $("fd-sum-principal").textContent = money(cents(principal));
  }
  if ($("fd-sum-interest")) {
    $("fd-sum-interest").textContent = money(cents(interest));
  }
  if ($("fd-sum-matured")) {
    $("fd-sum-matured").textContent = matured + " 笔";
  }
  renderFixedDepositList();
}

function fdCardHtml(d) {
  const st = d.status || "active";
  const daysLeft = typeof d.days_left === "number" ? d.days_left : null;
  const overdue = st === "active" && daysLeft !== null && daysLeft <= 0;
  const soon = st === "active" && daysLeft !== null && daysLeft > 0 && daysLeft <= 30;
  let badgeText = FD_STATUS_LABEL[st] || st;
  let badgeCls = "is-unpaid";
  if (st === "withdrawn") {
    badgeCls = "is-paid";
  } else if (st === "matured" || overdue) {
    badgeText = "已到期";
    badgeCls = "is-overdue";
  } else if (soon) {
    badgeText = "即将到期";
    badgeCls = "is-overdue";
  }
  const dayText =
    st === "active" && daysLeft !== null
      ? daysLeft > 0
        ? "还剩 " + daysLeft + " 天到期"
        : "已过期 " + Math.abs(daysLeft) + " 天"
      : "";
  const meta =
    '<div class="stat-card-meta">' +
    "<span>年利率 " +
    escapeHtml(String(d.annual_rate)) +
    "%</span>" +
    "<span>存期 " +
    escapeHtml(String(d.term_months)) +
    " 个月</span>" +
    "<span>" +
    escapeHtml(String(d.start_date || "").slice(0, 10)) +
    " → " +
    escapeHtml(String(d.maturity_date || "").slice(0, 10)) +
    "</span>" +
    "</div>";
  const moneyRow =
    '<div class="stat-card-money">' +
    '<span class="stat-card-remain">本金 ' +
    money(cents(d.principal)) +
    "</span>" +
    '<span class="stat-card-repaid">预计利息 ' +
    money(cents(d.interest)) +
    "</span>" +
    "</div>";
  const sub =
    dayText || d.account
      ? '<div class="fd-dayleft">' +
        escapeHtml(
          [dayText, d.account ? "账户 " + d.account : "", d.remark || ""]
            .filter(Boolean)
            .join(" · ")
        ) +
        "</div>"
      : "";
  const actions =
    '<div class="stat-card-actions">' +
    '<button type="button" class="btn btn-sm btn-outline-secondary" data-fd-edit="' +
    d.id +
    '">编辑</button>' +
    (st !== "withdrawn"
      ? '<button type="button" class="btn btn-sm btn-outline-primary" data-fd-status="' +
        d.id +
        '">标记取出</button>'
      : "") +
    '<button type="button" class="btn btn-sm btn-outline-danger" data-fd-del="' +
    d.id +
    '">删除</button>' +
    "</div>";
  return (
    '<div class="stat-card' +
    (st !== "active" ? " is-settled" : "") +
    '">' +
    '<div class="stat-card-head">' +
    '<span class="stat-card-title">' +
    escapeHtml(d.name || "未命名定存") +
    "</span>" +
    statStatusBadge(badgeText, badgeCls) +
    "</div>" +
    meta +
    moneyRow +
    sub +
    actions +
    "</div>"
  );
}

function renderFixedDepositList() {
  const list = $("fd-list");
  if (!list) {
    return;
  }
  if (!fdCache.length) {
    list.innerHTML = emptyBlockHtml(
      "还没有定存记录，点右上角「+ 新增定存」把定期存款记下来"
    );
    return;
  }
  list.innerHTML = fdCache.map(fdCardHtml).join("");
}

function updateFdHint() {
  const hint = $("fd-form-hint");
  if (!hint) {
    return;
  }
  const p = Number(($("fd-principal") || {}).value || 0);
  const r = Number(($("fd-rate") || {}).value || 0);
  const t = Number(($("fd-term") || {}).value || 0);
  if (p > 0 && r >= 0 && t > 0) {
    const interest = Math.round((p * r) / 100 * (t / 12) * 100) / 100;
    hint.textContent =
      "预计利息 " +
      money(cents(interest)) +
      "，到期本息合计 " +
      money(cents(p + interest)) +
      "。";
  } else {
    hint.textContent = "预计利息按「本金 × 年利率 ÷ 100 × 存期月 ÷ 12」自动计算。";
  }
}

function openFdForm(deposit) {
  const form = $("fd-form");
  if (!form) {
    return;
  }
  form.hidden = false;
  $("fd-id").value = deposit ? deposit.id : "";
  $("fd-name").value = deposit ? deposit.name || "" : "";
  $("fd-principal").value = deposit ? String(deposit.principal) : "";
  $("fd-rate").value = deposit ? String(deposit.annual_rate) : "";
  $("fd-term").value = deposit ? String(deposit.term_months) : "";
  $("fd-start").value = deposit
    ? String(deposit.start_date || "").slice(0, 10)
    : todayText();
  $("fd-maturity").value = deposit
    ? String(deposit.maturity_date || "").slice(0, 10)
    : "";
  $("fd-account").value = deposit ? deposit.account || "" : "";
  $("fd-remark").value = deposit ? deposit.remark || "" : "";
  updateFdHint();
  try {
    form.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (error) {
    /* 老内核不支持平滑滚动，忽略 */
  }
  if ($("fd-principal")) {
    $("fd-principal").focus();
  }
}

function closeFdForm() {
  const form = $("fd-form");
  if (form) {
    form.hidden = true;
  }
}

async function submitFdForm(event) {
  if (event) {
    event.preventDefault();
  }
  const id = ($("fd-id") || {}).value || "";
  const payload = {
    name: (($("fd-name") || {}).value || "").trim(),
    principal: Number((($("fd-principal") || {}).value || "") || 0),
    annual_rate: Number((($("fd-rate") || {}).value || "") || 0),
    term_months: Number((($("fd-term") || {}).value || "") || 0),
    start_date: ($("fd-start") || {}).value || "",
    maturity_date: ($("fd-maturity") || {}).value || "",
    account: (($("fd-account") || {}).value || "").trim(),
    remark: (($("fd-remark") || {}).value || "").trim(),
  };
  if (!(payload.principal > 0)) {
    toastValidation("本金必须大于 0");
    return;
  }
  if (!(payload.term_months > 0)) {
    toastValidation("存期必须大于 0 个月");
    return;
  }
  if (!payload.start_date || !payload.maturity_date) {
    toastValidation("请填写起存日与到期日");
    return;
  }
  const button = $("fd-save-btn");
  setButtonBusy(button, true, "保存中…");
  try {
    if (id) {
      await api("/api/fixed-deposits/" + id, jsonOptions("PUT", payload));
      toast("定存已更新", "success");
    } else {
      await api("/api/fixed-deposits", jsonOptions("POST", payload));
      toast("定存已添加", "success");
    }
    closeFdForm();
    await loadFixedDeposits();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    setButtonBusy(button, false);
  }
}

async function markFdWithdrawn(id) {
  if (
    !askConfirm(
      "fd-withdraw-" + id,
      "标记为已取出？本金与利息请记得记入账户（本功能不自动生成流水）"
    )
  ) {
    return;
  }
  try {
    await api("/api/fixed-deposits/" + id, jsonOptions("PUT", { status: "withdrawn" }));
    toast("已标记为取出", "success");
    await loadFixedDeposits();
  } catch (error) {
    toast(error.message, "error");
  }
}

async function deleteFd(id) {
  if (!askConfirm("fd-del-" + id, "删除这条定存记录？不会影响已记的账目")) {
    return;
  }
  try {
    await api("/api/fixed-deposits/" + id, { method: "DELETE" });
    toast("已删除", "success");
    await loadFixedDeposits();
  } catch (error) {
    toast(error.message, "error");
  }
}

function openFixedDeposit() {
  const el = $("fixed-deposit-modal");
  if (!el || !window.bootstrap) {
    return;
  }
  if (!fdInstance) {
    fdInstance = new window.bootstrap.Modal(el);
  }
  closeFdForm();
  loadFixedDeposits();
  fdInstance.show();
}

/* ============================================================================
 * v0.16.5 投资总览（InvestOverview）：在「我的」页一眼看全所有投资账户
 * 后端 /api/invest/overview 已把市值 / 成本 / 盈亏算好下发，前端只负责呈现，
 * 不做任何二次计算（与资产页 invest-v0133.js 的口径保持一致）。
 * 盈亏配色沿用项目约定 is-up（涨/赚，红）/ is-down（跌/亏，绿）。
 * ========================================================================== */
let ioInstance = null;

/** 盈亏语义 class：只返回 is-up / is-down / 空串，绝不返回其它色名 */
function ioPlClass(value) {
  const n = Number(value || 0);
  if (n > 0) {
    return "is-up";
  }
  if (n < 0) {
    return "is-down";
  }
  return "";
}

/** 带符号金额：+¥1,234.00 / -¥1,234.00 / ¥0.00 */
function ioSignedMoney(value) {
  const n = cents(value);
  return n > 0 ? "+" + money(n) : money(n);
}

/** 带符号百分比：+1.23% / -1.23% / 0.00% */
function ioPercentText(value) {
  const n = Number(value || 0);
  let sign = "";
  if (n > 0) {
    sign = "+";
  } else if (n < 0) {
    sign = "-";
  }
  return sign + Math.abs(n).toFixed(2) + "%";
}

/** 单价 / 份额：去掉多余 0，最多 4 位小数 */
function ioNumText(value) {
  const n = Number(value || 0);
  if (!isFinite(n)) {
    return "0";
  }
  return String(Math.round(n * 10000) / 10000);
}

function ioAccountRowHtml(item) {
  const count = Number(item.holdings_count || 0);
  const plClass = ioPlClass(item.pl);
  const plText =
    plClass === ""
      ? money(cents(item.pl))
      : ioSignedMoney(item.pl) + " / " + ioPercentText(item.pl_percent);
  return (
    '<div class="io-account-row">' +
    '<span class="io-account-name">' +
    escapeHtml(item.name) +
    "</span>" +
    '<span class="io-account-count">' +
    escapeHtml(String(count)) +
    " 个持仓</span>" +
    '<span class="io-account-mv">' +
    money(cents(item.market_value)) +
    "</span>" +
    '<span class="io-account-pl ' +
    plClass +
    '">' +
    plText +
    "</span>" +
    "</div>"
  );
}

function ioHoldingRowHtml(item) {
  const plClass = ioPlClass(item.pl);
  const plText =
    plClass === ""
      ? money(cents(item.pl))
      : ioSignedMoney(item.pl) + " / " + ioPercentText(item.pl_percent);
  const place = item.platform
    ? escapeHtml(item.account) + " · " + escapeHtml(item.platform)
    : escapeHtml(item.account);
  const ticker = item.ticker
    ? '<span class="io-holding-ticker">' + escapeHtml(item.ticker) + "</span>"
    : "";
  // 现价来自行情则标「现价」，回落成本价时标「成本价参考」，不骗用户
  const priceLabel = item.price_source === "market" ? "现价" : "现价(成本参考)";
  return (
    '<div class="io-holding-row">' +
    '<div class="io-holding-head">' +
    '<span class="io-holding-name">' +
    escapeHtml(item.name) +
    ticker +
    "</span>" +
    '<span class="io-holding-pl ' +
    plClass +
    '">' +
    plText +
    "</span>" +
    "</div>" +
    '<div class="io-holding-where">' +
    place +
    "</div>" +
    '<div class="io-holding-grid">' +
    '<span class="io-kv"><em>份额</em><b>' +
    escapeHtml(ioNumText(item.shares)) +
    "</b></span>" +
    '<span class="io-kv"><em>成本价</em><b>' +
    escapeHtml(ioNumText(item.cost_price)) +
    "</b></span>" +
    '<span class="io-kv"><em>' +
    priceLabel +
    "</em><b>" +
    escapeHtml(ioNumText(item.current_price)) +
    "</b></span>" +
    '<span class="io-kv"><em>市值</em><b>' +
    money(cents(item.market_value)) +
    "</b></span>" +
    "</div>" +
    "</div>"
  );
}

function renderInvestOverview(data) {
  const accountsBox = $("invest-overview-accounts");
  const holdingsBox = $("invest-overview-holdings");
  if (!accountsBox || !holdingsBox) {
    return;
  }
  const accounts = (data && data.accounts) || [];
  const holdings = (data && data.holdings) || [];
  const marketAvailable = !!(data && data.market_available);

  if ($("io-sum-market-value")) {
    $("io-sum-market-value").textContent = money(cents(data && data.total_market_value));
  }
  if ($("io-sum-cost")) {
    $("io-sum-cost").textContent = money(cents(data && data.total_cost));
  }

  // 没同步过行情时「盈亏」恒等于 0，那是凑出来的数字，必须显示「—」
  const totalPlEl = $("io-sum-total-pl");
  if (totalPlEl) {
    totalPlEl.classList.remove("is-up", "is-down");
    if (marketAvailable) {
      totalPlEl.textContent = ioSignedMoney(data.total_pl);
      const cls = ioPlClass(data.total_pl);
      if (cls) {
        totalPlEl.classList.add(cls);
      }
    } else {
      totalPlEl.textContent = "—";
    }
  }
  const dayPlEl = $("io-sum-day-pl");
  if (dayPlEl) {
    dayPlEl.classList.remove("is-up", "is-down");
    const dayAvailable = marketAvailable && !!(data && Number(data.day_pl));
    if (dayAvailable) {
      dayPlEl.textContent = ioSignedMoney(data.day_pl);
      const cls = ioPlClass(data.day_pl);
      if (cls) {
        dayPlEl.classList.add(cls);
      }
    } else {
      dayPlEl.textContent = "—";
    }
  }

  const note = $("invest-overview-note");
  if (note) {
    // 一个持仓都没有时「还没同步行情」这句话是废话，只在有持仓时提示
    if (marketAvailable || !holdings.length) {
      note.hidden = true;
      note.textContent = "";
    } else {
      note.hidden = false;
      note.textContent =
        "这些持仓还没同步过行情价，盈亏暂按成本价估算为 0；可到资产页的投资账户点「同步行情」后再来看。";
    }
  }

  accountsBox.innerHTML = accounts.length
    ? accounts.map(ioAccountRowHtml).join("")
    : emptyBlockHtml("还没有投资账户；先在资产页把账户类型设为「投资」，再新建平台与持仓");
  holdingsBox.innerHTML = holdings.length
    ? holdings.map(ioHoldingRowHtml).join("")
    : emptyBlockHtml("还没有投资持仓；先在资产页选中投资账户并新建持仓");

  // 「我的」页卡片上的提示同步刷新，让用户不点开也能看到总市值
  const hint = $("invest-overview-hint");
  if (hint) {
    if (!accounts.length) {
      hint.textContent = "基金、股票、黄金各账户的市值与盈亏，一眼看全。";
    } else {
      let text =
        "共 " +
        accounts.length +
        " 个投资账户、市值 " +
        money(cents(data && data.total_market_value));
      if (marketAvailable) {
        text += "，盈亏 " + ioSignedMoney(data.total_pl);
      }
      hint.textContent = text;
    }
  }
}

async function loadInvestOverview() {
  const accountsBox = $("invest-overview-accounts");
  const holdingsBox = $("invest-overview-holdings");
  if (!accountsBox || !holdingsBox) {
    return;
  }
  accountsBox.innerHTML =
    '<div class="sk-feed-row"><span class="sk-line" style="width:60%"></span></div>';
  holdingsBox.innerHTML =
    '<div class="sk-feed-row"><span class="sk-line" style="width:80%"></span></div>';
  try {
    const data = await api("/api/invest/overview");
    renderInvestOverview(data || {});
  } catch (error) {
    accountsBox.innerHTML = "";
    holdingsBox.innerHTML = emptyBlockHtml(
      "投资总览加载失败，请稍后重试"
    );
    toast(error && error.message ? error.message : "投资总览加载失败，请稍后重试", "error");
  }
}

function openInvestOverview() {
  const el = $("invest-overview-modal");
  if (!el || !window.bootstrap) {
    return;
  }
  if (!ioInstance) {
    ioInstance = new window.bootstrap.Modal(el);
  }
  loadInvestOverview();
  ioInstance.show();
}

/* ============================================================================
 * v0.16.4 发票管理（Invoice）：抬头 / 金额 / 发票号 / 税号 / 类别 / 归档
 * 后端 /api/invoices，表 invoices（纯新增，不动 records/accounts）
 * 归档只改 invoices.status，不自动生成账务流水，避免污染账本
 * ========================================================================== */
let invCache = [];
let invInstance = null;

const INV_STATUS_LABEL = { active: "在册", archived: "已归档" };

async function loadInvoices() {
  const list = $("inv-list");
  if (!list) {
    return;
  }
  list.innerHTML =
    '<div class="sk-feed-row"><span class="sk-line" style="width:60%"></span></div>';
  let invoices = [];
  try {
    const data = await api("/api/invoices");
    invoices = data.invoices || [];
  } catch (error) {
    invoices = [];
  }
  invCache = invoices;
  const thisMonth = todayText().slice(0, 7);
  let monthAmount = 0;
  let archived = 0;
  invoices.forEach(function (item) {
    if (String(item.invoice_date || "").slice(0, 7) === thisMonth) {
      monthAmount += Number(item.amount || 0);
    }
    if (item.status === "archived") {
      archived += 1;
    }
  });
  if ($("inv-sum-month")) {
    $("inv-sum-month").textContent = money(cents(monthAmount));
  }
  if ($("inv-sum-count")) {
    $("inv-sum-count").textContent = invoices.length + " 张";
  }
  if ($("inv-sum-archived")) {
    $("inv-sum-archived").textContent = archived + " 笔";
  }
  renderInvoiceList();
}

function invCardHtml(item) {
  const st = item.status || "active";
  const isArchived = st === "archived";
  const badge = statStatusBadge(
    INV_STATUS_LABEL[st] || st,
    isArchived ? "is-paid" : "is-unpaid"
  );
  const meta =
    '<div class="stat-card-meta">' +
    "<span>" +
    escapeHtml(String(item.invoice_date || "").slice(0, 10) || "未填日期") +
    "</span>" +
    (item.category ? "<span>" + escapeHtml(item.category) + "</span>" : "") +
    (item.invoice_no ? "<span>票号 " + escapeHtml(item.invoice_no) + "</span>" : "") +
    "</div>";
  const moneyRow =
    '<div class="stat-card-money">' +
    '<span class="stat-card-remain">金额 ' +
    money(cents(item.amount)) +
    "</span>" +
    "</div>";
  const extraParts = [];
  if (item.tax_no) {
    extraParts.push("税号 " + item.tax_no);
  }
  if (item.account) {
    extraParts.push("账户 " + item.account);
  }
  if (item.remark) {
    extraParts.push(item.remark);
  }
  const extra = extraParts.length
    ? '<div class="inv-extra">' + escapeHtml(extraParts.join(" · ")) + "</div>"
    : "";
  const image = item.image_path
    ? '<div class="inv-thumb-row"><img class="inv-thumb" src="' +
      escapeHtml(item.image_path) +
      '" alt="发票图片" loading="lazy" data-inv-image="' +
      escapeHtml(item.image_path) +
      '"></div>'
    : "";
  const actions =
    '<div class="stat-card-actions">' +
    '<button type="button" class="btn btn-sm btn-outline-secondary" data-inv-edit="' +
    item.id +
    '">编辑</button>' +
    (isArchived
      ? '<button type="button" class="btn btn-sm btn-outline-primary" data-inv-restore="' +
        item.id +
        '">取消归档</button>'
      : '<button type="button" class="btn btn-sm btn-outline-primary" data-inv-archive="' +
        item.id +
        '">归档</button>') +
    '<button type="button" class="btn btn-sm btn-outline-danger" data-inv-del="' +
    item.id +
    '">删除</button>' +
    "</div>";
  return (
    '<div class="stat-card' +
    (isArchived ? " is-settled" : "") +
    '">' +
    '<div class="stat-card-head">' +
    '<span class="stat-card-title">' +
    escapeHtml(item.title || "未命名发票") +
    "</span>" +
    badge +
    "</div>" +
    meta +
    moneyRow +
    extra +
    image +
    actions +
    "</div>"
  );
}

function renderInvoiceList() {
  const list = $("inv-list");
  if (!list) {
    return;
  }
  if (!invCache.length) {
    list.innerHTML = emptyBlockHtml(
      "还没有发票记录，点右上角「+ 新增发票」把报销凭证记下来"
    );
    return;
  }
  list.innerHTML = invCache.map(invCardHtml).join("");
}

function renderInvImagePreview(path) {
  const safePath = String(path || "").trim();
  const hidden = $("inv-image-path");
  const preview = $("inv-image-preview");
  const name = $("inv-image-name");
  const clear = $("inv-image-clear");
  if (hidden) {
    hidden.value = safePath;
  }
  if (preview) {
    if (safePath) {
      preview.src = safePath;
      preview.hidden = false;
    } else {
      preview.removeAttribute("src");
      preview.hidden = true;
    }
  }
  if (name) {
    name.textContent = safePath ? "已上传" : "未上传";
  }
  if (clear) {
    clear.hidden = !safePath;
  }
}

async function uploadInvImage(file) {
  if (!file) {
    return;
  }
  if (file.size > 5 * 1024 * 1024) {
    toastValidation("发票图片不能超过 5MB");
    return;
  }
  const form = new FormData();
  form.append("file", file);
  const pick = $("inv-image-pick");
  if (pick) {
    pick.disabled = true;
    pick.textContent = "上传中…";
  }
  try {
    const data = await api("/api/upload", { method: "POST", body: form }, 30000);
    if (!data || !data.url) {
      throw new Error("图片上传失败");
    }
    renderInvImagePreview(data.url);
    toast("发票图片已上传", "success");
  } catch (error) {
    toast(error.message || "图片上传失败", "error");
  } finally {
    if (pick) {
      pick.disabled = false;
      pick.textContent = "上传图片";
    }
    const input = $("inv-image-input");
    if (input) {
      input.value = "";
    }
  }
}

function openInvForm(invoice) {
  const form = $("inv-form");
  if (!form) {
    return;
  }
  form.hidden = false;
  $("inv-id").value = invoice ? invoice.id : "";
  $("inv-title").value = invoice ? invoice.title || "" : "";
  $("inv-amount").value = invoice ? String(invoice.amount) : "";
  $("inv-date").value = invoice
    ? String(invoice.invoice_date || "").slice(0, 10)
    : todayText();
  $("inv-category").value = invoice ? invoice.category || "" : "";
  $("inv-no").value = invoice ? invoice.invoice_no || "" : "";
  $("inv-tax").value = invoice ? invoice.tax_no || "" : "";
  $("inv-account").value = invoice ? invoice.account || "" : "";
  $("inv-remark").value = invoice ? invoice.remark || "" : "";
  const imageInput = $("inv-image-input");
  if (imageInput) {
    imageInput.value = "";
  }
  renderInvImagePreview(invoice ? invoice.image_path || "" : "");
  try {
    form.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (error) {
    /* 老内核不支持平滑滚动，忽略 */
  }
  if ($("inv-title")) {
    $("inv-title").focus();
  }
}

function closeInvForm() {
  const form = $("inv-form");
  if (form) {
    form.hidden = true;
  }
}

async function submitInvForm(event) {
  if (event) {
    event.preventDefault();
  }
  const id = ($("inv-id") || {}).value || "";
  const payload = {
    title: (($("inv-title") || {}).value || "").trim(),
    amount: Number((($("inv-amount") || {}).value || "") || 0),
    invoice_date: ($("inv-date") || {}).value || "",
    category: (($("inv-category") || {}).value || "").trim(),
    invoice_no: (($("inv-no") || {}).value || "").trim(),
    tax_no: (($("inv-tax") || {}).value || "").trim(),
    account: (($("inv-account") || {}).value || "").trim(),
    remark: (($("inv-remark") || {}).value || "").trim(),
    image_path: (($("inv-image-path") || {}).value || "").trim(),
  };
  if (!payload.title) {
    toastValidation("请填写发票抬头");
    return;
  }
  if (!(payload.amount > 0)) {
    toastValidation("发票金额必须大于 0");
    return;
  }
  if (!payload.invoice_date) {
    toastValidation("请填写开票日期");
    return;
  }
  const button = $("inv-save-btn");
  setButtonBusy(button, true, "保存中…");
  try {
    if (id) {
      await api("/api/invoices/" + id, jsonOptions("PUT", payload));
      toast("发票已更新", "success");
    } else {
      await api("/api/invoices", jsonOptions("POST", payload));
      toast("发票已添加", "success");
    }
    closeInvForm();
    await loadInvoices();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    setButtonBusy(button, false);
  }
}

async function archiveInvoice(id) {
  if (!askConfirm("inv-archive-" + id, "归档这张发票？标记为已报销，记录仍保留")) {
    return;
  }
  try {
    await api("/api/invoices/" + id, jsonOptions("PUT", { status: "archived" }));
    toast("已归档", "success");
    await loadInvoices();
  } catch (error) {
    toast(error.message, "error");
  }
}

async function restoreInvoice(id) {
  try {
    await api("/api/invoices/" + id, jsonOptions("PUT", { status: "active" }));
    toast("已取消归档", "success");
    await loadInvoices();
  } catch (error) {
    toast(error.message, "error");
  }
}

async function deleteInvoice(id) {
  if (!askConfirm("inv-del-" + id, "删除这张发票？不会影响已记的账目")) {
    return;
  }
  try {
    await api("/api/invoices/" + id, { method: "DELETE" });
    toast("已删除", "success");
    await loadInvoices();
  } catch (error) {
    toast(error.message, "error");
  }
}

function openInvoiceModal() {
  const el = $("invoice-modal");
  if (!el || !window.bootstrap) {
    return;
  }
  if (!invInstance) {
    invInstance = new window.bootstrap.Modal(el);
  }
  closeInvForm();
  loadInvoices();
  invInstance.show();
}

async function reopenStatDetail() {
  if (!statDetailModal || !$("stat-detail-modal").classList.contains("show")) {
    return;
  }
  await openStatDetail(statDetailKind, true);
}

async function onStatDetailAction(action, id) {
  if (action === "repay" || action === "edit-debt") {
    const data = await api("/api/debts");
    const debt = (data.debts || []).find(function (item) {
      return Number(item.id) === Number(id);
    });
    if (!debt) {
      toastValidation("借贷记录不存在");
      return;
    }
    if (action === "repay") {
      openRepayModal(debt);
    } else {
      openDebtEditModal(debt);
    }
    return;
  }
  if (action === "archive-debt" || action === "unarchive-debt") {
    const archived = action === "archive-debt";
    try {
      await api("/api/debts/" + id + (archived ? "/archive" : "/unarchive"), { method: "POST" });
      toast(archived ? "已归档" : "已取消归档", "success");
      await reopenStatDetail();
    } catch (error) {
      toast(error.message, "error");
    }
    return;
  }
  if (action === "archive-reimb" || action === "unarchive-reimb") {
    const archived = action === "archive-reimb";
    try {
      await api("/api/biz/reimbursements/" + id + (archived ? "/archive" : "/unarchive"), { method: "POST" });
      toast(archived ? "已归档" : "已取消归档", "success");
      await refresh();
      await reopenStatDetail();
    } catch (error) {
      toast(error.message, "error");
    }
    return;
  }
  if (action === "delete-debt") {
    if (!askConfirm("stat-debt-" + id, "删除这条借贷？账户余额会一起回退")) {
      return;
    }
    try {
      await api("/api/debts/" + id, { method: "DELETE" });
      toast("借贷记录已删除，余额已回滚", "success");
      await refresh();
      await reopenStatDetail();
    } catch (error) {
      toast(error.message, "error");
    }
    return;
  }
  const record =
    findRecordById(id) ||
    statDetailReimbCache.find(function (item) { return Number(item.id) === Number(id); });
  if (action === "reimburse") {
    openReimburseModal(record);
    return;
  }
  if (action === "edit-record") {
    if (record) {
      hideModalSafe(statDetailModal, $("stat-detail-modal"));
      openRecordModal({ record: record });
    }
    return;
  }
  if (action === "delete-record") {
    if (!askConfirm("stat-record-" + id, "删除这条账目？会移入回收站并回滚余额")) {
      return;
    }
    try {
      await removeRecord(id);
      await refresh();
      await reopenStatDetail();
    } catch (error) {
      toast(error.message, "error");
    }
  }
}

let statDetailRequest = 0;
async function openStatDetail(kind, keepView) {
  const request = ++statDetailRequest;
  const modalEl = $("stat-detail-modal");
  const list = $("stat-detail-list");
  if (!modalEl || !list) {
    return;
  }
  statDetailKind = kind;
  const reimbMode = kind === "pending" || kind === "done" || kind === "archived";
  const add = $("asset-debt-add"), tabs = $("asset-detail-switch");
  add.hidden = tabs.hidden = reimbMode;
  $("asset-detail-summary").hidden = true;
  if (!reimbMode) {
    tabs.querySelectorAll("button").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.statView === kind)));
    tabs.onclick = event => { const button = event.target.closest("[data-stat-view]"); if (button) openStatDetail(button.dataset.statView); };
    add.textContent = kind === "borrow" ? "＋ 添加借入" : "＋ 添加借出";
    add.onclick = () => {
      modalEl.addEventListener("hidden.bs.modal", () => openRecordModal({ debtDirection: kind }), { once: true });
      hideModalSafe(statDetailModal, modalEl);
    };
  }
  if (reimbMode && !keepView) {
    statDetailReimbView = kind === "archived" ? "archived" : kind;
  }
  const filterBar = $("stat-detail-filters");
  if (filterBar) {
    filterBar.hidden = !reimbMode;
    Array.prototype.forEach.call(filterBar.querySelectorAll("[data-reimb-view]"), function (chip) {
      chip.classList.toggle("active", chip.getAttribute("data-reimb-view") === statDetailReimbView);
    });
  }
  $("stat-detail-title").textContent =
    reimbMode && statDetailReimbView === "archived"
      ? "已归档报销"
      : (STAT_DETAIL_TITLES[kind] || "明细");
  list.innerHTML =
    '<div class="sk-feed-row"><span class="sk-line" style="width:60%"></span></div>';

  let html = "";
  if (kind === "borrow" || kind === "lend") {
    try {
      const data = await api("/api/debts");
      if (request !== statDetailRequest) return;
      const debts = (data.debts || []).filter(debt => debt.type === kind);
      const principal = debts.reduce((sum,debt) => sum + Number(debt.amount || 0), 0);
      const remaining = debts.reduce((sum,debt) => sum + Number(debt.remaining ?? debt.amount ?? 0), 0);
      const progress = principal > 0 ? Math.max(0, Math.min(100, (principal-remaining)/principal*100)) : 0;
      const summary = $("asset-detail-summary");
      summary.hidden = false;
      summary.innerHTML = '<div><span>' + (kind === "borrow" ? "剩余待还" : "剩余待收") + '</span><strong>' + money(remaining) + '</strong><small>' + debts.length + ' 笔 · 本金 ' + money(principal) + '</small></div><div class="asset-detail-progress" style="--paid:' + progress + '%"><strong>' + progress.toFixed(1) + '%</strong><small>进度</small></div>';
      (data.debts || []).forEach(function (debt) {
        if (debt.type === kind) {
          html += debtStatCardHtml(debt);
        }
      });
    } catch (error) {
      html = "";
    }
    if (!html) {
      html = emptyBlockHtml(
        kind === "borrow" ? "还没有借入记录，记一笔就会出现在这里" : "还没有借出记录，记一笔就会出现在这里"
      );
    }
  } else {
    let rows = [];
    try {
      const data = await api("/api/biz/reimbursements?archived=all");
      rows = data.reimbursements || [];
    } catch (error) {
      rows = [];
    }
    if (request !== statDetailRequest) return;
    statDetailReimbCache = rows;
    const view = statDetailReimbView || "pending";
    rows.forEach(function (record) {
      const total = Number(record.reimburse_total === undefined ? record.total_reimbursement : record.reimburse_total) || 0;
      const paid = Number(record.reimburse_paid === undefined ? record.reimbursed_amount : record.reimburse_paid) || 0;
      const archived = Boolean(record.reimburse_archived);
      if (view === "archived") {
        if (!archived) {
          return;
        }
      } else {
        if (archived) {
          return;
        }
        if (view === "pending" && total > 0 && paid >= total - 0.005) {
          return;
        }
        if (view === "done" && paid <= 0) {
          return;
        }
      }
      html += reimburseStatCardHtml(record, view);
    });
    if (!html) {
      html = emptyBlockHtml(
        view === "archived"
          ? "还没有归档的报销；已报销完的账目可在卡片上点「归档」收起来"
          : (view === "pending"
            ? "没有待报销的账目，垫付后记得打开报销开关"
            : "还没有已报销的账目")
      );
    }
  }

  if (request !== statDetailRequest) return;
  list.innerHTML = html;
  statDetailModal.show();
}

/* ==================== 回收站（旧版） ==================== */

let trashModal = null;
let budgetModal = null;
let statDetailModal = null;

async function loadTrash() {
  const box = $("trash-list");
  if (!box) {
    return;
  }
  try {
    const data = await api("/api/records/trash");
    state.trashRecords = data.records || [];
  } catch (error) {
    state.trashRecords = [];
    toast(error.message, "error");
  }
  renderTrash();
}

function renderTrash() {
  const box = $("trash-list");
  if (!box) {
    return;
  }
  const records = state.trashRecords || [];
  if (!records.length) {
    box.innerHTML = '<p class="trash-empty">回收站是空的，删除的账单会出现在这里。</p>';
    return;
  }
  box.innerHTML = records
    .map(function (record) {
      const typeLabel = record.type === "income" ? "收入" : record.type === "transfer" ? "转账" : "支出";
      return (
        '<div class="trash-row">' +
        '<div class="trash-main">' +
        '<div class="trash-title">' +
        escapeHtml(categoryLabel(record)) +
        '<span class="text-muted">' + typeLabel + " · " + money(record.amount) + "</span>" +
        "</div>" +
        '<div class="trash-meta">' +
        escapeHtml(displayDate(record.date)) +
        " · " + escapeHtml(record.account || "-") +
        " · 删除于 " + escapeHtml(record.deleted_at || "-") +
        "</div>" +
        "</div>" +
        '<div class="trash-actions">' +
        '<button class="btn btn-sm btn-light" type="button" data-restore="' + record.id + '">恢复</button>' +
        '<button class="btn btn-sm btn-outline-danger" type="button" data-purge="' + record.id + '">彻底删除</button>' +
        "</div>" +
        "</div>"
      );
    })
    .join("");
}

async function restoreTrashRecord(id) {
  try {
    await api("/api/records/" + id + "/restore", { method: "PUT" });
    toast("已恢复到账单列表", "success");
    if (typeof mascotSay === "function") {
      mascotSay("bill_restore", { delay: 200 });
    }
    await loadTrash();
    await refresh();
  } catch (error) {
    toast(error.message, "error");
  }
}

async function purgeTrashRecord(id) {
  const accepted = await confirmAction({
    title: "彻底删除",
    text: "彻底删除后无法恢复，确定吗？",
    extra: "这条账单会从回收站里永久移除。",
    confirmText: "彻底删除",
  });
  if (!accepted) {
    return;
  }
  try {
    await api("/api/records/" + id + "/purge", { method: "DELETE" });
    toast("已彻底删除", "success");
    await loadTrash();
  } catch (error) {
    toast(error.message, "error");
  }
}


/** 详情弹窗里的报销区：只有支出账目出现，开关开启后才展开字段 */
function renderReimbBlock(record) {
  const block = $("reimb-block");
  if (!block) {
    return;
  }
  const isExpense = record.type === "expense";
  block.hidden = !isExpense;
  if (!isExpense) {
    return;
  }

  const reimbursable = Boolean(record.is_reimbursable);
  const toggle = $("reimb-toggle");
  const fields = $("reimb-fields");
  const saveBtn = $("reimb-save-btn");
  const contact = $("reimb-contact");
  const total = $("reimb-total");
  const paid = $("reimb-paid");

  if (toggle) {
    toggle.checked = reimbursable;
  }
  if (fields) {
    fields.hidden = !reimbursable;
  }
  if (saveBtn) {
    saveBtn.hidden = !reimbursable;
  }

  if (contact) {
    const options = ['<option value="">请选择报销人</option>'];
    state.contacts.forEach(function (item) {
      const selected =
        Number(item.id) === Number(record.reimbursement_contact_id) ? " selected" : "";
      options.push(
        '<option value="' + item.id + '"' + selected + ">" + escapeHtml(item.name) + "</option>"
      );
    });
    contact.innerHTML = options.join("");
    if (!reimbursable && state.contacts.length === 1) {
      contact.value = String(state.contacts[0].id);
    }
  }
  if (total) {
    total.value = String(cents(reimbursable ? record.total_reimbursement || record.amount : record.amount));
  }
  if (paid) {
    paid.checked =
      reimbursable &&
      Number(record.total_reimbursement || 0) > 0 &&
      Number(record.reimbursed_amount || 0) >= Number(record.total_reimbursement || 0);
  }
}

/** 开关：关 → 收起字段；开 → 默认全额报销、报销人预选第一个联系人 */
function onReimbToggle() {
  const toggle = $("reimb-toggle");
  if (!toggle) {
    return;
  }
  const fields = $("reimb-fields");
  const saveBtn = $("reimb-save-btn");
  if (fields) {
    fields.hidden = !toggle.checked;
  }
  if (saveBtn) {
    saveBtn.hidden = !toggle.checked;
  }
  if (!toggle.checked) {
    return;
  }

  const record = state.detailRecordId ? findRecordById(state.detailRecordId) : null;
  const contact = $("reimb-contact");
  if (contact && !contact.value && state.contacts.length) {
    contact.value = String(state.contacts[0].id);
  }
  if ($("reimb-total") && record) {
    $("reimb-total").value = String(cents(record.total_reimbursement || record.amount));
  }
  if ($("reimb-paid")) {
    $("reimb-paid").checked = false;
  }
}

/** 保存报销设置：只改报销字段，不动金额与余额 */
async function saveReimb() {
  const recordId = state.detailRecordId;
  const record = recordId ? findRecordById(recordId) : null;
  if (!record) {
    return;
  }

  const toggle = $("reimb-toggle");
  const enabled = Boolean(toggle && toggle.checked);
  let contactId = null;
  let total = 0;
  let paid = 0;

  if (enabled) {
    const contactSelect = $("reimb-contact");
    contactId = contactSelect && contactSelect.value ? Number(contactSelect.value) : null;
    if (!contactId) {
      toastValidation("请选择报销人");
      return;
    }
    total = cents(Number($("reimb-total") ? $("reimb-total").value : 0));
    if (!(total > 0)) {
      toastValidation("报销金额要大于 0");
      return;
    }
    if (total > cents(record.amount) + 0.005) {
      toastValidation("报销金额不能超过账目金额");
      return;
    }
    paid = $("reimb-paid") && $("reimb-paid").checked ? total : 0;
  }

  const button = $("reimb-save-btn");
  if (button && button.disabled) {
    return;
  }
  if (button) {
    button.disabled = true;
  }
  try {
    await api(
      "/api/records/" + record.id + "/reimbursement",
      jsonOptions("PUT", {
        is_reimbursable: enabled,
        contact_id: contactId,
        total_reimbursement: total,
        reimbursed_amount: paid,
      })
    );
    toast(
      enabled ? (paid > 0 ? "已标记为已报销" : "已开启报销") : "已关闭报销",
      "success"
    );
    if (recordDetailModal) {
      hideRecordDetail();
    }
    await refresh();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    if (button) {
      button.disabled = false;
    }
  }
}

/** 详情「不计入收支统计」：字段级 PUT（只传 0/1），成功后刷新并重开详情 */
async function onExcludeStatsToggle() {
  const toggle = $("exclude-stats-toggle");
  const recordId = state.detailRecordId;
  const record = recordId ? findRecordById(recordId) : null;
  if (!toggle || !record) {
    return;
  }
  const lockKey = "exclude-stats-" + record.id;
  if (!lockAction(lockKey)) {
    return;
  }
  const next = toggle.checked ? 1 : 0;
  toggle.disabled = true;
  // PUT /api/records/<id> 仍是整条覆盖式更新：_parse_record 要求 amount/category，
  // 所以这里从缓存记录补齐业务字段；source 故意不传，后端据此保留原 AI 来源。
  const payload = {
    amount: Number(record.amount || 0),
    type: record.type || "expense",
    account: record.account || "现金",
    note: record.note || "",
    date: record.date ? String(record.date).slice(0, 16) : nowInputValue(),
    formula: record.formula || "",
    to_account: record.to_account || "",
    fee: Number(record.fee || 0),
    exclude_from_stats: next,
  };
  if (record.category_id) {
    payload.category_id = Number(record.category_id);
  } else {
    payload.category = record.category || "其他";
  }
  try {
    await api("/api/records/" + record.id, jsonOptions("PUT", payload));
    // 先回写本地缓存，refresh 期间即使详情重开也不会短暂显示旧值
    record.exclude_from_stats = next;
    toast(next ? "已设为不计入收支统计" : "已恢复计入收支统计", "success");
    await refresh();
    const updated = findRecordById(record.id);
    if (updated) {
      showRecordDetail(updated);
    }
  } catch (error) {
    toggle.checked = next ? 0 : 1;
    toast(error.message || "保存失败，请重试", "error");
  } finally {
    toggle.disabled = false;
    unlockAction(lockKey);
  }
}


/** 导出走 fetch + blob：接口报错时弹 Toast，而不是把整页导航到一段 JSON */
async function exportCsv(button) {
  const target = button || $("export-btn");
  if (target && target.disabled) {
    return;
  }
  if (target) {
    target.disabled = true;
  }
  try {
    const response = await fetch("/api/export");
    if (!response.ok) {
      throw new Error("导出失败（HTTP " + response.status + "）");
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const stamp = new Date().toISOString().slice(0, 10);
    link.href = url;
    link.download = "智汇账-账单-" + stamp + ".csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 4000);
    toast("CSV 已开始下载（带 BOM，Excel 打开不乱码）", "success");
    if (typeof mascotSay === "function") {
      mascotSay("io_ok", { delay: 300 });
    }
  } catch (error) {
    toast(error.message, "error");
  } finally {
    if (target) {
      target.disabled = false;
    }
  }
}

function showNetBanner(offline) {
  const banner = $("net-banner");
  if (!banner) {
    return;
  }
  window.clearTimeout(netBannerTimer);
  banner.classList.remove("is-visible", "is-offline", "is-online");
  banner.classList.add(offline ? "is-offline" : "is-online");
  banner.textContent = offline
    ? "网络已断开，看板数据暂时不会更新"
    : "网络已恢复，数据可以继续同步了";
  // 先撤掉 is-visible 再强制回流，断网→恢复这类连续切换才会重新播动画
  void banner.offsetWidth;
  banner.classList.add("is-visible");
  if (!offline) {
    netBannerTimer = window.setTimeout(function () {
      banner.classList.remove("is-visible");
    }, 2500);
  }
}

function watchNetwork() {
  window.addEventListener("offline", function () {
    showNetBanner(true);
  });
  window.addEventListener("online", function () {
    showNetBanner(false);
    // B7: 重新联网只走既有加载入口恢复，不读/改任何缓存。
    refresh().catch(function () {});
  });
  if (!navigator.onLine) {
    showNetBanner(true);
  }
}

function recordById(recordId) {
  return (state.allRecords || []).find(function (record) {
    return record.id === recordId;
  });
}

function openCtxMenu(event, record) {
  const menu = $("ctx-menu");
  if (!menu || !record) {
    return;
  }
  ctxRecordId = record.id;
  menu.classList.add("is-open");
  // 先量尺寸再定位：贴边弹出时整块翻到鼠标左侧/上方，不会被视口裁掉
  const rect = menu.getBoundingClientRect();
  const x = Math.min(event.clientX, window.innerWidth - rect.width - 12);
  const y = Math.min(event.clientY, window.innerHeight - rect.height - 12);
  menu.style.left = Math.max(12, x) + "px";
  menu.style.top = Math.max(12, y) + "px";

  const first = menu.querySelector(".ctx-item");
  if (first) {
    first.focus({ preventScroll: true });
  }
}

function closeCtxMenu() {
  const menu = $("ctx-menu");
  if (menu) {
    menu.classList.remove("is-open");
  }
  ctxRecordId = null;
}

function recordPlainText(record) {
  const typeLabel = TYPE_LABELS[record.type] || record.type;
  const category = record.parent_category
    ? record.parent_category + " / " + record.category
    : record.category;
  const amount = "¥" + Math.abs(Number(record.amount)).toFixed(2);
  const lines = [displayDate(record.date) + " · " + typeLabel];
  if (record.type === "transfer") {
    lines.push("转账：" + record.account + " → " + (record.to_account || ""));
    if (Number(record.fee)) {
      lines.push("手续费：¥" + Number(record.fee).toFixed(2));
    }
  } else {
    lines.push("分类：" + category);
    lines.push("账户：" + record.account);
  }
  lines.push((record.type === "income" ? "+" : "-") + amount);
  if (record.note) {
    lines.push("备注：" + record.note);
  }
  return lines.join("\n");
}

function copyRecordText(record) {
  const text = recordPlainText(record);
  const done = function () {
    toast("账单已复制到剪贴板", "success");
  };
  const fallback = function () {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (error) {
      ok = false;
    }
    area.remove();
    if (ok) {
      done();
    } else {
      toastValidation("复制失败，浏览器不允许访问剪贴板");
    }
  };

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(fallback);
  } else {
    fallback();
  }
}

function onCtxMenuClick(event) {
  const item = event.target.closest("[data-ctx-action]");
  if (!item || !ctxRecordId) {
    return;
  }
  const record = recordById(ctxRecordId);
  const action = item.getAttribute("data-ctx-action");
  closeCtxMenu();

  if (!record) {
    toastValidation("这条账单已经不在了，刷新看看");
    return;
  }
  if (action === "edit") {
    openRecordModal({ record: record });
  } else if (action === "copy") {
    copyRecordText(record);
  } else if (action === "delete") {
    removeRecord(record.id);
  }
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    return;
  }
  // file:// 打开时注册必然失败；只有 http(s) 才具备离线能力
  if (location.protocol !== "http:" && location.protocol !== "https:") {
    return;
  }
  const start = function () {
    navigator.serviceWorker
      .register("/service-worker.js", { scope: "/" })
      .catch(function () {
        // 离线缓存没装上不影响在线使用，静默处理
      });
  };
  // init 里拉首屏数据可能比 load 事件还慢，此时再等 load 就永远等不到了
  if (document.readyState === "complete") {
    start();
  } else {
    window.addEventListener("load", start);
  }
}

/* ==================== 启动 ==================== */

async function init() {
  const modalElement = $("record-modal");
  const accountElement = $("account-modal");
  const categoryElement = $("category-modal");
  const detailElement = $("record-detail-modal");
  const aiElement = $("ai-modal");
  const trashElement = $("trash-modal");
  const budgetElement = $("budget-modal");
  if (window.bootstrap) {
    recordModal = new window.bootstrap.Modal(modalElement);
    // v0.16.26（T2-S）：手机端「记一笔」改成全屏页面式（见 v025 末尾 T2-S 段）。
    // 这里只负责在 Bootstrap 开合时给 body 打一个类，用来隐藏遮罩 / 触发滑入动画；
    // 不改弹窗 DOM、不改提交逻辑、不改表单校验，桌面端这个类一条规则都不命中。
    if (modalElement) {
      modalElement.addEventListener("show.bs.modal", function () {
        document.body.classList.add("zhz-record-full");
      });
      modalElement.addEventListener("hidden.bs.modal", function () {
        document.body.classList.remove("zhz-record-full");
      });
    }
    accountModal = new window.bootstrap.Modal(accountElement);
    categoryModal = new window.bootstrap.Modal(categoryElement);
    if (categoryElement) {
      // v0.18：分类树延迟到弹窗打开时再构建（见 renderCategoryTree）
      categoryElement.addEventListener("show.bs.modal", function () {
        if (categoryTreeDirty) {
          renderCategoryTree(true);
        }
      });
    }
    if (detailElement) {
      recordDetailModal = new window.bootstrap.Modal(detailElement);
    }
    if (aiElement) {
      aiModal = new window.bootstrap.Modal(aiElement);
    }
    if (trashElement) {
      trashModal = new window.bootstrap.Modal(trashElement);
    }
    if ($("stat-detail-modal")) {
      statDetailModal = new window.bootstrap.Modal($("stat-detail-modal"));
      bindEscClose($("stat-detail-modal"), statDetailModal);
    }
    if (budgetElement) {
      budgetModal = new window.bootstrap.Modal(budgetElement);
    }
    bindEscClose(modalElement, recordModal);
    bindEscClose(accountElement, accountModal);
    bindEscClose(categoryElement, categoryModal);
    if (detailElement && recordDetailModal) {
      bindEscClose(detailElement, recordDetailModal);
    }
    if (aiElement && aiModal) {
      bindEscClose(aiElement, aiModal);
    }
    if (trashElement && trashModal) {
      bindEscClose(trashElement, trashModal);
    }
    if (budgetElement && budgetModal) {
      bindEscClose(budgetElement, budgetModal);
    }
    if ($("album-modal")) {
      albumModal = new window.bootstrap.Modal($("album-modal"));
      bindEscClose($("album-modal"), albumModal);
      // 每次打开相册都重新拉一遍，保证看到刚截的那张
      $("album-modal").addEventListener("show.bs.modal", function () {
        loadAlbum();
      });
    }
    if ($("image-preview-modal")) {
      imagePreviewModal = new window.bootstrap.Modal($("image-preview-modal"));
      bindEscClose($("image-preview-modal"), imagePreviewModal);
    }
  }

  // v0.14.0：先把后台「提示文案管理」里启用的颜文字文案拉下来，toast() 优先用它；
  // 接口不可用/为空时 toast() 自动回退内置池，不阻塞页面初始化。
  loadToastTips();

  // v0.14.0：帮助内容后台可配，进页面先拉一次（失败静默回退兜底文案，不阻塞看板）
  loadHelpContent();

  // 主题 / 侧栏 / 预算 / 每页条数都从 localStorage 恢复，刷新页面不闪
  applyTheme(readTheme());
  state.budget = readBudget();
  state.pageSize = readPageSize();
  resetPaging();
  if ($("page-size")) {
    $("page-size").value = String(state.pageSize);
  }
  applySidebar();
  // v0.14.0-TST：近 7 天默认展开，只有用户上次手动收起来过才保持折叠
  applyRecentCollapsed(readRecentCollapsed());

  bindEvents();
  bindCategoryPicker();
  // v0.16：账小幽（气泡人设 / 聊天面板 / 抚摸 / 拖拽 / 四套表情）
  initMascot();
  bindDebtModalButtons();
  bindCategoryIconStyles();
  bindIconSettings();
  // v0.14.0：帮助与反馈（设置弹窗第三个 Tab）的交互绑定
  bindHelpUi();
  bindFeedbackForm();
  // v0.14.0-FIX：意见反馈改为磨砂 Modal，独立打开/关闭
  bindFeedbackModal();
  // v0.15.0：用户端工单历史（帮助与反馈 Tab）
  bindFeedbackTickets();
  initV0116Ui();
  initTooltips();
  initDateFields();

  try {
    await loadCategories();
    await refresh();
  } catch (error) {
    toast(error.message, "error");
  }

  // 版本号 / 断网横幅 / Service Worker 都是「有就用」的能力，失败不能拦住看板
  loadVersion().catch(function () {});
  watchNetwork();
  registerServiceWorker();

  // 通知失败不该拦住整个看板，单独兜底
  loadNotifications().catch(function () {});

  switchPage("home");

  // manifest 快捷方式与 404 页的「去记一笔」都靠这个参数直达记账弹窗
  if (new URLSearchParams(window.location.search).get("action") === "new") {
    openRecordModal();
    window.history.replaceState(null, "", window.location.pathname);
  }
}

document.addEventListener("DOMContentLoaded", init);

/* ==================== v0.10-DEV：账单页 / 三级折叠 / 全局气泡 / 帮助 ==================== */
// 说明：本段由本地临时脚本 v010.js 追加，配合 patch_v010_js1.py 的结构性替换。
// 负责新「账单」页、账单流年/月/日三级折叠、AI 全局气泡（SSE 流式 + 极速本地拦截）、帮助弹窗。

const LS_FEED_COLLAPSE = "ai-accounting-feed-collapse-v1";
const LS_BILLS_TREE = "ai-accounting-bills-tree-v1";
const LS_BILLS_MONTH = "ai-accounting-bills-month-v1";
/* B3-05：账单页「最近用过的筛选」历史（移动端快筛 chip 用） */
const LS_RECENT_FILTERS = "zhz_recent_filters";
const RECENT_FILTER_MAX = 5; // 本地最多记 5 条，页面只露 3 个
const RECENT_FILTER_SHOW = 3;
const BUBBLE_FADE_MS = 3000;

/* v0.13.2：流水折叠态改到内存里（默认全展开、可手动收起、不跨刷新记忆），
 * localStorage 里这份从此不再读写，这里一次性清掉残留的老数据。 */
const LS_FEED_COLLAPSE_RESET = "ai-accounting-feed-collapse-reset-v2";
try {
  if (!localStorage.getItem(LS_FEED_COLLAPSE_RESET)) {
    localStorage.removeItem(LS_FEED_COLLAPSE);
    localStorage.setItem(LS_FEED_COLLAPSE_RESET, "1");
  }
} catch (error) {
  /* 隐私模式或被禁用存储：忽略即可，读不到缓存本来就是全展开 */
}

let billsFilter = {
  year: "",
  month: "",
  search: "",
  type: "",
  account: "",
  dateFrom: "",
  dateTo: "",
  amountMin: "",
  amountMax: "",
};

// 账单页渲染上限（性能）：账单表格 / 卡片流一次最多生成 N 行。
// 629 条全量渲染时账单页 DOM 会到 2 万节点（每行含图标），桌面滚动明显掉帧；
// 这里独立于首页 state.pageSize 与 localStorage 契约，纯内存态，筛选变化自动回到默认。
// v0.17.2（性能实测）：默认 300 行时，每次从别页切回账单页都要为 6000+ 节点重算样式/布局
// （CDP 实测单次 60–90ms 长任务）；收到 100 行后首屏切页长任务消失，滚动更轻。
// 其余账单仍由「加载更早账单」按钮按 +150 逐段展开，功能不变。
const BILLS_RENDER_DEFAULT = 100;
const BILLS_RENDER_STEP = 150;
let billsRenderLimit = BILLS_RENDER_DEFAULT;
let billsRenderSig = "";

function billsFilterSignature() {
  return [
    billsFilter.year,
    billsFilter.month,
    billsFilter.search,
    billsFilter.type,
    billsFilter.account,
    billsFilter.dateFrom,
    billsFilter.dateTo,
    billsFilter.amountMin,
    billsFilter.amountMax,
    (state.allRecords || []).length,
  ].join("\u0001");
}

/* ---------- 折叠状态（localStorage） ---------- */

function readCollapseMap(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || "{}") || {};
  } catch (error) {
    return {};
  }
}

function writeCollapseMap(key, map) {
  try {
    localStorage.setItem(key, JSON.stringify(map));
  } catch (error) {
    // 隐私模式写不进去就算了，折叠状态不是关键数据
  }
}

/**
 * v0.13.2：流水分组（年 / 月 / 日）的折叠态改成「会话内有效」。
 *
 * 需求是「进来默认全展开，但能手动点收起 / 再展开」——
 * 所以：初始化不读任何历史缓存（每次进来都是全展开），
 * 用户手动点了之后本次会话保持他的操作结果，但不跨刷新记忆。
 * 账户分组（LS_ACCOUNT_COLLAPSE）仍按原样持久化，两者互不影响。
 */
const sessionCollapseMaps = new Map();

function sessionCollapseMap(key) {
  let map = sessionCollapseMaps.get(key);
  if (!map) {
    map = {};
    sessionCollapseMaps.set(key, map);
  }
  return map;
}

function isCollapsed(key, itemKey) {
  if (key === LS_FEED_COLLAPSE) {
    return Boolean(sessionCollapseMap(key)[itemKey]);
  }
  return Boolean(readCollapseMap(key)[itemKey]);
}

function toggleCollapseState(key, itemKey) {
  // 流水只在内存里记，落盘就变成「跨刷新记住上次折叠」，与需求相反
  if (key === LS_FEED_COLLAPSE) {
    const session = sessionCollapseMap(key);
    if (session[itemKey]) {
      delete session[itemKey];
    } else {
      session[itemKey] = 1;
    }
    return;
  }
  const map = readCollapseMap(key);
  if (map[itemKey]) {
    delete map[itemKey];
  } else {
    map[itemKey] = 1;
  }
  writeCollapseMap(key, map);
}

/* ---------- v0.13.1：按用户隔离 localStorage ---------- */

// 同一台电脑换账号登录时，折叠 / 显隐这类本机偏好不该串味，所以键名要带 user_id。
// 取不到用户（未登录或 JSON 坏了）就落到 guest，保证键名始终是个合法字符串。
function currentUserId() {
  try {
    const raw = localStorage.getItem(LS_AUTH_USER);
    const user = raw ? JSON.parse(raw) : null;
    const id = user && (user.id || user.user_id);
    return id ? String(id) : "guest";
  } catch (error) {
    return "guest";
  }
}

function userScopedKey(base) {
  return base + "::u" + currentUserId();
}

function readAccountCollapseMap() {
  return readCollapseMap(userScopedKey(LS_ACCOUNT_COLLAPSE));
}

function isAccountCollapsed(groupKey) {
  return Boolean(readAccountCollapseMap()[groupKey]);
}

function toggleAccountCollapse(groupKey) {
  const key = userScopedKey(LS_ACCOUNT_COLLAPSE);
  toggleCollapseState(key, groupKey);
  return isAccountCollapsed(groupKey);
}

/* ---------- 侧栏 Tooltip 残留清理（v0.10 修复） ---------- */

function hideNavTooltips() {
  document.querySelectorAll('.nav-item[data-bs-toggle="tooltip"]').forEach(function (element) {
    const instance = window.bootstrap && bootstrap.Tooltip.getInstance(element);
    if (instance) {
      try {
        instance.hide();
      } catch (error) {
        // 实例状态未就绪时忽略，避免点击侧栏报错
      }
    }
    if (typeof element.blur === "function") {
      element.blur();
    }
  });
}

/* ---------- 账单页：数据与渲染 ---------- */

function billsTypeLabel(type) {
  if (type === "income") {
    return "收入";
  }
  if (type === "transfer") {
    return "转账";
  }
  return "支出";
}

function billsAmountHtml(record) {
  // E1：非人民币记录在多币种关闭时用自身币种符号展示，避免 5 美元显示成 ¥5
  const text = mascotRecordAmountText(record);
  let html = "";
  if (record.type === "income") {
    html = '<span class="amt-income">+' + text + "</span>";
  } else if (record.type === "transfer") {
    html = '<span class="amt-neutral">' + text + "</span>";
  } else {
    html = '<span class="amt-expense">-' + text + "</span>";
  }
  // 一处覆盖移动端卡片与桌面表格：不计入的账仍可见，只加淡色标记
  if (Number(record.exclude_from_stats || 0) === 1) {
    html += '<span class="exclude-badge">不计入</span>';
  }
  return html;
}

function billsFilterRecords() {
  const records = state.allRecords || [];
  return records.filter(function (record) {
    const key = dateKeyOf(record);
    if (billsFilter.year && key.slice(0, 4) !== billsFilter.year) {
      return false;
    }
    if (billsFilter.month && key.slice(0, 7) !== billsFilter.month) {
      return false;
    }
    if (billsFilter.type && record.type !== billsFilter.type) {
      return false;
    }
    if (billsFilter.account && record.account !== billsFilter.account) {
      return false;
    }
    if (billsFilter.dateFrom && key < billsFilter.dateFrom) {
      return false;
    }
    if (billsFilter.dateTo && key > billsFilter.dateTo) {
      return false;
    }
    const amount = Number(record.amount || 0);
    if (billsFilter.amountMin !== "" && amount < Number(billsFilter.amountMin)) {
      return false;
    }
    if (billsFilter.amountMax !== "" && amount > Number(billsFilter.amountMax)) {
      return false;
    }
    if (billsFilter.search) {
      const needle = billsFilter.search.toLowerCase();
      const text = [
        record.note,
        categoryLabel(record.category),
        record.account,
        record.to_account,
        String(record.amount),
      ]
        .join(" ")
        .toLowerCase();
      if (text.indexOf(needle) === -1) {
        return false;
      }
    }
    return true;
  });
}

/** 账单页是否处于筛选态：年月树选择也算筛选 */
function hasBillsFilter() {
  return [
    "year",
    "month",
    "search",
    "type",
    "account",
    "dateFrom",
    "dateTo",
    "amountMin",
    "amountMax",
  ].some(function (key) {
    return billsFilter[key] !== "" && billsFilter[key] != null;
  });
}

/* ---------- B3-05：最近用过的筛选（移动端快筛 chip） ----------
 * 只有读 billsFilter、只往 localStorage 写历史，不参与任何账务 / 统计计算。
 * 目的：移动端筛一次「支出·本月」后下次一键复用，不用重新点 4 个控件。
 */

/* 一条历史记什么：year / month 是「当时所在范围」，其余是用户手点的条件 */
const RECENT_FILTER_KEYS = [
  "year",
  "month",
  "type",
  "account",
  "search",
  "dateFrom",
  "dateTo",
  "amountMin",
  "amountMax",
];
/* 只有这些控件被改过才值得记一条（纯点年月树不记，免得 chip 全被月份挤满） */
const RECENT_FILTER_INPUT_KEYS = [
  "type",
  "account",
  "search",
  "dateFrom",
  "dateTo",
  "amountMin",
  "amountMax",
];

const BILLS_TYPE_LABELS = { expense: "支出", income: "收入", transfer: "转账" };

function billsFilterSnapshot() {
  const snapshot = {};
  RECENT_FILTER_KEYS.forEach(function (key) {
    const value = billsFilter[key];
    snapshot[key] = value == null ? "" : String(value).trim();
  });
  return snapshot;
}

/** 组合是否有效：至少一个条件，且金额区间不倒置（min > max 恒为空结果，不值得记） */
function isValidFilterSnapshot(snapshot) {
  const hasAny = RECENT_FILTER_INPUT_KEYS.some(function (key) {
    return snapshot[key] !== "";
  });
  if (!hasAny) {
    return false;
  }
  if (snapshot.amountMin !== "" && snapshot.amountMax !== "") {
    const min = Number(snapshot.amountMin);
    const max = Number(snapshot.amountMax);
    if (Number.isFinite(min) && Number.isFinite(max) && min > max) {
      return false;
    }
  }
  return true;
}

function recentFilterSignature(snapshot) {
  return RECENT_FILTER_KEYS.map(function (key) {
    return key + "=" + snapshot[key];
  }).join("&");
}

/** chip 文案：取最有辨识度的两个条件，超长截断（chip 不许把筛选区撑高） */
function recentFilterLabel(snapshot) {
  const parts = [];
  if (snapshot.type) {
    parts.push(BILLS_TYPE_LABELS[snapshot.type] || snapshot.type);
  }
  if (snapshot.account) {
    parts.push(snapshot.account);
  }
  if (snapshot.search) {
    parts.push("「" + snapshot.search + "」");
  }
  if (snapshot.dateFrom || snapshot.dateTo) {
    parts.push((snapshot.dateFrom || "起") + "~" + (snapshot.dateTo || "今"));
  }
  if (snapshot.amountMin !== "" || snapshot.amountMax !== "") {
    if (snapshot.amountMin !== "" && snapshot.amountMax !== "") {
      parts.push("¥" + snapshot.amountMin + "~" + snapshot.amountMax);
    } else if (snapshot.amountMin !== "") {
      parts.push("¥≥" + snapshot.amountMin);
    } else {
      parts.push("¥≤" + snapshot.amountMax);
    }
  }
  if (snapshot.month) {
    parts.push(snapshot.month);
  } else if (snapshot.year) {
    parts.push(snapshot.year + "年");
  }
  const label = parts.slice(0, 2).join("·");
  if (!label) {
    return "筛选";
  }
  return label.length > 16 ? label.slice(0, 15) + "…" : label;
}

function readRecentFilters() {
  let list = [];
  try {
    const raw = JSON.parse(localStorage.getItem(LS_RECENT_FILTERS) || "[]");
    if (Array.isArray(raw)) {
      list = raw;
    }
  } catch (error) {
    list = [];
  }
  return list
    .filter(function (item) {
      return item && typeof item === "object" && typeof item.label === "string" && item.label;
    })
    .slice(0, RECENT_FILTER_MAX);
}

function writeRecentFilters(list) {
  try {
    localStorage.setItem(LS_RECENT_FILTERS, JSON.stringify(list.slice(0, RECENT_FILTER_MAX)));
  } catch (error) {
    /* 隐私模式写不进去：chip 本次会话内退化，不影响筛选本身 */
  }
}

/** 记一条：去重 → 置顶 → 截断。只在筛选真的生效后调用 */
function rememberRecentFilter() {
  const snapshot = billsFilterSnapshot();
  if (!isValidFilterSnapshot(snapshot)) {
    return;
  }
  const signature = recentFilterSignature(snapshot);
  const kept = readRecentFilters().filter(function (item) {
    return item.signature !== signature;
  });
  const entry = { signature: signature, label: recentFilterLabel(snapshot) };
  RECENT_FILTER_KEYS.forEach(function (key) {
    entry[key] = snapshot[key];
  });
  kept.unshift(entry);
  writeRecentFilters(kept);
  renderRecentFilters();
}

function removeRecentFilter(signature) {
  writeRecentFilters(
    readRecentFilters().filter(function (item) {
      return item.signature !== signature;
    })
  );
  renderRecentFilters();
}

function clearRecentFilters() {
  try {
    localStorage.removeItem(LS_RECENT_FILTERS);
  } catch (error) {
    /* 存储不可用：本来也没记住东西 */
  }
  renderRecentFilters();
}

/** chip 只在移动端出现：桌面端筛选常驻展开，多一行只会挤占空间 */
function recentFiltersVisible() {
  if (!window.matchMedia) {
    return true;
  }
  return window.matchMedia("(max-width: 768px)").matches;
}

function renderRecentFilters() {
  const box = $("recent-filters");
  if (!box) {
    return;
  }
  const list = readRecentFilters().slice(0, RECENT_FILTER_SHOW);
  if (!list.length || !recentFiltersVisible()) {
    box.innerHTML = "";
    box.setAttribute("hidden", "");
    return;
  }
  const chips = list
    .map(function (item, index) {
      const label = escapeHtml(item.label);
      return (
        '<span class="recent-filter-chip">' +
        '<button class="recent-filter-apply" type="button" data-recent-filter-apply="' +
        index +
        '" title="复用该筛选：' +
        label +
        '">' +
        label +
        "</button>" +
        '<button class="recent-filter-remove" type="button" data-recent-filter-remove="' +
        index +
        '" aria-label="删除筛选 ' +
        label +
        '">×</button>' +
        "</span>"
      );
    })
    .join("");
  box.innerHTML =
    '<span class="recent-filter-caption">最近</span>' +
    chips +
    '<button class="recent-filter-clear" type="button" data-recent-filter-clear="1">清空</button>';
  box.removeAttribute("hidden");
}

/** 把 billsFilter 的当前值写回筛选控件（含原生日期控件），避免 chip 回填后 UI 与数据不一致 */
function syncBillsFilterInputsFromState() {
  setBillsInputValue("bills-search", billsFilter.search);
  setBillsInputValue("bills-type", billsFilter.type);
  setBillsInputValue("bills-account", billsFilter.account);
  setBillsInputValue("bills-date-from", billsFilter.dateFrom);
  setBillsInputValue("bills-date-to", billsFilter.dateTo);
  setBillsInputValue("bills-amount-min", billsFilter.amountMin);
  setBillsInputValue("bills-amount-max", billsFilter.amountMax);
  syncNativeDateFor("bills-date-from", billsFilter.dateFrom);
  syncNativeDateFor("bills-date-to", billsFilter.dateTo);
}

function syncNativeDateFor(id, value) {
  const native = document.querySelector('.date-native[data-date-for="' + id + '"]');
  if (native) {
    native.value = value || "";
  }
}

/** 点 chip：回填 → 走和手点筛选完全相同的入口，不绕开 billsFilterRecords */
function applyRecentFilterByIndex(index) {
  const item = readRecentFilters()[index];
  if (!item) {
    return;
  }
  RECENT_FILTER_KEYS.forEach(function (key) {
    billsFilter[key] = item[key] == null ? "" : String(item[key]);
  });
  syncBillsFilterInputsFromState();
  // 控件实际值是准绳：账户被删等情况下 chip 里的失效值会被自然丢弃
  readBillsFilterFromInputs();
  buildBillsTree();
  renderBillsTable();
  // 用过的记忆提到最前
  rememberRecentFilter();
}

/** 统一的「读控件 → 重建年月树 → 重画表格」入口；B3-05 在这里顺手记一条最近筛选 */
function applyBillsFilter(options) {
  readBillsFilterFromInputs();
  buildBillsTree();
  renderBillsTable();
  if (!options || options.remember !== false) {
    rememberRecentFilter();
  }
}

function renderBillsSummary(list) {
  const element = $("bills-summary");
  if (!element) {
    return;
  }
  const filtered = hasBillsFilter();
  if (!list.length) {
    element.textContent = countText({ count: 0, filtered: filtered });
    return;
  }
  const summary = summarizeStats(list);
  element.innerHTML =
    countText({
      count: list.length,
      filtered: filtered,
      scope: "账单",
      countMarkup: "<b>" + list.length + "</b>",
    }) +
    " · 收 " +
    '<span class="amt-income">' +
    money(summary.income) +
    "</span> · 支 " +
    '<span class="amt-expense">' +
    money(summary.expense) +
    "</span> · 净 " +
    money(summary.net);
}

function buildBillsTree() {
  const container = $("bills-tree");
  if (!container) {
    return;
  }
  const records = state.allRecords || [];
  const byYear = new Map();
  records.forEach(function (record) {
    const key = dateKeyOf(record);
    const yearKey = key.slice(0, 4);
    const monthKey = key.slice(0, 7);
    if (!byYear.has(yearKey)) {
      byYear.set(yearKey, { months: new Map(), income: 0, expense: 0 });
    }
    const year = byYear.get(yearKey);
    if (!year.months.has(monthKey)) {
      year.months.set(monthKey, { income: 0, expense: 0, count: 0 });
    }
    const month = year.months.get(monthKey);
    const amount = Number(record.amount || 0);
    // 笔数照全量（不计入的账也要能在树里看到它属于哪个月）
    month.count += 1;
    year.count = (year.count || 0) + 1;
    // X1 收口：年月树的收/支小计只算计入统计的账，否则同一屏会出现
    // 「12 月 · 支 ¥284.90」（树）与「共 4 笔 · 支 ¥196.02」（右侧汇总）自相矛盾
    if (Number(record.exclude_from_stats || 0) === 1) {
      return;
    }
    if (record.type === "income") {
      month.income += amount;
      year.income += amount;
    } else if (record.type === "expense") {
      month.expense += amount;
      year.expense += amount;
    }
  });

  const years = Array.from(byYear.keys()).sort().reverse();
  const emptyActive = !billsFilter.year && !billsFilter.month;
  let html = '<button class="bills-tree-all' + (emptyActive ? " is-active" : "") + '" data-bills-all="1">全部账单</button>';

  years.forEach(function (yearKey) {
    const year = byYear.get(yearKey);
    const yearKeyOfCollapse = "year:" + yearKey;
    const collapsed = isCollapsed(LS_BILLS_TREE, yearKeyOfCollapse);
    html +=
      '<div class="bills-tree-year">' +
      '<button class="bills-tree-year-head' +
      (collapsed ? " is-collapsed" : "") +
      '" data-bills-year="' +
      yearKey +
      '">' +
      '<span class="bills-tree-caret">' +
      (collapsed ? "+" : "−") +
      "</span>" +
      "<span>" +
      yearKey +
      " 年</span>" +
      '<span class="bills-tree-year-sum">' +
      year.count +
      " 笔</span></button>";
    if (!collapsed) {
      const months = Array.from(year.months.keys()).sort().reverse();
      html += '<div class="bills-tree-months">';
      months.forEach(function (monthKey) {
        const month = year.months.get(monthKey);
        const active = billsFilter.month === monthKey;
        html +=
          '<button class="bills-tree-month' +
          (active ? " is-active" : "") +
          '" data-bills-month="' +
          monthKey +
          '" data-bills-year-of="' +
          yearKey +
          '">' +
          "<span>" +
          Number(monthKey.slice(5, 7)) +
          " 月</span>" +
          '<span class="bills-tree-month-sub">收 ' +
          money(month.income) +
          " · 支 " +
          money(month.expense) +
          "</span></button>";
      });
      html += "</div>";
    }
    html += "</div>";
  });

  // v0.16.62：生成的 HTML 没变就不重写 DOM。
  // 旧实现每次切回账单页都 innerHTML 重建整棵年月树，紧接着吉祥物定位读一次
  // getBoundingClientRect，把含 9000+ 节点账单表的整页布局同步结算一遍
  // （桌面实测单次 90–130ms 长任务，就是「切页卡卡的」最大来源）。
  if (container.__zhzTreeHtml !== html) {
    container.innerHTML = html;
    container.__zhzTreeHtml = html;
  }

  // 年月树标题口径固定为当前已加载账单（首页账户筛选时 state.allRecords 只是该账户的），
  // 与右侧「当前筛选共 N 笔」区分开；修掉一直停在 HTML 初始值「共 0 笔」的同屏矛盾
  const treeSum = $("bills-tree-sum");
  if (treeSum) {
    treeSum.textContent = countText({ count: records.length, scope: "账单", keepZero: true });
  }
}

/* v0.16.62：账单页桌面只显示表格、手机只显示卡片流（style.css 用媒体查询互斥隐藏）。
   旧实现两端 DOM 同时全量渲染（300 行 × 表格 + 300 张卡片，桌面约 9500 节点），
   隐藏的那一半白占内存，切页时还会拖慢样式/布局。现在只渲染当前视口需要的那一端。 */
const BILLS_MOBILE_MQ = (typeof window.matchMedia === "function")
  ? window.matchMedia("(max-width: 768px)")
  : { matches: false };

function renderBillsTable() {
  $("bills-type-shortcuts")?.querySelectorAll("[data-bills-quick-type]").forEach(function (button) {
    button.setAttribute("aria-pressed", String(button.dataset.billsQuickType === billsFilter.type));
  });
  const tbody = $("bills-tbody");
  const cardFeed = $("bills-card-feed");
  if (!tbody) {
    return;
  }
  const list = billsFilterRecords();
  const sig = billsFilterSignature();
  if (sig !== billsRenderSig) {
    billsRenderSig = sig;
    billsRenderLimit = BILLS_RENDER_DEFAULT;
  }
  // v0.16.62：数据与视图参数都没变时直接跳过整表重算。
  // 旧实现每次切回账单页都要重算 1295 条过滤结果 + 余额快照 + 200 行 HTML 字符串（约 16ms），
  // 即使最终 DOM 一个节点都没换。allRecords 每次刷新接口都会换新数组，引用比对即可判「数据变了」。
  const billsCollapseNow = readCollapseMap(LS_BILLS_MONTH);
  const billsBatchKey = (state.batchMode || "") + ":" + (state.batchRecordIds || []).join(",");
  const billsMobile = !!BILLS_MOBILE_MQ.matches;
  const billsViewKey = [sig, billsRenderLimit, JSON.stringify(billsCollapseNow), billsBatchKey, billsMobile ? "m" : "d"].join("\u0002");
  const cache = renderBillsTable.__cache || (renderBillsTable.__cache = {
    rows: new Map(), cards: new Map(), mRows: new Map(), mCards: new Map(), ready: false
  });
  if (cache.ready && cache.lastKey === billsViewKey && cache.lastRecords === state.allRecords) {
    return;
  }
  cache.lastKey = billsViewKey;
  cache.lastRecords = state.allRecords;
  renderBillsSummary(list);
  // 筛选 / 数据量变了就回到默认渲染条数；折叠、批量勾选等重渲染保持当前上限。
  // 放在空列表分支之前：筛选出 0 条时也要把上限复位，否则清空筛选会接着用旧的展开量。
  if (!list.length) {
    const showFirstRecord = !state.recordsUnloaded && !hasBillsFilter() && !(state.allRecords || []).length;
    const hint = state.recordsUnloaded ? "请联网后加载账单" : "没有符合条件的账单";
    tbody.innerHTML = '<tr class="bills-empty-row"><td colspan="9">' +
      (showFirstRecord ? ledgerEmptyHtml() : hint) + '</td></tr>';
    if (cardFeed) {
      cardFeed.innerHTML = showFirstRecord ? ledgerEmptyHtml() : '<p class="feed-empty">' + hint + '</p>';
    }
    return;
  }
  const shown = list.slice(0, billsRenderLimit);
  const moreCount = list.length - shown.length;
  // S2/P0-2：折叠表整页只读一次，循环内查内存；不再每行 getItem + JSON.parse
  const collapseMap = billsCollapseNow;
  const snapshots = balanceSnapshots(state.allRecords || []);
  function nodeFor(store, key, html) {
    let e = store.get(key);
    if (!e || e.html !== html) {
      const box = document.createElement("template");
      box.innerHTML = html;
      e = { html: html, node: box.content.firstElementChild };
      store.set(key, e);
    }
    return e.node;
  }
  function mount(container, nodes) {
    let same = container.childNodes.length === nodes.length;
    if (same) {
      for (let i = 0; i < nodes.length; i++) {
        if (container.childNodes[i] !== nodes[i]) {
          same = false;
          break;
        }
      }
    }
    if (!same) {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < nodes.length; i++) {
        frag.appendChild(nodes[i]);
      }
      container.replaceChildren(frag);
    }
  }
  const rowDefs = [];
  const cardDefs = [];
  let currentMonth = "";
  shown.forEach(function (record) {
    const key = dateKeyOf(record);
    const monthKey = key.slice(0, 7);
    if (monthKey !== currentMonth) {
      currentMonth = monthKey;
      const monthRecords = list.filter(function (item) {
        return dateKeyOf(item).slice(0, 7) === monthKey;
      });
      const summary = summarizeStats(monthRecords);
      const collapsed = Boolean(collapseMap[monthKey]);
      if (!billsMobile) {
        rowDefs.push([cache.mRows, monthKey,
          '<tr class="bills-row-month' + (collapsed ? " is-collapsed" : "") +
          '" data-bills-month-toggle="' + monthKey + '"><td colspan="9">' +
          '<span class="bills-month-caret">' + (collapsed ? "+" : "−") + "</span>" +
          "<span>" + monthKey.slice(0, 4) + "年" + Number(monthKey.slice(5, 7)) + "月</span>" +
          '<span class="bills-month-sub">' + monthRecords.length + " 笔 · 收 " +
          money(summary.income) + " · 支 " + money(summary.expense) + "</span></td></tr>"]);
      }
      // 卡片流：同一份月折叠状态（同一个 collapseMap），展开/收起两端口径一致
      if (billsMobile) {
        cardDefs.push([cache.mCards, monthKey,
          '<div class="bills-card-month' + (collapsed ? " is-collapsed" : "") +
          '" data-bills-month-toggle="' + monthKey + '" role="button" tabindex="0" aria-expanded="' +
          (collapsed ? "false" : "true") + '">' +
          '<span class="bills-card-month-label">' + monthKey.slice(0, 4) + "年" +
          Number(monthKey.slice(5, 7)) + "月</span>" +
          '<span class="bills-month-sub">' + monthRecords.length + " 笔 · 收 " +
          money(summary.income) + " · 支 " + money(summary.expense) + "</span></div>"]);
      }
      if (collapsed) {
        return;
      }
    }
    if (collapseMap[monthKey]) {
      return;
    }
    const balance = snapshots[record.id];
    const batchOn = state.batchMode === "records";
    const batchSelected = batchOn && state.batchRecordIds.indexOf(Number(record.id)) >= 0;
    // 卡片副标题：日 + 时间 · 账户 · 备注（空项自动省略，长文本 CSS 省略号收口）
    if (billsMobile) {
      const cardMetaParts = [key.slice(5) + " " + timeOf(record)];
      if (record.account) {
        cardMetaParts.push(escapeHtml(record.account));
      }
      if (record.note) {
        cardMetaParts.push(escapeHtml(record.note));
      }
      cardDefs.push([cache.cards, record.id,
        '<div class="feed-row bills-card' + (batchOn ? " is-batch" : "") +
        (batchSelected ? " is-batch-selected" : "") +
        '" role="listitem" tabindex="0" data-record-id="' + record.id + '">' +
        (batchOn
          ? '<span class="bills-card-check"><input type="checkbox" class="batch-check" data-batch-record="' +
            record.id + '"' + (batchSelected ? " checked" : "") +
            ' tabindex="-1" aria-label="选择账单"></span>'
          : "") +
        '<span class="feed-badge">' +
        entityIconHtml("category", record.type === "transfer" ? "转账" : record.category, 34) +
        "</span>" +
        '<span class="feed-main">' + '<span class="feed-cat">' + categoryLabel(record) + "</span>" +
        '<span class="feed-note">' + cardMetaParts.join(" · ") + "</span></span>" +
        '<span class="feed-right">' + '<span class="feed-amount">' + billsAmountHtml(record) + "</span>" +
        (balance === undefined ? "" : '<span class="feed-balance">余额 ' + money(balance) + "</span>") +
        "</span></div>"]);
      return;
    }
    rowDefs.push([cache.rows, record.id,
      '<tr data-record-id="' + record.id + '"' +
      (batchOn ? ' class="is-batch' + (batchSelected ? " is-batch-selected" : "") + '"' : "") + ">" +
      (batchOn
        ? '<td class="bills-batch-cell"><input type="checkbox" class="batch-check" data-batch-record="' +
          record.id + '"' + (batchSelected ? " checked" : "") +
          ' tabindex="-1" aria-label="选择账单"></td>'
        : '<td class="bills-batch-cell is-batch-hidden"></td>') +
      "<td>" + escapeHtml(key) + "</td>" + "<td>" + escapeHtml(timeOf(record)) + "</td>" +
      "<td><span class=\"bills-type bills-type-" + escapeHtml(record.type || "expense") + '">' +
      billsTypeLabel(record.type) + "</span></td>" +
      '<td><span class="bills-entity">' +
      entityIconHtml("category", record.type === "transfer" ? "转账" : record.category, 26) +
      "<span>" + categoryLabel(record) + "</span></span></td>" +
      '<td><span class="bills-entity">' + entityIconHtml("account", record.account, 26) +
      "<span>" + escapeHtml(record.account || "") + "</span></span></td>" +
      '<td class="bills-amount">' + billsAmountHtml(record) + "</td>" +
      '<td class="bills-balance">' + (balance === undefined ? "—" : money(balance)) + "</td>" +
      "<td>" + escapeHtml(record.note || "") + "</td></tr>"]);
  });
  // 增量加载：只渲染前 billsRenderLimit 条，其余靠「加载更早账单」逐段展开（每次 +BILLS_RENDER_STEP）
  if (moreCount > 0) {
    const moreLabel = "加载更早账单（还有 " + moreCount + " 笔）";
    if (!billsMobile) {
      rowDefs.push([cache.mRows, "__more__",
        '<tr class="bills-more-row"><td colspan="9"><div class="feed-empty">' +
        '<button type="button" class="btn btn-sm btn-outline-secondary" data-bills-load-more="1">' +
        moreLabel + "</button></div></td></tr>"]);
    } else {
      cardDefs.push([cache.mCards, "__more__",
        '<div class="feed-empty">' +
        '<button type="button" class="btn btn-sm btn-outline-secondary" data-bills-load-more="1">' +
        moreLabel + "</button></div>"]);
    }
  }
  if (!cache.ready) {
    // 冷启动：一次 innerHTML 建当前视口这一端的全部节点再登记进缓存，避免逐节点 template 解析
    if (billsMobile) {
      tbody.innerHTML = "";
      if (cardFeed) {
        cardFeed.innerHTML = cardDefs.map(function (d) { return d[2]; }).join("");
        for (let i = 0; i < cardDefs.length; i++) {
          const d = cardDefs[i];
          if (cardFeed.childNodes[i]) d[0].set(d[1], { html: d[2], node: cardFeed.childNodes[i] });
        }
      }
    } else {
      tbody.innerHTML = rowDefs.map(function (d) { return d[2]; }).join("");
      if (cardFeed) cardFeed.innerHTML = "";
      for (let i = 0; i < rowDefs.length; i++) {
        const d = rowDefs[i];
        if (tbody.childNodes[i]) d[0].set(d[1], { html: d[2], node: tbody.childNodes[i] });
      }
    }
    cache.ready = true;
  } else if (billsMobile) {
    if (cardFeed) mount(cardFeed, cardDefs.map(function (d) { return nodeFor(d[0], d[1], d[2]); }));
  } else {
    mount(tbody, rowDefs.map(function (d) { return nodeFor(d[0], d[1], d[2]); }));
  }











}

// v0.16.62：跨过手机/桌面断点时，账单页要切换渲染端（表格 ↔ 卡片流），强制重建一次
if (BILLS_MOBILE_MQ && typeof BILLS_MOBILE_MQ.addEventListener === "function") {
  BILLS_MOBILE_MQ.addEventListener("change", function () {
    const cache = renderBillsTable.__cache;
    if (cache) {
      cache.ready = false;
      cache.lastKey = "";
    }
    const page = document.getElementById("page-bills");
    if (page && page.classList.contains("active")) {
      renderBillsTable();
    }
  });
}

function renderBillsPage() {
  const container = $("bills-account");
  if (container && state.accounts && container.options.length === 0) {
    let options = '<option value="">全部账户</option>';
    state.accounts.forEach(function (account) {
      options += '<option value="' + escapeHtml(account.name) + '">' + escapeHtml(account.name) + "</option>";
    });
    container.innerHTML = options;
  }
  buildBillsTree();
  renderBillsTable();
}

/* ---------- 账单流三级折叠 ---------- */

function toggleFeedCollapseFromEvent(event) {
  const header = event.target.closest ? event.target.closest("[data-collapse]") : null;
  if (!header) {
    return;
  }
  const feed = header.closest(".bill-feed");
  if (!feed) {
    return;
  }
  toggleCollapseState(LS_FEED_COLLAPSE, header.getAttribute("data-collapse-key"));
  if (feed.id === "record-list") {
    renderRecords();
  } else if (feed.id === "account-records") {
    renderAccountRecords();
  } else if (feed.id === "day-records") {
    renderDayRecords();
  }
}

/* ---------- 帮助弹窗 ---------- */

let helpModal = null;

function openHelpModal() {
  const element = $("help-modal");
  if (!element) {
    return;
  }
  if (!helpModal && window.bootstrap) {
    helpModal = new window.bootstrap.Modal(element);
    bindEscClose(element, helpModal);
  }
  if (helpModal) {
    helpModal.show();
  }
}

/* ---------- 全局气泡系统 ---------- */

let bubbleSerial = 0;
const activeBubbles = new Map();

/**
 * v0.16.14（用户反馈）：气泡以前固定钉在右下角（CSS right/bottom），小幽灵被拖到左上时
 * 气泡还在右下，看起来「跟幽灵没关系」；手机端 328px 宽又把正文挡掉一半。
 * 现在按幽灵实际位置定位，候选顺序：左侧（气泡底边与球底对齐）→ 上方（居中对齐球心）
 * → 右侧 → 下方；手机优先上下（左右本来就窄），宽度由 CSS 收到 258px。
 */
function mascotPlaceBubbles() {
  const stack = $("bubble-stack");
  if (!stack || !stack.children.length) {
    return;
  }
  const rect = mascotFabRect();
  if (!rect || !rect.width) {
    return;
  }
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  const pad = 10;
  const gap = 12;
  const mobile = vw <= 768;
  // v0.16.19.1（用户反馈「气泡离账小幽太远」）：根因不在宽度取值，而在对齐——
  // .bubble-stack 固定 328px 宽、align-items:flex-start 让气泡在栈内左对齐，
  // 于是 left = rect.left - 12 - 328 只让「栈」贴球，短句气泡右边缘离球 12 + (328-160) ≈ 180px。
  // 现在保持栈宽不变（长文本换行依赖它），改为按「贴球那一侧」对齐气泡（见下方 align），
  // 气泡边缘就会真正落在离球 12px 处。
  const w = Math.min(stack.offsetWidth || 328, vw - pad * 2);
  const h = Math.min(stack.offsetHeight || 60, vh - pad * 2);
  const ballCx = rect.left + rect.width / 2;
  const alignBottom = rect.top + rect.height - h;

  const leftSide = { left: rect.left - gap - w, top: alignBottom, dir: "left" };
  const above = { left: ballCx - w / 2, top: rect.top - gap - h, dir: "above" };
  const rightSide = { left: rect.left + rect.width + gap, top: alignBottom, dir: "right" };
  const below = { left: ballCx - w / 2, top: rect.top + rect.height + gap, dir: "below" };
  const order = mobile ? [above, below, leftSide, rightSide] : [leftSide, above, rightSide, below];

  // v0.16.14：候选先夹进视口再判「是否压住幽灵」。手机上球贴在右侧时，
  // 按球心居中的上方候选会右溢出——夹边后它仍在球上方，比退回左侧更符合直觉。
  const clampIn = function (c) {
    return {
      left: Math.min(Math.max(pad, c.left), Math.max(pad, vw - pad - w)),
      top: Math.min(Math.max(pad, c.top), Math.max(pad, vh - pad - h)),
    };
  };
  const coversBall = function (c) {
    return !(c.top + h <= rect.top - 6 || c.top >= rect.top + rect.height + 6 ||
             c.left + w <= rect.left - 6 || c.left >= rect.left + rect.width + 6);
  };

  let picked = null;
  let pickedDir = "left";
  for (let i = 0; i < order.length; i += 1) {
    const c = clampIn(order[i]);
    if (!coversBall(c)) {
      picked = c;
      pickedDir = order[i].dir;
      break;
    }
  }
  if (!picked) {
    // 四个方向都会被幽灵压住（极大气泡 / 极小视口）：取球左上方并夹进视口
    picked = clampIn({ left: rect.left - gap - w, top: rect.top - gap - h });
    pickedDir = "left";
  }
  // v0.16.19.1：栈内多条气泡宽度不等（短句 143px / 长句 328px），
  // 若仍按 CSS 的 flex-start 左对齐，窄气泡会离球更远（差 w - 自身宽）。
  // 这里按「贴球的那一侧」对齐：球在右→右缘对齐；球在左→左缘对齐；上下→居中。
  // 只换对齐、不换宽度（flex-start/end/center 都不改变气泡自适应宽度，不会来回抖）。
  let align = "flex-end";
  if (pickedDir === "right") {
    align = "flex-start";
  } else if (pickedDir === "above" || pickedDir === "below") {
    align = "center";
  }
  if (stack.style.alignItems !== align) {
    stack.style.setProperty("align-items", align);
  }
  const left = Math.round(picked.left);
  const top = Math.round(picked.top);
  stack.style.setProperty("left", left + "px");
  stack.style.setProperty("top", top + "px");
  stack.style.setProperty("right", "auto");
  stack.style.setProperty("bottom", "auto");
}

function mascotPlaceBubblesSoon() {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(function () {
      mascotPlaceBubbles();
    });
  } else {
    mascotPlaceBubbles();
  }
}

const BUBBLE_TITLES = {
  record: "极速记账",
  ai: "AI 正在处理",
  shot: "截图记账",
  fast: "极速记账",
  error: "处理失败",
  // v0.16：账小幽主动 / 场景化提示
  mascot: "账小幽",
  greet: "账小幽",
  pet: "账小幽",
};

function bubbleIconSvg(kind) {
  if (kind === "record" || kind === "fast") {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20l4-1 9-9-3-3-9 9-1 4z"/><path d="M13 7l3 3"/></svg>';
  }
  if (kind === "error") {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16h.01"/></svg>';
  }
  if (kind === "help") {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 114 2c-.8.7-1.5 1.1-1.5 2.2"/><path d="M12 17h.01"/></svg>';
  }
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.8 4.7L18.5 9l-4.7 1.8L12 15.5l-1.8-4.7L5.5 9l4.7-1.3L12 3z"/><path d="M18 16l.8 2.2L21 19l-2.2.8L18 22l-.8-2.2L15 19l2.2-.8L18 16z"/></svg>';
}

function createBubble(kind) {
  const stack = $("bubble-stack");
  if (!stack) {
    return null;
  }
  /* B2 修复：账小幽「主动问候 / 场景提示」气泡（kind === "mascot"）同屏最多 1 枚。
     连续切页时每次问候都会新建气泡，旧实现只有全局 4 枚上限，切页足够快就会堆到
     3~4 枚遮住正文。这里在新问候入栈前先收掉已存在的 mascot 气泡（immediate=true，
     不留残影），只认 kind === "mascot"：记账成功/截图/极速/AI/错误等操作反馈
     气泡（record/shot/fast/ai/error）行为完全不变，仍受原有 4 枚全局上限约束。 */
  if (kind === "mascot") {
    Array.from(activeBubbles.values()).forEach(function (existing) {
      if (existing.kind === "mascot") {
        removeBubble(existing, true);
      }
    });
  }
  if (activeBubbles.size >= 4) {
    const oldest = Array.from(activeBubbles.values())[0];
    removeBubble(oldest, true);
  }
  bubbleSerial += 1;
  const element = document.createElement("div");
  element.className = "bubble is-in";
  element.dataset.bubbleId = String(bubbleSerial);
  // B2：给气泡打上 kind 标记，便于验收/回归时精确区分主动问候与操作反馈气泡（不影响任何现有逻辑）
  element.dataset.bubbleKind = kind;
  // v0.16：气泡变成「账小幽在说话」——左侧小幽灵头像 + 右上角类型徽标 + 可手动关闭。
  // 结构刻意保留 .bubble-title / .bubble-msg，bubbleFinish / bubbleWriteText / bubbleAppendNote 全部照旧。
  // 关掉「显示小幽灵」后退回纯图标样式（头像由 mascotSvgHtml 提供，与 FAB / 聊天同一套图形）。
  const withAvatar = typeof mascotShowEnabled === "function" ? mascotShowEnabled() : true;
  element.innerHTML =
    (withAvatar
      ? '<span class="bubble-avatar" aria-hidden="true">' + mascotSvgHtml(24) + "</span>"
      : '<div class="bubble-icon">' + bubbleIconSvg(kind) + "</div>") +
    '<div class="bubble-main"><div class="bubble-title-row">' +
    '<span class="bubble-kind">' +
    bubbleIconSvg(kind) +
    "</span>" +
    '<div class="bubble-title">' +
    escapeHtml(BUBBLE_TITLES[kind] || "处理中") +
    "</div></div><div class=\"bubble-msg\"></div></div>" +
    '<button class="bubble-close" type="button" aria-label="关闭这条提示"><span aria-hidden="true">×</span></button>' +
    '<div class="bubble-progress"></div>';
  stack.prepend(element);
  mascotPlaceBubblesSoon();
  const bubble = {
    id: bubbleSerial,
    element: element,
    kind: kind,
    ready: false,
    typingTimer: null,
    countdownTimer: null,
    fadeTimer: null,
  };
  activeBubbles.set(bubble.id, bubble);
  const closeBtn = element.querySelector(".bubble-close");
  if (closeBtn) {
    closeBtn.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      removeBubble(bubble, false);
    });
  }
  return bubble;
}

function removeBubble(bubble, immediate) {
  if (!bubble || bubble.removed) {
    return;
  }
  bubble.removed = true;
  if (bubble.typingTimer) {
    window.clearInterval(bubble.typingTimer);
    bubble.typingTimer = null;
  }
  if (bubble.countdownTimer) {
    window.clearTimeout(bubble.countdownTimer);
    bubble.countdownTimer = null;
  }
  activeBubbles.delete(bubble.id);
  if (immediate) {
    bubble.element.remove();
    mascotPlaceBubblesSoon();
    return;
  }
  bubble.element.classList.add("is-out");
  window.setTimeout(function () {
    bubble.element.remove();
    mascotPlaceBubblesSoon();
  }, 340);
}

function bubbleWriteText(bubble, text, thinking) {
  if (!bubble || bubble.removed) {
    return;
  }
  const messageElement = bubble.element.querySelector(".bubble-msg");
  if (!messageElement) {
    return;
  }
  if (bubble.typingTimer) {
    window.clearInterval(bubble.typingTimer);
    bubble.typingTimer = null;
  }
  const fullText = String(text || "");
  messageElement.classList.toggle("is-thinking", Boolean(thinking));
  messageElement.innerHTML = '<span class="bubble-typed"></span>';
  const typed = messageElement.querySelector(".bubble-typed");
  if (thinking) {
    const dots = document.createElement("span");
    dots.className = "bubble-dots";
    dots.innerHTML = "<i></i><i></i><i></i>";
    messageElement.insertBefore(dots, typed);
  }
  let index = 0;
  bubble.typingTimer = window.setInterval(function () {
    index += 1;
    typed.textContent = fullText.slice(0, index);
    if (index >= fullText.length) {
      window.clearInterval(bubble.typingTimer);
      bubble.typingTimer = null;
      messageElement.classList.remove("is-thinking");
    }
  }, 16);
}

function bubbleStatus(bubble, text) {
  bubbleWriteText(bubble, text, true);
}

/**
 * v0.11.5：从任意一层数据里取 AI 模糊纠正提示，如「识别到相似账户，已自动匹配为“微信”」
 */
function aiAutoCorrectedMsg(data) {
  if (!data) {
    return "";
  }
  const candidates = [
    data.auto_corrected_msg,
    data.record && data.record.auto_corrected_msg,
    data.payload && data.payload.auto_corrected_msg,
    data.payload && data.payload.record && data.payload.record.auto_corrected_msg,
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    const item = candidates[i];
    if (typeof item === "string" && item.trim()) {
      return item.trim();
    }
  }
  return "";
}

/**
 * 在气泡正文下面补一行灰色小字（自动纠正提示、报销提醒等），主文案保持一行
 */
function bubbleAppendNote(bubble, text) {
  if (!bubble || bubble.removed || !bubble.element || !text) {
    return;
  }
  const main = bubble.element.querySelector(".bubble-main");
  if (!main) {
    return;
  }
  let note = main.querySelector(".bubble-note");
  if (!note) {
    note = document.createElement("p");
    note.className = "bubble-note";
    main.appendChild(note);
  }
  note.textContent = text;
}

/**
 * 成功气泡内挂一个迷你「修改」表单（v0.11.4，v0.11.5 升级）
 * 用户直接在气泡里说「改成微信零钱，金额 50」，后端拿原账单完整 JSON 让 AI 全量覆盖。
 */
function attachBubbleRevise(bubble, recordId) {
  if (!bubble || bubble.removed || !recordId || !bubble.element) {
    return;
  }
  const main = bubble.element.querySelector(".bubble-main");
  if (!main || main.querySelector(".bubble-revise")) {
    return;
  }
  bubble.noFade = true;
  if (bubble.countdownTimer) {
    window.clearTimeout(bubble.countdownTimer);
    bubble.countdownTimer = null;
  }
  const progress = bubble.element.querySelector(".bubble-progress");
  if (progress) {
    progress.classList.add("d-none");
  }
  const form = document.createElement("div");
  form.className = "bubble-revise";
  form.innerHTML =
    '<input class="bubble-revise-input" type="text" maxlength="200" placeholder="哪里不对直接说，如：改成微信零钱，金额 50">' +
    '<button class="bubble-revise-btn" type="button">修改</button>' +
    '<p class="bubble-revise-error" hidden></p>';
  main.appendChild(form);
  const input = form.querySelector(".bubble-revise-input");
  const button = form.querySelector(".bubble-revise-btn");
  const errorElement = form.querySelector(".bubble-revise-error");
  let targetId = recordId;
  // 气泡浮在页面底部：点输入框不能触发「打开账单详情」，也不能被全局快捷键截走
  form.addEventListener("click", function (event) {
    event.stopPropagation();
  });
  form.addEventListener("mousedown", function (event) {
    event.stopPropagation();
  });
  form.addEventListener("keydown", function (event) {
    event.stopPropagation();
  });

  async function submitRevise() {
    const text = String(input.value || "").trim();
    if (!text) {
      input.focus();
      return;
    }
    button.disabled = true;
    button.textContent = "提交中";
    errorElement.hidden = true;
    errorElement.textContent = "";
    try {
      // v0.11.5：气泡内多轮纠错走自然语言接口——后端把原账单完整 JSON 交给 AI，
      // 要求未提及的字段继承原值，拿到完整 JSON 后全量 UPDATE（账户余额自动回滚/重算）
      const data = await apiRecordRequest(
        "/api/records/" + targetId + "/ai-revise",
        jsonOptions("POST", { text: text })
      );
      const record = (data && data.record) || {};
      const updatedId = (data && data.id) || record.id || targetId;
      targetId = updatedId;
      bubble.element.classList.remove("is-error", "is-done", "is-warn");
      bubble.element.classList.add("is-done");
      bubble.element.dataset.recordId = String(updatedId);
      bubble.element.classList.add("is-clickable");
      const titleElement = bubble.element.querySelector(".bubble-title");
      if (titleElement) {
        titleElement.textContent = "已更新这笔账";
      }
      const summary = aiRecordSummary(record) || "已按你说的改好";
      bubbleWriteText(bubble, "已更新为 " + summary, false);
      bubbleAppendNote(bubble, aiAutoCorrectedMsg(data));
      const warnings = (data && data.warnings) || [];
      if (warnings.length) {
        bubbleAppendNote(bubble, warnings.join("；"));
      }
      input.value = "";
      toast("已更新为 " + summary, "success");
      refresh().catch(function () {});
    } catch (error) {
      errorElement.hidden = false;
      errorElement.textContent = (error && error.message) || "修改失败，请重试";
    } finally {
      button.disabled = false;
      button.textContent = "修改";
    }
  }

  button.addEventListener("click", function (event) {
    event.preventDefault();
    submitRevise();
  });
  input.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submitRevise();
    }
  });
  // 有修改入口的气泡常驻，不自动淡出
  bubble.ready = true;
  bubble.noFade = true;
}

function bubbleFinish(bubble, config) {
  config = config || {};
  if (!bubble || bubble.removed) {
    return;
  }
  const element = bubble.element;
  const titleElement = element.querySelector(".bubble-title");
  if (titleElement && config.title) {
    titleElement.textContent = config.title;
  }
  if (config.error) {
    element.classList.add("is-error");
  } else if (config.warn) {
    // 置信度不足：黄色提醒，让用户核对分类与金额
    element.classList.remove("is-done", "is-error");
    element.classList.add("is-warn");
  } else {
    element.classList.add("is-done");
  }
  bubbleWriteText(bubble, config.message || "", false);
  if (config.recordId) {
    element.dataset.recordId = String(config.recordId);
    element.classList.add("is-clickable");
  }
  bubble.ready = true;
  // v0.17（A1）/阶段2：非幽灵气泡完成才算新消息，且只有"用户当时没看到"才挂未读。
  // 错误态、mascotSay 系、以及前台可见/正在操作的场景都不计（前台 toast/气泡当场可见）。
  if (
    !config.error &&
    config.source !== "mascot" &&
    bubble.kind &&
    bubble.kind !== "mascot" &&
    mascotMessageUnseen()
  ) {
    mascotBumpChatUnread(1);
  }
  bubbleStartCountdown(bubble, BUBBLE_FADE_MS);
}

function bubbleStartCountdown(bubble, delay) {
  // noFade：气泡里挂了「修改」表单或需要用户操作，不能三秒就消失
  if (!bubble || bubble.removed || !bubble.ready || bubble.noFade) {
    return;
  }
  if (bubble.countdownTimer) {
    window.clearTimeout(bubble.countdownTimer);
  }
  const progress = bubble.element.querySelector(".bubble-progress");
  if (progress) {
    progress.classList.remove("is-paused");
    progress.style.animationDuration = (delay || BUBBLE_FADE_MS) + "ms";
  }
  bubble.countdownTimer = window.setTimeout(function () {
    bubble.countdownTimer = null;
    removeBubble(bubble, false);
  }, delay || BUBBLE_FADE_MS);
}

function pauseBubbleCountdowns() {
  activeBubbles.forEach(function (bubble) {
    if (bubble.countdownTimer) {
      window.clearTimeout(bubble.countdownTimer);
      bubble.countdownTimer = null;
    }
    const progress = bubble.element.querySelector(".bubble-progress");
    if (progress) {
      progress.classList.add("is-paused");
    }
  });
}

function resumeBubbleCountdowns() {
  activeBubbles.forEach(function (bubble) {
    if (bubble.ready && !bubble.noFade && !bubble.countdownTimer && !bubble.removed) {
      bubbleStartCountdown(bubble, 1600);
    }
  });
}

/* ---------- AI 极速本地拦截 ---------- */

function localDateISO(offsetDays) {
  const date = new Date();
  date.setDate(date.getDate() + (offsetDays || 0));
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return year + "-" + month + "-" + day;
}

/**
 * v0.10：AI 输入框前置正则拦截。
 * 「午饭30」「昨天打车30元」这类一句话直接走 POST /api/records，
 * 避免为一个简单记账再走一次大模型。
 */
function aiQuickCommand(text) {
  const raw = String(text || "").trim();
  if (!raw || raw.length > 40) {
    return null;
  }
  if (/借|还|报销|代买|转账|联系人|添加|删除|查询|修改|多少/.test(raw)) {
    return null;
  }
  const match = raw.match(
    /^(今天|昨天|前天)?\s*(?:我)?\s*(?:花|花了|消费|买了|付了|付|收|收了|赚了|入账)?\s*([\u4e00-\u9fa5]{1,8})?\s*(\d+(?:\.\d{1,2})?)\s*(?:元|块|块钱|人民币|rmb|¥|￥)?\s*$/i
  );
  if (!match) {
    return null;
  }
  const dayWord = match[1] || "";
  const categoryText = (match[2] || "").trim();
  const amount = cents(match[3]);
  if (!(amount > 0)) {
    return null;
  }
  let account = "现金";
  (state.accounts || []).forEach(function (item) {
    const name = String(item.name || "");
    // 纯数字账户名属于历史脏数据，不参与匹配，否则「餐饮30」会被账户「3」抢走
    if (!name || /^\d+$/.test(name)) {
      return;
    }
    if (raw.indexOf(name) !== -1 && name.length > account.length) {
      account = name;
    }
  });
  const isIncome = /^收|赚|工资|奖金|红包|退款|利息/.test(raw);
  const dateOffset = dayWord === "昨天" ? -1 : dayWord === "前天" ? -2 : 0;
  const category = categoryText || (isIncome ? "其他收入" : "其他支出");
  return {
    payload: {
      amount: amount,
      type: isIncome ? "income" : "expense",
      account: account,
      category: category,
      date: localDateISO(dateOffset) + " 12:00",
      note: raw,
    },
    label: "已记一笔「" + raw + "」",
  };
}

async function runFastRecord(quick) {
  const bubble = createBubble("fast");
  if (!bubble) {
    return;
  }
  bubbleStatus(bubble, "极速识别中…");
  try {
    const data = await api("/api/records", jsonOptions("POST", quick.payload));
    bubbleFinish(bubble, {
      title: "记账成功",
      message: quick.label,
      recordId: data && data.id,
    });
    refresh().catch(function () {});
  } catch (error) {
    bubbleFinish(bubble, { title: "记账失败", message: error.message || "请稍后再试", error: true });
  }
}

/* ---------- AI 流式解析（SSE） ---------- */

const AI_STATUS_TEXT = {
  connecting: "正在连接 AI…",
  thinking: "AI 正在思考…",
  extracting_amount: "正在识别金额…",
  extracting_type: "正在判断收支类型…",
  extracting_category: "正在匹配分类…",
  resolving_category: "正在匹配分类…",
  extracting_account: "正在确认账户…",
  extracting_date: "正在解析日期…",
  extracting_contact: "正在识别联系人…",
  // v0.13.3：invest_buy 的事件序列 thinking → extracting_amount → resolving_invest → need_confirm
  resolving_invest: "正在匹配标的…",
  writing: "正在写入账本…",
  saving: "正在保存账目…",
  done: "处理完成",
};

function aiStatusText(status, message) {
  if (message) {
    return message;
  }
  return AI_STATUS_TEXT[status] || "正在解析…";
}

function aiActionTitle(action) {
  if (action === "debt") {
    return "借贷已记录";
  }
  if (action === "add_contact") {
    return "联系人已添加";
  }
  return "记账成功";
}

function aiResultRecordId(result) {
  if (!result) {
    return null;
  }
  if (result.payload && result.payload.id) {
    return result.payload.id;
  }
  if (result.payload && result.payload.record && result.payload.record.id) {
    return result.payload.record.id;
  }
  if (result.record && result.record.id) {
    return result.record.id;
  }
  if (result.id) {
    return result.id;
  }
  return null;
}

/** 从任意一层数据里取 AI 写库后的账目对象：payload.record → record → payload → 顶层 */
function aiResultRecord(result) {
  if (!result) {
    return null;
  }
  const candidates = [
    result.payload && result.payload.record,
    result.record,
    result.payload,
    result,
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    const item = candidates[i];
    if (item && typeof item === "object" && (item.type || item.amount !== undefined)) {
      return item;
    }
  }
  return null;
}

/**
 * v0.13.3：转账成功后在气泡里补一张小卡片（转出 / 转入 / 金额 / 手续费）。
 * 转账只是「账户之间挪钱」，写 records 联动 balance，不碰 holdings，
 * 所以这里只做展示，**不改任何落库路径**。
 */
function attachTransferSummary(bubble, terminal) {
  const record = aiResultRecord(terminal);
  if (!bubble || bubble.removed || !record || record.type !== "transfer") {
    return false;
  }
  const fee = Number(record.fee || 0);
  const rows = [
    { label: "转出账户", value: record.account || "-" },
    { label: "转入账户", value: record.to_account || "-" },
    { label: "金额", value: money(record.amount) },
  ];
  if (fee > 0) {
    rows.push({ label: "手续费", value: money(fee) });
  }
  attachBubbleCard(bubble, rows);
  return true;
}

/** 在气泡正文下挂一张两列小卡片（label / value），与「修改」表单互斥 */
function attachBubbleCard(bubble, rows) {
  if (!bubble || bubble.removed || !bubble.element || !rows || !rows.length) {
    return null;
  }
  const main = bubble.element.querySelector(".bubble-main");
  if (!main || main.querySelector(".bubble-card")) {
    return null;
  }
  const card = document.createElement("div");
  card.className = "bubble-card";
  card.innerHTML = rows
    .map(function (row) {
      return (
        '<div class="bubble-card-row"><span class="bubble-card-label">' +
        escapeHtml(row.label) +
        '</span><span class="bubble-card-value">' +
        escapeHtml(row.value) +
        "</span></div>"
      );
    })
    .join("");
  main.appendChild(card);
  return card;
}

function restoreAiInput(text) {
  const input = $("ai-input");
  if (input) {
    input.value = text;
  }
}

/** 防重命中：先弹窗让用户确认，确认后用 force 重发整个流程 */
async function handleAiDuplicate(bubble, text, payload) {
  // 兼容两种负载：{duplicate: {账单}} 或 {duplicate: true, candidate: {账单}}
  const candidate = payload && (payload.duplicate && typeof payload.duplicate === "object" ? payload.duplicate : payload.candidate);
  const accepted = await openDuplicateModal(candidate, payload && payload.parsed);
  if (!accepted) {
    bubbleFinish(bubble, {
      title: "已取消记账",
      message: "这笔账没有保存；如果确实是新账，可以再发一次",
      error: true,
    });
    return;
  }
  bubbleStatus(bubble, "已确认重复，正在重新记账…");
  removeBubble(bubble, true);
  runAiStream(text, true);
}

async function runAiStream(text, force, source) {
  const bubble = createBubble("ai");
  if (!bubble) {
    return;
  }
  bubbleStatus(bubble, "正在理解您的指令…");

  let terminal = null;
  let duplicatePayload = null;
  // v0.13.3：invest_buy 专用。后端推到 need_confirm 就停（此时没有写任何库），
  // 确认由前端直接 POST /api/invest/holdings，与手动建仓同一个入账口（设计 D10）。
  let needConfirmPayload = null;
  try {
    const body = { text: text };
    if (force) {
      body.force = true;
    }
    // v0.16.20 U5：语音入口显式标记 ai_voice；文字入口省略，由后端默认 ai_text
    if (source) {
      body.source = source;
    }
    const response = await fetch("/api/records/ai/stream", jsonOptions("POST", body));
    const contentType = String(response.headers.get("content-type") || "");
    if (!response.ok || !response.body || contentType.indexOf("text/event-stream") === -1) {
      throw new Error("stream-unsupported");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    streamLoop: while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      let separator = buffer.indexOf("\n\n");
      while (separator >= 0) {
        const rawEvent = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        separator = buffer.indexOf("\n\n");
        const dataLines = rawEvent
          .split(/\r?\n/)
          .filter(function (line) {
            return line.indexOf("data:") === 0;
          })
          .map(function (line) {
            return line.slice(5).trim();
          });
        if (!dataLines.length) {
          continue;
        }
        let payload = null;
        try {
          payload = JSON.parse(dataLines.join("\n"));
        } catch (error) {
          continue;
        }
        if (!payload) {
          continue;
        }
        const status = String(payload.status || "");
        // 防重：后端此时没有保存，停止读流，弹窗确认后带 force 重发
        if (status === "duplicate") {
          duplicatePayload = payload;
          if (reader && typeof reader.cancel === "function") {
            reader.cancel().catch(function () {});
          }
          break streamLoop;
        }
        // v0.13.3：投资建仓待确认。必须像 duplicate 一样 break，否则流走完会被当成
        // 「没有 terminal」→ fallbackAiRequest 二次请求（F4 已知坑）。
        if (status === "need_confirm" && payload.action === "invest_buy") {
          needConfirmPayload = payload;
          if (reader && typeof reader.cancel === "function") {
            reader.cancel().catch(function () {});
          }
          break streamLoop;
        }
        if (
          status === "done" ||
          status === "success" ||
          status === "error" ||
          status === "unknown" ||
          payload.action === "unknown" ||
          (payload.payload && payload.payload.action === "unknown")
        ) {
          terminal = payload;
          continue;
        }
        bubbleStatus(bubble, aiStatusText(status, payload.msg || payload.message));
      }
    }
  } catch (error) {
    fallbackAiRequest(bubble, text, force);
    return;
  }

  if (duplicatePayload) {
    await handleAiDuplicate(bubble, text, duplicatePayload);
    return;
  }

  // v0.13.3：投资建仓确认卡（渲染与落库都在 invest-v0133.js 里，这里只做分流）
  if (needConfirmPayload) {
    if (typeof window.handleInvestConfirm === "function") {
      window.handleInvestConfirm(bubble, text, needConfirmPayload);
      return;
    }
    bubbleFinish(bubble, {
      title: "AI 解析失败",
      message: "投资建仓模块未加载，请刷新页面重试",
      error: true,
    });
    restoreAiInput(text);
    return;
  }

  if (!terminal) {
    fallbackAiRequest(bubble, text, force);
    return;
  }

  const action = terminal.action || (terminal.payload && terminal.payload.action) || "record";
  const failed =
    terminal.status === "error" ||
    terminal.status === "unknown" ||
    Boolean(terminal.error) ||
    action === "unknown";

  if (failed) {
    const unknown = action === "unknown" || terminal.status === "unknown";
    bubbleFinish(bubble, {
      title: unknown ? "AI 无法理解" : "AI 解析失败",
      message: terminal.error || terminal.message || terminal.msg || (unknown ? "换一种说法再试试？" : "请稍后再试"),
      error: true,
    });
    restoreAiInput(text);
    window.setTimeout(function () {
      openAiModal();
    }, 300);
    return;
  }

  // v0.11.4：done 事件顶层也带 confidence，低于 80 分给黄牌提醒核对
  const confidence = aiConfidenceOf(terminal);
  const warn = confidence !== null && confidence < AI_CONFIDENCE_WARN;
  const recordId = action === "record" ? aiResultRecordId(terminal) : null;
  // v0.13.3：转账单独一个标题，避免和「记账成功」混在一起看不出是挪钱
  const isTransfer = attachTransferSummary(bubble, terminal);
  bubbleFinish(bubble, {
    title: warn ? "识别成功，请核对" : isTransfer ? "转账已记录" : aiActionTitle(action),
    message:
      (terminal.message || terminal.msg || "已写入账本") +
      (warn ? "，置信度 " + confidence + "%，请核对分类与金额" : ""),
    recordId: recordId,
    warn: warn,
  });
  if (action === "record") {
    attachBubbleRevise(bubble, recordId);
  }
  bubbleAppendNote(bubble, aiAutoCorrectedMsg(terminal));
  attachNewAccountHint(bubble, terminal);
  refresh().catch(function () {});
}

async function fallbackAiRequest(bubble, text, force) {
  if (!bubble || bubble.removed) {
    return;
  }
  bubbleStatus(bubble, "流式接口不可用，改用普通解析…");
  try {
    const body = { text: text };
    if (force) {
      body.force = true;
    }
    const data = await apiRecordRequest("/api/records/ai", jsonOptions("POST", body));
    // v0.13.3：invest_buy 在普通接口上也是 HTTP 200 + status=="need_confirm"（同样未写库），
    // 与 SSE 走同一张确认卡，保证流式不可用时投资指令不会退化成「AI 无法理解」
    if (data && data.status === "need_confirm" && data.action === "invest_buy") {
      if (typeof window.handleInvestConfirm === "function") {
        window.handleInvestConfirm(bubble, text, data);
        return;
      }
    }
    // 普通接口的防重是 HTTP 200 + status=="duplicate"，同样未保存
    if (data && data.status === "duplicate") {
      const accepted = await openDuplicateModal(data.duplicate, data.parsed);
      if (!accepted) {
        bubbleFinish(bubble, { title: "已取消记账", message: "这笔账没有保存", error: true });
        return;
      }
      bubbleStatus(bubble, "已确认重复，正在重新记账…");
      removeBubble(bubble, true);
      runAiStream(text, true);
      return;
    }
    const action = data.action || "record";
    const record = data.record || data;
    const recordId = action === "record" ? (record && record.id) || data.id : null;
    const confidence = aiConfidenceOf(data);
    const warn = confidence !== null && confidence < AI_CONFIDENCE_WARN;
    bubbleFinish(bubble, {
      title: warn ? "识别成功，请核对" : aiActionTitle(action),
      message: "已写入账本" + (warn ? "，置信度 " + confidence + "%，请核对分类与金额" : ""),
      recordId: recordId,
      warn: warn,
    });
    if (action === "record") {
      attachBubbleRevise(bubble, recordId);
    }
    bubbleAppendNote(bubble, aiAutoCorrectedMsg(data));
    attachNewAccountHint(bubble, data);
    refresh().catch(function () {});
  } catch (error) {
    bubbleFinish(bubble, {
      title: "AI 解析失败",
      message: error.message || "请稍后再试",
      error: true,
    });
    restoreAiInput(text);
  }
}

/* ==================== v0.11.4：置信度 / 防重复 / AI 纠错 ==================== */

// 置信度低于 80 分就给黄牌，提醒用户核对分类与金额
const AI_CONFIDENCE_WARN = 80;

/** 从任意一层数据里取 confidence：顶层 → record → payload → payload.record */
function aiConfidenceOf(data) {
  if (!data) {
    return null;
  }
  const candidates = [
    data.confidence,
    data.record && data.record.confidence,
    data.payload && data.payload.confidence,
    data.payload && data.payload.record && data.payload.record.confidence,
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    const value = Number(candidates[i]);
    if (Number.isFinite(value) && value >= 0) {
      return Math.round(value);
    }
  }
  return null;
}

/**
 * 从气泡 / 纠错弹窗的自由文本里剥出分类名：
 * 「改成交通」「分类改为餐饮」「请帮我改成购物」→ 交通 / 餐饮 / 购物。
 */
function extractCorrectedCategory(text) {
  let value = String(text || "").trim();
  const prefixes = [
    "请帮我改成",
    "请帮我改为",
    "帮我改成",
    "帮我改为",
    "请改成",
    "请改为",
    "分类改成",
    "分类改为",
    "分类是",
    "改成",
    "修改成",
    "改为",
    "修改为",
    "换成",
    "应该是",
  ];
  let matched = true;
  while (matched && value) {
    matched = false;
    for (let i = 0; i < prefixes.length; i += 1) {
      if (value.indexOf(prefixes[i]) === 0) {
        value = value.slice(prefixes[i].length).trim();
        matched = true;
        break;
      }
    }
  }
  // 去掉开头的冒号 / 逗号和首尾成对的引号、书名号
  value = value
    .replace(/^[：:，,\s]+/, "")
    .replace(/^[「『"'“]/, "")
    .replace(/[」』"'”]$/, "")
    .trim();
  return value;
}

/** 气泡 / Toast 里的一句话账单摘要：金额 · 分类 · 商户（没有商户就用备注 / 账户） */
function aiRecordSummary(record) {
  const row = record || {};
  const parts = [];
  if (row.amount !== undefined && row.amount !== null && row.amount !== "") {
    parts.push(money(row.amount));
  }
  const category = row.category || row.category_name || "";
  if (category) {
    parts.push(category);
  }
  const merchant = row.merchant || row.note || row.account || "";
  if (merchant) {
    parts.push(merchant);
  }
  return parts.length ? parts.join(" · ") : "已写入账本";
}

/**
 * 记账类接口专用请求（v0.11.4）
 * 后端命中防重时返回 HTTP 409 {duplicate:true,candidate,parsed}；
 * 普通 api() 会把非 2xx 当错误并丢掉响应体，这里把「重复」当成一种正常结果返回，
 * 由调用方弹窗确认。返回 {status:"duplicate", duplicate, parsed} 或正常响应体。
 * v0.16.9：第 4 个参数可传外部 AbortSignal（聊天框传图时用户关面板就能真的掐断请求）。
 */
async function apiRecordRequest(path, options, timeoutMs, externalSignal) {
  const waitMs = Number(timeoutMs) || REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = window.setTimeout(function () {
    controller.abort();
  }, waitMs);
  let externalAborted = false;
  const onExternalAbort = function () {
    externalAborted = true;
    controller.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      externalAborted = true;
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  let response;
  try {
    response = await fetch(path, Object.assign({}, options, { signal: controller.signal }));
  } catch (error) {
    if (error && error.name === "AbortError") {
      if (externalAborted) {
        const cancelled = new Error("已取消");
        cancelled.aborted = true;
        throw cancelled;
      }
      throw new Error("请求超时（" + Math.round(waitMs / 1000) + " 秒），请检查网络后重试");
    }
    if (error instanceof TypeError) {
      throw new Error("网络连接失败，请确认后端服务已启动");
    }
    throw error;
  } finally {
    window.clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
  let data = null;
  try {
    data = await response.json();
  } catch (error) {
    data = null;
  }
  const candidate =
    data &&
    (data.candidate ||
      (data.duplicate && typeof data.duplicate === "object" ? data.duplicate : null));
  const duplicated =
    Boolean(candidate) ||
    Boolean(data && (data.duplicate === true || data.status === "duplicate"));
  if (duplicated) {
    return {
      status: "duplicate",
      duplicate: candidate,
      parsed: data.parsed,
    };
  }
  if (!response.ok) {
    const message = (data && data.error) || "请求失败（HTTP " + response.status + "）";
    // v0.16.9：把 HTTP 状态码带出来，聊天框传图才能按 413/422/502 分别说人话
    const failure = new Error(message);
    failure.status = response.status;
    throw failure;
  }
  return data;
}

/* ---------- 10 分钟内相似账目：确认后仍然记账 ---------- */

let duplicateModalInstance = null;
let duplicateResolver = null;

function ensureDuplicateModal() {
  if (duplicateModalInstance) {
    return duplicateModalInstance;
  }
  const element = $("duplicate-modal");
  if (!element || !window.bootstrap) {
    return null;
  }
  duplicateModalInstance = new window.bootstrap.Modal(element, { backdrop: "static" });
  bindEscClose(element, duplicateModalInstance);
  // 回车 = 仍然记账（弹窗内 Enter 提交规范；焦点在按钮上时走按钮自己的默认行为）
  element.addEventListener("keydown", function (event) {
    if (event.key !== "Enter" || event.isComposing) {
      return;
    }
    const tag = String((event.target && event.target.tagName) || "").toLowerCase();
    if (tag === "button" || tag === "a") {
      return;
    }
    event.preventDefault();
    resolveDuplicateChoice(true);
  });
  // 点 X / Esc / 点取消都会走到这里：没明确选「仍然记账」就按取消处理
  element.addEventListener("hidden.bs.modal", function () {
    if (duplicateResolver) {
      const resolve = duplicateResolver;
      duplicateResolver = null;
      resolve(false);
    }
  });
  if ($("duplicate-force-btn")) {
    $("duplicate-force-btn").addEventListener("click", function () {
      resolveDuplicateChoice(true);
    });
  }
  if ($("duplicate-cancel-btn")) {
    $("duplicate-cancel-btn").addEventListener("click", function () {
      resolveDuplicateChoice(false);
    });
  }
  return duplicateModalInstance;
}

function resolveDuplicateChoice(accepted) {
  const resolve = duplicateResolver;
  duplicateResolver = null;
  if (duplicateModalInstance) {
    duplicateModalInstance.hide();
  }
  if (resolve) {
    resolve(Boolean(accepted));
  }
}

function duplicateRowHtml(label, valueHtml) {
  return "<li><span>" + escapeHtml(label) + "</span><b>" + valueHtml + "</b></li>";
}

/** 左右两栏对比：本次要记 vs 刚记过的 */
function fillDuplicateCompare(duplicate, parsed) {
  const current = parsed && typeof parsed === "object" ? parsed : {};
  const old = duplicate && typeof duplicate === "object" ? duplicate : {};
  // v0.15.2 截图去重：后端会带 kind（exact / possible）与一句人话 summary。
  // 这两个分支只改弹窗文案与按钮，比对表本身照旧渲染。
  const kind = typeof old.kind === "string" ? old.kind : "";
  const titleElement = $("duplicate-modal-title");
  const hintElement = document.querySelector("#duplicate-modal .duplicate-hint");
  const forceButton = $("duplicate-force-btn");
  if (kind === "exact" || kind === "possible") {
    if (titleElement) {
      titleElement.textContent = kind === "exact" ? "这份截图已经记过账" : "这张截图可能已经记过";
    }
    if (hintElement) {
      // summary 由后端拼好（金额/日期/商户都在里面），前端只补「默认不新建」这句判据
      hintElement.textContent =
        (old.summary || "这张截图之前已经记过账") +
        " " +
        (kind === "exact"
          ? "不用再记一次，关掉即可。"
          : "默认不新建；确认是另一笔再点「仍然记账」。");
    }
    if (forceButton) {
      // exact = 字节完全一致，绝不给「仍然记账」，避免一键造出重复账
      forceButton.style.display = kind === "exact" ? "none" : "";
    }
  } else {
    if (titleElement) {
      titleElement.textContent = "10 分钟内有一笔相似账目";
    }
    if (hintElement) {
      hintElement.textContent = "这笔账还没有保存，先对比一下再决定：确实是另一笔就点「仍然记账」。";
    }
    if (forceButton) {
      forceButton.style.display = "";
    }
  }
  const newList = $("duplicate-new-list");
  const oldList = $("duplicate-old-list");
  function amountText(row) {
    return row && row.amount !== undefined && row.amount !== null && row.amount !== ""
      ? escapeHtml(money(row.amount))
      : "—";
  }
  function noteText(row) {
    const value = (row && (row.merchant || row.note)) || "";
    return value ? escapeHtml(value) : "—";
  }
  function categoryText(row) {
    const value = (row && (row.category || row.category_name)) || "";
    return value ? escapeHtml(value) : "—";
  }
  function accountText(row) {
    const value = (row && row.account) || "";
    return value ? escapeHtml(value) : "—";
  }
  function dateText(row) {
    const value = (row && row.date) || "";
    return value ? escapeHtml(displayDate(value)) : "—";
  }
  if (newList) {
    newList.innerHTML = [
      duplicateRowHtml("金额", amountText(current)),
      duplicateRowHtml("商户/备注", noteText(current)),
      duplicateRowHtml("分类", categoryText(current)),
      duplicateRowHtml("账户", accountText(current)),
      duplicateRowHtml("时间", dateText(current)),
    ].join("");
  }
  if (oldList) {
    oldList.innerHTML = [
      duplicateRowHtml("金额", amountText(old)),
      duplicateRowHtml("商户/备注", noteText(old)),
      duplicateRowHtml("分类", categoryText(old)),
      duplicateRowHtml("账户", accountText(old)),
      duplicateRowHtml("时间", dateText(old)),
    ].join("");
  }
}

/**
 * 弹出防重确认框，返回 Promise<boolean>：true = 仍然记账，false = 取消
 * 账此刻还没保存，所以取消只是什么都不做。
 */
function openDuplicateModal(duplicate, parsed) {
  const modal = ensureDuplicateModal();
  if (!modal) {
    toast("10 分钟内有一笔相似账目，这次没有保存", "warn");
    return Promise.resolve(false);
  }
  fillDuplicateCompare(duplicate, parsed);
  const errorElement = $("duplicate-error");
  if (errorElement) {
    errorElement.hidden = true;
    errorElement.textContent = "";
  }
  // 极端情况下如果上一次还没结束，先按取消收尾，避免 Promise 悬空
  if (duplicateResolver) {
    const previous = duplicateResolver;
    duplicateResolver = null;
    previous(false);
  }
  return new Promise(function (resolve) {
    duplicateResolver = resolve;
    modal.show();
  });
}

/**
 * 手工记账保存前查一次重复（接口没上线 / 请求失败都直接放行，不能拦住正常记账）
 * @returns {Promise<object|null>} 命中时返回 {duplicate, parsed}
 */
async function checkDuplicateBeforeSave(values) {
  try {
    const query =
      "?amount=" +
      encodeURIComponent(String((values && values.amount) || "")) +
      "&note=" +
      encodeURIComponent(String((values && values.note) || "")) +
      "&account=" +
      encodeURIComponent(String((values && values.account) || ""));
    const data = await apiRecordRequest("/api/records/duplicate-check" + query, { method: "GET" }, 6000);
    if (!data) {
      return null;
    }
    // 契约（Lead m00176）：返回 {duplicate:bool, candidate}；也兼容 409 或 status=="duplicate"
    if (data.status === "duplicate") {
      return { duplicate: data.duplicate, parsed: data.parsed };
    }
    if (data.duplicate) {
      return { duplicate: data.candidate || data.duplicate, parsed: data.parsed };
    }
  } catch (error) {
    // 后端还没实现该接口 / 请求失败时静默放行，保留原有保存流程
  }
  return null;
}

/* ---------- AI 纠错：把正确分类记进反馈库 ---------- */

let correctModalInstance = null;
let correctRecordId = null;

function ensureCorrectModal() {
  if (correctModalInstance) {
    return correctModalInstance;
  }
  const element = $("correct-modal");
  if (!element || !window.bootstrap) {
    return null;
  }
  correctModalInstance = new window.bootstrap.Modal(element);
  bindEscClose(element, correctModalInstance);
  bindEnterSubmit(element, submitCorrect);
  element.addEventListener("hidden.bs.modal", function () {
    correctRecordId = null;
    const errorElement = $("correct-error");
    if (errorElement) {
      errorElement.hidden = true;
      errorElement.textContent = "";
    }
  });
  if ($("correct-submit-btn")) {
    $("correct-submit-btn").addEventListener("click", submitCorrect);
  }
  return correctModalInstance;
}

/** 分类下拉：一级 + 二级都列出来，同名去重 */
function fillCorrectCategoryOptions(currentCategory) {
  const select = $("correct-category");
  if (!select) {
    return;
  }
  const names = [];
  function addName(name) {
    const text = String(name || "").trim();
    if (text && names.indexOf(text) < 0) {
      names.push(text);
    }
  }
  (state.categories || []).forEach(function (top) {
    addName(top.name);
    (top.children || []).forEach(function (child) {
      addName(child.name);
    });
  });
  select.innerHTML = '<option value="">请选择分类…</option>';
  names.forEach(function (name) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    select.appendChild(option);
  });
  if (currentCategory && names.indexOf(currentCategory) >= 0) {
    select.value = currentCategory;
  }
}

/** 账户下拉：用当前账户表填充，并回填原账单的账户 */
function fillCorrectAccountOptions(currentAccount) {
  const select = $("correct-account");
  if (!select) {
    return;
  }
  const names = [];
  (state.accounts || []).forEach(function (account) {
    const name = String((account && account.name) || "").trim();
    if (name && names.indexOf(name) < 0) {
      names.push(name);
    }
  });
  select.innerHTML = '<option value="">请选择账户…</option>';
  names.forEach(function (name) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    select.appendChild(option);
  });
  if (currentAccount && names.indexOf(currentAccount) >= 0) {
    select.value = currentAccount;
  }
}

/** 详情弹窗点「AI 纠错」：先收起详情，再开纠错弹窗 */
function openRecordCorrectModal() {
  const recordId = state.detailRecordId;
  const record = recordId ? findRecordById(recordId) : null;
  if (!record) {
    toastValidation("找不到这条账单，请刷新后再试");
    return;
  }
  const modal = ensureCorrectModal();
  if (!modal) {
    return;
  }
  correctRecordId = record.id;
  const current = $("correct-current");
  if (current) {
    current.innerHTML =
      "当前分类：<b>" +
      escapeHtml(record.category || "未分类") +
      "</b>" +
      (record.category_parent ? "（" + escapeHtml(record.category_parent) + "）" : "");
  }
  fillCorrectCategoryOptions(record.category);
  fillCorrectAccountOptions(record.account);
  const textInput = $("correct-category-text");
  if (textInput) {
    textInput.value = "";
  }
  const amountInput = $("correct-amount");
  if (amountInput) {
    amountInput.value = record.amount === null || record.amount === undefined ? "" : String(record.amount);
  }
  const dateInput = $("correct-date");
  if (dateInput) {
    dateInput.value = record.date ? String(record.date).slice(0, 10) : "";
  }
  const noteInput = $("correct-note");
  if (noteInput) {
    noteInput.value = record.note || "";
  }
  const errorElement = $("correct-error");
  if (errorElement) {
    errorElement.hidden = true;
    errorElement.textContent = "";
  }
  closeRecordDetail();
  modal.show();
}

async function submitCorrect() {
  if (!correctRecordId) {
    return;
  }
  const recordId = correctRecordId;
  const current = findRecordById(recordId) || {};
  const errorElement = $("correct-error");
  const textInput = $("correct-category-text");
  const select = $("correct-category");
  // 输入框优先：允许输入页面下拉里没有的新分类名
  const typed = textInput ? String(textInput.value || "").trim() : "";
  const selected = select ? String(select.value || "").trim() : "";
  const category = typed || selected || String(current.category || "").trim();
  if (!category) {
    if (errorElement) {
      errorElement.hidden = false;
      errorElement.textContent = "请先选择或输入正确的分类";
    }
    return;
  }

  // 金额允许公式（沿用记账页的 amountFromInput），留空则沿用原金额
  const amountInput = $("correct-amount");
  const amountText = amountInput ? String(amountInput.value || "").trim() : "";
  const amountResult = amountText ? amountFromInput(amountText) : { ok: true, value: current.amount };
  if (!amountResult.ok) {
    if (errorElement) {
      errorElement.hidden = false;
      errorElement.textContent = amountResult.message;
    }
    return;
  }

  const accountSelect = $("correct-account");
  const account = accountSelect ? String(accountSelect.value || "").trim() : "";
  if (!account) {
    if (errorElement) {
      errorElement.hidden = false;
      errorElement.textContent = "请选择账户";
    }
    return;
  }

  const dateInput = $("correct-date");
  const noteInput = $("correct-note");

  const payload = {
    amount: amountResult.value,
    category: category,
    account: account,
    date: dateInput && dateInput.value ? dateInput.value : String(current.date || "").slice(0, 10),
    note: noteInput ? String(noteInput.value || "") : String(current.note || ""),
    text: "详情弹窗完整表单修改",
  };

  const button = $("correct-submit-btn");
  if (button) {
    setButtonBusy(button, true, "提交中…");
  }
  try {
    // v0.11.7：完整表单直接走 ai-revise 的结构化分支（全量覆盖 + 跨账户余额回滚 + 审计）
    const data = await apiRecordRequest(
      "/api/records/" + recordId + "/ai-revise",
      jsonOptions("POST", payload)
    );
    const updated = (data && data.record) || current;
    toast("已更新这笔账，AI 也记下了这次纠正", "success");
    if (data && data.is_new_account && data.new_account_name) {
      toast("已自动创建新账户：" + data.new_account_name, "warn");
    }
    if (correctModalInstance) {
      correctModalInstance.hide();
    }
    await refresh();
    openRecordDetail((updated && updated.id) || recordId);
  } catch (error) {
    if (errorElement) {
      errorElement.hidden = false;
      errorElement.textContent = (error && error.message) || "提交失败，请重试";
    }
  } finally {
    if (button) {
      setButtonBusy(button, false);
    }
  }
}

/* ---------- v0.10 事件绑定 ---------- */

function setBillsInputValue(id, value) {
  const element = $(id);
  if (element) {
    element.value = value || "";
  }
}

function resetBillsFilterInputs() {
  setBillsInputValue("bills-search", "");
  setBillsInputValue("bills-type", "");
  setBillsInputValue("bills-account", "");
  setBillsInputValue("bills-date-from", "");
  setBillsInputValue("bills-date-to", "");
  setBillsInputValue("bills-amount-min", "");
  setBillsInputValue("bills-amount-max", "");
  clearNativeDateFor("bills-date-from");
  clearNativeDateFor("bills-date-to");
}

function readBillsFilterFromInputs() {
  billsFilter.search = ($("bills-search") && $("bills-search").value.trim()) || "";
  billsFilter.type = ($("bills-type") && $("bills-type").value) || "";
  billsFilter.account = ($("bills-account") && $("bills-account").value) || "";
  billsFilter.dateFrom = ($("bills-date-from") && $("bills-date-from").value) || "";
  billsFilter.dateTo = ($("bills-date-to") && $("bills-date-to").value) || "";
  billsFilter.amountMin = ($("bills-amount-min") && $("bills-amount-min").value) || "";
  billsFilter.amountMax = ($("bills-amount-max") && $("bills-amount-max").value) || "";
  updateBillsFilterBadge();
}

/* v0.15：筛选 chip 上的「已启用条件数」角标（只读取现有 billsFilter，无第二套状态） */
function updateBillsFilterBadge() {
  const badge = $("bills-filter-badge");
  if (!badge) {
    return;
  }
  const keys = ["search", "type", "account", "dateFrom", "dateTo", "amountMin", "amountMax"];
  let count = 0;
  keys.forEach(function (key) {
    if (billsFilter[key] !== "" && billsFilter[key] != null) {
      count += 1;
    }
  });
  badge.textContent = String(count);
  if (count > 0) {
    badge.removeAttribute("hidden");
  } else {
    badge.setAttribute("hidden", "");
  }
}

/* v0.15：筛选折叠——桌面常驻展开，移动端默认收起；切换只改 class + aria，不动筛选逻辑 */
function setBillsFilterOpen(open) {
  const panel = $("bills-filter-panel");
  const toggle = $("bills-filters-toggle");
  if (!panel) {
    return;
  }
  panel.classList.toggle("is-filter-open", !!open);
  if (toggle) {
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
  }
}

function bindV010Events() {
  // 账单页筛选器
  const searchInput = $("bills-search");
  if (searchInput) {
    let searchTimer = null;
    searchInput.addEventListener("input", function () {
      if (searchTimer) {
        window.clearTimeout(searchTimer);
      }
      searchTimer = window.setTimeout(function () {
        searchTimer = null;
        applyBillsFilter();
      }, 180);
    });
  }
  ["bills-type", "bills-account", "bills-date-from", "bills-date-to", "bills-amount-min", "bills-amount-max"].forEach(
    function (id) {
      const element = $(id);
      if (element) {
        element.addEventListener("change", function () {
          applyBillsFilter();
        });
      }
    }
  );
  const resetButton = $("bills-reset-btn");
  if (resetButton) {
    resetButton.addEventListener("click", function () {
      billsFilter = {
        year: "",
        month: "",
        search: "",
        type: "",
        account: "",
        dateFrom: "",
        dateTo: "",
        amountMin: "",
        amountMax: "",
      };
      resetBillsFilterInputs();
      buildBillsTree();
      renderBillsTable();
      updateBillsFilterBadge();
    });
  }

  // On narrower screens the list has priority over the optional controls.
  const filterToggle = $("bills-filters-toggle");
  const periodToggle = $("bills-period-toggle");
  if (filterToggle && periodToggle) {
    const mobile = window.matchMedia("(max-width: 768px)");
    const billsPageEl = $("page-bills");
    // v0.16.68：把「期间面板展开」同步成 #page-bills.is-period-open，
    // 替代 CSS 里的 #page-bills:has(#bills-period-toggle[aria-expanded="true"])。
    const setPeriodExpanded = function (expanded) {
      periodToggle.setAttribute("aria-expanded", String(expanded));
      if (billsPageEl) billsPageEl.classList.toggle("is-period-open", !!expanded);
    };
    const closePeriod = function () { setPeriodExpanded(false); };
    const syncControls = function () {
      setBillsFilterOpen(!mobile.matches);
      closePeriod();
    };
    syncControls();
    mobile.addEventListener("change", syncControls);
    const billSearchButton = $("bills-search-focus");
    billSearchButton?.addEventListener("click", function () {
      closePeriod();
      setBillsFilterOpen(true);
      searchInput?.focus();
    });
    $("bills-filter-done")?.addEventListener("click", function () {
      setBillsFilterOpen(false);
      filterToggle.focus({ preventScroll: true });
    });
    $("bills-type-shortcuts")?.addEventListener("click", function (event) {
      const button = event.target.closest("[data-bills-quick-type]");
      const type = $("bills-type");
      if (!button || !type) return;
      type.value = button.dataset.billsQuickType;
      applyBillsFilter();
    });
    filterToggle.addEventListener("click", function () {
      const panel = $("bills-filter-panel");
      closePeriod();
      setBillsFilterOpen(!panel?.classList.contains("is-filter-open"));
    });
    periodToggle.addEventListener("click", function () {
      const next = periodToggle.getAttribute("aria-expanded") !== "true";
      setBillsFilterOpen(false);
      setPeriodExpanded(next);
    });
    $("bills-tree")?.addEventListener("click", function (event) {
      const chosen = event.target.closest("[data-bills-all], [data-bills-month]");
      if (!chosen || !mobile.matches) return;
      const month = chosen.dataset.billsMonth;
      periodToggle.textContent = month ? month.slice(0, 4) + " 年 " + Number(month.slice(5)) + " 月" : "全部月份";
      closePeriod();
      periodToggle.focus({ preventScroll: true });
    });
    $("bills-reset-btn")?.addEventListener("click", function () {
      periodToggle.textContent = "全部月份";
      if (mobile.matches) closeFiltersAndRestoreFocus();
    });
    updateBillsFilterBadge();
  }

  // B3-05：最近用过的筛选 chip（chip 是动态渲染的，事件挂在容器上）
  const recentBox = $("recent-filters");
  if (recentBox) {
    recentBox.addEventListener("click", function (event) {
      const target = event.target;
      if (!target.closest) {
        return;
      }
      const removeButton = target.closest("[data-recent-filter-remove]");
      if (removeButton) {
        const item = readRecentFilters()[Number(removeButton.getAttribute("data-recent-filter-remove"))];
        if (item) {
          removeRecentFilter(item.signature);
        }
        return;
      }
      if (target.closest("[data-recent-filter-clear]")) {
        clearRecentFilters();
        return;
      }
      const applyButton = target.closest("[data-recent-filter-apply]");
      if (applyButton) {
        applyRecentFilterByIndex(Number(applyButton.getAttribute("data-recent-filter-apply")));
      }
    });
    renderRecentFilters();
    // 跨断点（手机 ↔ 桌面）时重算可见性
    if (window.matchMedia) {
      const recentMq = window.matchMedia("(max-width: 768px)");
      const onRecentMqChange = function () {
        renderRecentFilters();
      };
      if (recentMq.addEventListener) {
        recentMq.addEventListener("change", onRecentMqChange);
      } else if (recentMq.addListener) {
        recentMq.addListener(onRecentMqChange);
      }
    }
  }

  // 年月树
  const tree = $("bills-tree");
  if (tree) {
    tree.addEventListener("click", function (event) {
      const target = event.target;
      if (!target.closest) {
        return;
      }
      const allButton = target.closest("[data-bills-all]");
      if (allButton) {
        billsFilter.year = "";
        billsFilter.month = "";
        buildBillsTree();
        renderBillsTable();
        return;
      }
      const yearButton = target.closest("[data-bills-year]");
      if (yearButton) {
        toggleCollapseState(LS_BILLS_TREE, "year:" + yearButton.getAttribute("data-bills-year"));
        buildBillsTree();
        return;
      }
      const monthButton = target.closest("[data-bills-month]");
      if (monthButton) {
        const monthKey = monthButton.getAttribute("data-bills-month");
        billsFilter.year = monthKey.slice(0, 4);
        billsFilter.month = monthKey;
        buildBillsTree();
        renderBillsTable();
      }
    });
  }

  // 账单表格：月折叠 + 行点击进详情
  const tableBody = $("bills-tbody");
  if (tableBody) {
    tableBody.addEventListener("click", function (event) {
      const target = event.target;
      if (!target.closest) {
        return;
      }
      const moreButton = target.closest("[data-bills-load-more]");
      if (moreButton) {
        billsRenderLimit += BILLS_RENDER_STEP;
        renderBillsTable();
        return;
      }
      const monthRow = target.closest("[data-bills-month-toggle]");
      if (monthRow) {
        toggleCollapseState(LS_BILLS_MONTH, monthRow.getAttribute("data-bills-month-toggle"));
        renderBillsTable();
        return;
      }
      const row = target.closest("tr[data-record-id]");
      if (row) {
        openRecordDetail(Number(row.getAttribute("data-record-id")));
      }
    });
  }

  // v0.16：移动端账单卡片流——月折叠 / 点卡片开详情 / 批量态点卡片=勾选
  // 与表格共用 LS_BILLS_MONTH、state.batchRecordIds 与 openRecordDetail，不新增状态
  const cardFeed = $("bills-card-feed");
  if (cardFeed) {
    cardFeed.addEventListener("click", function (event) {
      const target = event.target;
      if (!target.closest) {
        return;
      }
      const moreButton = target.closest("[data-bills-load-more]");
      if (moreButton) {
        billsRenderLimit += BILLS_RENDER_STEP;
        renderBillsTable();
        return;
      }
      const monthHead = target.closest("[data-bills-month-toggle]");
      if (monthHead) {
        toggleCollapseState(LS_BILLS_MONTH, monthHead.getAttribute("data-bills-month-toggle"));
        renderBillsTable();
        return;
      }
      const card = target.closest(".bills-card[data-record-id]");
      if (!card) {
        return;
      }
      const rawId = card.getAttribute("data-record-id");
      if (state.batchMode === "records") {
        event.preventDefault();
        if (event.ctrlKey || event.metaKey) {
          toggleBatchRecord(rawId);
        } else {
          state.batchRecordIds = [Number(rawId)];
          updateBatchBar();
        }
        renderBillsTable();
        return;
      }
      openRecordDetail(Number(rawId));
    });
    // 键盘可达：Enter / Space 等价于点击（卡片是 div，不是原生 button）
    cardFeed.addEventListener("keydown", function (event) {
      if (event.key !== "Enter" && event.key !== " ") {
        return;
      }
      const target = event.target;
      if (!target.closest) {
        return;
      }
      const hit = target.closest(".bills-card[data-record-id], [data-bills-month-toggle]");
      if (!hit) {
        return;
      }
      event.preventDefault();
      hit.click();
    });
  }

  // 首页 / 资产页 / 日历账单流的三级折叠
  document.addEventListener("click", function (event) {
    toggleFeedCollapseFromEvent(event);
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && event.target && event.target.getAttribute && event.target.getAttribute("data-collapse")) {
      toggleFeedCollapseFromEvent(event);
    }
  });

  // 气泡：点击成功气泡打开详情；悬停暂停倒计时
  const stack = $("bubble-stack");
  if (stack) {
    stack.addEventListener("click", function (event) {
      // v0.11.4：气泡里的「修改」输入框 / 按钮 / 错误提示不能当成本气泡点击（不然会弹详情）
      if (event.target && event.target.closest && event.target.closest(".bubble-revise")) {
        return;
      }
      const bubbleElement = event.target.closest ? event.target.closest(".bubble.is-clickable") : null;
      if (!bubbleElement || !bubbleElement.dataset.recordId) {
        return;
      }
      openRecordDetail(Number(bubbleElement.dataset.recordId));
      const bubble = activeBubbles.get(Number(bubbleElement.dataset.bubbleId));
      if (bubble) {
        removeBubble(bubble, false);
      }
    });
    stack.addEventListener("mouseenter", pauseBubbleCountdowns, true);
    stack.addEventListener("mouseleave", resumeBubbleCountdowns, true);
    // v0.16.14：气泡数量或高度变化（逐字打字、多条堆叠）时重算位置，避免越出视口
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(function () {
        mascotPlaceBubblesSoon();
      }).observe(stack);
    }
  }
  window.addEventListener("blur", pauseBubbleCountdowns);

  // v0.14.1：「?」快捷键已统一收口到 onGlobalKeydown()，这里不再重复监听，
  // 否则一次按键会触发两次 openHelpModal()（Bootstrap 弹窗会叠出第二个框）。
}

/* v0.10 收尾自检：确认新函数都挂到了全局，便于控制台排查 */
window.__v010 = {
  renderBillsPage: renderBillsPage,
  openHelpModal: openHelpModal,
  runAiStream: runAiStream,
  aiQuickCommand: aiQuickCommand,
};

/* ==================== v0.14.0：设置弹窗「帮助与反馈」 ==================== */

// 反馈截图 dataURL（>2MB 直接拒绝）；提交锁 = 请求进行中 + 提交后 10 秒冷却
let feedbackImageData = "";
let feedbackSubmitting = false;
let feedbackLockUntil = 0;
let feedbackTimer = null;
const FEEDBACK_LOCK_MS = 10000;
const FEEDBACK_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

/** 反馈提交用的当前用户：state.user → auth-v012 本地会话 → /api/auth/me 兜底 */
async function resolveFeedbackUser() {
  if (state.user && ((state.user.id !== undefined && state.user.id !== null) || state.user.email)) {
    return state.user;
  }
  if (window.dshAuth && typeof window.dshAuth.user === "function") {
    const cached = window.dshAuth.user();
    if (cached && (cached.id !== undefined || cached.email)) {
      state.user = cached;
      return cached;
    }
  }
  try {
    const data = await api("/api/auth/me");
    if (data && data.user) {
      state.user = data.user;
      return data.user;
    }
  } catch (error) {
    // 兜底失败不打断反馈：email/nickname/uid 传空，后端会按当前登录用户补
  }
  return state.user || {};
}

// 帮助内容拉取中标记：避免设置弹窗连点 / init 与 shown 事件并发重复请求
let helpLoading = false;

/** 拉一次帮助内容；失败静默（FAQ 显示兜底文案），下次打开设置弹窗再试 */
function loadHelpContent() {
  if (helpLoading) {
    return;
  }
  helpLoading = true;
  api("/api/help")
    .then(function (data) {
      if (data && data.help && typeof data.help === "object") {
        state.help = data.help;
      }
      renderHelpContent();
    })
    .catch(function () {
      // 失败静默：不弹 toast 打扰用户，列表区显示兜底文案
      renderHelpContent();
    })
    .then(function () {
      helpLoading = false;
    });
}

/** 渲染帮助页：FAQ（问题加粗 + 答案）、快捷键 kbd、联系方式浮层、反馈 placeholder */
function renderHelpContent() {
  const help = state.help || {};
  const faqList = $("help-faq-list");
  if (faqList) {
    const faq = Array.isArray(help.faq) ? help.faq : [];
    faqList.innerHTML = faq.length
      ? faq
          .map(function (item) {
            return (
              '<div class="help-faq-item">' +
              '<p class="help-faq-q">' + escapeHtml(item && item.q) + "</p>" +
              '<p class="help-faq-a">' + escapeHtml(item && item.a) + "</p></div>"
            );
          })
          .join("")
      : '<p class="help-empty">暂时无法加载帮助内容，请稍后再试</p>';
  }
  // v0.14.1：FAQ 渲染完立刻同步「查看更多 ∨」按钮的可见性与文案
  syncFaqMoreButton();

  const shortcutList = $("help-shortcut-list");
  if (shortcutList) {
    const shortcuts = Array.isArray(help.shortcuts) ? help.shortcuts : [];
    // v0.14.0-FIX：标题已由静态结构（第 4 个 .help-block h4）承担，这里不再插 h5
    shortcutList.innerHTML = shortcuts.length
      ? shortcuts
          .map(function (item) {
            return (
              '<div class="help-shortcut-row"><kbd>' + escapeHtml(item && item.keys) +
              "</kbd><span>" + escapeHtml(item && item.desc) + "</span></div>"
            );
          })
          .join("")
      : "";
  }

  const contactPop = $("help-contact-pop");
  if (contactPop) {
    const contact = Array.isArray(help.contact) ? help.contact : [];
    contactPop.innerHTML = contact.length
      ? contact
          .map(function (item) {
            return (
              '<div class="help-contact-row"><span class="help-contact-label">' +
              escapeHtml(item && item.label) + '</span><span class="help-contact-value">' +
              escapeHtml(item && item.value) + "</span></div>"
            );
          })
          .join("")
      : '<p class="help-empty">暂时无法加载联系方式，请稍后再试</p>';
  }

  // 反馈输入框 placeholder 由后台配置覆盖（为空则保留 index.html 里的默认文案）
  const issueInput = $("feedback-issue");
  if (issueInput && help.feedback_placeholder) {
    issueInput.placeholder = String(help.feedback_placeholder);
  }
}

/* v0.14.1：FAQ 默认只显示前 3 条（藏在 style.css 的 nth-child(n+4) 规则里），
 * 其余由底部「查看更多 ∨」控制展开 / 收起；≤3 条时按钮整个隐藏。 */
function syncFaqMoreButton() {
  const list = $("help-faq-list");
  const button = $("help-faq-more");
  if (!list || !button) {
    return;
  }
  const count = list.querySelectorAll(".help-faq-item").length;
  if (count <= 3) {
    list.classList.remove("is-expanded");
    button.classList.remove("is-expanded");
    button.hidden = true;
    button.setAttribute("aria-expanded", "false");
    return;
  }
  button.hidden = false;
  const expanded = list.classList.contains("is-expanded");
  const label = $("help-faq-more-label");
  if (label) {
    label.textContent = expanded ? "收起" : "查看更多";
  }
  const arrow = button.querySelector(".help-faq-more-arrow");
  if (arrow) {
    arrow.textContent = expanded ? "∧" : "∨";
  }
  button.classList.toggle("is-expanded", expanded);
  button.setAttribute("aria-expanded", expanded ? "true" : "false");
}

function bindFaqMore() {
  const list = $("help-faq-list");
  const button = $("help-faq-more");
  if (!list || !button) {
    return;
  }
  button.addEventListener("click", function () {
    list.classList.toggle("is-expanded");
    syncFaqMoreButton();
  });
  syncFaqMoreButton();
}

/** 「联系我们」按钮：点击 toggle 联系方式浮层，同步 aria-expanded */
function bindHelpUi() {
  bindFaqMore();
  const button = $("help-contact-btn");
  const pop = $("help-contact-pop");
  if (!button || !pop) {
    return;
  }
  button.addEventListener("click", function () {
    const willOpen = pop.hidden;
    pop.hidden = !willOpen;
    button.setAttribute("aria-expanded", willOpen ? "true" : "false");
  });
}

/** 页面内反馈状态条：失败红字、成功绿字（严禁 alert） */
function feedbackStatus(message, kind) {
  const box = $("feedback-status");
  if (!box) {
    return;
  }
  const text = String(message || "").trim();
  box.textContent = text;
  box.hidden = !text;
  box.classList.toggle("is-ok", !!text && kind === "success");
  box.classList.toggle("is-error", !!text && kind === "error");
}

/** 清空截图选择 / dataURL / 90×90 预览 */
function clearFeedbackImage() {
  feedbackImageData = "";
  const input = $("feedback-image");
  if (input) {
    input.value = "";
  }
  const preview = $("feedback-image-preview");
  if (preview) {
    preview.innerHTML = "";
    preview.hidden = true;
  }
}

/** 90×90 截图预览：DOM 方式挂 src（2MB dataURL 不经过字符串转义，避免卡顿） */
function renderFeedbackImagePreview() {
  const preview = $("feedback-image-preview");
  if (!preview || !feedbackImageData) {
    clearFeedbackImage();
    return;
  }
  preview.hidden = false;
  preview.innerHTML = "";
  const thumb = document.createElement("span");
  thumb.className = "feedback-image-thumb";
  const img = document.createElement("img");
  img.src = feedbackImageData;
  img.alt = "反馈截图预览";
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "feedback-image-remove";
  remove.setAttribute("aria-label", "删除截图");
  remove.textContent = "×";
  remove.addEventListener("click", clearFeedbackImage);
  thumb.appendChild(img);
  thumb.appendChild(remove);
  preview.appendChild(thumb);
}

/** 截图选择：FileReader 读 dataURL，超过 2MB 提示并清空 */
function bindFeedbackImage() {
  const input = $("feedback-image");
  if (!input) {
    return;
  }
  input.addEventListener("change", function () {
    const file = input.files && input.files[0];
    if (!file) {
      return;
    }
    if (file.size > FEEDBACK_IMAGE_MAX_BYTES) {
      feedbackStatus("截图太大，请压到 2MB 以内", "error");
      clearFeedbackImage();
      return;
    }
    const reader = new FileReader();
    reader.onload = function () {
      feedbackImageData = String(reader.result || "");
      renderFeedbackImagePreview();
    };
    reader.onerror = function () {
      feedbackStatus("截图读取失败，请换一张试试", "error");
      clearFeedbackImage();
    };
    reader.readAsDataURL(file);
  });
}

/** 按钮状态机：请求中 / 10 秒冷却中都 disabled；冷却中显示「重新发送(Ns)」 */
function syncFeedbackSubmitButton() {
  const button = $("feedback-submit");
  if (!button) {
    return;
  }
  const remain = Math.max(0, Math.ceil((feedbackLockUntil - Date.now()) / 1000));
  button.disabled = remain > 0 || feedbackSubmitting;
  if (remain > 0) {
    button.textContent = "重新发送(" + remain + "s)";
  } else if (feedbackSubmitting) {
    button.textContent = "提交中…";
  } else {
    button.textContent = "提交反馈";
  }
}

/** 提交后立刻禁用按钮并开始 10 秒倒计时（10s → 1s，结束后恢复「提交反馈」） */
function startFeedbackCooldown() {
  feedbackLockUntil = Date.now() + FEEDBACK_LOCK_MS;
  syncFeedbackSubmitButton();
  if (feedbackTimer) {
    window.clearInterval(feedbackTimer);
  }
  feedbackTimer = window.setInterval(function () {
    syncFeedbackSubmitButton();
    if (Date.now() >= feedbackLockUntil && !feedbackSubmitting) {
      window.clearInterval(feedbackTimer);
      feedbackTimer = null;
    }
  }, 1000);
}

/** 重置反馈表单（含截图预览与文件选择） */
function resetFeedbackForm() {
  const form = $("feedback-form");
  if (form) {
    form.reset();
  }
  clearFeedbackImage();
}

/** 提交反馈：页面内校验 + 10 秒真防刷 + 自动带 email/uid/nickname */
async function submitFeedback(event) {
  if (event) {
    event.preventDefault();
  }
  // 10 秒冷却内（含请求进行中）一律直接 return：重复点击 / 回车都不会发第二次请求
  if (feedbackSubmitting || Date.now() < feedbackLockUntil) {
    return;
  }
  const issueInput = $("feedback-issue");
  const issue = issueInput ? String(issueInput.value || "").trim() : "";
  if (!issue) {
    feedbackStatus("请先填写问题描述", "error");
    if (issueInput) {
      issueInput.focus();
    }
    return;
  }
  feedbackSubmitting = true;
  feedbackStatus("正在提交反馈，请稍候…", "");
  startFeedbackCooldown();
  try {
    const user = await resolveFeedbackUser();
    const dateInput = $("feedback-date");
    const contactType = $("feedback-contact-type");
    const contactInfo = $("feedback-contact-info");
    // v0.15：表单已移除「抄送用户邮箱」开关，payload 不再携带 cc_email
    const payload = {
      issue_description: issue,
      occur_date: dateInput ? dateInput.value || "" : "",
      image: feedbackImageData || "",
      contact_type: contactType ? contactType.value || "" : "",
      contact_info: contactInfo ? String(contactInfo.value || "").trim() : "",
      email: (user && user.email) || "",
      nickname: (user && user.nickname) || "",
      uid: user && user.id !== undefined && user.id !== null ? user.id : "",
    };
    // v0.14.0：用户反馈走独立接口（老的 /api/feedback 是 v0.10 AI 反馈，body.raw_text，不能复用）
    const submitted = await api("/api/user-feedback", jsonOptions("POST", payload));
    resetFeedbackForm();
    // v0.15：提交成功后立刻关闭弹窗 + 清空表单 + Toast（三件事一起做）
    closeFeedbackModal();
    // v0.15.0：新提交的工单立刻进历史列表，状态默认「待处理」
    cacheSubmittedTicket(issue, submitted);
    loadFeedbackTickets();
    toast("反馈提交成功，客服会尽快处理！", "success");
    feedbackStatus("反馈提交成功，客服会尽快处理！", "success");
  } catch (error) {
    feedbackStatus((error && error.message) || "提交失败，请稍后再试", "error");
  } finally {
    feedbackSubmitting = false;
    syncFeedbackSubmitButton();
    if (Date.now() >= feedbackLockUntil && feedbackTimer) {
      window.clearInterval(feedbackTimer);
      feedbackTimer = null;
    }
  }
}

/** 绑定反馈表单（init 调用一次；帮助页没渲染时安全跳过） */
function bindFeedbackForm() {
  const form = $("feedback-form");
  if (!form) {
    return;
  }
  bindFeedbackImage();
  form.addEventListener("submit", submitFeedback);
}

/* =====================================================================
 * v0.14.0-FIX：意见反馈磨砂 Modal（复用全局 .app-modal 组件，页面内不嵌套 Bootstrap Modal）
 * 打开：帮助页「意见反馈」大按钮（[data-feedback-open]）
 * 关闭：× / 取消 / 点遮罩 / Esc（捕获阶段拦下，避免连带关闭底层「系统设置」弹窗）
 * ===================================================================== */
let feedbackModalLastFocus = null;

function openFeedbackModal() {
  const modal = $("feedback-modal");
  if (!modal) {
    return;
  }
  feedbackModalLastFocus = document.activeElement;
  // 日期默认今天，用户可改；已有值（例如提交失败后重开）则保留
  const dateInput = $("feedback-date");
  if (dateInput && !dateInput.value) {
    const now = new Date();
    const pad = function (n) {
      return String(n).padStart(2, "0");
    };
    dateInput.value =
      now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate());
  }
  modal.hidden = false;
  // 强制一次重排，保证每次打开都重新播放淡入位移动画
  void modal.offsetWidth;
  modal.classList.add("is-open");
  document.body.classList.add("feedback-modal-open");
  const issueInput = $("feedback-issue");
  if (issueInput) {
    window.setTimeout(function () {
      try {
        issueInput.focus({ preventScroll: true });
      } catch (error) {
        issueInput.focus();
      }
    }, 60);
  }
}

function closeFeedbackModal() {
  const modal = $("feedback-modal");
  if (!modal || modal.hidden) {
    return;
  }
  modal.classList.remove("is-open");
  modal.hidden = true;
  document.body.classList.remove("feedback-modal-open");
  if (feedbackModalLastFocus && typeof feedbackModalLastFocus.focus === "function") {
    try {
      feedbackModalLastFocus.focus({ preventScroll: true });
    } catch (error) {
      feedbackModalLastFocus.focus();
    }
  }
  feedbackModalLastFocus = null;
}

function bindFeedbackModal() {
  const modal = $("feedback-modal");
  if (!modal) {
    return;
  }
  document.querySelectorAll("[data-feedback-open]").forEach(function (button) {
    button.addEventListener("click", openFeedbackModal);
  });
  // 事件委托：× / 取消 / 遮罩都带 data-feedback-close
  modal.addEventListener("click", function (event) {
    if (event.target.closest("[data-feedback-close]")) {
      event.preventDefault();
      closeFeedbackModal();
    }
  });
  // 捕获阶段拦 Esc：只关最上层反馈弹窗，不触发底层设置弹窗的关闭
  document.addEventListener(
    "keydown",
    function (event) {
      if (event.key !== "Escape" || modal.hidden) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      closeFeedbackModal();
    },
    true
  );
  // 焦点圈定：Tab / Shift+Tab 在弹窗内循环，不跑到背后的设置页
  modal.addEventListener("keydown", function (event) {
    if (event.key !== "Tab") {
      return;
    }
    const focusables = modal.querySelectorAll(
      'button:not([disabled]), [href], input:not([type="hidden"]):not([disabled]), ' +
        'select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    );
    if (!focusables.length) {
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
}

/* =====================================================================
 * v0.15.0：用户端工单历史（我的 → 意见反馈）
 *
 * 契约：GET /api/user-feedback → { feedback: [...] }，每条含
 *   issue_description / created_at / status / admin_reply。
 * 后端暂未上线 GET（405/404）时静默降级到本机「我提交过的反馈」缓存，
 * 页面不弹错、不空白；按钮文案按界面口吻指引下一步。
 * 所有用户内容一律 textContent 渲染，绝不拼接 innerHTML。
 * ===================================================================== */
const FEEDBACK_TICKET_CACHE_KEY = "zh_feedback_tickets_v1";
let feedbackTicketLoading = false;
let feedbackTicketApiUsable = true;

/** 缓存按账号隔离：换号登录后不会看到上一个人的工单。
 *  必须优先读 dshAuth 的登录会话（localStorage，一登录就恒定），
 *  不能用 state.user —— 它在 /api/auth/me 回来之前是空的，
 *  会让缓存键从 anonymous 漂到真实 uid，历史工单凭空「消失」。 */
function feedbackTicketScope() {
  let user =
    window.dshAuth && typeof window.dshAuth.user === "function"
      ? window.dshAuth.user()
      : null;
  if (!user || !(user.id || user.email)) {
    user = state.user;
  }
  user = user || {};
  return String(user.id || user.email || "anonymous");
}

function readCachedTickets() {
  try {
    const raw = window.localStorage.getItem(FEEDBACK_TICKET_CACHE_KEY);
    const box = raw ? JSON.parse(raw) : {};
    const list = box && box[feedbackTicketScope()];
    return Array.isArray(list) ? list : [];
  } catch (error) {
    return [];
  }
}

function writeCachedTickets(tickets) {
  try {
    const raw = window.localStorage.getItem(FEEDBACK_TICKET_CACHE_KEY);
    let box = raw ? JSON.parse(raw) : {};
    if (!box || typeof box !== "object" || Array.isArray(box)) {
      box = {};
    }
    box[feedbackTicketScope()] = tickets.slice(0, 30);
    window.localStorage.setItem(FEEDBACK_TICKET_CACHE_KEY, JSON.stringify(box));
  } catch (error) {
    // 隐私模式 / 存储配额满：缓存不可用不影响在线查看
  }
}

/** 兼容后端可能的字段命名；同时兼容自己写进缓存的归一化结构（幂等）。
 *  漏掉 created / resolved 会让二次归一化把时间戳和状态抹掉，
 *  列表只剩「刚刚提交」，这是实测踩到的坑。 */
function normalizeTicket(raw) {
  const item = raw && typeof raw === "object" ? raw : {};
  const issue = String(
    item.issue_description || item.content || item.issue || item.message || item.description || ""
  ).trim();
  if (!issue) {
    return null;
  }
  const created = String(
    item.created_at || item.createdAt || item.created || item.date || item.submit_time || ""
  ).trim();
  const reply = String(
    item.admin_reply || item.reply || item.reply_content || item.adminReply || item.answer || ""
  ).trim();
  const rawStatus = String(item.status || item.state || item.resolve_status || "").trim().toLowerCase();
  const explicitlyResolved =
    item.is_resolved === true ||
    item.resolved === true ||
    /^(resolved|closed|done|finished|replied|handled|已解决|已回复|已处理|已完成|2|true)$/.test(rawStatus);
  return {
    id: item.id !== undefined && item.id !== null ? item.id : "",
    issue: issue,
    created: created,
    reply: reply,
    // 没给 status 但有官方回复，按已解决处理；否则一律待处理
    resolved: explicitlyResolved || (!rawStatus && !!reply),
  };
}

/** 远端优先去重（远端带状态与官方回复），再按提交时间倒序 */
function mergeFeedbackTickets(remote, cached) {
  const seen = {};
  const out = [];
  remote.concat(cached).forEach(function (ticket) {
    if (!ticket) {
      return;
    }
    const key = ticket.issue.slice(0, 80) + "|" + String(ticket.created || "").slice(0, 10);
    if (seen[key]) {
      return;
    }
    seen[key] = true;
    out.push(ticket);
  });
  out.sort(function (a, b) {
    return String(b.created || "").localeCompare(String(a.created || ""));
  });
  return out.slice(0, 30);
}

function feedbackNowStamp() {
  const now = new Date();
  const pad = function (n) {
    return String(n).padStart(2, "0");
  };
  return (
    now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate()) + " " +
    pad(now.getHours()) + ":" + pad(now.getMinutes()) + ":" + pad(now.getSeconds())
  );
}

/** 提交成功后先落一条本地工单，用户回到「我的工单」立刻能看到「待处理」 */
function cacheSubmittedTicket(issue, response) {
  const data = (response && response.feedback) || response || {};
  const ticket = normalizeTicket({
    id: data.id || "",
    issue_description: issue,
    created_at: data.created_at || feedbackNowStamp(),
    status: data.status || "pending",
    admin_reply: data.admin_reply || "",
  });
  if (!ticket) {
    return;
  }
  writeCachedTickets(mergeFeedbackTickets([ticket], readCachedTickets().map(normalizeTicket).filter(Boolean)));
}

function renderFeedbackTickets(tickets, kind) {
  const list = $("feedback-ticket-list");
  if (!list) {
    return;
  }
  // v0.14.2：对话流模块按索引取同一份数据，避免两套状态各说各话
  window.__v0142Tickets = tickets;
  list.textContent = "";
  if (!tickets.length) {
    const empty = document.createElement("div");
    empty.className = "ticket-empty" + (kind === "error" ? " is-error" : "");
    empty.textContent =
      kind === "degraded"
        ? "暂时读不到历史工单；你新提交的反馈会显示在这里"
        : kind === "error"
          ? "工单加载失败，点「刷新」再试一次"
          : "还没有提交过反馈，点上面的入口写下第一条吧";
    list.appendChild(empty);
    return;
  }
  tickets.forEach(function (ticket, index) {
    const card = document.createElement("article");
    card.className = "ticket-card";
    card.setAttribute("role", "listitem");
    card.dataset.ticketIndex = String(index);
    card.dataset.ticketId = String(ticket.id || "");
    card.tabIndex = 0;
    card.setAttribute("aria-label", "查看工单对话");

    const head = document.createElement("div");
    head.className = "ticket-card-head";
    const time = document.createElement("time");
    time.className = "ticket-time";
    time.textContent = ticket.created || "刚刚提交";
    // v0.14.2：用户端只显示「已回复 / 未回复」，其余处理状态一律隐藏
    const badge = document.createElement("span");
    badge.className = "ticket-status " + (ticket.reply ? "is-resolved" : "is-pending");
    badge.textContent = ticket.reply ? "已回复" : "未回复";
    head.appendChild(time);
    head.appendChild(badge);
    card.appendChild(head);

    const issue = document.createElement("p");
    issue.className = "ticket-card-issue";
    issue.textContent = ticket.issue;
    card.appendChild(issue);

    if (ticket.reply) {
      const reply = document.createElement("p");
      reply.className = "ticket-reply";
      const label = document.createElement("strong");
      label.textContent = "官方回复：";
      const text = document.createElement("span");
      text.textContent = ticket.reply;
      reply.appendChild(label);
      reply.appendChild(text);
      card.appendChild(reply);
    }
    const hint = document.createElement("span");
    hint.className = "ticket-card-hint";
    hint.textContent = "查看对话 →";
    card.appendChild(hint);
    list.appendChild(card);
  });
}

/**
 * 拉工单：先渲染本地缓存（打开弹窗不白屏），再尝试后端。
 * force=true 用于「刷新」按钮 / 验收注入，即使上次接口不可用也再试一次。
 */
async function loadFeedbackTickets(force) {
  if (feedbackTicketLoading) {
    return { ok: false, reason: "busy" };
  }
  feedbackTicketLoading = true;
  const cached = readCachedTickets().map(normalizeTicket).filter(Boolean);
  let remote = null;
  if (feedbackTicketApiUsable || force) {
    try {
      const data = await api("/api/user-feedback");
      const rows = data && (data.feedback || data.tickets || data.items || data.list);
      if (Array.isArray(rows)) {
        remote = rows.map(normalizeTicket).filter(Boolean);
        feedbackTicketApiUsable = true;
      }
    } catch (error) {
      // 405 / 404 / 断网：接口还没支持或暂时不可用，静默降级
      feedbackTicketApiUsable = false;
    }
  }
  const finalTickets =
    remote !== null ? mergeFeedbackTickets(remote, cached) : cached;
  if (remote !== null) {
    writeCachedTickets(finalTickets);
  }
  const kind = !finalTickets.length && remote === null && !feedbackTicketApiUsable ? "degraded" : "";
  renderFeedbackTickets(finalTickets, kind);
  feedbackTicketLoading = false;
  return {
    ok: true,
    count: finalTickets.length,
    source: remote !== null ? "api" : "cache",
  };
}
window.loadFeedbackTickets = loadFeedbackTickets;

function bindFeedbackTickets() {
  const list = $("feedback-ticket-list");
  if (!list) {
    return;
  }
  renderFeedbackTickets(readCachedTickets().map(normalizeTicket).filter(Boolean), "");
  const refresh = $("feedback-ticket-refresh");
  if (refresh) {
    refresh.addEventListener("click", function () {
      loadFeedbackTickets(true);
    });
  }
  const helpTab = document.querySelector('[data-settings-tab="help"]');
  if (helpTab) {
    helpTab.addEventListener("click", function () {
      loadFeedbackTickets();
    });
  }
  const settingsModal = $("settings-modal");
  if (settingsModal) {
    settingsModal.addEventListener("shown.bs.modal", function () {
      const pane = $("settings-pane-help");
      if (pane && !pane.hidden) {
        loadFeedbackTickets();
      }
    });
  }
  loadFeedbackTickets();
}

/* ==========================================================================
 * v0.16.2 手机端 P0 修复：顶栏实测高度 → CSS 变量 --zhz-topbar-h
 * 用途：#page-charts .chart-subnav 吸顶时让出顶栏高度，避免被 .topbar(z-index:100) 遮住。
 * 为什么用 JS 实测而不是写死 64px / 92px：
 *   ① ≤768px 顶栏虽有 64px 盒高，但网格是两行（标题+操作 / 搜索框），内容溢出盒底约 24px；
 *   ② ≤575.98px 搜索框收起为图标，又回到一行 64px；
 *   ③ 顶部公告跑马灯出现时会把顶栏整体推下去。
 *   高度随视口宽度、公告显隐、字号/安全区变化，只能运行时量。
 * 独立 IIFE，不依赖也不改动任何既有函数/变量。
 * ========================================================================== */
(function () {
  // 顶栏"实际下沿"：盒子高度可能与内容不符（≤768px 时 .topbar 仍带 64px 高，
  // 但网格是"标题+操作 / 搜索框"两行，搜索框会溢出盒子约 24px），
  // 所以取 盒子高 与 所有在流子元素下沿 的较大值，避免切换条顶部又被搜索框压住。
  function measureTopbar(tb) {
    var box = tb.getBoundingClientRect();
    var h = box.height;
    var kids = tb.children;
    for (var i = 0; i < kids.length; i++) {
      var k = kids[i];
      var cs = window.getComputedStyle(k);
      if (cs.display === "none" || cs.visibility === "hidden") {
        continue;
      }
      if (cs.position === "fixed" || cs.position === "absolute") {
        continue;
      }
      var kb = k.getBoundingClientRect();
      if (!kb.height) {
        continue;
      }
      if (kb.bottom - box.top > h) {
        h = kb.bottom - box.top;
      }
    }
    return Math.round(h);
  }

  function syncTopbarH() {
    var tb = document.querySelector(".topbar");
    if (!tb) {
      return;
    }
    var h = measureTopbar(tb);
    if (!h || h < 0) {
      return;
    }
    document.documentElement.style.setProperty("--zhz-topbar-h", h + "px");
  }

  function scheduleSync() {
    // 双帧：等浏览器完成布局（公告条插入、字体加载、方向切换后重排）
    syncTopbarH();
    requestAnimationFrame(function () {
      syncTopbarH();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scheduleSync);
  } else {
    scheduleSync();
  }

  window.addEventListener("load", scheduleSync);
  window.addEventListener("resize", scheduleSync);
  window.addEventListener("orientationchange", scheduleSync);

  // 顶栏内部变化（公告跑马灯显隐、搜索框展开）也要重新量
  var tbNode = document.querySelector(".topbar");
  if (tbNode && typeof ResizeObserver === "function") {
    new ResizeObserver(syncTopbarH).observe(tbNode);
  }
})();

/* ==================================================================
 * v0.16：账小幽 —— 会说话的品牌吉祥物
 * ------------------------------------------------------------------
 * 1) 气泡：所有气泡左侧挂一枚小幽灵头像（createBubble 里注入），
 *    场景化回应走本地文案池，不额外调接口。
 * 2) 频率控制：同类场景 60s；切页问候按「活跃指数」走（安静=不问候，
 *    正常 10min/页、每小时 4 条，活泼 5min/8 条，话痨 2min/15 条）；
 *    功能反馈（记账成功 / 删除恢复 / 导入导出）不受限，保证操作有回执。
 * 3) 手势仲裁：pointerdown 后移动 >5px = 拖拽；按住 500ms = 开聊天；
 *    快释放 = 单击（延迟 300ms 判定，给双击让步）；双击 = 抚摸。
 * 4) 拖拽用 fixed 的 left/top 定位并持久化，边界留 8px + 安全区。
 * 5) 四套表情靠 #fab 上的 .is-dragging / .is-petting / .is-talking 切换。
 * 6) 设置：显示开关（关掉退回钢笔小按钮）/ 大小三档 / 活跃指数四档，
 *    全部 localStorage 持久化，页面加载立即生效。
 * 7) 三处小幽灵（FAB / 气泡头像 / 聊天头像）共用 mascotSvgHtml() 同一套图形。
 * ================================================================== */

const MASCOT_LS = {
  posDesktop: "zhz_mascot_pos_desktop",
  posMobile: "zhz_mascot_pos_mobile",
  pageGreet: "zhz_mascot_page_greet",
  greetWindow: "zhz_mascot_greet_window",
  show: "zhz_mascot_show",
  size: "zhz_mascot_size",
  activity: "zhz_mascot_activity",
  // v0.16.6（C3 P0 / C4 Should-5）：首次手势引导 + 聊天本地持久化
  gestureHint: "zhz_mascot_gesture_hint_v1",
  chat: "zhz_mascot_chat_v1",
  // v0.17（A1）：首次呼吸只提醒一次；未读角标只存内存，不持久化
  chatHint: "zhz_mascot_chat_hint_v1",
  careDate: "zhz_mascot_care_date_v1",
};

const MASCOT_SCENE_GAP_MS = 60 * 1000; // 同类场景 60 秒不重复
const MASCOT_FAB_PAD = 8; // 拖拽边界留白
const MASCOT_FAB_OPEN_SCALE = 1.05; // 展开态 .fab-ball 的 scale，clamp 必须预留（F8）
const MASCOT_DRAG_THRESHOLD = 5; // 累计移动超过 5px 才算拖拽
const MASCOT_LONG_PRESS_MS = 500; // 长按 500ms 开聊天

// 活跃指数四档：眨眼周期 / 耳摆幅度与周期 / 漂浮幅度 / 切页问候冷却 / 每小时主动上限
// v0.16.7：新增 spinMs = 待机「横向立体旋转」（绕 Y 轴）一圈的毫秒数。
// 0 = 该档不转（安静档由 CSS 的 data-mascot-activity="0" 规则直接停掉）；
// 其余档写进 --mascot-spin-period，CSS 只读变量不写死周期 —— 周期只有这一个真源。
const MASCOT_ACTIVITY = {
  0: { text: "安静", blinkMs: 0, earTilt: 0, earMs: 0, floatPx: 1.2, spinMs: 0, pageGapMs: 0, hourly: 0 },
  1: { text: "正常", blinkMs: 7000, earTilt: 3, earMs: 3500, floatPx: 2.5, spinMs: 7000, pageGapMs: 10 * 60 * 1000, hourly: 4 },
  2: { text: "活泼", blinkMs: 5000, earTilt: 4, earMs: 2800, floatPx: 3.5, spinMs: 5500, pageGapMs: 5 * 60 * 1000, hourly: 8 },
  3: { text: "话痨", blinkMs: 3000, earTilt: 5, earMs: 2200, floatPx: 4.5, spinMs: 4500, pageGapMs: 2 * 60 * 1000, hourly: 15 },
};
// v0.16.9（P7）：尺寸从「三档比例」改成「无级滑块 0~100」。
// 老档位只留作迁移表：读到 sm/md/lg 时换成 8/23/38 并立刻写回数字，用户设置不丢。
const MASCOT_SIZE_LEGACY = { sm: 8, md: 23, lg: 38 };
const MASCOT_SIZE_DEFAULT = 50;
const MASCOT_SIZE_VIEWPORT_CAP = 0.38; // 最终不超过 min(vw,vh) 的 38%
const MASCOT_SIZE_TOUCH_FLOOR = 32; // 手指最小可拖面积（390 宽手机 v=0 时 ≈31px）
const MASCOT_SIZE_MIN = 44; // 基准下限：390 宽手机 md≈44，保证点得到
const MASCOT_SIZE_MAX = 96; // 基准上限：超大屏不至于顶破布局

// 文案池：一律本地，不发请求；每条都是一句话，符合账小幽「温和、朴实」的口径
const MASCOT_LINES = {
  record_ok: [
    "记好啦，这条我收着了",
    "又帮你记下一笔",
    "这笔账进本子啦",
    "记下来了，回头想看都在账单里",
  ],
  page_home: ["今天也来看看账本？", "先看看这个月过得怎么样", "账本干净，心里也清爽"],
  page_assets: ["你的钱都在这儿", "账户余额我盯着的", "钱放在哪，一眼就看清"],
  page_bills: ["每一笔都在这儿躺着", "想找哪天的账，翻这里", "账单翻起来慢慢看"],
  page_charts: ["想看看钱花哪了？", "图形比数字更好懂", "这几个月的变化看着挺有意思"],
  page_profile: ["设置都在这儿", "想把界面调成喜欢的样子？", "偏好改完我记住了"],
  settings_ok: ["换好了，喜欢吗？", "记住这个偏好啦", "这样顺眼多了"],
  bill_delete: ["已经挪去回收站，还能找回来", "这条先收起来了", "删掉了，后悔也能捞回来"],
  bill_restore: ["捡回来了", "这条又回到账本里了", "恢复好啦"],
  io_ok: ["导入完成，检查一下有没有重复的", "导出好了，记得存好", "文件处理完了，核对一眼更放心"],
  pet: ["嘿嘿", "有点痒", "谢谢你呀", "再摸一下下", "被你摸得暖暖的"],
  // v0.16.6（C4 Should-3）：节点关怀——当日未记账的轻提醒，只走主动问候通道
  care_no_record: ["今天还没记账哦，想起来就记一笔～", "今天本子还空着呢，有消费跟我说一声"],
};

const MASCOT_CHAT_FALLBACK = "我现在有点走神，稍后再试试？";
const MASCOT_CHAT_EMPTY_HINT = "想说点什么呀？先打几个字我再听。";

const mascotState = {
  sceneAt: {}, // sceneKey -> 上次说的毫秒时间戳
  lastLine: {}, // sceneKey -> 上次用过的文案（避免连着重复）
  petTimer: 0,
  chatOpenedAt: 0,
  chatHistory: [],
  chatBusy: false,
  dragSuppressUntil: 0,
  safeInsets: { top: 0, right: 0, bottom: 0, left: 0 },
  // v0.16.6：最近一次的「中心点比例」，只在内存里。桌面端/手机端各存一把 localStorage 键，
  // 缩放跨越 768px 断点时当前键可能没有记录，这时用内存里的比例兜底，
  // 免得位置停在上一个视口的像素值上（既可能出界，又会让下一次缩放再偏一次）。
  lastRatio: null,
  resizeTimer: 0,
  fabDimTimer: 0, // 右键 FAB 降透明的恢复定时器
  chatDimTimer: 0, // 面板移出后自动降透明的定时器
  chatHideTimer: 0, // 面板延迟隐藏句柄：关/开都先 clear，防止旧 timer 追杀新面板
  lastTouchAt: 0, // 最近一次触摸时间：抑制触摸后浏览器合成的 mouseenter 预开菜单
  clickSwallowUntil: 0, // v0.18.1：刚打开聊天时吞掉同一次点击后续合成的 click，防止点穿到发送按钮
  // v0.16.6 新增状态
  gestureHintTimer: 0, // 手势提示条 8s 软隐藏定时器
  lastAnnounce: null, // 读屏播报节流：{key, at}
  announceAt: 0, // 不同手势连续播报的全局节流
  chatReturnFocus: null, // 打开聊天前的焦点，关闭时归还
  chatHistoryRendered: false, // 持久化历史是否已在本次会话渲染过
  chatUnread: 0, // v0.17（A1）：未读总数（= away + panelClosed 的派生值），不写 localStorage
  chatUnreadAway: 0, // 阶段2：后台/失焦期间产生，回到页面（visible+focus）才清
  chatUnreadPanelClosed: 0, // 阶段2：前台面板关闭期间产生，只有 mascotOpenChat() 才清
  chatHintShown: false, // 本次会话是否已闪过首次呼吸
  chatHintTimer: 0, // 3s 延迟Timer
  chatHintHideTimer: 0, // 2.4s 自动收光环Timer
  draft: null, // 对话式记账：待确认草稿（不写库）
  // v0.16.9（B1/B4）：流式中断与传图状态
  chatAbort: null, // 当前这一轮流式回复的 AbortController
  chatGen: 0, // 轮次编号：新一轮顶掉旧一轮，旧的收尾不再动 UI
  shotBusy: false, // 正在识别账单截图（避免连点叠图）
  shotUrls: [], // 待回收的缩略图 objectURL（面板关闭时统一 revoke）
};

/* ---------- 头像与通用工具 ---------- */

/**
 * 账小幽标准像（FAB / 气泡头像 / 聊天头像共用同一套轮廓：
 * 矮鼓包耳 + 左右小椭圆手 + 波浪裙底 + 深色眼笑 + 小黑脚）。
 * 描边走 currentColor，亮暗主题由 CSS 换色；眼睛/嘴写死深色不跟主题。
 * v0.16.10（F4）：严格按 design/zhangxiaoyou/mascot.svg 补齐 bodyFill /
 * hemWash / 耳内淡薄荷 / 脚下柔光 / 品牌 Z+4；所有渐变、滤镜、symbol 的 id
 * 都带本次调用的唯一后缀，保证同页多份 SVG 不互相覆盖。
 * @param {number} size 渲染宽度 px（高度按 viewBox 比例 396:410 自动算）
 * @param {{strokeWidth?:number}} options
 */
let mascotSvgUid = 0;

function mascotSvgHtml(size, options) {
  options = options || {};
  const px = Number(size) || 26;
  // 与 FAB 同一套定稿造型：viewBox -18 0 396 410，高度按 410/396 折算
  const height = Math.round((px * 410) / 396);
  // 描边在 viewBox(396) 单位下按渲染尺寸折算，保证小头像实际粗细也可见（≈1.4px）
  const stroke = Number(options.strokeWidth) || Math.max(6, Math.round((396 / px) * 1.4));
  const mouth = Math.max(5, Math.round(stroke * 0.63)); // 与 FAB 一致：嘴比身体描边细
  const bodyPath =
    "M 90.7 104 C 100.7 101.6 112 62 136 54 C 148 54 152 88 160 88 " +
    "C 168 92 192 92 200 88 C 208 88 212 54 224 54 C 248 62 259.3 101.6 269.3 104 " +
    "C 279.3 106.4 300 130 314 170 C 319 192 326 212 329 234 " +
    "C 330 243 343 243 349 249 C 354 256 354 262 349 270 C 343 275 330 273 330 282 " +
    "C 330 302 327 325 324 348 C 310 368 296 376 274 374 C 244 371 212 338 180 338 " +
    "C 148 338 116 371 86 374 C 64 376 50 368 36 348 C 33 325 30 302 30 282 " +
    "C 30 273 17 275 11 270 C 6 262 6 256 11 249 C 17 243 30 243 31 234 " +
    "C 34 214 41 192 46 170 C 60 130 80.7 106.4 90.7 104 Z";
  // 每份 SVG 自带一套 defs；uid 只用于避免 URL 片段冲突，不影响视觉真值。
  const uid = "m" + (++mascotSvgUid).toString(36);
  const id = {
    body: "mascotBodyFill" + uid,
    hem: "mascotHemWash" + uid,
    z: "mascotZGrad" + uid,
    z4: "mascotZ4Grad" + uid,
    mark: "mascotZ4Mark" + uid,
    glow: "mascotGlowBlur" + uid,
    clip: "mascotBodyClip" + uid,
  };
  const compact = px < 72;
  return (
    '<svg class="mascot-svg' + (compact ? " mascot-chest-compact" : "") +
    '" viewBox="-18 0 396 410" width="' + px + '" height="' + height +
    '" focusable="false" aria-hidden="true">' +
    "<defs>" +
    '<linearGradient id="' + id.body + '" x1="0" y1="0" x2="0" y2="1">' +
    // F7：身体色严格照 design/zhangxiaoyou/mascot.svg 硬编码，任何主题都不得改白身。
    '<stop offset="0" stop-color="#FFFFFF"/>' +
    '<stop offset="0.7" stop-color="#FFFFFF"/>' +
    '<stop offset="1" stop-color="#F7FAFC"/>' +
    "</linearGradient>" +
    '<linearGradient id="' + id.hem + '" x1="0" y1="0" x2="0" y2="1">' +
    '<stop offset="0" stop-color="#0D6E8C" stop-opacity="0"/>' +
    '<stop offset="0.42" stop-color="#0D6E8C" stop-opacity="0.06"/>' +
    '<stop offset="0.68" stop-color="#0A9E93" stop-opacity="0.16"/>' +
    '<stop offset="0.86" stop-color="#00D98A" stop-opacity="0.34"/>' +
    '<stop offset="1" stop-color="#00E08A" stop-opacity="0.62"/>' +
    "</linearGradient>" +
    '<linearGradient id="' + id.z + '" x1="0" y1="0" x2="1" y2="1">' +
    '<stop offset="0" stop-color="#0B3A6B"/>' +
    '<stop offset="0.48" stop-color="#0D6E8C"/>' +
    '<stop offset="1" stop-color="#00E08A"/>' +
    "</linearGradient>" +
    '<linearGradient id="' + id.z4 + '" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="615" y2="0">' +
    '<stop offset="0" stop-color="#041E5B"/><stop offset="0.1" stop-color="#0B3A6B"/>' +
    '<stop offset="0.47" stop-color="#0D6E8C"/><stop offset="1" stop-color="#00E08A"/>' +
    "</linearGradient>" +
    '<symbol id="' + id.mark + '" viewBox="0 0 615 660">' +
    '<g fill="url(#' + id.z4 + ')">' +
    '<path d="M 0 0 H 433 L 364 79 H 0 Z"/>' +
    '<path d="M 470 0 H 615 V 660 H 530 V 366 H 323 L 380 291 H 530 V 58 L 529 58 L 106 582 H 347 ' +
    'L 369 595 V 502 H 213 L 268 430 H 448 V 660 H 0 V 570 Z"/>' +
    "</g>" +
    '<path d="M 347 582 L 369 595 L 448 660 H 400 Z" fill="#8DF3CE" opacity="0.35"/>' +
    '<path d="M 347 582 L 369 595 L 366 599 L 344 586 Z" fill="#D9F2E9" opacity="0.85"/>' +
    "</symbol>" +
    '<filter id="' + id.glow + '" x="-70%" y="-350%" width="240%" height="800%">' +
    '<feGaussianBlur stdDeviation="11"/></filter>' +
    '<clipPath id="' + id.clip + '"><path d="' + bodyPath + '"/></clipPath>' +
    "</defs>" +
    '<ellipse class="mascot-glow" cx="180" cy="386" rx="116" ry="15" ' +
    'fill="#35F0B0" opacity="0.25" filter="url(#' + id.glow + ')"/>' +
    '<g fill="#0A1420" class="mascot-feet">' +
    '<rect class="mascot-foot" x="110" y="346" width="31" height="40" rx="15.5"/>' +
    '<rect class="mascot-foot" x="219" y="346" width="31" height="40" rx="15.5"/>' +
    "</g>" +
    '<path class="mascot-body" fill="url(#' + id.body + ')" d="' + bodyPath + '"/>' +
    '<g clip-path="url(#' + id.clip + ')">' +
    '<path d="M47 202 C38 240 38 282 45 316 C51 336 60 346 72 350 C58 322 53 292 53 254 C53 226 58 208 64 192 Z" ' +
    'fill="#EEF2F6" opacity="0.9"/>' +
    '<rect x="0" y="280" width="360" height="110" fill="url(#' + id.hem + ')"/>' +
    "</g>" +
    '<g class="mascot-ear" fill="#00E08A" opacity="0.15">' +
    '<ellipse cx="133" cy="79" rx="11" ry="7"/>' +
    '<ellipse cx="227" cy="79" rx="11" ry="7"/>' +
    "</g>" +
    '<path class="mascot-outline" fill="none" stroke="currentColor" stroke-width="' + stroke +
    '" stroke-linecap="round" stroke-linejoin="round" d="' + bodyPath + '"/>' +
    '<g class="mascot-face face-default" fill="#0A1420">' +
    '<g class="mascot-eyes"><circle cx="152.5" cy="168" r="15.5"/><circle cx="207.5" cy="168" r="15.5"/></g>' +
    '<g class="mascot-mouth">' +
    // v0.16.21：嘴巴上移，跟胸前 logo（y=216 起）拉开净距，避免缩到 FAB 尺寸后粘在一起。
    // 原 d="M158 194 Q180 206 202 194" / jaw cy=200 → 嘴底 y≈209，离 logo 仅 7px。
    '<path class="mascot-mouth-line" d="M158 188 Q180 199 202 188" fill="none" stroke="#0A1420" stroke-width="' + mouth +
    '" stroke-linecap="round" opacity="0.78"/>' +
    '<g class="mascot-jaw"><ellipse cx="180" cy="193" rx="15" ry="8" fill="#0A1420" opacity="0"/></g>' +
    "</g>" +
    "</g>" +
    '<g class="mascot-chest-mark" aria-hidden="true">' +
    '<use class="mascot-chest-use" href="#' + id.mark + '" x="162" y="216" width="37" height="37"/>' +
    '<path class="mascot-chest-z" d="M154 217 H206 L154 251 H206" fill="none" stroke="url(#' + id.z +
    ')" stroke-width="10" stroke-linecap="square" stroke-linejoin="miter"/>' +
    "</g>" +
    "</svg>"
  );
}

/**
 * v0.16.21（U2）：FAB 上的账小幽是 index.html 里的静态 SVG（聊天/气泡里的才是
 * mascotSvgHtml() 动态生成），只改生成器根本改不到用户真正看到的那张脸。
 * 这里在初始化时把静态脸上那一对旧坐标同步到同一套口径，避免嘴角仍贴着胸口 logo。
 * 只认旧值，幂等；HTML 侧将来改成新坐标后这里自然变成空操作。
 */
function mascotSyncStaticFaceGeometry() {
  const fab = $("fab");
  if (!fab) {
    return;
  }
  const defaultFace = fab.querySelector(".mascot-face.face-default");
  const mouth = defaultFace && defaultFace.querySelector("path");
  if (mouth && mouth.getAttribute("d") === "M158 194 Q180 206 202 194") {
    mouth.setAttribute("d", "M158 188 Q180 199 202 188");
  }
  const jaw = fab.querySelector(".mascot-face.face-talk .mascot-jaw ellipse");
  if (jaw && jaw.getAttribute("cy") === "212") {
    jaw.setAttribute("cy", "193");
    jaw.setAttribute("ry", "8");
  }
}

function mascotReadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) {
      return fallback;
    }
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch (error) {
    return fallback;
  }
}

function mascotWriteJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    /* 隐私模式 / 配额满：提示降级为「不记忆」，不影响主流程 */
  }
}

/* ---------- 设置：显示 / 大小 / 活跃指数 ---------- */

/** 显示开关：关掉后 FAB 退回钢笔小按钮，手势与主动说话一并停用 */
function mascotShowEnabled() {
  try {
    return localStorage.getItem(MASCOT_LS.show) !== "0";
  } catch (error) {
    return true;
  }
}

function mascotReadRaw(key, fallback) {
  // 开关 / 大小 / 活跃指数存的是裸字符串（"1"、"lg"、"2"），不走 JSON
  try {
    const raw = localStorage.getItem(key);
    return raw === null || raw === "" ? fallback : raw;
  } catch (error) {
    return fallback;
  }
}

function mascotActivityLevel() {
  const raw = Number(mascotReadRaw(MASCOT_LS.activity, 1));
  if (!isFinite(raw)) {
    return 1;
  }
  return raw >= 0 && raw <= 3 ? Math.round(raw) : 1;
}

function mascotActivity() {
  return MASCOT_ACTIVITY[mascotActivityLevel()] || MASCOT_ACTIVITY[1];
}

/** 主动问候总开关 = 活跃指数 > 0；操作确认气泡永远不受它影响 */
function mascotTipsEnabled() {
  return mascotShowEnabled() && mascotActivityLevel() > 0;
}

function mascotBasePx() {
  if (mascotIsMobile()) {
    return Math.max(56, Math.min(68, Math.round(window.innerWidth * 0.16)));
  }
  // 基准 = 窄边 × 0.0625 与 短边 × 0.08 取小，再钳到 [44, 96]。
  // 实测：1280×800→64、1920×1080→86、800×600→48、390×844→44；窗口缩窄时跟着变小。
  const raw = Math.min(window.innerWidth * 0.0625, window.innerHeight * 0.08);
  return Math.min(MASCOT_SIZE_MAX, Math.max(MASCOT_SIZE_MIN, Math.round(raw)));
}

/**
 * 读「大小」滑块的当前值（0~100 整数）。
 * 兼容 v0.16.6 的 sm/md/lg：读到就换算成 8/23/38 并**立刻写回数字**，
 * 否则每次刷新都会再迁移一次（而且用户以为自己存的档位还在）。
 */
function mascotSizeValue() {
  const raw = mascotReadRaw(MASCOT_LS.size, "");
  if (raw === "" || raw === null || raw === undefined) {
    return MASCOT_SIZE_DEFAULT;
  }
  if (Object.prototype.hasOwnProperty.call(MASCOT_SIZE_LEGACY, raw)) {
    const migrated = MASCOT_SIZE_LEGACY[raw];
    try {
      localStorage.setItem(MASCOT_LS.size, String(migrated));
    } catch (error) {
      /* 存不下也照常返回迁移结果 */
    }
    return migrated;
  }
  const num = Number(raw);
  if (!isFinite(num)) {
    return MASCOT_SIZE_DEFAULT;
  }
  return Math.max(0, Math.min(100, Math.round(num)));
}

/** v(0~100) → 倍率：0→0.70×，50→1.35×，100→2.00× */
function mascotSizeFactor(value) {
  const v = Math.max(0, Math.min(100, Number(value) || 0));
  return MASCOT_SIZE_FACTOR_MIN + (v / 100) * MASCOT_SIZE_FACTOR_SPAN;
}

/**
 * 最终像素：round(基准 × 倍率)，再钳到 min(vw,vh)×0.38。
 * 1920×1080 → 基准 86，100% ≈ 172px（旧「大」只有 114px）；
 * 1280×800 → 64 → 128px。
 */
function mascotSizePx() {
  const mobile = window.matchMedia("(max-width: 768px)").matches;
  const fraction = mascotSizeValue() / 100;
  return Math.round(mobile ? 56 + 16 * fraction : 64 + 24 * fraction);
}

/** 同步滑块位置与右侧百分比读数（读数 = round(倍率×100)，0% 也是「70%」以外唯一的真相） */
function mascotSyncSizeUi() {
  const slider = $("mascot-size");
  const text = $("mascot-size-text");
  const value = mascotSizeValue();
  if (slider) {
    if (String(slider.value) !== String(value)) {
      slider.value = String(value);
    }
    // v0.16.21：轨道渐变填充宽度（0~100 直接当百分比），CSS 只读这个变量
    const pct = Math.max(0, Math.min(100, Number(slider.value) || 0));
    slider.style.setProperty("--range-pct", pct + "%");
  }
  if (text) {
    text.textContent = mascotSizePx() + " px";
  }
}

/**
 * 只把尺寸落到 --mascot-w，并按新尺寸重新夹一次位置。
 * 为什么必须重新夹：幽灵的可见球体比 #fab 容器大（球 = --mascot-w + 8px 居中溢出），
 * 100% 时球比容器宽 120px，光改 --mascot-w 会让它从右下角漏出屏幕。
 */
/** FAB 胸标：大尺寸用设计稿完整 Z+4，小尺寸（<72px）换加粗 Z，避免糊成一点 */
function mascotUpdateChestCompact() {
  const fab = $("fab");
  const svg = fab ? fab.querySelector(".fab-mascot") : null;
  // F7：用户要求「照设计稿一模一样」——任何尺寸都只显示设计稿的完整 Z+4 symbol，
  // 不再退化成加粗 Z；CSS 里也不再给 compact 类任何视觉降级。
  if (svg) {
    svg.classList.remove("mascot-chest-compact");
  }
}

function mascotApplySize() {
  const fab = $("fab");
  if (fab) {
    fab.style.setProperty("--mascot-w", mascotSizePx() + "px");
    mascotUpdateChestCompact();
    mascotRepositionForSize();
    mascotLayoutFabMenu(); // v0.16.10：尺寸变了，四入口半径与聊天胶囊同步重算
    mascotSync3D(); // v0.16.10：3D 画布尺寸同步（G 的 Mascot3D）
  }
  mascotSyncSizeUi();
}

/** 尺寸变化后按「比例锚点 → 新尺寸夹边」重算位置；没有记录就按当前渲染位置夹一次并存成比例 */
function mascotRepositionForSize() {
  mascotClearFabPos();
}

/** 把三项设置一次性落到 DOM（data 属性驱动 CSS 变量，页面加载即生效） */
function mascotApplySettings() {
  const fab = $("fab");
  if (!fab) {
    return;
  }
  document.body.classList.toggle("mascot-off", !mascotShowEnabled());
  fab.dataset.mascotActivity = String(mascotActivityLevel());
  mascotApplySize();
  // v0.16.7：待机 Y 轴立体旋转的周期随活跃指数走。CSS 只读 --mascot-spin-period，
  // 不另写一份秒数，避免「JS 一档、CSS 一档」两处硬编码不同步。
  // 安静档 spinMs=0：给个 20s 兜底值防 0s 时长（CSS 那边其实已 animation:none）。
  const spinMs = Number(mascotActivity().spinMs) || 0;
  fab.style.setProperty("--mascot-spin-period", (spinMs > 0 ? spinMs : 20000) / 1000 + "s");
  const openChat = $("mascot-open-chat");
  if (openChat) {
    openChat.disabled = !mascotShowEnabled();
    openChat.title = mascotShowEnabled() ? "" : "已关闭小幽灵";
  }
  mascotSync3D();
}

/* ---------- v0.16.10：G 的 3D 待机渲染集成（不可用时完全回退 SVG） ---------- */

const mascot3dState = { mounted: false, failed: false, visible: false };

function mascot3dApi() {
  const api = window.Mascot3D;
  if (!api || mascot3dState.failed) {
    return null;
  }
  const needed = ["isSupported", "mount", "setSize", "setPeriod", "setVisible"];
  const ok = needed.every(function (name) {
    return typeof api[name] === "function";
  });
  return ok ? api : null;
}

function mascot3dHost() {
  const fab = $("fab");
  return fab ? fab.querySelector(".fab-mascot-wrap") : null;
}

function mascot3dReducedMotion() {
  return Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

function mascot3dShouldShow() {
  // F7：用户明确要求「照设计稿一模一样导入」。3D 画布用暖色主光把纯白身体渲成米灰、
  // 把细描边糊成灰点，所以这里永久返回 false；SVG 是唯一可见的账小幽。
  // 不再保留旧的活动档位 / reduced-motion 判断，避免任何路径重新点亮 3D。
  return false;
}

/** mount 一次，之后只 setSize / setPeriod / setVisible；任何异常都退回 SVG，不白屏 */
function mascotSync3D() {
  const fab = $("fab");
  const host = mascot3dHost();
  const api = mascot3dApi();
  const dropClass = function () {
    if (fab && fab.classList.contains("fab-3d-on")) {
      fab.classList.remove("fab-3d-on");
    }
  };
  const hideCanvas = function () {
    const canvas = host && host.querySelector("canvas#fab-mascot-3d");
    if (canvas && canvas.style.display !== "none") {
      canvas.style.display = "none";
    }
  };
  if (!fab || !host || !api) {
    dropClass();
    hideCanvas();
    mascot3dState.visible = false;
    return;
  }
  let supported = false;
  try {
    supported = Boolean(api.isSupported());
  } catch (error) {
    supported = false;
  }
  if (!supported) {
    mascot3dState.failed = true;
    dropClass();
    mascot3dState.visible = false;
    return;
  }
  const should = mascot3dShouldShow();
  /* v0.16.66：3D 关闭档下不再 mount。旧逻辑先 mount 再 setVisible(false)：画布虽被隐藏，
     但 WebGL 上下文 / three.js 场景 / 纹理常驻内存；且每次 body class 变动都会走到
     setSize → renderer.setSize 重置画布缓冲，形成常态开销。 */
  if (!should) {
    if (mascot3dState.mounted) {
      try {
        api.setVisible(false);
      } catch (error) {
        /* 已挂载的历史画布：停掉渲染即可 */
      }
    }
    hideCanvas();
    dropClass();
    mascot3dState.visible = false;
    return;
  }
  const size = mascotSizePx() + 8;
  const period = Number(mascotActivity().spinMs) || 20000;
  try {
    if (!mascot3dState.mounted) {
      api.mount(host, { size: size, periodMs: period });
      mascot3dState.mounted = true;
    }
    api.setSize(size);
    api.setPeriod(period);
    api.setVisible(should);
  } catch (error) {
    mascot3dState.failed = true;
    dropClass();
    mascot3dState.visible = false;
    return;
  }
  mascot3dState.visible = should;
  if (fab.classList.contains("fab-3d-on") !== should) {
    fab.classList.toggle("fab-3d-on", should);
  }
}

/* ---------- 场景化气泡 ---------- */

function mascotPickLine(sceneKey, pool) {
  if (!pool || !pool.length) {
    return "";
  }
  let candidates = pool;
  if (pool.length > 1) {
    const last = mascotState.lastLine[sceneKey];
    const filtered = pool.filter(function (line) {
      return line !== last;
    });
    if (filtered.length) {
      candidates = filtered;
    }
  }
  const picked = candidates[Math.floor(Math.random() * candidates.length)];
  mascotState.lastLine[sceneKey] = picked;
  return picked;
}

function mascotRenderSay(text, options) {
  options = options || {};
  if (options.type === "greet" && $("fab")?.classList.contains("is-open")) return;
  const bubble = createBubble(options.kind || "mascot");
  if (!bubble) {
    return;
  }
  bubbleFinish(bubble, { title: options.title || "账小幽", message: text, source: "mascot" });
  // 阶段2：切页问候/节点关怀的气泡是当场渲染给用户看的（前台可见即已看到），
  // 不再挂未读红点；仅在后台/失焦时才算"没看到"的未读。抚摸/操作反馈照旧不挂。
  if (options.type === "greet") {
    if (mascotMessageUnseen()) {
      mascotBumpChatUnread(1);
    }
    mascotArmGreetFade(bubble);
  }
}

/* ---------- v0.16.25（S1）：手机端主动问候不得压住正文 ---------- */

/** 手机端判定与 CSS 的 @media (max-width:768px) 对齐 */
function mascotIsMobileViewport() {
  return (window.innerWidth || 0) <= 768;
}

/** 手机端问候气泡的硬性寿命：3 秒必收（不受 blur / 悬停暂停影响） */
const MASCOT_MOBILE_GREET_MS = 3000;

/**
 * 主动问候气泡到点必收。
 * 原来的 3 秒倒计时会被 window blur / 鼠标移进气泡栈暂停（pauseBubbleCountdowns），
 * 在手机上（没有 hover、窗口经常失焦）就等于永久挂着。这里给手机端的问候气泡
 * 另起一个独立定时器，保证「3 秒后一定看不见」。
 * 桌面端行为保持不变。
 */
function mascotArmGreetFade(bubble) {
  if (!bubble || bubble.removed || !mascotIsMobileViewport()) {
    return;
  }
  if (bubble.greetFadeTimer) {
    window.clearTimeout(bubble.greetFadeTimer);
  }
  bubble.greetFadeTimer = window.setTimeout(function () {
    bubble.greetFadeTimer = null;
    removeBubble(bubble, false);
  }, MASCOT_MOBILE_GREET_MS);
}

/**
 * 当前视口内「可见且带文字」的正文节点矩形。
 * 跳过气泡栈 / 吉祥物 / 底部导航 / 记账键 / toast —— 它们本来就是浮层，不算正文。
 */
let mascotRectsCache = { key: "", at: 0, data: [] };
function mascotContentRects() {
  const root = document.querySelector(".main") || document.body;
  if (!root) {
    return [];
  }
  const activePage = document.querySelector(".page.active");
  const key = (activePage ? activePage.id : "all") + "|" +
    Math.round((root.scrollTop || 0) / 8) + "|" + window.innerHeight;
  const now = Date.now();
  /* v0.16.27.4（性能）：切页问候会连续调用这里，旧版遍历 .main 下所有页面
     并对每个有文字的元素读 ComputedStyle + getBoundingClientRect（实测 22 次热点采样）。
     只扫当前 active 页，并给 200ms 短缓存；切页/滚动超过 8px 自动失效。 */
  if (mascotRectsCache.key === key && now - mascotRectsCache.at < 200) {
    return mascotRectsCache.data;
  }
  const skip = ["bubble-stack", "fab", "mobile-tabbar", "mtab-add-record", "toast-stack"];
  const vh = window.innerHeight || 0;
  const out = [];
  const all = (activePage || root).querySelectorAll("*");
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i];
    let hasText = false;
    for (let c = 0; c < el.childNodes.length; c += 1) {
      const node = el.childNodes[c];
      if (node.nodeType === 3 && String(node.nodeValue || "").trim()) {
        hasText = true;
        break;
      }
    }
    if (!hasText) {
      continue;
    }
    let blocked = false;
    for (let s = 0; s < skip.length; s += 1) {
      if (el.closest && el.closest("#" + skip[s])) {
        blocked = true;
        break;
      }
    }
    if (blocked) {
      continue;
    }
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") {
      continue;
    }
    if (parseFloat(style.opacity) < 0.05) {
      continue;
    }
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) {
      continue;
    }
    if (r.bottom <= 0 || r.top >= vh) {
      continue;
    }
    out.push(r);
  }
  mascotRectsCache = { key: key, at: now, data: out };
  return out;
}

/**
 * 探测：现在弹一条问候气泡，会不会压住正文？
 * 做法：往气泡栈里塞一个不可见的同构探针 → 同步跑一次 mascotPlaceBubbles() →
 *       量出「真正会被摆到的那块矩形」→ 立刻移除探针 → 与正文矩形求交。
 * 全程在同一个任务里完成，不会产生一帧画面，所以不会闪一下。
 * @returns {boolean} true = 会压住正文（本次就不说了）
 */
function mascotGreetWouldCoverContent(text) {
  if (!mascotIsMobileViewport()) {
    return false; // 桌面端行为保持不变
  }
  const stack = $("bubble-stack");
  if (!stack) {
    return false;
  }
  const probe = document.createElement("div");
  probe.className = "bubble is-in";
  probe.setAttribute("aria-hidden", "true");
  probe.style.visibility = "hidden";
  probe.innerHTML =
    '<span class="bubble-avatar"></span><div class="bubble-main"><div class="bubble-title-row">' +
    '<span class="bubble-kind"></span><div class="bubble-title">账小幽</div></div>' +
    '<div class="bubble-msg"><span class="bubble-typed">' +
    escapeHtml(String(text || "")) +
    '</span></div></div><button class="bubble-close" type="button"><span aria-hidden="true">×</span></button>' +
    '<div class="bubble-progress"></div>';
  stack.prepend(probe);
  let rect = null;
  try {
    mascotPlaceBubbles();
    rect = probe.getBoundingClientRect();
  } catch (error) {
    rect = null;
  }
  if (probe.parentNode) {
    probe.parentNode.removeChild(probe);
  }
  if (!rect || !rect.width || !rect.height) {
    return false;
  }
  const rects = mascotContentRects();
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    const iw = Math.min(rect.right, r.right) - Math.max(rect.left, r.left);
    const ih = Math.min(rect.bottom, r.bottom) - Math.max(rect.top, r.top);
    if (iw > 0 && ih > 0) {
      return true;
    }
  }
  return false;
}

/**
 * 让账小幽说一句话。
 * @param {string} sceneKey MASCOT_LINES 的键
 * @param {{type?:string, delay?:number, gapMs?:number, title?:string, kind?:string}} options
 * @returns {string|null} 实际说出的文案（被频率控制拦下时返回 null）
 */
function mascotSay(sceneKey, options) {
  options = options || {};
  const pool = MASCOT_LINES[sceneKey];
  if (!pool || !pool.length) {
    return null;
  }
  // 主动问候受活跃指数约束；功能反馈与抚摸不受影响
  if (options.type === "greet" && !mascotTipsEnabled()) {
    return null;
  }
  const now = Date.now();
  const gap = typeof options.gapMs === "number" ? options.gapMs : MASCOT_SCENE_GAP_MS;
  if (now - (mascotState.sceneAt[sceneKey] || 0) < gap) {
    return null;
  }
  const text = mascotPickLine(sceneKey, pool);
  if (!text) {
    return null;
  }
  // v0.16.25（S1）：手机端主动问候会压住正文时，这次就不说。
  // 放在写 sceneAt 之前 → 不消耗「同类 60s 冷却」，也不消耗每小时配额，
  // 等页面滚到气泡有地方放的时候还能再说。
  if (options.type === "greet" && mascotGreetWouldCoverContent(text)) {
    return null;
  }
  mascotState.sceneAt[sceneKey] = now;
  if (options.delay && options.delay > 0) {
    window.setTimeout(function () {
      mascotRenderSay(text, options);
    }, options.delay);
    return text;
  }
  mascotRenderSay(text, options);
  return text;
}

/** 切页面时的主动问候：同页按活跃指数冷却 + 全局每小时上限 */
function mascotOnPageEnter(page) {
  if (!page || !PAGE_TITLES[page]) {
    return;
  }
  const sceneKey = "page_" + page;
  if (!MASCOT_LINES[sceneKey]) {
    return;
  }
  if (!mascotTipsEnabled()) {
    return;
  }
  const now = Date.now();
  const perPage = mascotReadJson(MASCOT_LS.pageGreet, {});
  const lastAt = Number(perPage[page] || 0);
  if (lastAt && now - lastAt < mascotActivity().pageGapMs) {
    return;
  }
  const win = mascotReadJson(MASCOT_LS.greetWindow, { start: 0, count: 0 });
  const windowStart = Number(win.start || 0);
  let count = Number(win.count || 0);
  if (!windowStart || now - windowStart > 60 * 60 * 1000) {
    count = 0;
  }
  if (count >= mascotActivity().hourly) {
    return;
  }
  const said = mascotSay(sceneKey, { type: "greet", delay: 420 });
  if (!said) {
    return;
  }
  perPage[page] = now;
  mascotWriteJson(MASCOT_LS.pageGreet, perPage);
  mascotWriteJson(MASCOT_LS.greetWindow, {
    start: count === 0 ? now : windowStart,
    count: count + 1,
  });
}

/**
 * v0.16.6（C4 Should-3）节点关怀：当日还没有任何记账时，给一次轻提醒。
 * 约束：① 安静档（活跃指数 0）不说；② 每天最多一次（localStorage 记日期）；
 *       ③ 走 mascotSay 的 greet 通道，复用每小时上限与同类 60s 冷却；④ 不打断核心记账流程。
 * 数据源用内存里的 state.allRecords（已加载），零额外请求；拿不到记录就不打扰。
 */
function mascotCareCheck() {
  if (!mascotTipsEnabled()) {
    return; // 安静档 / 关闭小幽：不主动说
  }
  const records = Array.isArray(state.allRecords) ? state.allRecords : [];
  if (!records.length) {
    return; // 没加载出记录就不猜，避免误报
  }
  const now = new Date();
  const today = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");
  const lastCare = mascotReadRaw(MASCOT_LS.careDate, "");
  if (lastCare === today) {
    return; // 今天已提醒过
  }
  const pad = function (n) {
    return String(n).padStart(2, "0");
  };
  const hasToday = records.some(function (r) {
    const d = r && r.date ? String(r.date) : "";
    return d.indexOf(today) === 0 && !r.deleted_at;
  });
  if (hasToday) {
    return; // 今天已记账，不打扰
  }
  const said = mascotSay("care_no_record", { type: "greet", delay: 900 });
  if (said) {
    try {
      localStorage.setItem(MASCOT_LS.careDate, today);
    } catch (error) {
      /* 存不下就本次会话仍生效（mascotSay 的 sceneAt 已去重） */
    }
  }
}

/* ---------- 抚摸 ---------- */

function mascotHeartsSprite(kind) {
  if (kind === "star") {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2.6l2.6 6.1 6.6.6-5 4.4 1.5 6.5-5.7-3.4-5.7 3.4 1.5-6.5-5-4.4 6.6-.6z"/></svg>';
  }
  return '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 21s-8.2-4.9-8.2-10.4A4.6 4.6 0 0 1 12 8.1a4.6 4.6 0 0 1 8.2 2.5C20.2 16.1 12 21 12 21z"/></svg>';
}

function mascotSpawnHearts() {
  const box = $("fab-hearts");
  if (!box) {
    return;
  }
  const count = 3 + Math.floor(Math.random() * 3); // 3~5 个
  for (let i = 0; i < count; i += 1) {
    const particle = document.createElement("span");
    particle.className = "fab-heart";
    particle.innerHTML = mascotHeartsSprite(i % 2 === 0 ? "heart" : "star");
    const drift = (Math.random() * 46 - 23).toFixed(1);
    const spin = (Math.random() * 44 - 22).toFixed(0);
    const delay = i * 70 + Math.random() * 70;
    particle.style.setProperty("--hz-drift", drift + "px");
    particle.style.setProperty("--hz-spin", spin + "deg");
    particle.style.animationDelay = delay + "ms";
    box.appendChild(particle);
    window.setTimeout(function () {
      particle.remove();
    }, 1300 + delay);
  }
}

/* ---------- v0.16.6：读屏播报 / 手势引导 / 让位判定 ---------- */

/**
 * 独立 aria-live 状态区：只播情绪与状态，不播聊天正文（正文已有 role=log）。
 * 同一 key 2s 内不重复；不同手势连续触发最多每 500ms 一条，防刷屏。
 */
function mascotAnnounce(text, key) {
  const now = Date.now();
  const st = mascotState;
  if (key && st.lastAnnounce && st.lastAnnounce.key === key && now - st.lastAnnounce.at < 2000) {
    return;
  }
  if (now - st.announceAt < 500) {
    return;
  }
  st.lastAnnounce = { key: key || "", at: now };
  st.announceAt = now;
  const box = $("mascot-a11y-status");
  if (!box) {
    return;
  }
  box.textContent = "";
  window.setTimeout(function () {
    box.textContent = text;
  }, 50); // 清空再写，保证同文案也能重播
}

/** 手势引导状态：{done:boolean, firstShownAt:number}；7 天从首次展示起算 */
function mascotGestureHintState() {
  const raw = mascotReadJson(MASCOT_LS.gestureHint, null);
  if (!raw || typeof raw !== "object") {
    return { done: false, firstShownAt: 0 };
  }
  return { done: raw.done === true, firstShownAt: Number(raw.firstShownAt) || 0 };
}

/** 首次展开菜单时显示一次性单行提示条（点任意处 / 首次手势即消失，7 天过期） */
function mascotShowGestureHint() {
  const hint = $("mascot-gesture-hint");
  const ball = $("fab-ball");
  if (!hint || !ball) {
    return;
  }
  const st = mascotGestureHintState();
  const expired = st.firstShownAt && Date.now() - st.firstShownAt > 7 * 86400000;
  if (st.done || (st.firstShownAt && !expired)) {
    return; // 已做过手势永久消失；7 天内已展示过不再重复
  }
  // 空间不足（小幽被拖到左边缘）则不显示
  const fab = $("fab");
  if (fab && fab.getBoundingClientRect().left < 8) {
    return;
  }
  // 首次展示：写入 firstShownAt（过期则重置，7 天重新起算）
  mascotWriteJson(MASCOT_LS.gestureHint, { done: false, firstShownAt: Date.now() });
  hint.hidden = false;
  void hint.offsetWidth;
  hint.classList.add("is-visible");
  ball.setAttribute("aria-describedby", "mascot-gesture-hint");
  window.clearTimeout(mascotState.gestureHintTimer);
  mascotState.gestureHintTimer = window.setTimeout(function () {
    mascotDismissGestureHint(false); // 8s 软隐藏：本次隐藏，done 不变，下次展开仍可提示
  }, 8000);
}

/**
 * 关闭手势提示条。
 * @param {boolean} done true=首次触发了手势，写 done 永久消失；false=点任意处/软隐藏，仅本次
 */
function mascotDismissGestureHint(done) {
  const hint = $("mascot-gesture-hint");
  const ball = $("fab-ball");
  window.clearTimeout(mascotState.gestureHintTimer);
  mascotState.gestureHintTimer = 0;
  if (hint) {
    hint.classList.remove("is-visible");
    hint.hidden = true;
  }
  if (ball) {
    ball.removeAttribute("aria-describedby");
  }
  if (done) {
    const st = mascotGestureHintState();
    mascotWriteJson(MASCOT_LS.gestureHint, {
      done: true,
      firstShownAt: st.firstShownAt || Date.now(),
    });
  }
}

/* ---------- v0.17（A1）：聊天徽标首次呼吸（一次性） ---------- */

/** 首次呼吸是否已持久化完成：localStorage 抛错时按「未做过」处理 */
function mascotChatHintDone() {
  const st = mascotReadJson(MASCOT_LS.chatHint, null);
  return Boolean(st && st.shown === true);
}

/** 3s 后给徽标加 is-hinting；用户已在操作 / 面板已开 / 本次已闪过则跳过 */
function mascotChatHintFire() {
  const fab = $("fab");
  const entry = $("fab-chat-entry");
  if (!fab || !entry) {
    return;
  }
  if (
    !mascotShowEnabled() ||
    mascotChatHintDone() ||
    mascotState.chatHintShown ||
    mascotIsChatOpen() ||
    fab.classList.contains("is-open")
  ) {
    return;
  }
  entry.classList.add("is-hinting");
  mascotWriteJson(MASCOT_LS.chatHint, { shown: true, at: Date.now() });
  mascotState.chatHintShown = true;
  window.clearTimeout(mascotState.chatHintTimer);
  mascotState.chatHintTimer = 0;
  window.clearTimeout(mascotState.chatHintHideTimer);
  mascotState.chatHintHideTimer = window.setTimeout(function () {
    entry.classList.remove("is-hinting");
    mascotState.chatHintHideTimer = 0;
  }, 2400);
}

/** 用户先动手就不再闪；取消监听只挂 #fab / #mascot-chat，不挂 document */
function mascotCancelChatHint() {
  const entry = $("fab-chat-entry");
  window.clearTimeout(mascotState.chatHintTimer);
  window.clearTimeout(mascotState.chatHintHideTimer);
  mascotState.chatHintTimer = 0;
  mascotState.chatHintHideTimer = 0;
  if (entry) {
    entry.classList.remove("is-hinting");
  }
}

function mascotMaybeShowChatHint() {
  const fab = $("fab");
  const panel = $("mascot-chat");
  if (!fab || !panel) {
    return;
  }
  window.clearTimeout(mascotState.chatHintTimer);
  mascotState.chatHintTimer = window.setTimeout(mascotChatHintFire, 3000);
  const cancel = function () {
    mascotCancelChatHint();
  };
  fab.addEventListener("pointerdown", cancel, { once: true });
  fab.addEventListener("keydown", cancel, { once: true });
  panel.addEventListener("pointerdown", cancel, { once: true });
  panel.addEventListener("keydown", cancel, { once: true });
}

/**
 * v0.16.28.1（C2）：让位采样的命中表 = 原有「钱 / 输入」+ 数据容器。
 * 新增这 5 个类，就是用户报修的三处「吉祥物压数据」现场：
 *   `.chart-canvas` / `.chart-card` → 首页可视化卡右下角（压 0.3/0.6/1.2 刻度）、charts 页趋势卡
 *   `.account-row`                  → assets 页账户行（压 ¥412,357.26 那行）
 *   `.feed-row`                     → 账单行 / 日历当日明细行
 *   `.assets-hero`                  → assets 页总净资产主卡
 * 一律按**容器**判：容器被压住，里面的数字与坐标轴就看不全，不必逐字判文本
 * （逐字判就是上一版的全量 TreeWalker，切页卡顿的根因）。
 */
const MASCOT_YIELD_DATA_SELECTOR =
  'input,textarea,select,[contenteditable="true"],' +
  '[data-amount],.account-balance-value,.bill-amount,.record-amount,.amount-shortcuts,' +
  ".chart-canvas,.chart-card,.account-row,.feed-row,.assets-hero";

/**
 * v0.16.62：把让位采样推迟到「本帧渲染之后」再跑。
 * mascotUpdateYield 里要读 getBoundingClientRect + 5 次 elementsFromPoint；
 * 切页时账单表刚显示/刚更新，若在同一任务里同步读会强制把 9000+ 节点的布局结算一遍
 * （桌面实测单次 47ms，叠加切页本身后形成 115ms 长任务，就是切页「卡一下」的来源）。
 * 先等一帧让浏览器自己完成布局，再用 setTimeout(0) 在渲染后执行，此时几何已是现成的。
 */
let mascotYieldSoonRaf = 0;
let mascotYieldSoonTimer = 0;
function mascotUpdateYieldSoon() {
  if (mascotYieldSoonRaf || mascotYieldSoonTimer) {
    return;
  }
  const run = function () {
    mascotYieldSoonTimer = 0;
    mascotUpdateYield();
  };
  if (typeof window.requestAnimationFrame === "function") {
    mascotYieldSoonRaf = window.requestAnimationFrame(function () {
      mascotYieldSoonRaf = 0;
      mascotYieldSoonTimer = window.setTimeout(run, 0);
    });
  } else {
    mascotYieldSoonTimer = window.setTimeout(run, 32);
  }
}

/** 覆盖金额 / 数据区 / 输入框时给 FAB 降透明度让位（只降 opacity，不改命中、不碰 pointer-events） */
function mascotUpdateYield() {
  const fab = $("fab");
  if (!fab) {
    return;
  }
  const HIT =
    'input,textarea,select,[contenteditable="true"],' +
    ".account-balance-value,.bill-amount,.record-amount,.amount-shortcuts,[data-amount]";
  // 用可见球体的矩形做命中采样（容器比球小，用容器会漏掉大尺寸时外圈的区域）
  const r = mascotFabRect() || fab.getBoundingClientRect();
  const pts = [
    [0.5, 0.5],
    [0.2, 0.2],
    [0.8, 0.2],
    [0.2, 0.8],
    [0.8, 0.8],
  ];
  let hit = false;
  let hitData = false;
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    const stack = document.elementsFromPoint(r.left + r.width * p[0], r.top + r.height * p[1]);
    for (let j = 0; j < stack.length; j += 1) {
      const el = stack[j];
      if (fab.contains(el) || !el.matches) {
        continue;
      }
      if (!hit && el.matches(HIT)) {
        hit = true;
      }
      if (!hitData && el.matches(MASCOT_YIELD_DATA_SELECTOR)) {
        hitData = true;
      }
      if (hit && hitData) {
        break;
      }
    }
    if (hit && hitData) {
      break;
    }
  }
  fab.classList.toggle("is-auto-yield", hit);
  // v0.16.26（T2）：命中正文时把幽灵本体淡下去让位（钢笔那套 is-auto-yield 语义不动）
  // v0.16.28.1（C2）：把这一轮**已经采样完**的结论直接交给降透明层，让那里不再跑
  // 全量几何/文本扫描（那是切页 60ms+ 的根源）。菜单/拖拽/聊天/抚摸/关闭的 hold 拦在那一层。
  mascotApplyYieldOpacity(hitData);
}

/* ==================== v0.16.26（T2）：静止态避让（压住正文时淡出悬浮球） ==================== */

/**
 * 为什么还要这一层：滚动淡出只解决「滚动途中」。停手 500ms 后悬浮件回来，
 * 落点若正好压着正文，用户看到的就是「又压上了」——这正是用户抱怨的原话
 * （assets 页压 ¥412,357.26 / bills 页压 +¥900.00 / charts 页压整行数据）。
 *
 * 为什么不能直接扩 style.css 的 is-auto-yield：
 *   `.fab.fab-menu.is-auto-yield .fab-mascot-wrap { opacity: 1 }`
 * 这条的语义是**反的** —— 命中时吉祥物「保持不透明」，只把钢笔图标降到 0.35。
 * 照它改只会什么都不变。所以这里一律用 inline style，且绝不修改那条规则。
 *
 * 为什么只淡 `.fab-mascot-wrap` 就够：球的底盘本来就没有白色圆片 ——
 * v01435.css:173 给 `.fab-ball` 写了 `background: transparent !important; border: 0;
 * box-shadow: none !important`，屏幕上看到的「白色」全是 wrap 里的幽灵 SVG 本体。
 * 所以淡 wrap = 整只幽灵连通透的球一起变淡，不需要动 `#fab-ball`。
 * （也**不能**动它的 opacity：style.css:15924 有 `.fab .fab-ball { opacity:.72 !important }`
 *  这条 P-05「默认降低存在感」的既有设计，:active / is-open 时回到 1，不该被我覆盖。）
 *
 * 一律不改 pointer-events：opacity 不影响命中测试，球仍然能点开菜单、拖动、抚摸，
 * 只是视觉上让位（实测球心 elementFromPoint 仍落在 #fab 内，点一下菜单照开）。
 *
 * 触发条件刻意**窄**：只认「钱 / 数据」。因为 if 认「任何有字的元素」，列表页上
 * 幽灵会一直贴在文字上 → 永远 30% 透明 → 正好撞回用户最早那条抱怨
 * 「为什么这个吉祥物正常情况下能见度这么低？」。所以判据是：
 *   ① 球体矩形下的元素自己带金额型文本（¥ / +¥ / -¥ / 12,345.67 这种）
 *   ② 或本身是 canvas / img / video（charts 页的柱状图就是 canvas）
 *   ③ 或命中 mate 的白名单（输入框 / [data-amount] 等）
 * 普通正文、标题、标签不会触发。M1 修的投影 / 尺寸因此原样保留。
 *
 * is-auto-yield（钢笔变淡）的触发条件保持原样，不受这里影响。
 *
 * v0.16.28.1（C2）两处调整：
 * ① 命中判定改由 mascotUpdateYield 的 5 点采样（MASCOT_YIELD_DATA_SELECTOR）直接给出结论，
 *    mascotContentUnderFab()（TreeWalker 全文本 + 全 canvas/img/video + 全命中节点扫描）降级为
 *    「拿不到采样结论时」的兜底 —— 它每次调用都要遍历整页文本节点，是切页卡顿的根源。
 * ② 让位透明度 0.35 → 0.08：0.35 在 390 宽屏上仍能看清整只幽灵压在刻度/金额上，
 *    用户原话是「还是挡住字」；0.08 只剩一点轮廓，既不抢读数也不会「消失得像 bug」。
 */
const MASCOT_YIELD_WRAP_OPACITY = "0.08";
/** 金额型文本：¥12 / +¥12 / -¥12 / 12,345.67（正文里的「6 个月」这种不会误判） */
const MASCOT_YIELD_MONEY_RE = /[¥￥]|\d[\d,]*\.\d{2}/;
/**
 * v0.16.28.1（C2）：本常量只服务 `mascotContentUnderFab()` 兜底扫描，**不在主路径上**。
 * 只认「金额节点」，不认输入框/下拉框：
 * `select` 这类筛选器虽然也是「内容」，但它不是用户要看的数字，按它降透明等于白白牺牲
 * 吉祥物能见度（实测 assets 页两个 `select.form-select` 就把 2 个采样点误降了）。
 * 输入框本来都活在弹窗里（弹窗 z-index 高于 #fab），压不到，一并从命中列表去掉。
 */
const MASCOT_YIELD_HIT_SELECTOR =
  '[data-amount],.account-balance-value,.bill-amount,.record-amount,.amount-shortcuts';
/** 判「正文」时要跳过的浮层自身（否则悬浮球永远在压自己） */
const MASCOT_YIELD_SKIP_IDS = [
  "fab",
  "mascot-chat",
  "bubble-stack",
  "mobile-tabbar",
  "mascot-gesture-hint",
  "toast-stack",
  "mtab-add-record",
];

/**
 * 球体（可见幽灵）矩形下压着什么「钱 / 数据」。
 *
 * v0.16.28.1（C2）：本函数**已降级为兜底**，主路径改由 mascotUpdateYield 的 5 点采样给结论
 * （TreeWalker 遍历全页文本在 390 宽设备上一次 15~40ms，切页必然掉帧）。
 * 现在只有采样结论拿不到（非布尔）时才会走到这里。
 *
 * 为什么不用 elementsFromPoint 采样：`elementsFromPoint` **会跳过 pointer-events:none 的元素**。
 * 手机上账单页左栏 `.bills-tree-month-sub`（「收 ¥26,662.36 · 支 ¥331.14」）看得见却命不中，
 * 采样点落在它上面也只会返回下层的 feed 行 → 幽灵压在金额上却不让位。实测 51 个滚动位置里
 * 有 18 个「矩形确实相交但采样判不到」的漏判，所以改成**按文本矩形精确相交**：
 *   TreeWalker 只走文本节点（先正则过滤，命中才建 Range 取矩形），比遍历全部元素便宜得多。
 * 图表另判：canvas/img/video 没有文本节点，但它就是用户说的「charts 页整行数据」。
 */
function mascotRectIntersects(a, b) {
  return (
    Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0 &&
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0
  );
}

/**
 * 重叠是否「够得着」：只擦到一条 1~2px 的边不算压住（球是圆的，边角本来就空）。
 * 用 >= 6px × >= 6px 的一块交叠当门槛，既挡掉擦边，又不会漏掉 14px 高的金额行。
 */
function mascotRectOverlapsEnough(a, b) {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return w >= 6 && h >= 6;
}

/** 该节点是否属于要跳过的浮层（悬浮件自己 / 聊天面板 / 底栏 / 气泡 / toast） */
function mascotYieldSkipped(el, skips) {
  for (let i = 0; i < skips.length; i += 1) {
    if (skips[i].contains(el)) {
      return true;
    }
  }
  return false;
}

/**
 * v0.16.26（T2-P2-1）：「几何相交」不等于「看得见」。
 *
 * 踩过的坑（T3 独立验收定位）：账单页 `.bills-tree` 里有一堆月份小计，
 * 文字矩形 y=709，而它那个 `overflow:auto` 的滚动窗口此刻在 y=-680~-540 ——
 * 文字早被裁到窗口外、屏幕上一个字都看不见，却因为「矩形和球相交」被判成命中，
 * 于是球底下只有一条「11-04 16:02 · Steam 夏促买游戏」备注，幽灵却降到 35%。
 * 30 点采样里这种误降占 5/60（≈8%），方向正好撞回用户「吉祥物能见度太低」的抱怨。
 *
 * 所以命中候选还要过一道可见性闸：
 *  ① 沿祖先上溯（最多 12 层，遇 body/html 停）：display:none / visibility:hidden / opacity:0 → 无效
 *  ② 祖先带裁切（overflow 任一轴非 visible）→ 用「节点矩形 ∩ 该祖先矩形」求交，空则无效
 *  ③ 同一节点父链会被多个候选复用到，所以 computedStyle 与裁切盒都在本次调用内缓存
 */
const MASCOT_YIELD_CLIP_DEPTH = 12;

function mascotYieldVisible(el, rect, cache) {
  let node = el;
  let depth = 0;
  while (node && depth < MASCOT_YIELD_CLIP_DEPTH) {
    const tagName = node.tagName;
    if (!tagName || tagName === "BODY" || tagName === "HTML") {
      break;
    }
    let cs = cache.style.get(node);
    if (!cs) {
      cs = window.getComputedStyle(node);
      cache.style.set(node, cs);
    }
    if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) {
      return false;
    }
    // 自己身上的 overflow 不参与判定：文字节点自己的盒子就是它本身
    if (node !== el && (cs.overflowX !== "visible" || cs.overflowY !== "visible")) {
      let box = cache.box.get(node);
      if (!box) {
        box = node.getBoundingClientRect();
        cache.box.set(node, box);
      }
      if (!mascotRectIntersects(rect, box)) {
        return false;
      }
    }
    node = node.parentElement;
    depth += 1;
  }
  return true;
}

function mascotContentUnderFab() {
  const fab = $("fab");
  const rect = mascotFabRect() || (fab ? fab.getBoundingClientRect() : null);
  if (!rect || !rect.width || !rect.height) {
    return false;
  }
  const skips = [];
  for (let i = 0; i < MASCOT_YIELD_SKIP_IDS.length; i += 1) {
    const host = $(MASCOT_YIELD_SKIP_IDS[i]);
    if (host) {
      skips.push(host);
    }
  }
  const root = document.querySelector(".main") || document.body;
  const cache = { style: new Map(), box: new Map() };

  // ① 金额文本：只对「文本里像钱」的节点取矩形；矩形够重叠后再过可见性闸
  //    几何用**宿主元素**的矩形而不是 Range 的文本矩形：Range 只覆盖字形本身，
  //    比浏览器判定元素命中用的盒子窄一圈（实测 4 处「明明压着 feed-day-sub」的漏判）。
  if (document.createTreeWalker && window.NodeFilter) {
    const walker = document.createTreeWalker(root, window.NodeFilter.SHOW_TEXT, null);
    let node = walker.nextNode();
    while (node) {
      const text = node.nodeValue;
      if (text && MASCOT_YIELD_MONEY_RE.test(text)) {
        const host = node.parentElement;
        if (host && !mascotYieldSkipped(host, skips)) {
          let box = cache.box.get(host);
          if (!box) {
            box = host.getBoundingClientRect();
            cache.box.set(host, box);
          }
          if (
            box.width > 0 &&
            box.height > 0 &&
            mascotRectOverlapsEnough(box, rect) &&
            mascotYieldVisible(host, box, cache)
          ) {
            return true;
          }
        }
      }
      node = walker.nextNode();
    }
  }

  // ② 图表：canvas/img/video 没有文本节点，但压住就是压住数据
  const media = root.querySelectorAll("canvas,img,video");
  for (let i = 0; i < media.length; i += 1) {
    const el = media[i];
    if (mascotYieldSkipped(el, skips)) {
      continue;
    }
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && mascotRectOverlapsEnough(r, rect) && mascotYieldVisible(el, r, cache)) {
      return true;
    }
  }

  // ③ 输入框 / 金额类节点（与 mascotUpdateYield 的 HIT 同口径）
  const hitNodes = root.querySelectorAll(MASCOT_YIELD_HIT_SELECTOR);
  for (let i = 0; i < hitNodes.length; i += 1) {
    const el = hitNodes[i];
    if (mascotYieldSkipped(el, skips)) {
      continue;
    }
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && mascotRectOverlapsEnough(r, rect) && mascotYieldVisible(el, r, cache)) {
      return true;
    }
  }
  return false;
}

/**
 * 按当前落点刷新「静止态避让」。只写 / 撤 `.fab-mascot-wrap` 的 opacity，其余一律不碰。
 * 只在 <=768px 生效；桌面把 inline 清干净，保持原有表现。
 *
 * @param {boolean} [sampledHit] mascotUpdateYield 的 5 点采样结论。传了就直用（不再扫 DOM）；
 *                              不传（或非布尔）才退回 mascotContentUnderFab() 兜底扫描。
 */
function mascotApplyYieldOpacity(sampledHit) {
  const fab = $("fab");
  if (!fab) {
    return false;
  }
  const wrap = fab.querySelector(".fab-mascot-wrap");
  if (!wrap) {
    return false;
  }
  let dim = false;
  if (fabScrollFadeActive()) {
    // 交互中（菜单展开 / 聊天面板 / 拖动 / 抚摸 / 关闭吉祥物）不让位：用户下一步就要点它
    if (!fabScrollFadeHold()) {
      dim = typeof sampledHit === "boolean" ? sampledHit : mascotContentUnderFab();
    }
  }
  if (dim) {
    wrap.style.setProperty("opacity", MASCOT_YIELD_WRAP_OPACITY);
  } else {
    wrap.style.removeProperty("opacity");
  }
  return dim;
}

function mascotPet() {
  const fab = $("fab");
  if (!fab || !mascotShowEnabled()) {
    return;
  }
  if (fab.classList.contains("is-petting")) {
    return;
  }
  fab.classList.add("is-petting");
  window.clearTimeout(mascotState.petTimer);
  mascotState.petTimer = window.setTimeout(function () {
    fab.classList.remove("is-petting");
  }, 640);
  mascotSpawnHearts();
  mascotAnnounce("小幽被摸得眯眼笑了", "pet"); // C4 读屏播报
  mascotDismissGestureHint(true); // 首次触发抚摸手势：提示条永久消失
  try {
    if (navigator.vibrate) {
      navigator.vibrate(15);
    }
  } catch (error) {
    /* 不支持震动就算了 */
  }
  window.setTimeout(function () {
    mascotSay("pet", { gapMs: 2500, kind: "pet" });
  }, 170);
}

/* ---------- 拖拽 / 位置持久化 ---------- */

function mascotIsMobile() {
  return window.innerWidth <= 768;
}

function mascotPosKey() {
  return mascotIsMobile() ? MASCOT_LS.posMobile : MASCOT_LS.posDesktop;
}

function mascotReadSafeInsets() {
  const probe = document.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText =
    "position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;" +
    "padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);";
  document.body.appendChild(probe);
  const styles = window.getComputedStyle(probe);
  const insets = {
    top: parseFloat(styles.paddingTop) || 0,
    right: parseFloat(styles.paddingRight) || 0,
    bottom: parseFloat(styles.paddingBottom) || 0,
    left: parseFloat(styles.paddingLeft) || 0,
  };
  probe.remove();
  return insets;
}

/** 移动端底部导航实际占的高度：幽灵放大后压在 tab 上会导致「点不动我的」（F16-P1） */
function mascotTabbarInset() {
  const bar = document.getElementById("mobile-tabbar");
  if (!bar) {
    return 0;
  }
  const rect = bar.getBoundingClientRect();
  if (!rect.height) {
    return 0;
  }
  const style = window.getComputedStyle(bar);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
    return 0;
  }
  // 只有真的贴在视口底部时才算遮挡
  return rect.bottom >= window.innerHeight - 2 ? Math.round(rect.height) : 0;
}

function mascotClamp(left, top) {
  const size = mascotFabSize();
  const fab = $("fab");
  const ball = fab ? fab.querySelector(".fab-ball") : null;
  // v0.16.18（F8）：展开态 .fab-ball 会 scale(1.05)，旧 clamp 按未缩放 rect 算边界，
  // 贴右时描边会被裁掉 5px。先把当前 rect 折算回未缩放球径，再按 1.05 预留两侧余量；
  // 读 computed matrix 而不是只看 is-open，过渡中间态也不会越界。
  let currentScale = 1;
  if (ball) {
    const transform = window.getComputedStyle(ball).transform;
    const matrix = transform && transform.match(/matrix\(([^)]+)\)/);
    if (matrix) {
      const sx = parseFloat(matrix[1].split(",")[0]);
      if (isFinite(sx) && Math.abs(sx) > 0.01) {
        currentScale = Math.abs(sx);
      }
    }
  }
  const scale = currentScale > 1 ? currentScale : 1;
  // v0.16.27（Q2/D2）：1.05 只是「展开扇面」态球的放大系数。收起静止态按 52px 真实球径夹边，
  // 否则右侧/底部会多让 3px（旧逻辑无条件乘 1.05 → 右缘 gap=11，用户要求 8）。展开态仍预留 1.05，F8 描边不被裁。
  const openNow = !!(fab && fab.classList.contains("is-open"));
  const openFactor = openNow ? MASCOT_FAB_OPEN_SCALE : 1;
  const width = size.w / scale * openFactor;
  const height = size.h / scale * openFactor;
  const insets = mascotState.safeInsets || { top: 0, right: 0, bottom: 0, left: 0 };
  const minLeft = MASCOT_FAB_PAD + insets.left;
  const minTop = MASCOT_FAB_PAD + insets.top;
  const maxLeft = Math.max(minLeft, window.innerWidth - width - MASCOT_FAB_PAD - insets.right);
  // v0.16.13（F16-P1）：200% 档球会盖住底部导航「我的」，clamp 时把 tabbar 高度算进底部安全区
  const bottomSafe = insets.bottom + mascotTabbarInset();
  const maxTop = Math.max(minTop, window.innerHeight - height - MASCOT_FAB_PAD - bottomSafe);
  return {
    left: Math.min(Math.max(minLeft, left), maxLeft),
    top: Math.min(Math.max(minTop, top), maxTop),
  };
}

/**
 * 用 fixed 的 left/top 接管定位：right/bottom 一律 auto，且 !important 压过移动端的定位规则。
 * 入参是**可见球体**左上角；球体比容器大时以容器中心对齐，所以要减掉 (容器-球)/2 的差值。
 */
function mascotApplyFabPos(left, top) {
  const fab = $("fab");
  if (!fab) {
    return;
  }
  const ball = fab.querySelector(".fab-ball");
  const contW = fab.offsetWidth || 58;
  const contH = fab.offsetHeight || 58;
  const ballW = (ball && ball.getBoundingClientRect().width) || contW;
  const ballH = (ball && ball.getBoundingClientRect().height) || contH;
  const dx = (contW - ballW) / 2;
  const dy = (contH - ballH) / 2;
  fab.style.setProperty("left", Math.round(left - dx) + "px", "important");
  fab.style.setProperty("top", Math.round(top - dy) + "px", "important");
  fab.style.setProperty("right", "auto", "important");
  fab.style.setProperty("bottom", "auto", "important");
  // v0.16.14：球一移动，气泡立刻跟着搬（拖拽 / 尺寸变化 / resize 都走这里）
  if (typeof mascotPlaceBubblesSoon === "function") {
    mascotPlaceBubblesSoon();
  }
}

function mascotClearFabPos() {
  const fab = $("fab");
  if (!fab) {
    return;
  }
  ["left", "top", "right", "bottom"].forEach(function (prop) {
    fab.style.removeProperty(prop);
  });
}

/**
 * v0.16.9（P7）：这里必须是「可见球体」的尺寸，不是 #fab 容器尺寸。
 * #fab 容器固定 58px 左右，而球体 = --mascot-w + 8px 且以 left/top 50% 居中溢出：
 * md 档球 65px、100% 档球 130~180px。拿容器尺寸做夹边，大尺寸会整整漏出屏幕半只。
 */
function mascotFabSize() {
  const fab = $("fab");
  const ball = fab ? fab.querySelector(".fab-ball") : null;
  const rect = ball ? ball.getBoundingClientRect() : fab ? fab.getBoundingClientRect() : null;
  return {
    w: (rect && rect.width) || 58,
    h: (rect && rect.height) || 58,
  };
}

/**
 * 可见球体的矩形。位置坐标系统一用「球体左上角」：
 * 存比例、夹边、吸附、读位置全部走它；只有 mascotApplyFabPos 落样式时才换算回容器坐标。
 */
function mascotFabRect() {
  const fab = $("fab");
  if (!fab) {
    return null;
  }
  const ball = fab.querySelector(".fab-ball");
  return (ball || fab).getBoundingClientRect();
}

function mascotRatio(value) {
  return Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000;
}

/**
 * v0.16.6：位置只存「中心点相对视口的比例」{cx, cy}（0~1），不再存像素 left/top。
 * 原因：FAB 尺寸会随视口变（44~86px），存像素位置时每次 resize 都要拿渲染后的 rect 反推，
 * 而 rect 已被上一次的尺寸变化带偏 → 反复缩放误差累积，位置逐次跑偏/乱跳。
 * 存比例后 left/top 永远由 cx*vw 直接算，resize 变成幂等操作。
 */
function mascotSavePos(left, top) {
  const size = mascotFabSize();
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  mascotWriteJson(mascotPosKey(), {
    cx: mascotRatio((left + size.w / 2) / vw),
    cy: mascotRatio((top + size.h / 2) / vh),
  });
}

/**
 * 读位置 → {cx, cy}。
 * 兼容 v0.16.5 及更早的像素格式 {left, top}：用「当前视口 + 当前容器尺寸」换算一次成比例，
 * 立刻存回去覆盖旧格式（之后永远只走比例路径）。
 */
function mascotReadPos() {
  const saved = mascotReadJson(mascotPosKey(), null);
  if (!saved || typeof saved !== "object") {
    return null;
  }
  const cx = Number(saved.cx);
  const cy = Number(saved.cy);
  if (isFinite(cx) && isFinite(cy) && cx >= 0 && cx <= 1 && cy >= 0 && cy <= 1) {
    return { cx: cx, cy: cy };
  }
  const left = Number(saved.left);
  const top = Number(saved.top);
  if (!isFinite(left) || !isFinite(top)) {
    return null;
  }
  const size = mascotFabSize();
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  const migrated = {
    cx: mascotRatio((left + size.w / 2) / vw),
    cy: mascotRatio((top + size.h / 2) / vh),
  };
  mascotWriteJson(mascotPosKey(), migrated);
  return migrated;
}

/**
 * 比例 → 像素位置（纯函数式推导，绝不读 getBoundingClientRect 反推）。
 * 同一比例 + 同一视口 ⇒ 恒定同一 left/top，所以任意次 resize 都不会漂移。
 */
function mascotPosFromRatio(pos) {
  const size = mascotFabSize();
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  mascotState.lastRatio = { cx: pos.cx, cy: pos.cy };
  return mascotClamp(pos.cx * vw - size.w / 2, pos.cy * vh - size.h / 2);
}

/** 把「当前渲染位置」归一化成比例存起来：只在拖拽松手时调一次 */
function mascotCapturePos() {
  const fab = $("fab");
  if (!fab) {
    return null;
  }
  const rect = mascotFabRect();
  if (!rect) {
    return null;
  }
  mascotSavePos(rect.left, rect.top);
  const saved = mascotReadPos();
  if (saved) {
    mascotState.lastRatio = { cx: saved.cx, cy: saved.cy };
  }
  return saved;
}

function mascotRestorePos() {
  const saved = mascotReadPos();
  if (!saved) {
    mascotClearFabPos();
    return;
  }
  const safe = mascotPosFromRatio(saved);
  mascotApplyFabPos(safe.left, safe.top);
}

/** 设置里的「重置位置」：两个端的记录都清掉，回到默认右下角 */
function mascotResetPos() {
  try {
    localStorage.removeItem(MASCOT_LS.posDesktop);
    localStorage.removeItem(MASCOT_LS.posMobile);
  } catch (error) {
    /* 清不掉也只是位置不重置 */
  }
  mascotClearFabPos();
  mascotUpdateYield(); // 回默认位后重算让位
  toast("位置已重置", "success", { exclusive: true });
  mascotAnnounce("小幽回老位置了", "reset");
}

/* ---------- 手势仲裁（单击 / 双击 / 长按 / 拖拽） ---------- */

const mascotGesture = {
  pointerId: null,
  startX: 0,
  startY: 0,
  startLeft: 0,
  startTop: 0,
  dragging: false,
  longFired: false,
  longTimer: 0,
  clickTimer: 0,
  lastClickAt: 0,
};

const MASCOT_SHORTCUT_KEY = "zhz-fab-shortcut";

function mascotSelectShortcut(requested, persist) {
  const fab = $("fab");
  const ball = $("fab-ball");
  const icon = ball?.querySelector(".fab-shortcut-icon");
  const options = fab?.querySelectorAll("[data-fab-action]");
  if (!icon || !options?.length) return;
  const available = Array.from(options).filter(option =>
    option.dataset.fabAction !== "chat" || mascotShowEnabled());
  const selected = available.find(option => option.dataset.fabAction === requested) ||
    available.find(option => option.dataset.fabAction === "chat") || available[0];
  const shortcut = selected.dataset.fabAction;
  fab.dataset.shortcut = shortcut;
  ball.setAttribute("aria-label", selected.getAttribute("aria-label"));
  icon.replaceChildren(selected.querySelector("svg").cloneNode(true));
  icon.hidden = shortcut === "chat";
  options.forEach(option => option.setAttribute("aria-pressed", String(option === selected)));
  if (persist) {
    try {
      localStorage.setItem(MASCOT_SHORTCUT_KEY, shortcut);
    } catch (error) {
      // A blocked store only affects persistence.
    }
  }
}

function mascotInitShortcut() {
  let preferred;
  try {
    preferred = localStorage.getItem(MASCOT_SHORTCUT_KEY);
  } catch (error) {
    // Use the default if storage is unavailable.
  }
  mascotSelectShortcut(preferred, false);
}

function mascotRunShortcut(requireImmediate) {
  const fab = $("fab");
  if (!fab) return false;
  if (fab.classList.contains("is-open")) {
    closeFab();
    mascotState.dragSuppressUntil = Date.now() + 350;
    return true;
  }
  if (fab.dataset.shortcut === "chat" && !mascotShowEnabled()) {
    mascotSelectShortcut("record", false);
  }
  const shortcut = fab.dataset.shortcut || "chat";
  if (requireImmediate) return shortcut === "shot";
  handleFabAction(shortcut);
  return true;
}

function mascotSuppressClick() {
  return Date.now() < mascotState.dragSuppressUntil;
}

function mascotGestureDown(event) {
  if (event.button !== 0 || mascotGesture.pointerId !== null) return;
  const fab = $("fab");
  if (!fab) return;
  mascotRestoreFab();
  fab.classList.remove("is-auto-yield");
  mascotGesture.pointerId = event.pointerId;
  mascotGesture.startX = event.clientX;
  mascotGesture.startY = event.clientY;
  mascotGesture.dragging = false;
  mascotGesture.longFired = false;
  window.clearTimeout(mascotGesture.clickTimer);
  mascotGesture.longTimer = window.setTimeout(function () {
    mascotGesture.longTimer = 0;
    if (mascotGesture.dragging || mascotGesture.pointerId === null) return;
    mascotGesture.longFired = true;
    mascotState.dragSuppressUntil = Date.now() + 500;
    mascotGesture.lastClickAt = 0;
    mascotDismissGestureHint(true);
    toggleFab();
  }, MASCOT_LONG_PRESS_MS);
}

function mascotGestureMove(event) {
  if (event.pointerId !== mascotGesture.pointerId || mascotGesture.longFired) return;
  if (Math.hypot(event.clientX - mascotGesture.startX, event.clientY - mascotGesture.startY) < MASCOT_DRAG_THRESHOLD) return;
  mascotGesture.dragging = true;
  window.clearTimeout(mascotGesture.longTimer);
}

function mascotGestureUp(event) {
  if (event.pointerId !== mascotGesture.pointerId) return;
  window.clearTimeout(mascotGesture.longTimer);
  mascotGesture.pointerId = null;
  if (event.type === "pointercancel" || mascotGesture.dragging || mascotGesture.longFired) {
    mascotState.dragSuppressUntil = Date.now() + 350;
    return;
  }
  if (!mascotRunShortcut(true)) mascotRunShortcut(false);
}

/* v0.16.18（F8）：90° 扇（30° 间隔）下弦长硬约束把四入口推到离球边 45~53px；
   放宽为「正左 → 左上 → 近上 → 右上」104° 扇（约 34.67° 间隔），
   同时缩小按钮（36px 热区起），实测默认档间隙收敛到 18~26px。
   端点角度固定 180° 与 76°：record 中心与球心齐平，其余三枚严格在球心上方，
   不出现「按钮掉到球下方」；贴右默认位 shot 也不会被右边界夹住。
   固定表只定义方向/相对比例；真正位移按可见球体尺寸（mascotFabSize）线性缩放。 */
const MASCOT_FAN_OFFSETS = {
  wide: { record: [-118, 0], chat: [-97, -67], ai: [-42, -110], shot: [29, -114] },
  mid: { record: [-104, 0], chat: [-86, -59], ai: [-37, -97], shot: [25, -101] },
  narrow: { record: [-92, 0], chat: [-76, -52], ai: [-32, -86], shot: [22, -89] },
};
const MASCOT_FAN_NAMES = ["record", "chat", "ai", "shot"];
const MASCOT_FAN_MIN_GAP = 4;
// 104° / 3 间隔的一半 = 17.333°，弦长约束用它取代旧的 15°。
const MASCOT_FAN_HALF_STEP_SIN = Math.sin(13 * Math.PI / 135);

function mascotFanBreakpoint(vw) {
  if (vw <= 575.98) return "narrow";
  if (vw <= 1023.98) return "mid";
  return "wide";
}

function mascotFanButtonSize(ballSide) {
  // v0.16.18（F8）：0.45 倍串上 30° 弦长约束会把手机按钮推到 43px、间隙 45px；
  // 改为 0.45 倍并配合 104° 扇面，手机取 36px 热区下限、桌面默认约 45px。
  // 下限 36 保证可点，上限 64 防止大屏按钮比幽灵还大。
  // v0.16.27（Q1）：手机（≤768px）实测热区只有 36×36（A6b/T4 真机验收 FAIL），
  // 低于 40×40 可点标准 —— 手机档下限提到 44（扇面半径会相应放大到 ≈84px，
  // 四角翻转仍有视口余量）；桌面档继续 36，保证 1920×1080 逐像素零影响。
  return Math.max(44, Math.round(ballSide * 0.75));
}

function mascotFanClamp(value, min, max) {
  return Math.min(Math.max(min, value), Math.max(min, max));
}

/** v0.16.34.5：手机档底部有 61px 固定 tab 栏，FAB 展开时四枚按钮必须避让，
 *  否则 help 按钮 bottom≈812 会压在 tab 栏（top≈783）上。桌面档返回 0，几何零影响。 */
function mascotFanBottomInset() {
  if ((window.innerWidth || 0) > 768) {
    return 0;
  }
  var tab = document.getElementById("mobile-tabbar");
  if (!tab) {
    return 0;
  }
  var cs = window.getComputedStyle(tab);
  if (cs.display === "none" || cs.visibility === "hidden") {
    return 0;
  }
  var r = tab.getBoundingClientRect();
  // 只取 tab 栏侵入视口的高度；含安全区
  return Math.max(0, Math.round(window.innerHeight - r.top));
}

/**
 * v0.16.12（F9）：按 v0.16.9 的固定偏移表排布，方向恒为「加号正左、问号左上、
 * 星星上偏左、截图正上」。位移随球径缩放；贴左/上边缘时整体镜像到右下。
 * 视口不足时按可用空间收敛半径，绝不越界，也不再挪动球体本身。
 */
function mascotFanCompute(fabRect, ball, vw, vh, pad) {
  const cx = ball.left + ball.width / 2;
  const cy = ball.top + ball.height / 2;
  const ballSide = Math.min(ball.width, ball.height);
  const bp = mascotFanBreakpoint(vw);
  const fan = MASCOT_FAN_OFFSETS[bp];
  const baseR = Math.max(Math.abs(fan.record[0]), Math.abs(fan.shot[1]));
  let button = mascotFanButtonSize(ballSide);

  const leftRoom = ball.left - pad;
  const rightRoom = vw - (ball.left + ball.width) - pad;
  const upRoom = ball.top - pad;
  const downRoom = vh - (ball.top + ball.height) - pad;
  // v0.16.27（Q1）：手机档按钮下限提到 44 后，原「相邻弦长 = 按钮 + 6」只够圆与圆相切，
  // 44px 的轴对齐方块（ai/shot 两颗几乎同一水平线）仍会横向压 2px —— A6b/H-5 要求
  // 四枚两两不相交。手机档把弦长余量从 6 提到 20（扇半径 ≈92→≈107），只影响 ≤768px，
  // 桌面档保持 6，1920×1080 的扇面几何逐像素不变。
  const chordPad = (window.innerWidth || 0) <= 768 ? 20 : 6;
  // v0.16.18（F8）：半径 = 「紧凑空隙」与「104° 扇相邻弦长」两条约束取大：
  //   1) 相邻 34.67° 弦长必须容得下按钮（button + chordPad）；
  //   2) 与球之间留 ≈0.22×球径 的紧凑空隙（大屏不会比旧版更远）。
  const initialReach = Math.max(
    ballSide / 2 + button / 2 + Math.max(10, Math.round(ballSide * 0.22)),
    (button + chordPad) / (2 * MASCOT_FAN_HALF_STEP_SIN)
  );
  const wantedReach = initialReach;
  const flipX = leftRoom < wantedReach && rightRoom > leftRoom;
  const flipY = upRoom < wantedReach && downRoom > upRoom;
  const xRoom = flipX ? rightRoom : leftRoom;
  const yRoom = flipY ? downRoom : upRoom;

  // 紧凑半径再被视口余量夹住；空间不足时才回落到弦长收紧按钮。
  let scale = 0;
  for (let pass = 0; pass < 3; pass += 1) {
    const compact = Math.max(
      ballSide / 2 + button / 2 + Math.max(10, Math.round(ballSide * 0.22)),
      (button + chordPad) / (2 * MASCOT_FAN_HALF_STEP_SIN)
    );
    const wantScale = compact / baseR;
    const maxScaleX = Math.max(0.1, (xRoom - button / 2 - MASCOT_FAN_MIN_GAP) / baseR);
    const maxScaleY = Math.max(0.1, (yRoom - button / 2 - MASCOT_FAN_MIN_GAP) / baseR);
    const minScale = (ballSide / 2 + button / 2 + MASCOT_FAN_MIN_GAP) / baseR;
    scale = Math.max(minScale, Math.min(wantScale, maxScaleX, maxScaleY));
    const chord = 2 * baseR * scale * MASCOT_FAN_HALF_STEP_SIN;
    button = Math.max(32, Math.min(mascotFanButtonSize(ballSide), Math.round(chord - 6)));
  }

  // .fab-action 的 CSS 基准是 left/top:6px；这里用实际边长算未位移时的中心。
  const baseX = fabRect.left + 6 + button / 2;
  const baseY = fabRect.top + 6 + button / 2;
  const minCx = pad + button / 2;
  const maxCx = vw - pad - button / 2;
  const minCy = pad + button / 2;
  const maxCy = vh - pad - button / 2;
  /* v0.16.27（Q1）：手机档改「整簇平移」夹边。
     逐个按钮夹边在贴右/贴下时会同时把 ai 与 shot 推到同一条边线上（44px 方块横向只剩 40px，
     实测重叠 2~4px），违反 A6b/H-5「四枚两两不相交」。整簇一起平移不改变四枚相对位置。
     桌面档继续用原来的逐个夹边，1920×1080 几何逐像素不变。 */
  const mobileCluster = (window.innerWidth || 0) <= 768;
  const raw = [];
  MASCOT_FAN_NAMES.forEach(function (name) {
    const offset = fan[name];
    const ox = (flipX ? -offset[0] : offset[0]) * scale;
    const oy = (flipY ? -offset[1] : offset[1]) * scale;
    let px = cx + ox;
    let py = cy + oy;
    // v0.16.12（F9a）：球是圆的，最小间隔必须按「圆心距 ≥ 球半径 + 按钮半径 + gap」算。
    // 旧写法按球的外接矩形逐轴夹，大按钮会被同时推到 x/y 边界，问号与星星挤成一坨。
    const minR = ballSide / 2 + button / 2 + MASCOT_FAN_MIN_GAP;
    const dist = Math.hypot(px - cx, py - cy);
    if (dist > 0.01 && dist < minR) {
      px = cx + (px - cx) / dist * minR;
      py = cy + (py - cy) / dist * minR;
    }
    if (!mobileCluster) {
      px = mascotFanClamp(px, minCx, maxCx);
      py = mascotFanClamp(py, minCy, maxCy);
    }
    raw.push({ name: name, px: px, py: py, ox: ox, oy: oy });
  });

  if (mobileCluster && raw.length) {
    const half = button / 2;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    raw.forEach(function (item) {
      minX = Math.min(minX, item.px - half);
      maxX = Math.max(maxX, item.px + half);
      minY = Math.min(minY, item.py - half);
      maxY = Math.max(maxY, item.py + half);
    });
    let sx = 0;
    let sy = 0;
    if (maxX > vw - pad) {
      sx = (vw - pad) - maxX;
    }
    if (minX + sx < pad) {
      sx = pad - minX;
    }
    if (maxY > vh - pad) {
      sy = (vh - pad) - maxY;
    }
    if (minY + sy < pad) {
      sy = pad - minY;
    }
    raw.forEach(function (item) {
      item.px += sx;
      item.py += sy;
      /* 整簇也放不下时（极窄屏）才退回逐按钮夹边 */
      item.px = mascotFanClamp(item.px, minCx, maxCx);
      item.py = mascotFanClamp(item.py, minCy, maxCy);
    });
  }

  const placements = raw.map(function (item) {
    const labelDir = Math.abs(item.ox) >= Math.abs(item.oy)
      ? (item.ox < 0 ? "left" : "right")
      : (item.oy < 0 ? "up" : "down");
    return {
      name: item.name,
      dx: Math.round(item.px - baseX),
      dy: Math.round(item.py - baseY),
      labelDir: labelDir,
    };
  });
  return { placements: placements, button: button, flipX: flipX, flipY: flipY, scale: scale };
}

/** 展开态重排：按钮随球体缩放；聊天徽标由 CSS 固定贴在球右上，JS 不再动它。 */
function mascotLayoutFabMenu() {
  const fab = $("fab");
  if (!fab) return;
  const actions = Array.prototype.slice.call(fab.querySelectorAll(".fab-action[data-fab-action]"));
  const entry = $("fab-chat-entry");
  delete fab.dataset.fanFlipX;
  delete fab.dataset.fanFlipY;
  if (entry) {
    // 清掉 F4b 遗留的动态定位；徽标位置以后完全由 CSS 决定。
    ["left", "top", "right", "bottom", "transform"].forEach(function (prop) { entry.style.removeProperty(prop); });
    delete entry.dataset.fanChat;
  }
  if (!fab.classList.contains("is-open")) {
    actions.forEach(function (action) {
      ["transform", "width", "height"].forEach(function (prop) { action.style.removeProperty(prop); });
      delete action.dataset.fanLabel;
    });
    return;
  }
  // .fab-menu.is-open .fab-ball 会 scale(1.05)，过渡中的 rect 是中间态；
  // 临时冻结过渡取最终球径，避免几何按中间态算出来后放大压到按钮。
  const ballEl = fab.querySelector(".fab-ball");
  const prevBallTransition = ballEl ? ballEl.style.transition : "";
  if (ballEl) {
    ballEl.style.transition = "none";
    void ballEl.offsetWidth;
  }
  const ball = mascotFabRect();
  if (!ball || !ball.width) {
    if (ballEl) ballEl.style.transition = prevBallTransition;
    return;
  }
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  const fabRect = fab.getBoundingClientRect();
  const plan = mascotFanCompute(fabRect, ball, vw, vh, 8);

  actions.forEach(function (action) {
    const place = plan.placements.find(function (item) {
      return item.name === action.getAttribute("data-fab-action");
    });
    if (!place) return;
    action.style.setProperty("width", plan.button + "px", "important");
    action.style.setProperty("height", plan.button + "px", "important");
    action.style.transform = "translate(" + place.dx + "px, " + place.dy + "px) scale(1)";
    if (place.labelDir) action.dataset.fanLabel = place.labelDir;
  });
  fab.dataset.fanFlipX = plan.flipX ? "1" : "0";
  fab.dataset.fanFlipY = plan.flipY ? "1" : "0";
  if (ballEl) ballEl.style.transition = prevBallTransition;
}

/**
 * C4 无障碍键盘操作：聚焦 FAB 后 Enter/Space 开聊、方向键移动 24px（Shift 64px）。
 * 键盘不经过 pointerup 仲裁，不会双击误判；移动只写 {cx,cy}，与拖拽共用同一套持久化。
 */
function mascotBallKeydown(event) {
  if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10") || event.key === "ArrowDown") {
    event.preventDefault();
    openFab();
    $("fab-actions")?.querySelector('[aria-pressed="true"]')?.focus();
  } else if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    if (!event.repeat) mascotRunShortcut(false);
  }
}

function mascotInitGesture() {
  const fab = $("fab");
  const ball = $("fab-ball");
  if (!fab || !ball || ball.dataset.mascotGesture === "1") {
    return;
  }
  ball.dataset.mascotGesture = "1";
  ball.style.touchAction = "manipulation";
  ball.addEventListener("pointerdown", mascotGestureDown);
  // v0.16.6（C4 无障碍）：键盘替代——Enter/Space 开聊、方向键移动（Shift 加速）
  ball.addEventListener("keydown", mascotBallKeydown);
  window.addEventListener("pointermove", mascotGestureMove);
  window.addEventListener("pointerup", mascotGestureUp);
  window.addEventListener("pointercancel", mascotGestureUp);
  // v0.16.6（C3 P0）：点 #fab 外任意处 → 提示条只本次隐藏（done 不变）
  document.addEventListener(
    "pointerdown",
    function (event) {
      const hint = $("mascot-gesture-hint");
      if (hint && !hint.hidden) {
        const host = $("fab");
        if (!host || !host.contains(event.target)) {
          mascotDismissGestureHint(false);
        }
      }
    },
    true
  );
  // 拦截入口上的原生菜单，触摸长按仍由指针事件处理。
  ball.addEventListener("contextmenu", mascotFabContextMenu);
  // 记录最近一次触摸时间：供 mouseenter 抑制"触摸后合成的 hover 预开"（手机/触摸屏）
  document.addEventListener(
    "pointerdown",
    function (event) {
      if (event.pointerType === "touch") {
        mascotState.lastTouchAt = Date.now();
      }
    },
    true
  );
  // v0.18.1：刚打开聊天后的短暂窗口内，在捕获阶段吞掉 click（含发送按钮/纸飞机视觉按钮），
  // 防止 pointerup 开聊后浏览器补发的 click 落到刚出现的「发送」上。
  document.addEventListener(
    "click",
    function (event) {
      if (Date.now() < mascotState.clickSwallowUntil) {
        event.preventDefault();
        event.stopPropagation();
        if (event.stopImmediatePropagation) {
          event.stopImmediatePropagation();
        }
      }
    },
    true
  );
  // 交给本模块仲裁后，旧的 click → toggleFab 通道要关掉（见 bindEvents 里的守卫）
  window.__zhzMascotGesture = true;

  // 展开/收起、状态类、活跃指数变化统一在此重排入口并同步 3D 可见性。
  // subtree 同时盯住 svg.fab-mascot.is-spin（点击旋转时 3D 要让位）。
  if (typeof MutationObserver === "function") {
    new MutationObserver(function () {
      mascotLayoutFabMenu();
      mascotSync3D();
    }).observe(fab, {
      attributes: true,
      attributeFilter: ["class", "data-mascot-activity"],
      subtree: true,
    });
    new MutationObserver(function () {
      mascotSync3D();
    }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  }

  window.addEventListener(
    "resize",
    function () {
      window.clearTimeout(mascotState.resizeTimer);
      mascotState.resizeTimer = window.setTimeout(function () {
        mascotState.safeInsets = mascotReadSafeInsets();
        mascotApplySize(); // 视口变了，按新基准重算幽灵尺寸（实时、不刷新）
        mascotLayoutFabMenu();
        mascotUpdateYield();
        if (!mascotIsChatOpen()) {
          return;
        }
        mascotPlaceChat();
      }, 160);
    },
    { passive: true }
  );

  // v0.16.6：页面滚动时重算让位（passive + 120ms 节流）
  let yieldTimer = 0;
  window.addEventListener(
    "scroll",
    function () {
      window.clearTimeout(yieldTimer);
      yieldTimer = window.setTimeout(function () {
        mascotUpdateYield();
      }, 120);
    },
    { passive: true }
  );
}

/* ---------- 右键降透明 / 面板临时降透明（避免遮挡） ---------- */

function mascotRestoreFab() {
  const fab = $("fab");
  window.clearTimeout(mascotState.fabDimTimer);
  mascotState.fabDimTimer = 0;
  if (fab) {
    fab.classList.remove("is-fab-dim");
  }
}

/** 右键 FAB：临时把幽灵调到 0.28，2.5s 后平滑恢复；重复右键重置计时 */
function mascotDimFab() {
  const fab = $("fab");
  if (!fab) {
    return;
  }
  fab.classList.add("is-fab-dim");
  window.clearTimeout(mascotState.fabDimTimer);
  mascotState.fabDimTimer = window.setTimeout(function () {
    fab.classList.remove("is-fab-dim");
    mascotState.fabDimTimer = 0;
  }, 2500);
}

/** 屏蔽原生右键菜单并降透明（右键不参与左键手势，清掉可能残留的单击/长按定时器） */
function mascotFabContextMenu(event) {
  event.preventDefault();
  if (event.pointerType === "touch" || Date.now() - mascotState.lastTouchAt < 700) return;
  window.clearTimeout(mascotGesture.longTimer);
  window.clearTimeout(mascotGesture.clickTimer);
  mascotGesture.lastClickAt = 0;
  toggleFab();
}

function mascotClearChatDim() {
  window.clearTimeout(mascotState.chatDimTimer);
  mascotState.chatDimTimer = 0;
  const panel = $("mascot-chat");
  if (panel) {
    panel.classList.remove("is-auto-dim");
  }
}

/**
 * 面板临时降透明（v0.16.9 B2，修 P4「打字时鼠标在对话框上却降透明度」）。
 * 原版回调只判 mascotIsChatOpen()，所以只要鼠标在面板上（特别是面板刚弹出来、
 * 指针早就在面板位置、根本不会再触发 mouseenter）就一定会被降成 0.35。
 * 现在四道豁免任一成立都不降：
 *   ① 鼠标正在面板上（:hover）
 *   ② 焦点在面板内（= 正在打字/正在用键盘操作）
 *   ③ 输入框里有内容（正在写但焦点被别的元素抢走时）
 *   ④ 正在等回复（chatBusy）
 */
function mascotScheduleChatDim() {
  window.clearTimeout(mascotState.chatDimTimer);
  if (mascotIsMobile()) return;
  mascotState.chatDimTimer = window.setTimeout(function () {
    mascotState.chatDimTimer = 0;
    const panel = $("mascot-chat");
    if (!panel || !mascotIsChatOpen()) {
      return;
    }
    let hovering = false;
    try {
      hovering = panel.matches(":hover");
    } catch (error) {
      hovering = false;
    }
    if (hovering) {
      return;
    }
    if (panel.contains(document.activeElement)) {
      return;
    }
    const input = $("mascot-chat-input");
    if (input && String(input.value || "").trim() !== "") {
      return;
    }
    if (mascotState.chatBusy) {
      return;
    }
    panel.classList.add("is-auto-dim");
  }, 1200);
}

/* ---------- 聊天面板 ---------- */

function mascotIsChatOpen() {
  const panel = $("mascot-chat");
  return Boolean(panel && !panel.hidden);
}

/** 面板贴着悬浮球弹出：上方空间够就向上，否则向下，宽度与高度都做视口钳位 */
function mascotPlaceChat() {
  const panel = $("mascot-chat");
  const fab = $("fab");
  if (!panel || !fab || panel.hidden) {
    return;
  }
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const mobile = mascotIsMobile();
  panel.classList.toggle("mascot-chat-page", mobile);
  panel.setAttribute("aria-modal", String(mobile));
  $("app").inert = mobile;
  fab.inert = mobile;
  if (mobile) {
    const viewport = window.visualViewport;
    const height = (viewport ? viewport.height : vh) + "px";
    const wasAtBottom = mascotChatNearBottom();
    const heightChanged = panel.style.getPropertyValue("--chat-height") !== height;
    panel.style.setProperty("--chat-top", (viewport ? viewport.offsetTop : 0) + "px");
    panel.style.setProperty("--chat-height", height);
    if (heightChanged && wasAtBottom) mascotScrollChat();
    panel.classList.remove("is-auto-dim");
    panel.style.opacity = "";
    return;
  }
  const width = Math.min(420, vw - 24);
  const rect = mascotFabRect();
  if (!rect) {
    return;
  }
  const gap = 14;
  const spaceAbove = rect.top - gap - 8;
  const spaceBelow = vh - rect.bottom - gap - 8;
  const preferAbove = spaceAbove >= 320 || spaceAbove >= spaceBelow;
  const desiredHeight = Math.min(vh * 0.72, 640);
  const maxHeight = Math.max(0, Math.min(desiredHeight, preferAbove ? spaceAbove : spaceBelow));
  let left = rect.left + rect.width / 2 - width / 2;
  left = Math.min(Math.max(8, left), Math.max(8, vw - width - 8));

  panel.style.width = Math.round(width) + "px";
  panel.style.left = Math.round(left) + "px";
  panel.style.right = "auto";
  panel.style.maxHeight = Math.round(maxHeight) + "px";
  panel.style.transformOrigin = preferAbove ? "bottom center" : "top center";
  if (preferAbove) {
    panel.style.top = "auto";
    panel.style.bottom = Math.round(vh - rect.top + gap) + "px";
  } else {
    panel.style.bottom = "auto";
    panel.style.top = Math.round(rect.bottom + gap) + "px";
  }
}

function mascotScrollChat() {
  const body = $("mascot-chat-body");
  if (body) {
    body.scrollTop = body.scrollHeight;
  }
}

/* ---------- v0.16.6：聊天本地持久化（只存 role/content，不存账目草稿） ---------- */

/** 从 localStorage 读最近 16 条消息（刷新续聊；人设仍不长期记账） */
function mascotLoadChatHistory() {
  const raw = mascotReadJson(MASCOT_LS.chat, []);
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .filter(function (m) {
      return (
        m &&
        (m.role === "user" || m.role === "assistant") &&
        typeof m.content === "string"
      );
    })
    .slice(-16)
    .map(function (m) {
      return { role: m.role, content: String(m.content).slice(0, 500) };
    });
}

/** 把内存历史写回 localStorage（只写 role/content，草稿/预览卡片不落盘） */
function mascotSaveChatHistory() {
  mascotWriteJson(MASCOT_LS.chat, mascotState.chatHistory.slice(-16));
}

/** 打开聊天时把持久化的历史渲染出来（刷新后仍在） */
function mascotRenderHistory() {
  const body = $("mascot-chat-body");
  if (!body) {
    return;
  }
  const history = mascotState.chatHistory;
  if (!history.length) {
    return;
  }
  const empty = $("mascot-chat-empty");
  if (empty) {
    empty.remove();
  }
  history.forEach(function (m) {
    mascotAppendMessage(m.role, m.content);
  });
}

function mascotAppendMessage(role, text) {
  const body = $("mascot-chat-body");
  if (!body) {
    return null;
  }
  const empty = $("mascot-chat-empty");
  if (empty) {
    empty.remove();
  }
  const row = document.createElement("div");
  row.className = "mascot-msg " + (role === "user" ? "is-user" : "is-bot");
  if (role === "user") {
    row.innerHTML = '<div class="mascot-msg-bubble">' + escapeHtml(text) + "</div>";
  } else {
    row.innerHTML =
      '<span class="mascot-msg-avatar" aria-hidden="true">' +
      mascotSvgHtml(20) +
      "</span>" +
      '<div class="mascot-msg-bubble">' +
      escapeHtml(text) +
      "</div>";
  }
  body.appendChild(row);
  mascotScrollChat();
  return row;
}

function mascotAppendTyping() {
  const body = $("mascot-chat-body");
  if (!body) {
    return null;
  }
  const empty = $("mascot-chat-empty");
  if (empty) {
    empty.remove();
  }
  const row = document.createElement("div");
  row.className = "mascot-msg is-bot is-typing";
  row.innerHTML =
    '<span class="mascot-msg-avatar" aria-hidden="true">' +
    mascotSvgHtml(20) +
    "</span>" +
    '<div class="mascot-msg-bubble mascot-typing"><i></i><i></i><i></i></div>';
  body.appendChild(row);
  mascotScrollChat();
  return row;
}

function mascotSetChatBusy(busy) {
  mascotState.chatBusy = Boolean(busy);
  const send = $("mascot-chat-send");
  if (send) {
    send.disabled = Boolean(busy);
    send.textContent = busy ? "…" : "发送";
  }
}

/* ---------- v0.17（A1）：聊天未读角标（会话内，不持久化） ---------- */

/**
 * 阶段2：判断"消息产生时用户是否确实没看到"。
 * 规则：页面在后台 / 窗口失焦 → 没看到（挂红点）；
 *       前台可见且有焦点 → 消息/气泡当场可见，算已看到（不挂红点）。
 * 切页问候、节点关怀都走 mascotRenderSay 的 greet，气泡当场渲染出来，前台时一律算已看到。
 */
function mascotMessageUnseen() {
  return document.visibilityState === "hidden" || !document.hasFocus();
}

function mascotRenderChatUnread() {
  const el = $("fab-chat-unread");
  if (!el) {
    return;
  }
  const n = mascotState.chatUnread;
  el.hidden = n <= 0;
  el.textContent = n > 9 ? "9+" : String(n);
  const entry = $("fab-chat-entry");
  if (entry) {
    entry.setAttribute(
      "aria-label",
      n > 0 ? "和小幽聊聊，" + (n > 9 ? "9 条以上" : n + " 条") + "新消息" : "和小幽聊聊"
    );
  }
}

/**
 * 阶段2：按"用户当时看没看到"把未读归入两个独立来源，避免回前台全清丢真未读：
 *   - away：后台/失焦期间产生（用户没看到）→ 回到页面 visible+focus 时清；
 *   - panelClosed：前台、聊天面板关闭时产生（如回复/截图结果到达）→ 仅开聊天面板时清。
 * 两个来源互不串清；chatUnread 始终是二者之和。
 * @param {number} n 数量
 * @param {string} [source] 显式来源 'away' | 'panelClosed'；省略则按当前可见性自动归属
 */
function mascotBumpChatUnread(n = 1, source) {
  const count = Math.max(1, n | 0);
  const bucket =
    source === "away" || source === "panelClosed"
      ? source
      : mascotMessageUnseen()
        ? "away"
        : "panelClosed";
  if (bucket === "away") {
    mascotState.chatUnreadAway += count;
  } else {
    mascotState.chatUnreadPanelClosed += count;
  }
  mascotState.chatUnread = mascotState.chatUnreadAway + mascotState.chatUnreadPanelClosed;
  if (!mascotIsChatOpen()) {
    mascotRenderChatUnread();
  }
}

/** 打开聊天面板：清空全部未读（两个来源） */
function mascotClearChatUnread() {
  mascotState.chatUnread = 0;
  mascotState.chatUnreadAway = 0;
  mascotState.chatUnreadPanelClosed = 0;
  mascotRenderChatUnread();
}

/** 阶段2：用户回到页面且确实看到了内容 → 只清"后台/失焦期间产生"的未读，保留前台面板关闭期间的真未读 */
function mascotClearChatUnreadIfSeen() {
  if (mascotState.chatUnreadAway <= 0) {
    return;
  }
  if (document.visibilityState !== "visible" || !document.hasFocus()) {
    return;
  }
  mascotState.chatUnreadAway = 0;
  mascotState.chatUnread = mascotState.chatUnreadAway + mascotState.chatUnreadPanelClosed;
  mascotRenderChatUnread();
}

/* ---------- v0.16.6：预算情绪（只取聚合百分比，绝不把金额明细交给模型） ---------- */

/**
 * 组装 budget_hint 白名单字段：{period, has_budget, top_category, top_pct, over}。
 * 只从 /api/budgets/status 取 total.has_budget / total.pct / categories[].name/.pct/.over，
 * used / remaining / amount / unbudgeted_used 一律不读、不传。失败返回 null（静默降级）。
 */
async function mascotBuildBudgetHint() {
  try {
    const data = await api("/api/budgets/status", { method: "GET" }, 6000);
    const status = data && data.status ? data.status : data;
    const total = status && status.total ? status.total : {};
    if (total.has_budget !== true) {
      return null;
    }
    // 后端返回 {period, status:{...}}：period 在顶层，不在 status 里
    const period = data && data.period ? String(data.period) : status && status.period ? String(status.period) : "";
    const cats = Array.isArray(status && status.categories) ? status.categories : [];
    let chosenName = "总预算";
    let chosenPct = Number(total.pct) || 0;
    let over = false;
    // 优先超支的分类；否则取 pct≥80 的最大者；都没有用总预算
    let best = null;
    cats.forEach(function (c) {
      const pct = Number(c && c.pct) || 0;
      const isOver = c && c.over === true;
      if (!best || (isOver && !best.over) || (isOver === best.over && pct > best.pct)) {
        best = { name: String((c && c.name) || "").trim(), pct: pct, over: isOver };
      }
    });
    if (best && (best.over || best.pct >= 80)) {
      chosenName = best.name || "总预算";
      chosenPct = best.pct;
      over = best.over;
    } else if (Number(total.pct) > 0) {
      chosenPct = Number(total.pct);
    }
    return {
      period: period,
      has_budget: true,
      top_category: chosenName,
      top_pct: Math.round(chosenPct),
      over: over,
    };
  } catch (error) {
    return null; // 预算接口失败不影响聊天
  }
}

/* ---------- v0.16.6：对话式记账 UI（解析只出草稿，确认才预填表单，绝不自动写库） ---------- */

/** 分类名称 → 真实 category_id（遍历正式分类树；找不到返回 null，让用户自己选） */
function mascotCategoryIdByName(name, type) {
  if (!name) {
    return null;
  }
  const source = state.categories || [];
  const target = String(name).trim();
  for (let i = 0; i < source.length; i += 1) {
    const top = source[i];
    if (String(top.name || "").trim() === target) {
      return top.id;
    }
    const kids = top.children || [];
    for (let j = 0; j < kids.length; j += 1) {
      if (String(kids[j].name || "").trim() === target) {
        return kids[j].id;
      }
    }
  }
  return null;
}

/** 生成分类 <option>，默认选中解析出的分类名（模型给的名字不在树里就不预选） */
function mascotCategoryOptions(selectedName, type) {
  let html = '<option value="">请选择分类</option>';
  const source = state.categories || [];
  const wanted = String(selectedName || "").trim();
  let matched = false;
  source.forEach(function (top) {
    const kids = top.children || [];
    // 父级本身也作为一个可选项：解析器常给出「餐饮」这类父级名，
    // 若只放 <optgroup> 子项，「餐饮」就无法被选中（验收 #6 会落回空分类）。
    const topName = String(top.name || "").trim();
    const topSel = topName === wanted && !matched;
    if (topSel) {
      matched = true;
    }
    if (kids.length) {
      html += '<option value="' + escapeHtml(top.id) + '"' + (topSel ? " selected" : "") + ">" + escapeHtml(top.name) + "</option>";
      html += '<optgroup label="' + escapeHtml(top.name) + '">';
      kids.forEach(function (kid) {
        const kidSel = String(kid.name || "").trim() === wanted && !matched;
        if (kidSel) {
          matched = true;
        }
        html += '<option value="' + escapeHtml(kid.id) + '"' + (kidSel ? " selected" : "") + ">" + escapeHtml(kid.name) + "</option>";
      });
      html += "</optgroup>";
    } else {
      html += '<option value="' + escapeHtml(top.id) + '"' + (topSel ? " selected" : "") + ">" + escapeHtml(top.name) + "</option>";
    }
  });
  return html;
}

/* ---------- E1：AI 草稿币种识别 / 选择（不改金额，只补 currency） ---------- */
/** 常见币种下拉数据；后端支持 161 种，这里只列常用项，识别到的冷门币种会额外补一项。 */
const MASCOT_CURRENCY_LIST = [
  ["CNY", "¥ 人民币"], ["USD", "$ 美元"], ["EUR", "€ 欧元"], ["JPY", "¥ 日元"],
  ["HKD", "$ 港币"], ["GBP", "£ 英镑"], ["KRW", "₩ 韩元"], ["TWD", "NT$ 新台币"],
  ["SGD", "S$ 新加坡元"], ["AUD", "A$ 澳元"], ["CAD", "C$ 加元"], ["CHF", "CHF 瑞士法郎"],
  ["THB", "฿ 泰铢"], ["RUB", "₽ 卢布"], ["NZD", "NZ$ 新西兰元"], ["MYR", "RM 马币"],
];

/**
 * E1：从用户原话确定性识别币种（后端 SSE / 旧接口都会下发 currency，
 * 这里是老后端或缓存场景的兜底）。只认明确表述，认不出返回 ""。
 */
function mascotDetectCurrency(text) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  const codes = ["USD", "EUR", "JPY", "HKD", "GBP", "CNY", "KRW", "TWD", "SGD", "AUD", "CAD", "CHF", "THB", "RUB"];
  for (let i = 0; i < codes.length; i += 1) {
    if (new RegExp("(^|[^A-Za-z])" + codes[i].toLowerCase() + "([^A-Za-z]|$)").test(lower)) return codes[i];
  }
  const words = [
    ["USD", ["美元", "美金", "美刀"]], ["HKD", ["港币", "港元"]], ["JPY", ["日元", "日圆"]],
    ["EUR", ["欧元"]], ["GBP", ["英镑"]], ["KRW", ["韩元", "韩币"]], ["TWD", ["新台币", "台币"]],
    ["SGD", ["新加坡元", "新币"]], ["AUD", ["澳大利亚元", "澳元", "澳币"]],
    ["CAD", ["加拿大元", "加元", "加币"]], ["CHF", ["瑞士法郎", "瑞郎"]],
    ["THB", ["泰铢"]], ["RUB", ["卢布"]], ["NZD", ["新西兰元", "纽币"]],
    ["MYR", ["马来西亚林吉特", "林吉特", "马币"]], ["INR", ["印度卢比", "卢比"]],
    ["VND", ["越南盾"]], ["CNY", ["人民币", "块钱", "块", "元"]],
  ];
  for (let i = 0; i < words.length; i += 1) {
    for (let j = 0; j < words[i][1].length; j += 1) {
      if (raw.indexOf(words[i][1][j]) !== -1) return words[i][0];
    }
  }
  if (/\d\s*欧(?!洲)/.test(raw)) return "EUR";
  if (/\d\s*刀/.test(raw)) return "USD";
  if (raw.indexOf("€") !== -1) return "EUR";
  if (raw.indexOf("£") !== -1) return "GBP";
  if (raw.indexOf("₩") !== -1) return "KRW";
  if (raw.indexOf("$") !== -1 || raw.indexOf("＄") !== -1) return "USD";
  if (raw.indexOf("¥") !== -1 || raw.indexOf("￥") !== -1) return "CNY";
  return "";
}

function mascotCurrencyOptions(selected) {
  const code = String(selected || "").trim().toUpperCase();
  const list = MASCOT_CURRENCY_LIST.slice();
  if (code && !list.some(function (item) { return item[0] === code; })) {
    list.push([code, code]);
  }
  let html = "";
  list.forEach(function (item) {
    html += '<option value="' + escapeHtml(item[0]) + '"' + (item[0] === code ? " selected" : "") + ">" +
      escapeHtml(item[1]) + "</option>";
  });
  return html;
}

function mascotPrimaryCurrency() {
  try {
    const v = window.__curV028 && window.__curV028.P && window.__curV028.P.primary;
    if (/^[A-Za-z]{3}$/.test(String(v || ""))) return String(v).toUpperCase();
  } catch (error) { /* 多币种模块没加载时按 CNY */ }
  return "CNY";
}

/** 账户原币：优先指定账户，没指定就用草稿卡默认选中的第一个账户 */
function mascotAccountCurrency(name) {
  const accounts = state.accounts || [];
  let acc = null;
  for (let i = 0; i < accounts.length; i += 1) {
    if (name && accounts[i].name === name) { acc = accounts[i]; break; }
  }
  if (!acc && accounts.length) acc = accounts[0];
  const code = acc ? String(acc.currency || "").toUpperCase() : "";
  return /^[A-Z]{3}$/.test(code) ? code : "";
}

/** 有同币种账户就优先选它，没有就保持原来的「第一个账户」占位 */
function mascotPreferredAccount(currency) {
  const code = String(currency || "").toUpperCase();
  if (!code) return "";
  const accounts = state.accounts || [];
  for (let i = 0; i < accounts.length; i += 1) {
    if (String(accounts[i].currency || "CNY").toUpperCase() === code) return accounts[i].name;
  }
  return "";
}

/** 账户 <option>：模型不猜账户，默认第一个仅作占位，用户可在卡片或弹窗里改 */
function mascotAccountOptions(preferredName) {
  let html = "";
  const accounts = state.accounts || [];
  let selectedIndex = -1;
  if (preferredName) {
    for (let i = 0; i < accounts.length; i += 1) {
      if (accounts[i].name === preferredName) { selectedIndex = i; break; }
    }
  }
  if (selectedIndex < 0 && accounts.length) selectedIndex = 0;
  accounts.forEach(function (acc, index) {
    const sel = index === selectedIndex ? " selected" : "";
    html += '<option value="' + escapeHtml(acc.name) + '"' + sel + ">" + escapeHtml(acc.name) + "</option>";
  });
  return html || '<option value="">（暂无账户）</option>';
}

/** 渲染可确认的记账预览卡片（金额/分类/日期/事由可见可改；confidence<70 强制高亮金额与分类） */
function mascotRenderPreviewCard(draft) {
  const body = $("mascot-chat-body");
  if (!body) {
    return null;
  }
  const empty = $("mascot-chat-empty");
  if (empty) {
    empty.remove();
  }
  const lowconf = Number(draft.confidence || 0) < 70;
  const typeExpense = draft.type === "income" ? false : true;
  // E1：识别到的币种优先；没识别出来回落账户原币/主货币，用户可在卡片里改
  const currency = String(draft.currency || "").trim().toUpperCase() ||
    mascotAccountCurrency(draft.account) || mascotPrimaryCurrency();
  const row = document.createElement("div");
  row.className = "mascot-msg is-bot";
  const card = document.createElement("div");
  card.className = "mascot-preview" + (lowconf ? " is-lowconf" : "");
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", "记账草稿预览，确认后才会写入账本");
  const badgeText = lowconf ? "请核对" : "草稿 " + (draft.confidence || 0) + "%";
  card.innerHTML =
    '<div class="mascot-preview-head"><span>我整理好草稿啦，点确认才写进账本</span>' +
    '<span class="mascot-preview-badge">' + escapeHtml(badgeText) + "</span></div>" +
    '<div class="mascot-preview-row"><label for="mp-amount">金额</label>' +
    '<input class="mascot-preview-key" id="mp-amount" type="number" step="0.01" min="0" value="' +
    escapeHtml(draft.amount) + '" aria-label="金额"></div>' +
    '<div class="mascot-preview-row"><label for="mp-currency">币种</label>' +
    '<select class="mascot-preview-key" id="mp-currency" aria-label="币种" data-cur-skip="1">' +
    mascotCurrencyOptions(currency) + "</select></div>" +
    '<div class="mascot-preview-row"><label for="mp-type">收支</label>' +
    '<select id="mp-type" aria-label="收支类型">' +
    '<option value="expense"' + (typeExpense ? " selected" : "") + ">支出</option>" +
    '<option value="income"' + (!typeExpense ? " selected" : "") + ">收入</option></select></div>" +
    '<div class="mascot-preview-row"><label for="mp-category">分类</label>' +
    '<select class="mascot-preview-key" id="mp-category" aria-label="分类">' +
    mascotCategoryOptions(draft.category, draft.type) + "</select></div>" +
    '<div class="mascot-preview-row"><label for="mp-date">日期</label>' +
    '<input id="mp-date" type="text" value="' + escapeHtml(draft.date || "") + '" aria-label="日期，格式 年-月-日 时:分"></div>' +
    '<div class="mascot-preview-row"><label for="mp-note">事由</label>' +
    '<input id="mp-note" type="text" maxlength="20" value="' + escapeHtml(draft.note || "") + '" aria-label="事由"></div>' +
    '<div class="mascot-preview-row"><label for="mp-account">账户</label>' +
    '<select id="mp-account" aria-label="账户">' +
    mascotAccountOptions(mascotPreferredAccount(currency)) + "</select></div>" +
    '<div class="mascot-preview-actions">' +
    '<button type="button" class="mascot-preview-confirm" id="mp-confirm">确认记账</button>' +
    '<button type="button" id="mp-cancel">取消</button></div>';
  row.appendChild(card);
  body.appendChild(row);
  mascotScrollChat();

  const confirmBtn = card.querySelector("#mp-confirm");
  const cancelBtn = card.querySelector("#mp-cancel");
  if (confirmBtn) {
    confirmBtn.addEventListener("click", function () {
      mascotConfirmDraft(card);
    });
  }
  if (cancelBtn) {
    cancelBtn.addEventListener("click", function () {
      mascotDismissDraft(card);
    });
  }
  return card;
}

/**
 * 渲染「待确认操作」卡片（SSE confirm 事件 / 旧接口 confirm 字段）。
 * 卡片走独立 DOM，不进 chatHistory 正文；用户点「确认执行」才 POST /api/mascot/action。
 */
function mascotRenderConfirmCard(payload) {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const body = $("mascot-chat-body");
  if (!body) {
    return null;
  }
  const empty = $("mascot-chat-empty");
  if (empty) {
    empty.remove();
  }
  const row = document.createElement("div");
  row.className = "mascot-msg is-bot";
  const card = document.createElement("div");
  card.className = "mascot-confirm";
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", "待确认操作，确认后才会执行");

  const head = document.createElement("div");
  head.className = "mascot-confirm-head";
  const headText = document.createElement("span");
  headText.textContent = "小幽想帮你执行一个操作";
  const badge = document.createElement("span");
  badge.className = "mascot-confirm-badge";
  badge.textContent = "待确认";
  head.appendChild(headText);
  head.appendChild(badge);

  const title = document.createElement("div");
  title.className = "mascot-confirm-title";
  title.textContent = String(payload.title || "请确认操作");
  const detailText = String(payload.detail || "");
  const detail = document.createElement("div");
  detail.className = "mascot-confirm-detail";
  detail.textContent = detailText;

  const actions = document.createElement("div");
  actions.className = "mascot-confirm-actions";
  const okBtn = document.createElement("button");
  okBtn.type = "button";
  okBtn.className = "mascot-confirm-ok";
  okBtn.textContent = "确认执行";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "mascot-confirm-cancel";
  cancelBtn.textContent = "取消";
  actions.appendChild(okBtn);
  actions.appendChild(cancelBtn);

  card.appendChild(head);
  card.appendChild(title);
  if (detailText) {
    card.appendChild(detail);
  }
  card.appendChild(actions);
  row.appendChild(card);
  body.appendChild(row);
  mascotScrollChat();

  cancelBtn.addEventListener("click", function () {
    if (card.dataset.busy === "1" || card.classList.contains("is-done")) {
      return;
    }
    row.remove();
  });

  okBtn.addEventListener("click", async function () {
    if (card.dataset.busy === "1" || card.classList.contains("is-done")) {
      return;
    }
    card.dataset.busy = "1";
    setButtonBusy(okBtn, true, "执行中…");
    cancelBtn.disabled = true;
    try {
      const res = await api(
        "/api/mascot/action",
        jsonOptions("POST", { tool: String(payload.tool || ""), params: payload.params || {} }),
        25000
      );
      const message = String((res && res.message) || "已执行");
      card.dataset.busy = "";
      card.classList.add("is-done");
      badge.textContent = "已完成";
      const result = document.createElement("div");
      result.className = "mascot-confirm-result";
      result.textContent = message;
      card.appendChild(result);
      toast(message, "success");
      if (typeof refresh === "function") {
        await refresh();
      }
    } catch (err) {
      card.dataset.busy = "";
      setButtonBusy(okBtn, false);
      cancelBtn.disabled = false;
      toast((err && err.message) || "操作没成功，稍后再试", "error", { exclusive: true });
    }
  });

  return card;
}

/**
 * 统一执行界面动作（SSE ui 事件 / 旧接口 ui 字段），在流结束后调用。
 * 单个动作失败不影响其他动作，也不影响对话本身。
 */
async function mascotRunUiActions(uis) {
  if (!Array.isArray(uis) || !uis.length) {
    return;
  }
  for (let i = 0; i < uis.length; i += 1) {
    const act = uis[i];
    if (!act || typeof act !== "object") {
      continue;
    }
    const type = String(act.type || "");
    try {
      if (type === "navigate") {
        const page = String(act.page || "").trim();
        if (page) {
          if (typeof mascotCloseChat === "function") {
            mascotCloseChat();
          }
          if (typeof switchPage === "function") {
            switchPage(page);
          }
        }
      } else if (type === "theme") {
        const mode = String(act.mode || "").trim();
        if ((mode === "light" || mode === "dark" || mode === "system") && typeof applyTheme === "function") {
          applyTheme(mode);
        }
      } else if (type === "refresh") {
        if (typeof refresh === "function") {
          await refresh();
        }
      }
    } catch (error) {
      /* 界面动作失败不影响对话 */
    }
  }
}

/** 取消：移除草稿卡片 + 清内存草稿，绝不写库 */
function mascotDismissDraft(card) {
  if (card && card.parentNode) {
    card.parentNode.remove();
  }
  mascotState.draft = null;
}

/**
 * 确认：读取卡片里用户改过的值 → 一次性 POST /api/records 写库（点确认即 +1，验收 #6）。
 * 关键约束：
 *  - 不碰 state.editingId（绝不进编辑态），直接走新建写库；
 *  - 取消 / 校验失败 / 写库失败都不写库，也不说"已记好"；
 *  - 只有 201 返回后才移除卡片、播报成功、刷新账本。
 */
async function mascotConfirmDraft(card) {
  if (!card) {
    return;
  }
  const q = function (id) {
    return card.querySelector(id);
  };
  const amountEl = q("#mp-amount");
  const typeEl = q("#mp-type");
  const catEl = q("#mp-category");
  const dateEl = q("#mp-date");
  const noteEl = q("#mp-note");
  const accEl = q("#mp-account");
  const currencyEl = q("#mp-currency");
  const confirmBtn = q("#mp-confirm");
  const amount = cents(parseFloat(amountEl && amountEl.value));
  if (!isFinite(amount) || amount <= 0) {
    toast("金额填得不对，再看一下？", "info", { exclusive: true });
    if (amountEl) {
      amountEl.focus();
    }
    return;
  }
  if (!lockAction("mascot-record-confirm")) {
    return;
  }
  const type = typeEl && typeEl.value === "income" ? "income" : "expense";
  const categoryName = catEl && catEl.selectedOptions[0] ? catEl.selectedOptions[0].textContent.trim() : "";
  const categoryId = catEl && catEl.value ? Number(catEl.value) : null;
  const payload = {
    amount: amount,
    type: type,
    note: noteEl ? String(noteEl.value || "").trim() : "",
    date: dateEl && String(dateEl.value || "").trim() ? String(dateEl.value).trim() : nowInputValue(),
    account: accEl && accEl.value ? accEl.value : "现金",
    formula: "",
  };
  // E1：草稿卡里用户确认/改过的币种必须显式落库；金额保持用户说的原值，不换算
  const currency = currencyEl && /^[A-Za-z]{3}$/.test(String(currencyEl.value || "").trim())
    ? String(currencyEl.value).trim().toUpperCase() : "";
  if (currency) {
    payload.currency = currency;
  }
  // 后端二选一：有效 category_id 优先；拿不到就退分类文本（不会因空分类 400）
  if (categoryId && isFinite(categoryId)) {
    payload.category_id = categoryId;
  } else {
    payload.category = categoryName && categoryName !== "请选择分类" ? categoryName : "其他";
  }
  if (confirmBtn) {
    setButtonBusy(confirmBtn, true, "写入中…");
  }
  try {
    // E1：currency-v027 的 fetch 钩子会把 /api/records 的 currency 强制改回账户原币，
    // AI 草稿的用户显式币种不能被覆盖。URL  fragment 不发给后端，但能避开该钩子的
    // 前缀匹配；后续 refresh() 仍会经正常接口同步账户/记录给多币种模块。
    await api("/api/records#e1-currency", jsonOptions("POST", payload));
    // 到这里才真的写进账本，才可以说"记好了"
    mascotDismissDraft(card);
    toast("记账成功，已写进账本", "success");
    // E1：回执带上币种，用户能立刻确认「5 美元」没被当成 5 人民币（不受多币种开关影响）
    const receipt = currency && currency !== "CNY"
      ? (currency === "JPY"
        ? "JPY " + amount.toFixed(0)
        : (MASCOT_CURRENCY_SYMBOLS[currency] || currency + " ") + amount.toFixed(2))
      : money(amount);
    mascotAppendMessage("assistant", "记好啦，这笔 " + receipt + " 已经写进账本～");
    mascotScrollChat();
    if (typeof resetPaging === "function") {
      resetPaging();
    }
    if (typeof refresh === "function") {
      await refresh();
    }
    mascotAnnounce("已记下一笔", "record-ok");
  } catch (error) {
    // 写库失败：保留卡片让用户重试，绝不声称已记好
    const status = error && error.status;
    if (status === 401) {
      toast("好像登录过期了，刷新一下再试", "error", { exclusive: true });
    } else {
      toast((error && error.message) || "没写进去，稍后再试", "error", { exclusive: true });
    }
    if (confirmBtn) {
      setButtonBusy(confirmBtn, false);
    }
  } finally {
    unlockAction("mascot-record-confirm");
  }
}

function mascotOpenChat() {
  const panel = $("mascot-chat");
  if (!panel || !mascotShowEnabled()) {
    return;
  }
  // C4 焦点管理：记录打开前的焦点，关闭时归还
  mascotState.chatReturnFocus = document.activeElement;
  // v0.16.6：首次打开时把持久化的历史渲染一次（后续开关不再重复追加）
  if (!mascotState.chatHistoryRendered) {
    mascotState.chatHistoryRendered = true;
    mascotRenderHistory();
  }
  closeFab();
  // 清掉可能残留的隐藏定时器：防止旧 timer 把刚打开的新面板在 200ms 后隐藏掉
  window.clearTimeout(mascotState.chatHideTimer);
  mascotState.chatHideTimer = 0;
  // 顺序很重要：先取消 hidden 才能量到真实尺寸，再做定位，最后加 is-open 播入场动画
  panel.hidden = false;
  const entry = $("fab-chat-entry");
  if (entry) {
    entry.setAttribute("aria-expanded", "true");
  }
  mascotClearChatUnread();
  mascotClearChatDim(); // 复位自动降透明 + 清计时器
  panel.style.opacity = "";
  mascotPlaceChat();
  panel.classList.remove("is-open");
  void panel.offsetWidth;
  panel.classList.add("is-open");
  mascotState.chatOpenedAt = Date.now();
  // v0.18.1：手机端点吉祥物是在 pointerup 时开聊，浏览器随后还会在同一坐标补发一次 click；
  // 此时面板已盖住屏幕、该坐标正好是「发送」按钮 —— 不吞掉就会误触发发送。450ms 内一律拦截。
  mascotState.clickSwallowUntil = Date.now() + 450;
  // v0.16.21：打开面板不再播放「说话」动画——只有助手真的在输出文字时才播放。
  // 原来的 fab.classList.add("is-talking") 一开面板就加，空聊也会一直动，已移除。
  const input = $("mascot-chat-input");
  if (mascotIsMobile()) {
    $("mascot-chat-close").focus({ preventScroll: true });
  } else if (input) {
    window.setTimeout(function () {
      if (!mascotIsChatOpen() || mascotIsMobile()) return;
      try {
        input.focus({ preventScroll: true });
      } catch (error) {
        input.focus();
      }
    }, 60);
  }
  mascotScrollChat();
  mascotAnnounce("聊天开了，可以直接说话", "chat-open");
}

function mascotCloseChat() {
  const panel = $("mascot-chat");
  const fab = $("fab");
  // 先清掉可能残留的隐藏定时器（防御：关→开→关 连续操作时旧 timer 不得追杀新面板）
  window.clearTimeout(mascotState.chatHideTimer);
  mascotState.chatHideTimer = 0;
  // v0.18.1：关闭面板不再中断正在生成的回复（原 mascotAbortChat 会让用户退出后回复直接停住）。
  // 流继续在后台写进隐藏的气泡里，重新打开就能看到完整回复；只有主动「再次发送」才中断上一轮。
  if (fab) {
    fab.classList.remove("is-talking");
  }
  mascotClearChatDim();
  // v0.16.9（B4）：缩略图 objectURL 到这里才回收，避免贴上去的图变空白
  while (mascotState.shotUrls.length) {
    const url = mascotState.shotUrls.pop();
    try {
      URL.revokeObjectURL(url);
    } catch (error) {
      /* 不是合法 objectURL 就算了 */
    }
  }
  if (!panel) {
    return;
  }
  // 立即隐藏：不再等 200ms 淡出，避免「淡出残留 / 看起来关不掉」。hidden 命中后即 display:none。
  panel.classList.remove("is-open", "is-auto-dim", "mascot-chat-page");
  panel.setAttribute("aria-modal", "false");
  panel.style.opacity = "";
  $("app").inert = false;
  if (fab) fab.inert = false;
  panel.hidden = true;
  const entry = $("fab-chat-entry");
  if (entry) {
    entry.setAttribute("aria-expanded", "false");
  }
  // C4 焦点管理：焦点还在面板内时归还给打开前的元素（默认 FAB）
  if (panel.contains(document.activeElement)) {
    let back = mascotState.chatReturnFocus;
    if (!back || !back.isConnected || back === document.body) {
      back = $("fab-ball");
    }
    try {
      back.focus({ preventScroll: true });
    } catch (error) {
      back.focus();
    }
  }
  mascotAnnounce("聊天关了", "chat-close");
}

/* ---------- v0.16.9（B1 P3）：流式回复（手写 SSE，不引依赖） ---------- */

/** 流式滚动用的 60ms 节流句柄 + 「用户是否贴着底部」标记 */
let mascotScrollTimer = 0;
let mascotScrollStick = true;

/** 用户此刻是否在聊天列表底部附近（48px 容差） */
function mascotChatNearBottom() {
  const body = $("mascot-chat-body");
  if (!body) {
    return true;
  }
  return body.scrollHeight - body.scrollTop - body.clientHeight < 48;
}

/**
 * 流式滚动：60ms 节流，且只有「用户原本就在底部附近」才跟着滚。
 * 用户正往上翻历史时被强行拽回底部是最难受的体验，所以 stick 标记交给
 * 面板的 scroll 事件维护（往上翻立刻 false，回到底部再 true）。
 */
function mascotScrollChatThrottled() {
  if (mascotScrollTimer) {
    return;
  }
  mascotScrollTimer = window.setTimeout(function () {
    mascotScrollTimer = 0;
    if (!mascotScrollStick) {
      return;
    }
    const body = $("mascot-chat-body");
    if (body) {
      body.scrollTop = body.scrollHeight;
    }
  }, 60);
}

/**
 * 解析一条 SSE 事件块（两个空行之间的内容）→ {event, data}。
 * 规范：一行一个 `field: value`；`event:` 给事件名；`data:` 可多行（拼接后再 JSON.parse）；
 * 以 `:` 开头的是注释/心跳（如 `: ping`），必须忽略。解析失败返回 null（不打断整条流）。
 */
function mascotParseSseBlock(block) {
  const lines = String(block || "").split("\n");
  let event = "message";
  const data = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line.charAt(0) === ":") {
      continue;
    }
    const sep = line.indexOf(":");
    const field = sep === -1 ? line : line.slice(0, sep);
    let value = sep === -1 ? "" : line.slice(sep + 1);
    if (value.charAt(0) === " ") {
      value = value.slice(1);
    }
    if (field === "event") {
      event = value;
    } else if (field === "data") {
      data.push(value);
    }
  }
  if (!data.length) {
    return null;
  }
  try {
    return { event: event, data: JSON.parse(data.join("\n")) };
  } catch (error) {
    return null;
  }
}

/**
 * 逐块读取响应体并分发事件（不用 EventSource：这里要 POST + Authorization 头）。
 * 缓冲区按 \n\n 切事件；跨 chunk 被截断的帧留在 buffer 里等下一块，最后一个没带
 * 空行结尾的事件在流结束时补发一次。
 */
async function mascotPumpSse(response, handlers) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let finished = false;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) {
        break;
      }
      if (step.value && step.value.length) {
        buffer += decoder.decode(step.value, { stream: true });
      }
      buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      let cut = buffer.indexOf("\n\n");
      while (cut !== -1) {
        const evt = mascotParseSseBlock(buffer.slice(0, cut));
        buffer = buffer.slice(cut + 2);
        if (evt && typeof handlers[evt.event] === "function") {
          handlers[evt.event](evt.data);
        }
        cut = buffer.indexOf("\n\n");
      }
    }
    finished = true;
  } finally {
    if (!finished) {
      try {
        await reader.cancel();
      } catch (error) {
        /* 已经断了的流，cancel 失败无所谓 */
      }
    }
  }
  buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (buffer) {
    const tail = mascotParseSseBlock(buffer);
    if (tail && typeof handlers[tail.event] === "function") {
      handlers[tail.event](tail.data);
    }
  }
}

/** POST /api/mascot/stream，并校验「确实是事件流」；不合格就抛可回退的错误 */
async function mascotOpenStream(body, controller) {
  const response = await fetch("/api/mascot/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
  if (!response.ok) {
    let detail = null;
    try {
      detail = await response.json();
    } catch (error) {
      detail = null;
    }
    const failure = new Error((detail && detail.error) || "流式接口不可用（HTTP " + response.status + "）");
    failure.status = response.status;
    failure.noStream = true;
    throw failure;
  }
  const ctype = String((response.headers && response.headers.get("Content-Type")) || "");
  if (!response.body || typeof response.body.getReader !== "function" || ctype.indexOf("text/event-stream") === -1) {
    const failure = new Error("接口没有返回事件流");
    failure.noStream = true;
    throw failure;
  }
  return response;
}

/** 插入一条 bot 消息空壳：头像 + 空气泡（可选三点 typing）；流式渲染先占位再追加 */
function mascotStopThinking(shell) {
  if (!shell || !shell.bubble) {
    return;
  }
  const timer = shell.bubble.__mascotThinkingTimer;
  if (timer) {
    window.clearInterval(timer);
    shell.bubble.__mascotThinkingTimer = 0;
  }
}

function mascotAppendBotBubble(withTyping, extraClass) {
  const body = $("mascot-chat-body");
  if (!body) {
    return { row: null, bubble: null, avatar: null };
  }
  const empty = $("mascot-chat-empty");
  if (empty) {
    empty.remove();
  }
  const row = document.createElement("div");
  row.className = "mascot-msg is-bot" + (extraClass ? " " + extraClass : "");
  const avatar = document.createElement("span");
  avatar.className = "mascot-msg-avatar";
  avatar.setAttribute("aria-hidden", "true");
  avatar.innerHTML = mascotSvgHtml(20);
  const bubble = document.createElement("div");
  bubble.className = "mascot-msg-bubble";
  if (withTyping) {
    // v0.18.1：等待模型时显示「正在思考 + 已用时」，让用户知道它在干活、等了多久
    bubble.innerHTML =
      '<span class="mascot-typing-wrap">' +
      '<span class="mascot-typing"><i></i><i></i><i></i></span>' +
      '<span class="mascot-typing-label">正在思考 0.0s</span>' +
      "</span>";
    const label = bubble.querySelector(".mascot-typing-label");
    const startedAt = Date.now();
    bubble.__mascotThinkingTimer = window.setInterval(function () {
      if (!label || !label.isConnected) {
        window.clearInterval(bubble.__mascotThinkingTimer);
        bubble.__mascotThinkingTimer = 0;
        return;
      }
      label.textContent = "正在思考 " + ((Date.now() - startedAt) / 1000).toFixed(1) + "s";
    }, 100);
  }
  row.appendChild(avatar);
  row.appendChild(bubble);
  body.appendChild(row);
  mascotScrollChat();
  return { row: row, bubble: bubble, avatar: avatar };
}

/** 旧接口的错误映射（401 / 429 / 503 / 网络），回退路径与图片链路共用 */
function mascotChatErrorText(error) {
  const status = error && error.status;
  if (status === 401) {
    return "好像登录过期了，刷新一下页面我再来陪你聊。";
  }
  if (status === 429) {
    return "说得有点快，歇一小会儿再找我，或用「AI 快记」先记着～";
  }
  if (!status || status === 503) {
    return MASCOT_CHAT_FALLBACK;
  }
  return (error && error.message) || MASCOT_CHAT_FALLBACK;
}

/** 流式 err 事件 → 口语化提示（后端 code 只有 busy/rate_limited/upstream/not_configured） */
function mascotStreamErrorText(info) {
  const code = String((info && info.code) || "");
  if (code === "busy") {
    return "我这边正忙，歇一小会儿再问一次？";
  }
  if (code === "rate_limited") {
    return "说得有点快，喘口气再问我～";
  }
  if (code === "not_configured") {
    return "模型还没配好，我先帮不上；想记账可以用「AI 快记」。";
  }
  if (code === "unauthorized") {
    return "好像登录过期了，刷新一下页面我再来陪你聊。";
  }
  if (code === "upstream") {
    return MASCOT_CHAT_FALLBACK;
  }
  return String((info && info.message) || "").trim() || MASCOT_CHAT_FALLBACK;
}

/** 中断当前这一轮流式回复（关闭面板 / Esc / 再次发送）；已收到的文字保留在气泡里 */
function mascotAbortChat() {
  const controller = mascotState.chatAbort;
  if (!controller) {
    return;
  }
  mascotState.chatAbort = null;
  try {
    controller.abort();
  } catch (error) {
    /* 已结束的控制器 abort 是空操作 */
  }
}

/**
 * v0.16.9：把首页预算卡上的「本月预算」随聊天请求带给后端。
 * 真因：线上 budgets 表是空的，但首页显示的 ¥3,000 只存在 localStorage；
 * 不带过去，小幽灵会答「这个月还没设预算」，和屏幕直接矛盾。
 * 非法值宁可不传（后端会自动回落到 budgets 表口径），不把脏数据送进事实块。
 */
function mascotMonthlyBudget() {
  try {
    const value = Number(readBudget());
    return Number.isFinite(value) && value > 0 && value <= 1e9 ? value : null;
  } catch (error) {
    return null;
  }
}

/**
 * 旧接口回退（v0.16.6 原样保留）：先 parse-record 再 /api/mascot/chat。
 * 只返回结果，绝不抛错——回退路径本身失败也要有话说。
 */
async function mascotLegacyReply(text, history) {
  let parsed = null;
  let parseOk = false;
  try {
    parsed = await api("/api/mascot/parse-record", jsonOptions("POST", { message: text, history: history }), 20000);
    parseOk = Boolean(parsed && typeof parsed === "object");
  } catch (error) {
    parseOk = false; // 503/429/网络失败 → 降级为普通聊天，绝不落库
  }
  if (parseOk && parsed.intent === "record" && parsed.amount > 0 && parsed.note) {
    return {
      reply: "我整理好草稿啦，你看一眼，点确认才写进账本～",
      draft: {
        amount: cents(parsed.amount),
        category: parsed.category || "",
        note: String(parsed.note || "").slice(0, 20),
        date: parsed.date || "",
        type: parsed.type === "income" ? "income" : "expense",
        confidence: Number(parsed.confidence) || 0,
        // E1：后端已下发币种；老后端兜底按用户原话确定性识别，不猜账户
        currency: String(parsed.currency || "").trim().toUpperCase() || mascotDetectCurrency(text),
      },
      confirms: [],
      uis: [],
    };
  }
  const budgetHint = await mascotBuildBudgetHint();
  try {
    const body = { message: text, history: history };
    if (budgetHint) {
      body.budget_hint = budgetHint;
    }
    const monthlyBudget = mascotMonthlyBudget();
    if (monthlyBudget !== null) {
      body.monthly_budget = monthlyBudget;
    }
    const data = await api("/api/mascot/chat", jsonOptions("POST", body), 25000);
    const reply = (data && typeof data.reply === "string" ? data.reply : "").trim();
    // v0.18：旧接口可能带回待确认操作与界面动作（与 SSE confirm / ui 同构）
    const confirms = data && data.confirm && typeof data.confirm === "object" && !Array.isArray(data.confirm)
      ? [data.confirm] : [];
    const uis = data && Array.isArray(data.ui)
      ? data.ui.filter(function (item) { return item && typeof item === "object"; })
      : [];
    return { reply: reply || MASCOT_CHAT_FALLBACK, draft: null, confirms: confirms, uis: uis };
  } catch (error) {
    return { reply: mascotChatErrorText(error), draft: null, confirms: [], uis: [] };
  }
}

async function mascotSendChat() {
  const input = $("mascot-chat-input");
  if (!input) {
    return;
  }
  // 正在等回复时再次发送 = 中断上一条（已收到的文字留在原气泡里，不会丢）
  if (mascotState.chatBusy) {
    mascotAbortChat();
  }
  const text = String(input.value || "").trim();
  if (!text) {
    input.focus();
    toast(MASCOT_CHAT_EMPTY_HINT, "info", { exclusive: true });
    return;
  }
  // 历史只带最近 8 条，单条截断 500 字（后端也限 8 条）
  const history = mascotState.chatHistory.slice(-8).map(function (m) {
    return { role: m.role, content: String(m.content || "").slice(0, 500) };
  });
  mascotAppendMessage("user", text);
  mascotState.chatHistory.push({ role: "user", content: text });
  mascotSaveChatHistory(); // 用户消息立即持久化
  input.value = "";
  input.style.height = "auto";

  // 每轮一个 gen：被新一轮顶掉的那一轮不再碰 UI / 历史，避免「旧轮把发送按钮一直锁着」
  const gen = ++mascotState.chatGen;
  const controller = new AbortController();
  mascotState.chatAbort = controller;
  const isCurrent = function () {
    return gen === mascotState.chatGen;
  };

  mascotSetChatBusy(true);
  mascotScrollStick = mascotChatNearBottom();
  const shell = mascotAppendBotBubble(true, "is-streaming");
  let replyText = "";
  let gotFirst = false;
  let gotAny = false;
  let draft = null;
  let confirms = [];
  const uis = [];
  let doneRefresh = false;
  let errInfo = null;
  let fellBack = false;

  // 首字到达：清掉三点 typing、点亮说话头像（C 的 .is-speaking 靠它驱动下巴）
  const firstByte = function () {
    if (gotFirst) {
      return;
    }
    gotFirst = true;
    mascotStopThinking(shell);
    shell.bubble.textContent = "";
    if (shell.avatar) {
      shell.avatar.classList.add("is-speaking");
    }
    // v0.16.21：助手真的开始吐字了，FAB 才开始「说话」动画
    const speakingFab = $("fab");
    if (speakingFab) {
      speakingFab.classList.add("is-talking");
    }
  };

  const handlers = {
    meta: function () {},
    delta: function (payload) {
      const piece = String((payload && payload.text) || "");
      if (!piece) {
        return;
      }
      firstByte();
      gotAny = true;
      replyText += piece;
      shell.bubble.textContent += piece; // 只追加文本：绝不每片 innerHTML 重建
      mascotScrollChatThrottled();
    },
    draft: function (payload) {
      if (!payload || typeof payload !== "object") {
        return;
      }
      draft = {
        amount: cents(payload.amount),
        category: payload.category || "",
        note: String(payload.note || "").slice(0, 20),
        date: payload.date || "",
        type: payload.type === "income" ? "income" : "expense",
        confidence: Number(payload.confidence) || 0,
        // E1：SSE draft 帧带 currency；为空时按用户原话兜底识别
        currency: String(payload.currency || "").trim().toUpperCase() || mascotDetectCurrency(text),
      };
    },
    done: function (payload) {
      if (!replyText && payload && typeof payload.full === "string") {
        replyText = payload.full;
      }
      if (payload && payload.refresh) {
        doneRefresh = true;
      }
    },
    confirm: function (payload) {
      if (payload && typeof payload === "object") {
        confirms.push(payload);
      }
    },
    ui: function (payload) {
      if (payload && typeof payload === "object") {
        uis.push(payload);
      }
    },
    err: function (payload) {
      errInfo = payload && typeof payload === "object" ? payload : { code: "upstream" };
    },
  };

  try {
    const budgetHint = await mascotBuildBudgetHint();
    const body = { message: text, history: history };
    if (budgetHint) {
      body.budget_hint = budgetHint;
    }
    const monthlyBudget = mascotMonthlyBudget();
    if (monthlyBudget !== null) {
      body.monthly_budget = monthlyBudget;
    }
    const response = await mascotOpenStream(body, controller);
    await mascotPumpSse(response, handlers);
  } catch (error) {
    if (controller.signal.aborted) {
      // 用户主动中断：保留已收到的文字，什么都不用补
    } else if (!gotAny && error.status === 401) {
      errInfo = { code: "unauthorized" };
    } else if (!gotAny && error.status === 429) {
      errInfo = { code: "rate_limited" };
    } else if (!gotAny && (error.noStream || !error.status || error.status >= 500)) {
      fellBack = true; // 接口未上线 / 反代不支持流 / 网络断 / 5xx → 回退旧接口
    } else if (!errInfo) {
      errInfo = { code: "upstream" };
    }
  }

  // v0.18.1：无论首字是否到达，收尾前都停掉「正在思考」计时器
  mascotStopThinking(shell);

  // 回退：老接口一次返回全文，同样落进这条气泡（保留 401/429/503 映射）
  if (fellBack && isCurrent()) {
    try {
      const legacy = await mascotLegacyReply(text, history);
      if (legacy.draft) {
        draft = legacy.draft;
      }
      if (Array.isArray(legacy.confirms) && legacy.confirms.length) {
        confirms = confirms.concat(legacy.confirms);
      }
      if (Array.isArray(legacy.uis) && legacy.uis.length) {
        uis.push.apply(uis, legacy.uis);
      }
      replyText = legacy.reply || MASCOT_CHAT_FALLBACK;
    } catch (error) {
      replyText = mascotChatErrorText(error);
    }
    firstByte();
    shell.bubble.textContent = replyText;
  } else if (errInfo && !replyText && isCurrent()) {
    replyText = mascotStreamErrorText(errInfo);
    firstByte();
    shell.bubble.textContent = replyText;
  }

  if (shell.avatar) {
    shell.avatar.classList.remove("is-speaking");
  }
  // v0.16.21：输出结束/中断，停掉 FAB 说话动画（与 firstByte 的 add 配对）。
  // 用 isCurrent() 挡住「重发新一轮」的竞态：旧轮收尾不能把新轮的说话动画关掉。
  const doneFab = $("fab");
  if (doneFab && isCurrent()) {
    doneFab.classList.remove("is-talking");
  }
  if (shell.row) {
    shell.row.classList.remove("is-streaming");
  }

  if (!replyText && controller.signal.aborted) {
    // 一个字都没收到就被中断：别留一个空气泡挂着
    if (shell.row && shell.row.parentNode) {
      shell.row.remove();
    }
  } else if (!replyText) {
    replyText = MASCOT_CHAT_FALLBACK;
    shell.bubble.textContent = replyText;
  }

  if (isCurrent()) {
    if (mascotState.chatAbort === controller) {
      mascotState.chatAbort = null;
    }
    mascotSetChatBusy(false);
  }
  if (draft) {
    mascotState.draft = draft;
    mascotRenderPreviewCard(draft); // 卡片走独立 DOM，不进 chatHistory 正文
  }
  if (confirms.length) {
    confirms.forEach(function (item) {
      mascotRenderConfirmCard(item); // 确认卡走独立 DOM，不进 chatHistory 正文
    });
  }
  if (replyText && isCurrent()) {
    mascotState.chatHistory.push({ role: "assistant", content: replyText });
    if (mascotState.chatHistory.length > 16) {
      mascotState.chatHistory = mascotState.chatHistory.slice(-16);
    }
    mascotSaveChatHistory();
    // v0.17（A1）/阶段2：面板已关时回复才到达，补一次未读（显式归 panelClosed 桶，仅开聊天清）
    if (!mascotIsChatOpen()) {
      mascotBumpChatUnread(1, "panelClosed");
    }
  }
  if (isCurrent()) {
    // v0.18：流结束后统一执行界面动作（navigate / theme / refresh），不阻塞流读取
    if (uis.length) {
      await mascotRunUiActions(uis);
    }
    const uiDidRefresh = uis.some(function (act) {
      return act && typeof act === "object" && String(act.type || "") === "refresh";
    });
    if (doneRefresh && !uiDidRefresh && typeof refresh === "function") {
      await refresh();
    }
  }
}

/* ---------- v0.16.9（B4 P6）：聊天框直接传图记账 ---------- */

/**
 * 用户气泡里的缩略图（objectURL）。objectURL 统一记在 mascotState.shotUrls，
 * 面板关闭时 revoke —— 立刻 revoke 会让已经贴上去的图在某些 Edge 版本上变空白。
 */
function mascotAppendUserImage(objectUrl) {
  const body = $("mascot-chat-body");
  if (!body) {
    return null;
  }
  const empty = $("mascot-chat-empty");
  if (empty) {
    empty.remove();
  }
  const row = document.createElement("div");
  row.className = "mascot-msg is-user";
  const bubble = document.createElement("div");
  bubble.className = "mascot-msg-bubble is-image";
  const img = document.createElement("img");
  img.className = "mascot-msg-thumb";
  img.alt = "账单截图";
  img.src = objectUrl;
  // 没有 CSS 兜底时也不会把气泡撑爆；C 用 .mascot-msg-thumb 覆盖即可
  img.style.maxWidth = "100%";
  img.style.maxHeight = "160px";
  img.style.borderRadius = "8px";
  img.style.display = "block";
  bubble.appendChild(img);
  row.appendChild(bubble);
  body.appendChild(row);
  mascotScrollChat();
  return bubble;
}

/** 截图记账成功后的气泡尾巴：「看账单」按钮（跳账单页并尽量打开该笔详情） */
function mascotAppendBillAction(bubble, recordId) {
  if (!bubble) {
    return;
  }
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "mascot-msg-action";
  btn.textContent = "看账单";
  btn.style.display = "block";
  btn.style.marginTop = "6px";
  btn.style.padding = "0";
  btn.style.border = "0";
  btn.style.background = "none";
  btn.style.color = "var(--brand-blue)";
  btn.style.font = "inherit";
  btn.style.textDecoration = "underline";
  btn.style.cursor = "pointer";
  btn.addEventListener("click", function (event) {
    event.preventDefault();
    event.stopPropagation();
    mascotCloseChat();
    switchPage("bills");
    if (recordId) {
      window.setTimeout(function () {
        openRecordDetail(recordId);
      }, 280);
    }
  });
  bubble.appendChild(btn);
}

/** 摘要口径与 aiRecordSummary 一致，只是顺序按用户要的「分类 ¥金额 备注（日期）」 */
function mascotShotSummary(record) {
  const row = record || {};
  const category = row.category || row.category_name || "未分类";
  const amount = row.amount !== undefined && row.amount !== null && row.amount !== "" ? money(row.amount) : "";
  const note = row.note || row.merchant || row.account || "";
  const date = String(row.date || row.created_at || "").slice(0, 10);
  if (!amount && !row.category && !row.category_name && !note) {
    return aiRecordSummary(record); // 字段都没回来时退回现成摘要，别输出「未分类（日期）」
  }
  const parts = [category];
  if (amount) {
    parts.push(amount);
  }
  // 备注常常就等于分类名（视觉模型只认出「餐饮」），重复念两遍很蠢，这里去重
  if (note && note !== category) {
    parts.push(note);
  }
  return parts.join(" ") + (date ? "（" + date + "）" : "");
}

/** 截图链路的错误 → 口语化（422 认不出 / 413 太大 / 502 上游 / 401 过期 / 超时） */
function mascotShotErrorText(error) {
  const status = error && error.status;
  const raw = String((error && error.message) || "");
  if (status === 413) {
    return "这张图太大了，挑小一点（或截窄一点）再发我？";
  }
  if (status === 422) {
    return "这张图我没读出金额，换一张把金额露出来的截图？";
  }
  if (status === 502 || status === 504) {
    return "识别服务这会儿不太稳，过一会儿再发一次？";
  }
  if (status === 503) {
    return "识别功能还没开，先用「AI 快记」记一笔？";
  }
  if (status === 401) {
    return "好像登录过期了，刷新一下页面再发我。";
  }
  if (status === 429) {
    return "发得有点快，喘口气再发～";
  }
  if (/超时/.test(raw)) {
    return "这张图看了好久还没结果，八成网络慢，再发一次试试？";
  }
  return raw || "这张图没认出来，换一张试试？";
}

/** 把 postShotImage 和「用户取消」赛跑：关闭面板 / Esc 之后不再更新气泡 */
function mascotRaceAbort(promise, controller) {
  if (!controller) {
    return promise;
  }
  return new Promise(function (resolve, reject) {
    const onAbort = function () {
      const error = new Error("已取消");
      error.aborted = true;
      reject(error);
    };
    if (controller.signal.aborted) {
      onAbort();
      return;
    }
    controller.signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      function (value) {
        controller.signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      function (error) {
        controller.signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

/**
 * 识别一张账单截图并落库（复用 postShotImage + openDuplicateModal，不新增后端接口）。
 * @param {File} file
 * @param {number} index 第几张（从 1 开始）
 * @param {number} total 一共几张
 * @param {AbortController} controller 传图期间允许取消（真断请求，不只是忽略结果）
 */
async function mascotRecordShotOne(file, index, total, controller) {
  const progress = total > 1 ? " " + index + "/" + total : "";
  let objectUrl = "";
  try {
    objectUrl = URL.createObjectURL(file);
    mascotState.shotUrls.push(objectUrl);
    mascotAppendUserImage(objectUrl);
    // 历史里只写「发了一张图」，base64 / 缩略图一律不进 localStorage
    mascotState.chatHistory.push({ role: "user", content: "（发了一张账单截图" + progress + "）" });
    if (mascotState.chatHistory.length > 16) {
      mascotState.chatHistory = mascotState.chatHistory.slice(-16);
    }
    mascotSaveChatHistory();
  } catch (error) {
    objectUrl = "";
  }

  const shell = mascotAppendBotBubble(false, "is-streaming");
  const say = function (text) {
    if (shell.bubble) {
      shell.bubble.textContent = text;
    }
    mascotScrollChat();
  };
  say("正在看这张图" + progress + "…");

  try {
    const original = await mascotRaceAbort(readOriginalImageFile(file), controller);
    say("正在看这张图" + progress + "…");
    // signal 直接交给 postShotImage：关面板 / Esc 会真的断掉这个请求，不会「点了取消还落库」
    let data = await mascotRaceAbort(postShotImage(original, false, controller.signal), controller);
    // 10 分钟内相似账目：复用现成的确认弹窗，确认后 force=true 重发同一张
    if (data && data.status === "duplicate") {
      say("这张好像刚记过，先跟我核对一下…");
      const accepted = await openDuplicateModal(data.duplicate, data.parsed);
      if (!accepted) {
        say("这张就不重复记了，回头想记再发我一次。");
        return false;
      }
      say("好，我再记一遍" + progress + "…");
      data = await mascotRaceAbort(postShotImage(original, true, controller.signal), controller);
      if (data && data.status === "duplicate") {
        say("还是被判成重复了，这张先没记；真要记去「AI 快记」里改一下。");
        return false;
      }
    }
    const record = (data && data.record) || {};
    const recordId = (data && data.id) || record.id;
    const confidence = aiConfidenceOf(data);
    const warn = confidence !== null && confidence < AI_CONFIDENCE_WARN;
    const text = "记好啦：" + mascotShotSummary(record) + (warn ? "（分类可能不准，记得核对）" : "");
    say(text);
    mascotAppendBillAction(shell.bubble, recordId);
    mascotScrollChat();
    mascotState.chatHistory.push({ role: "assistant", content: text });
    if (mascotState.chatHistory.length > 16) {
      mascotState.chatHistory = mascotState.chatHistory.slice(-16);
    }
    mascotSaveChatHistory();
    // v0.17（A1）/阶段2：截图记账成功但面板已关时，算一条未读（显式归 panelClosed 桶）
    if (!mascotIsChatOpen()) {
      mascotBumpChatUnread(1, "panelClosed");
    }
    if (typeof resetPaging === "function") {
      resetPaging();
    }
    if (typeof refresh === "function") {
      try {
        await refresh();
      } catch (error) {
        /* 刷新失败不影响「已记好」结论 */
      }
    }
    return true;
  } catch (error) {
    if (error && error.aborted) {
      say("这张先不看了，随时再发我。");
    } else {
      say(mascotShotErrorText(error));
    }
    return false;
  } finally {
    if (shell.row) {
      shell.row.classList.remove("is-streaming");
    }
  }
}

/** 多图串行：一张一个气泡，进度 1/3、2/3 …；传图期间锁住发送按钮但可中断 */
async function mascotSendShotFiles(files) {
  const list = Array.prototype.slice.call(files || []).filter(function (file) {
    return file && (!file.type || file.type.indexOf("image/") === 0);
  });
  if (!list.length) {
    toast("只能认图片（png / jpg / webp），换一张试试？", "info", { exclusive: true });
    return;
  }
  if (mascotState.shotBusy) {
    toast("上一张还在看，稍等一下下", "info", { exclusive: true });
    return;
  }
  mascotState.shotBusy = true;
  const controller = new AbortController();
  mascotState.chatAbort = controller;
  mascotSetChatBusy(true);
  try {
    for (let i = 0; i < list.length; i += 1) {
      if (controller.signal.aborted) {
        break;
      }
      await mascotRecordShotOne(list[i], i + 1, list.length, controller);
    }
  } finally {
    mascotState.shotBusy = false;
    if (mascotState.chatAbort === controller) {
      mascotState.chatAbort = null;
    }
    mascotSetChatBusy(false);
  }
}

/** dataTransfer 里是否拖着文件（拖文字/拖链接时不插手，别影响正常拖选） */
function mascotHasFileDrag(event) {
  const dt = event && event.dataTransfer;
  if (!dt) {
    return false;
  }
  const types = dt.types;
  if (types && types.length) {
    for (let i = 0; i < types.length; i += 1) {
      if (types[i] === "Files") {
        return true;
      }
    }
    return false;
  }
  return Boolean(dt.items && dt.items.length);
}

/**
 * 三个入口统一绑在这里：①图片按钮 ②面板内拖拽 ③面板聚焦时 Ctrl/Cmd+V。
 * 全部走同一个 mascotSendShotFiles，避免三套逻辑各写一遍出错。
 */
function mascotInitChatImage() {
  const panel = $("mascot-chat");
  const fileInput = $("mascot-chat-file");
  const pickBtn = $("mascot-chat-img");
  if (pickBtn && fileInput) {
    pickBtn.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      fileInput.click();
    });
    fileInput.addEventListener("change", function () {
      // 先把 FileList 快照下来再清空 input，否则 value="" 之后文件就取不到了
      const files = Array.prototype.slice.call(fileInput.files || []);
      fileInput.value = "";
      if (files.length) {
        mascotSendShotFiles(files);
      }
    });
  }
  if (panel) {
    let dragDepth = 0;
    const clearDrag = function () {
      dragDepth = 0;
      panel.classList.remove("is-dragover");
    };
    panel.addEventListener("dragenter", function (event) {
      if (!mascotHasFileDrag(event)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      dragDepth += 1;
      panel.classList.add("is-dragover");
    });
    panel.addEventListener("dragover", function (event) {
      if (!mascotHasFileDrag(event)) {
        return;
      }
      event.preventDefault(); // 不阻止默认行为浏览器会直接把图打开
      event.stopPropagation();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "copy";
      }
    });
    panel.addEventListener("dragleave", function (event) {
      // 拖出子元素也会触发 dragleave，所以用计数；这里不看 types（有些浏览器此时已清空），
      // 否则高亮会一直挂在那儿
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0 || !panel.contains(event.relatedTarget)) {
        panel.classList.remove("is-dragover");
        if (!panel.contains(event.relatedTarget)) {
          dragDepth = 0;
        }
      }
    });
    panel.addEventListener("drop", function (event) {
      const files = event.dataTransfer ? event.dataTransfer.files : null;
      // 落盘时不再依赖 types（drag 阶段才可靠）：只要真有文件就接管
      if (!files || !files.length) {
        return;
      }
      event.preventDefault(); // 不拦的话浏览器会直接把图在新标签页打开
      event.stopPropagation();
      clearDrag();
      mascotSendShotFiles(files);
    });
  }
  // 粘贴：只在面板开着且焦点在面板里时接管，避免抢走别处的粘贴
  document.addEventListener("paste", function (event) {
    const host = $("mascot-chat");
    if (!host || !mascotIsChatOpen()) {
      return;
    }
    if (!host.contains(document.activeElement)) {
      return;
    }
    const clipboard = event.clipboardData;
    if (!clipboard || !clipboard.items) {
      return;
    }
    const files = [];
    for (let i = 0; i < clipboard.items.length; i += 1) {
      const item = clipboard.items[i];
      if (item && item.kind === "file" && String(item.type || "").indexOf("image/") === 0) {
        const file = item.getAsFile();
        if (file) {
          files.push(file);
        }
      }
    }
    if (!files.length) {
      return;
    }
    event.preventDefault();
    mascotSendShotFiles(files);
  });
}

function mascotInitChat() {
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", mascotPlaceChat);
    window.visualViewport.addEventListener("scroll", mascotPlaceChat, { passive: true });
  }
  const panel = $("mascot-chat");
  if (!panel) {
    return;
  }
  const closeBtn = $("mascot-chat-close");
  if (closeBtn) {
    closeBtn.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      mascotCloseChat();
    });
  }
  const form = $("mascot-chat-form");
  if (form) {
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      mascotSendChat();
    });
    form.addEventListener("pointerdown", function (event) {
      event.stopPropagation();
    });
  }
  const input = $("mascot-chat-input");
  if (input) {
    input.addEventListener("input", function () {
      input.style.height = "auto";
      const next = Math.min(92, Math.max(20, input.scrollHeight));
      input.style.height = next + "px";
    });
    input.addEventListener("keydown", function (event) {
      if (event.isComposing) {
        return;
      }
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        mascotSendChat();
      }
    });
  }
  const entry = $("fab-chat-entry");
  if (entry) {
    entry.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      mascotOpenChat();
      // v0.17（A1）：徽标打开聊天，Esc 关闭后焦点回到徽标（球 Enter 仍回球）
      mascotState.chatReturnFocus = entry;
    });
  }
  // 点面板外任何地方立刻收起：capture 阶段监听 pointerdown，避免被页面内其它 click 冒泡拦掉；
  // 打开那一刻 220ms 内的按下不算（防止长按开聊的同一手势又把它关掉）。点 FAB 本身也收起。
  document.addEventListener(
    "pointerdown",
    function (event) {
      if (!mascotIsChatOpen()) {
        return;
      }
      if (Date.now() - mascotState.chatOpenedAt < 220) {
        return;
      }
      if (panel.contains(event.target)) {
        return;
      }
      mascotCloseChat();
    },
    true
  );
  // 面板上右键 → 立即关闭（比找 × 更快，桌面端）
  const finePointer = window.matchMedia && window.matchMedia("(hover: hover) and (pointer: fine)").matches;
  if (finePointer) {
    panel.addEventListener("contextmenu", function (event) {
      event.preventDefault();
      mascotCloseChat();
    });
  }
  // v0.16.9（B2）：降透明的四道豁免在 mascotScheduleChatDim 里，这里补三处「立即恢复」：
  // 焦点进入面板（开始打字）、指针进入面板、指针在面板上移动 —— 一律马上清掉 is-auto-dim。
  // 面板刚弹出来时指针早就在面板位置，不会再有 mouseenter，所以 pointermove 必不可少。
  panel.addEventListener("focusin", function () {
    mascotClearChatDim();
  });
  panel.addEventListener("pointerenter", function () {
    mascotClearChatDim();
  });
  panel.addEventListener("pointermove", function () {
    if (mascotState.chatDimTimer || panel.classList.contains("is-auto-dim")) {
      mascotClearChatDim();
    }
  });
  // 焦点离开面板且指针也不在面板上时，才重新走一次「延时降透明」
  panel.addEventListener("focusout", function (event) {
    if (!mascotIsChatOpen()) {
      return;
    }
    let hovering = false;
    try {
      hovering = panel.matches(":hover");
    } catch (error) {
      hovering = false;
    }
    if (hovering) {
      return;
    }
    const next = event && event.relatedTarget;
    if (next && panel.contains(next)) {
      return;
    }
    mascotScheduleChatDim();
  });
  // 流式滚动「是否贴着底部」由面板自己的滚动事件维护（用户往上翻 → 不再被拽回底部）
  const body = $("mascot-chat-body");
  if (body) {
    body.addEventListener(
      "scroll",
      function () {
        mascotScrollStick = mascotChatNearBottom();
      },
      { passive: true }
    );
  }
  // 鼠标移出面板 1.2s 后自动降到 0.35 避免遮挡，移回立即恢复
  panel.addEventListener("mouseenter", function () {
    mascotClearChatDim();
  });
  panel.addEventListener("mouseleave", function () {
    if (mascotIsChatOpen()) {
      mascotScheduleChatDim();
    }
  });
  mascotInitChatImage();
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") {
      // v0.16.6：先关聊，再关菜单；聊天输入里的 Esc 只关聊，不连带影响其它弹窗
      if (mascotIsChatOpen()) {
        mascotCloseChat();
        return;
      }
      const host = $("fab");
      if (host && host.classList.contains("is-open")) {
        closeFab();
        const ball = $("fab-ball");
        if (ball) {
          ball.focus({ preventScroll: true });
        }
        event.stopPropagation();
      }
    }
  });
}

/* ---------- 设置绑定 ---------- */

function mascotBindSettings() {
  const showToggle = $("mascot-show");
  if (showToggle) {
    showToggle.checked = mascotShowEnabled();
    showToggle.addEventListener("change", function () {
      try {
        localStorage.setItem(MASCOT_LS.show, showToggle.checked ? "1" : "0");
      } catch (error) {
        /* 存不下就只影响本次会话 */
      }
      mascotApplySettings();
      toast(showToggle.checked ? "小幽回来了" : "先让钢笔顶会儿班，小幽休息了", "success", { exclusive: true });
    });
  }

  // v0.16.9（P7）：三档药丸改成无级滑块。input 事件用 rAF 节流（拖动时不每像素写一次布局），
  // change（松手 / 键盘确认）再补一次面板重定位 —— 面板跟着球走，大尺寸下也不跑偏。
  const sizeSlider = $("mascot-size");
  if (sizeSlider) {
    sizeSlider.value = String(mascotSizeValue());
    mascotSyncSizeUi();
    let sizeRaf = 0;
    let sizePending = null;
    const flushSize = function () {
      sizeRaf = 0;
      if (sizePending === null) {
        return;
      }
      const value = sizePending;
      sizePending = null;
      try {
        localStorage.setItem(MASCOT_LS.size, String(value));
      } catch (error) {
        /* 只影响本次会话 */
      }
      mascotApplySize(); // --mascot-w + 按新尺寸夹边 + 刷新右侧读数
    };
    sizeSlider.addEventListener("input", function () {
      sizePending = Math.round(Number(sizeSlider.value) || 0);
      if (!sizeRaf) {
        sizeRaf = window.requestAnimationFrame(flushSize);
      }
    });
    sizeSlider.addEventListener("change", function () {
      if (sizeRaf) {
        window.cancelAnimationFrame(sizeRaf);
        sizeRaf = 0;
      }
      sizePending = Math.round(Number(sizeSlider.value) || 0);
      flushSize();
      mascotRepositionForSize();
      if (mascotIsChatOpen()) {
        mascotPlaceChat();
      }
      mascotSyncSizeUi();
    });
  }

  const activityInput = $("mascot-activity");
  const activityText = $("mascot-activity-text");
  const syncActivityUi = function () {
    const level = mascotActivityLevel();
    if (activityInput) {
      activityInput.value = String(level);
      // v0.16.21：四档 0~3 映射成轨道填充百分比
      activityInput.style.setProperty("--range-pct", Math.round((Math.max(0, Math.min(3, level)) / 3) * 100) + "%");
    }
    if (activityText) {
      activityText.textContent = (MASCOT_ACTIVITY[level] || MASCOT_ACTIVITY[1]).text;
    }
  };
  if (activityInput) {
    syncActivityUi();
    activityInput.addEventListener("input", function () {
      try {
        localStorage.setItem(MASCOT_LS.activity, String(Math.round(Number(activityInput.value) || 0)));
      } catch (error) {
        /* 只影响本次会话 */
      }
      mascotApplySettings();
      syncActivityUi();
    });
  }

  const resetBtn = $("mascot-reset-pos");
  if (resetBtn) {
    resetBtn.addEventListener("click", function () {
      mascotResetPos();
    });
  }
  const openChatBtn = $("mascot-open-chat");
  if (openChatBtn) {
    openChatBtn.addEventListener("click", function () {
      if (!mascotShowEnabled()) {
        toast("已关闭小幽灵，先在「显示小幽灵」里打开再聊", "info", { exclusive: true });
        return;
      }
      mascotOpenChat();
    });
  }
}

/* ---------- v0.16.9（P8）：设置页二级切换 ---------- */

const SETTINGS_SUBTAB_KEY = "zhz_settings_subtab_v1";
const SETTINGS_SUBTABS = ["look", "layout", "icons", "account-icons", "currency", "mascot"];

function mascotReadSubtab() {
  let raw = "";
  try {
    raw = String(localStorage.getItem(SETTINGS_SUBTAB_KEY) || "");
  } catch (error) {
    raw = "";
  }
  // C4：首次打开（localStorage 无有效选择）默认「外观」；用户上次选择照旧保留。
  return SETTINGS_SUBTABS.indexOf(raw) === -1 ? "look" : raw;
}

/** 只切显示：非当前组加 hidden（C 已保证 .settings-group[hidden]{display:none!important}） */
function mascotApplySubtab(name, options) {
  options = options || {};
  const target = SETTINGS_SUBTABS.indexOf(name) === -1 ? "look" : name;
  const pane = $("settings-pane-personal");
  if (!pane) {
    return;
  }
  const previous = pane.querySelector('[data-settings-subtab][aria-selected="true"]');
  if (previous?.dataset.settingsSubtab !== target) pane.scrollTop = 0;
  pane.querySelectorAll("[data-settings-subtab]").forEach(function (chip) {
    const on = chip.getAttribute("data-settings-subtab") === target;
    chip.classList.toggle("is-active", on);
    chip.setAttribute("aria-selected", on ? "true" : "false");
    chip.tabIndex = on ? 0 : -1; // 方向键在 tablist 内部走，Tab 只停在当前 chip 上
  });
  pane.querySelectorAll("[data-settings-group]").forEach(function (group) {
    group.hidden = group.getAttribute("data-settings-group") !== target;
  });
  if (target === "icons" || target === "account-icons") {
    const account = target === "account-icons";
    const editor = $("settings-icon-editor");
    const host = $(account ? "settings-account-icons" : "settings-category-icons");
    if (editor && host && editor.parentElement !== host) {
      host.append(editor);
      $("icon-kind").value = account ? "account" : "category";
      $("icon-target").replaceChildren();
      $("icon-target-label").textContent = account ? "编辑账户" : "编辑分类";
      editor.querySelectorAll("[data-category-icon-only]").forEach(function (group) {
        group.hidden = account;
      });
      hidePreviewFlyout();
      // v0.18：弹窗未打开时不渲染，等 shown.bs.modal 统一渲染
      if (settingsModalVisible()) {
        renderIconSettings();
      } else {
        iconSettingsDirty = true;
      }
    }
  }
  if (options.persist !== false) {
    try {
      localStorage.setItem(SETTINGS_SUBTAB_KEY, target);
    } catch (error) {
      /* 存不下就只影响本次会话 */
    }
  }
}

function mascotInitSettingsSubtabs() {
  const pane = $("settings-pane-personal");
  if (!pane) {
    return;
  }
  const chips = Array.prototype.slice.call(pane.querySelectorAll("[data-settings-subtab]"));
  if (!chips.length) {
    return;
  }
  mascotApplySubtab(mascotReadSubtab(), { persist: false });
  chips.forEach(function (chip) {
    chip.addEventListener("click", function () {
      mascotApplySubtab(chip.getAttribute("data-settings-subtab"));
    });
    chip.addEventListener("keydown", function (event) {
      const key = event.key;
      let step = 0;
      if (key === "ArrowRight" || key === "ArrowDown") {
        step = 1;
      } else if (key === "ArrowLeft" || key === "ArrowUp") {
        step = -1;
      } else if (key === "Home") {
        step = -chips.length;
      } else if (key === "End") {
        step = chips.length;
      } else {
        return;
      }
      event.preventDefault();
      const current = chips.indexOf(chip);
      const nextIndex = ((current + step) % chips.length + chips.length) % chips.length;
      const next = chips[nextIndex];
      if (!next) {
        return;
      }
      mascotApplySubtab(next.getAttribute("data-settings-subtab"));
      next.focus({ preventScroll: true });
    });
  });
  // 一级 tab 由 auth-v012.js 的 bindSettingsTabs 管（不是我的文件）：它切换 pane 的 hidden。
  // 这里只负责「切回 personal 时把二级状态恢复回来」——点一级 tab 后下一帧再套一次二级。
  document.addEventListener(
    "click",
    function (event) {
      const tab = event.target && event.target.closest ? event.target.closest("[data-settings-tab]") : null;
      if (!tab) {
        return;
      }
      window.setTimeout(function () {
        if (mascotActiveSettingsTab() === "personal") {
          mascotApplySubtab(mascotReadSubtab(), { persist: false });
        }
      }, 0);
    },
    true
  );
  const modal = $("settings-modal");
  if (modal) {
    modal.addEventListener("shown.bs.modal", function () {
      if (mascotActiveSettingsTab() !== "personal") {
        return;
      }
      mascotApplySubtab(mascotReadSubtab(), { persist: false });
    });
  }
}

/** 当前一级 tab（读 DOM 的 is-active，不猜） */
function mascotActiveSettingsTab() {
  const active = document.querySelector(".settings-tab.is-active[data-settings-tab]");
  return active ? active.getAttribute("data-settings-tab") : "personal";
}

/** 导入完成是 auth-v012.js 的活儿，这里只盯 #import-status 的文案，不改别人的代码 */
function mascotWatchImport() {
  const status = $("import-status");
  if (!status || typeof MutationObserver !== "function") {
    return;
  }
  const observer = new MutationObserver(function () {
    const text = status.textContent || "";
    if (text.indexOf("导入完成") !== -1) {
      mascotSay("io_ok");
    }
  });
  observer.observe(status, { childList: true, characterData: true, subtree: true });
}

function initMascot() {
  mascotSyncStaticFaceGeometry();
  mascotState.safeInsets = mascotReadSafeInsets();
  mascotApplySettings();

  // v0.16.6（C4 Should-3）：节点关怀——延迟到记录加载后再判断，不抢首屏
  window.setTimeout(function () {
    mascotCareCheck();
  }, 1600);

  mascotState.chatHistory = mascotLoadChatHistory(); // C4 Should-5：刷新续聊
  mascotInitShortcut();
  mascotInitGesture();
  mascotInitChat();
  mascotMaybeShowChatHint(); // v0.17（A1）：3s 后一次性呼吸；用户先动手即取消
  mascotBindSettings();
  mascotInitSettingsSubtabs(); // v0.16.9（P8）：个性化页二级切换
  mascotWatchImport();
  // v0.16.10：reduced-motion 运行中切换时也要即时切 3D / SVG
  if (window.matchMedia) {
    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (motionQuery.addEventListener) {
      motionQuery.addEventListener("change", mascotSync3D);
    }
  }
  mascotSync3D();
  const chatAvatar = document.querySelector(".mascot-chat-avatar");
  if (chatAvatar && !chatAvatar.firstElementChild) {
    chatAvatar.innerHTML = mascotSvgHtml(24);
  }
  window.__zhzMascot = {
    say: mascotSay,
    sayOnPage: mascotOnPageEnter,
    pet: mascotPet,
    openChat: mascotOpenChat,
    closeChat: mascotCloseChat,
    resetPos: mascotResetPos,
    enabled: mascotTipsEnabled,
    showEnabled: mascotShowEnabled,
    activity: mascotActivityLevel,
    size: mascotSizePx,
    sync3D: mascotSync3D,
    layoutMenu: mascotLayoutFabMenu,
    state: function () {
      return {
        show: mascotShowEnabled(),
        size: mascotSizePx(),
        activity: mascotActivityLevel(),
        enabled: mascotTipsEnabled(),
        position: mascotReadPos(),
        chatOpen: mascotIsChatOpen(),
        activeBubbles: activeBubbles.size,
        threeD: mascot3dState.visible,
        threeDMounted: mascot3dState.mounted,
        threeDFailed: mascot3dState.failed,
      };
    },
  };
  // v0.16.26（T2）：滚动时悬浮球淡出让位（只写 opacity / pointer-events）
  initFabScrollFade();
}
