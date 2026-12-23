/* 智汇账 · v0.16.24（C2）日程提醒前端
 * ------------------------------------------------------------------
 * 独立增量文件：不改 script.js / style.css，也不改 index.html 的日历 DOM。
 * 只做三件事：
 *   1. 我的页动态注入「日程提醒」入口卡（若模板里残留「时刻」卡则原地改名复用）；
 *   2. 日程管理弹窗（列表 + 新增/编辑表单，农历 -> 公历换算后提交）；
 *   3. 在原有日历格子上叠加小圆点、在 #home-day-panel 叠加当日日程列表，
 *      并用 MutationObserver 跟随 script.js 的重绘，绝不碰记账/结余逻辑。
 *
 * 依赖：static/vendor/lunar-calendar.min.js（本地 lunar-javascript，暴露 Solar/Lunar，无外链）。
 * 库缺失时：农历表单给出明确校验提示，其余功能照常降级，不抛异常。
 */
(function () {
  "use strict";

  var API = "/api/schedules";
  var TAG = "zhz-sched";
  var LS_TOAST = "zhz_sched_toast_";
  var REPEATS = { yearly: "每年", monthly: "每月", none: "不重复" };

  var state = {
    items: [],
    ready: false,
    loading: false,
    error: "",
    denied: false,
    editingId: "",
    formType: "solar",
    modalOpen: false,
    lastFocus: null,
    confirmDeleteId: null,
    confirmTimer: 0,
    reminding: false,
    prevBodyOverflow: ""
  };

  var nodes = {};
  var observers = [];

  function $(id) { return document.getElementById(id); }
  function pad2(n) { return String(n).padStart(2, "0"); }
  function todayKey() {
    var d = new Date();
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }
  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function pick(obj, names) {
    for (var i = 0; i < names.length; i += 1) {
      if (obj && obj[names[i]] !== undefined && obj[names[i]] !== null && obj[names[i]] !== "") {
        return obj[names[i]];
      }
    }
    return "";
  }
  function validDate(str) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(str || ""))) return false;
    var p = String(str).split("-");
    var y = +p[0], m = +p[1], d = +p[2];
    if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
    var dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
  }

  /* ---------- 农历换算（全部走本地库，缺库时返回 null） ---------- */
  // 本地 vendor 文件是 lunar-javascript（暴露 Solar / Lunar）；
  // 同时兼容早期 lunar-calendar（暴露 LunarCalendar），库缺失时全部返回 null。
  function lunarAvailable() {
    return !!(window.Lunar && window.Solar) || !!window.LunarCalendar;
  }

  function formatLunarName(info) {
    if (!info) return "";
    var monthName = info.lunarMonthName || (info.lunarMonth + "月");
    // lunar-javascript 的 getMonthInChinese() 已带「闰」字，不再重复追加
    var leap = Number(info.lunarLeapMonth || 0) === 1 && monthName.indexOf("闰") < 0
      ? "(闰)" : "";
    return "农历" + monthName + (info.lunarDayName || (info.lunarDay + "日")) + leap;
  }

  function lunarFromSolar(dateStr) {
    if (!validDate(dateStr)) return null;
    try {
      var p = dateStr.split("-");
      var y = +p[0], m = +p[1], d = +p[2];
      if (window.Solar && window.Lunar) {
        var l = window.Solar.fromYmd(y, m, d).getLunar();
        var lm = Number(l.getMonth());
        var name = l.getMonthInChinese();
        return {
          lunarYear: l.getYear(),
          lunarMonth: Math.abs(lm),
          lunarDay: l.getDay(),
          lunarMonthName: (name.indexOf("闰") === 0 ? "闰" : "") +
            name.replace(/^闰/, "") + "月",
          lunarDayName: l.getDayInChinese(),
          lunarLeapMonth: lm < 0 ? 1 : 0
        };
      }
      if (window.LunarCalendar && typeof window.LunarCalendar.solarToLunar === "function") {
        return window.LunarCalendar.solarToLunar(y, m, d) || null;
      }
    } catch (e) { return null; }
    return null;
  }

  function solarFromLunar(y, m, d, leap) {
    try {
      if (window.Lunar && window.Solar) {
        // lunar-javascript 用负月份表示闰月（如 -4 = 闰四月）
        var l = window.Lunar.fromYmd(y, leap ? -m : m, d);
        if (l.getYear() !== y || Math.abs(Number(l.getMonth())) !== m ||
            Number(l.getDay()) !== d) return null;
        var s = l.getSolar();
        var result = s.toYmd();
        return validDate(result) ? result : null;
      }
      if (window.LunarCalendar && typeof window.LunarCalendar.lunarToSolar === "function") {
        var r = window.LunarCalendar.lunarToSolar(y, m, d, !!leap);
        if (!r || !validDate(r.year + "-" + pad2(r.month) + "-" + pad2(r.day))) return null;
        return r.year + "-" + pad2(r.month) + "-" + pad2(r.day);
      }
    } catch (e) { return null; }
    return null;
  }

  /* ---------- 数据适配：后端字段缺失一律降级 ---------- */
  function normalize(raw) {
    if (!raw || typeof raw !== "object") return null;
    var date = String(pick(raw, ["date", "solar_date", "solarDate", "day"]) || "").slice(0, 10);
    if (!validDate(date)) return null;
    var type = String(pick(raw, ["calendar_type", "calendarType", "type"]) || "solar");
    var lunarText = String(pick(raw, [
      "lunar_text", "lunarText", "lunar_date", "lunarDate", "lunar", "date_lunar",
      "original_date", "originalDate"
    ]) || "");
    if (lunarText.indexOf("农历") !== 0) lunarText = "农历" + lunarText;
    var repeat = String(pick(raw, ["repeat", "repeat_rule", "repeatRule"]) || "none");
    var item = {
      id: String(raw.id == null ? "" : raw.id),
      title: String(pick(raw, ["title", "name", "note"]) || "未命名提醒"),
      date: date,
      calendar_type: type === "lunar" ? "lunar" : "solar",
      time: String(pick(raw, ["time", "clock"]) || "").slice(0, 5),
      repeat: REPEATS[repeat] ? repeat : "none",
      note: String(pick(raw, ["note", "remark", "memo"]) || ""),
      is_holiday: !!(raw.is_holiday || raw.isHoliday || raw.isHoliday === 1),
      lunar_text: lunarText,
      lunar_year: Number(pick(raw, ["lunar_year", "lunarYear"])) || 0,
      lunar_month: Number(pick(raw, ["lunar_month", "lunarMonth"])) || 0,
      lunar_day: Number(pick(raw, ["lunar_day", "lunarDay"])) || 0,
      lunar_is_leap: Number(pick(raw, ["lunar_is_leap", "lunarIsLeap"])) || 0
    };
    if (item.calendar_type === "lunar" && !item.lunar_text.replace("农历", "")) {
      var info = lunarFromSolar(item.date);
      if (info) {
        item.lunar_text = formatLunarName(info);
        item.lunar_year = info.lunarYear || 0;
        item.lunar_month = info.lunarMonth || 0;
        item.lunar_day = info.lunarDay || 0;
        item.lunar_is_leap = info.lunarLeapMonth || 0;
      } else {
        item.lunar_text = "农历日期（换算组件未加载）";
      }
    }
    return item;
  }

  function dateLabel(item) {
    if (item.calendar_type === "lunar") {
      return {
        main: item.lunar_text || "农历",
        sub: "公历 " + item.date
      };
    }
    return { main: "公历 " + item.date, sub: "" };
  }

  /* ---------- 重复规则：必须带「起始日」约束 ----------
   * v0.16.24-C3 修复：原实现只比「月-日」，导致起始年在未来的「元旦 2027」
   * 也在 2026-01-01 被判为发生。正确语义：
   *   yearly  = 从起始日期起，每年同月同日发生（起始年之前不发生）
   *   monthly = 从起始日期起，每月同日发生（起始日之前不发生）
   */
  function occursOn(item, key) {
    if (!item || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
    if (item.date === key) return true;
    if (item.repeat === "none") return false;
    if (key < item.date.slice(0, 4) + "-01-01") return false; // 起始年之前一律不发生
    if (item.repeat === "yearly") {
      if (item.date.slice(0, 4) > key.slice(0, 4)) return false;
      return item.date.slice(5) === key.slice(5) && !isVariableDateHoliday(item);
    }
    if (item.repeat === "monthly") {
      return item.date.slice(8) === key.slice(8) && item.date <= key;
    }
    return false;
  }

  /* 春节 / 端午 / 中秋这类农历节日，公历日期逐年在变，但后端默认数据统一写的是
   * repeat=yearly。纯按「同月同日」重复会让「春节 2026（02-17）」在 2027-02-17 假发生。
   * 这里按数据自身判断：同名节假日出现两种以上「月-日」→ 视为日期逐年变的节日，
   * 只在精确那一天发生。元旦 / 劳动节 / 国庆节月日恒定，重复行为不受影响。
   */
  var holidayGuard = { for: null, titles: {} };

  function holidayGuardMap() {
    if (holidayGuard.for === state.items) return holidayGuard.titles;
    var map = {};
    var seen = {};
    for (var i = 0; i < state.items.length; i += 1) {
      var it = state.items[i];
      if (!it.is_holiday) continue;
      var base = stripYear(it.title);
      if (!base) continue;
      if (!seen[base]) seen[base] = {};
      seen[base][it.date.slice(5)] = 1;
    }
    for (var name in seen) {
      if (Object.prototype.hasOwnProperty.call(seen, name) &&
          Object.keys(seen[name]).length > 1) {
        map[name] = 1;
      }
    }
    holidayGuard.for = state.items;
    holidayGuard.titles = map;
    return map;
  }

  function isVariableDateHoliday(item) {
    if (!item || !item.is_holiday) return false;
    var map = holidayGuardMap();
    return !!map[stripYear(item.title)];
  }

  /* 标题里的年份对日历格子是冗余信息（格子本身就在某年某月里），去掉后再截断，
   * 这样「元旦 2026」在格子里显示为「元旦」，一屏能看清内容。 */
  function stripYear(title) {
    var t = String(title == null ? "" : title).trim();
    var m = t.match(/^(.*?)[\s·・\-—~至]*((?:19|20|21)\d{2})\s*年?$/);
    if (m && m[1] && m[1].replace(/\s+/g, "")) return m[1].trim();
    return t;
  }
  /* 供格子/列表复用：把标题压成「去掉年份 + 去多余空格」的短标签 */
  function shortTitle(item) {
    var t = stripYear(item && item.title).replace(/\s+/g, "");
    return t || String((item && item.title) || "提醒");
  }

  function sortedItems(list) {
    return list.slice().sort(function (a, b) {
      return a.date.localeCompare(b.date) || String(a.time).localeCompare(String(b.time)) ||
        Number(!!b.is_holiday) - Number(!!a.is_holiday);
    });
  }

  /* ---------- 网络层：带 JWT，10s 超时，错误可读 ---------- */
  function request(method, path, body) {
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = controller ? window.setTimeout(function () { controller.abort(); }, 10000) : 0;
    var headers = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    var authToken = window.dshAuth && window.dshAuth.token;
    var token = (typeof authToken === "function" ? authToken() : authToken) || "";
    if (!token) {
      try { token = localStorage.getItem("ai_accounting_token") || ""; } catch (e) { token = ""; }
    }
    if (token) headers.Authorization = "Bearer " + token;

    return fetch(path, {
      method: method,
      headers: headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller ? controller.signal : undefined
    }).then(function (resp) {
      return resp.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (!resp.ok) {
          var err = new Error((data && (data.error || data.message)) ||
            ("请求失败（HTTP " + resp.status + "）"));
          err.status = resp.status;
          throw err;
        }
        return data;
      });
    }).catch(function (err) {
      if (err && err.name === "AbortError") throw new Error("日程请求超时，请稍后重试");
      throw err;
    }).then(function (data) {
      if (timer) window.clearTimeout(timer);
      return data;
    }, function (err) {
      if (timer) window.clearTimeout(timer);
      throw err;
    });
  }

  function notify(message, kind, options) {
    if (typeof window.toast === "function") {
      try { window.toast(message, kind, options || { exclusive: true }); return; } catch (e) { /* 落到自建提示 */ }
    }
    var box = $("zhz-sched-fallback-toast");
    if (!box) {
      box = document.createElement("div");
      box.id = "zhz-sched-fallback-toast";
      box.className = TAG + "__fallback-toast";
      document.body.appendChild(box);
    }
    box.textContent = message;
    box.className = TAG + "__fallback-toast is-show";
    window.setTimeout(function () { box.className = TAG + "__fallback-toast"; }, 4200);
  }

  /* ---------- 加载 / 增删改 ---------- */
  function load(opts) {
    var o = opts || {};
    state.loading = true;
    state.error = "";
    renderList();
    return request("GET", API).then(function (data) {
      // 真实契约：GET /api/schedules → {ok,count,schedules:[...]}
      var arr = data && (data.schedules || data.items || data.data);
      if (!Array.isArray(arr) && data && Array.isArray(data.list)) arr = data.list;
      if (!Array.isArray(arr)) arr = [];
      state.items = arr.map(normalize).filter(Boolean);
      state.ready = true;
      state.denied = false;
      applyDecorations();
      if (!o.silentToast) maybeRemind();
      return state.items;
    }).catch(function (err) {
      state.ready = false;
      state.denied = !!(err && (err.status === 401 || err.status === 403));
      state.error = state.denied
        ? "登录状态失效或无权限查看日程，请重新登录。"
        : ("日程加载失败：" + (err && err.message ? err.message : "未知错误"));
      applyDecorations();
      if (o.toast) notify(state.error, "error");
      return [];
    }).then(function (result) {
      state.loading = false;
      renderList();
      applyDecorations();
      return result;
    });
  }

  function fireReminder(due, key) {
    if (!due.length) return;
    var stamp = "";
    try { stamp = sessionStorage.getItem(LS_TOAST + key) || ""; } catch (e) { stamp = ""; }
    if (stamp) return;
    try { sessionStorage.setItem(LS_TOAST + key, "1"); } catch (e) { /* 隐私模式忽略 */ }
    var text = due.slice(0, 3).map(function (it) {
      return it.title + (it.time ? " " + it.time : "");
    }).join("；");
    notify("今日有 " + due.length + " 条日程：" + text + (due.length > 3 ? "…" : ""), "info",
      { duration: 5200 });
  }

  // 真实契约：登录提醒走 GET /api/schedules/today；失败时降级用全量列表过滤
  function maybeRemind() {
    if (state.reminding) return;
    var key = todayKey();
    state.reminding = true;
    var fallback = function () {
      fireReminder(state.items.filter(function (it) { return occursOn(it, key); }), key);
    };
    request("GET", API + "/today").then(function (data) {
      var arr = data && (data.schedules || data.items || []);
      if (!Array.isArray(arr)) arr = [];
      var due = arr.map(normalize).filter(Boolean).filter(function (it) {
        return occursOn(it, key);
      });
      if (due.length) fireReminder(due, key);
      else fallback();
    }).catch(fallback).then(function () {
      state.reminding = false;
    });
  }

  function setBusy(busy) {
    if (!nodes.save) return;
    nodes.save.disabled = busy;
    nodes.save.textContent = busy ? "保存中…" : "保存提醒";
  }

  function showFormError(msg) {
    if (!nodes.formError) return;
    nodes.formError.textContent = msg || "";
    nodes.formError.hidden = !msg;
  }

  function collectPayload() {
    var title = nodes.title.value.trim();
    if (!title) throw new Error("请填写提醒标题");
    var time = nodes.time.value || "09:00";
    var repeat = REPEATS[nodes.repeat.value] ? nodes.repeat.value : "none";
    var note = nodes.note.value.trim();
    var payload = { title: title, time: time, repeat: repeat, note: note, is_holiday: false };

    if (state.formType === "lunar") {
      var y = parseInt(nodes.lunarYear.value, 10);
      var m = parseInt(nodes.lunarMonth.value, 10);
      var d = parseInt(nodes.lunarDay.value, 10);
      var leap = !!nodes.lunarLeap.checked;
      if (!(y >= 1900 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 30)) {
        throw new Error("农历日期无效：年份 1900–2100，月份 1–12，日期 1–30");
      }
      var solar = solarFromLunar(y, m, d, leap);
      if (!solar) {
        throw new Error(lunarAvailable() ? "该农历日期无法换算为公历，请检查是否闰月" :
          "农历换算组件未加载，请刷新后重试");
      }
      var lunarInfo = lunarFromSolar(solar);
      if (leap && (!lunarInfo || Number(lunarInfo.lunarLeapMonth) !== 1)) {
        throw new Error("该年农历没有闰" + m + "月，请取消「闰月」后重试");
      }
      payload.date = solar;
      payload.calendar_type = "lunar";
      payload.lunar_year = y;
      payload.lunar_month = m;
      payload.lunar_day = d;
      payload.lunar_is_leap = leap ? 1 : 0;
      payload.lunar_text = lunarInfo ? formatLunarName(lunarInfo) :
        formatLunarName({ lunarMonth: m, lunarDay: d, lunarLeapMonth: leap ? 1 : 0 });
      // 后端把农历原值存在 lunar_date，入参只认 lunar / lunarDate（见 database.create_schedule）
      payload.lunar = payload.lunar_text;
      payload.lunarDate = payload.lunar_text;
    } else {
      var date = nodes.date.value;
      if (!validDate(date)) throw new Error("请选择有效的公历日期（1900–2100）");
      payload.date = date;
      payload.calendar_type = "solar";
    }
    return payload;
  }

  function save() {
    showFormError("");
    var payload;
    try { payload = collectPayload(); } catch (e) { showFormError(e.message); return; }
    var editing = !!state.editingId;
    var url = editing ? API + "/" + encodeURIComponent(state.editingId) : API;
    setBusy(true);
    request(editing ? "PUT" : "POST", url, payload).then(function () {
      notify(editing ? "日程已更新" : "日程已添加", "success");
      resetForm();
      return load({ silentToast: true });
    }).catch(function (err) {
      showFormError((err && err.message) || "保存失败，请重试");
      notify("日程保存失败：" + ((err && err.message) || "未知错误"), "error");
    }).then(function () { setBusy(false); });
  }

  function removeItem(id) {
    if (state.confirmDeleteId !== id) {
      state.confirmDeleteId = id;
      if (state.confirmTimer) window.clearTimeout(state.confirmTimer);
      state.confirmTimer = window.setTimeout(function () {
        state.confirmDeleteId = null;
        renderList();
      }, 3500);
      renderList();
      return;
    }
    state.confirmDeleteId = null;
    if (state.confirmTimer) window.clearTimeout(state.confirmTimer);
    request("DELETE", API + "/" + encodeURIComponent(id)).then(function () {
      notify("日程已删除", "success");
      if (state.editingId === id) resetForm();
      return load({ silentToast: true });
    }).catch(function (err) {
      notify("删除失败：" + ((err && err.message) || "未知错误"), "error");
    });
  }

  /* ---------- 我的页入口卡 ---------- */
  function findLegacyCard(grid) {
    if (!grid || !window.NodeFilter) return null;
    var walker = document.createTreeWalker(grid, NodeFilter.SHOW_TEXT, null, false);
    while (walker.nextNode()) {
      var node = walker.currentNode;
      var parent = node.parentElement;
      if (!parent || /^(SCRIPT|STYLE)$/.test(parent.tagName)) continue;
      if (/时刻/.test(node.nodeValue)) return parent.closest(".panel");
    }
    return null;
  }

  function replaceShikeText(root) {
    if (!root || !window.NodeFilter) return;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
    var hits = [];
    while (walker.nextNode()) {
      var node = walker.currentNode;
      var parent = node.parentElement;
      if (parent && !/^(SCRIPT|STYLE)$/.test(parent.tagName) && /时刻/.test(node.nodeValue)) {
        hits.push(node);
      }
    }
    hits.forEach(function (node) { node.nodeValue = node.nodeValue.replace(/时刻/g, "日程提醒"); });
  }

  function injectEntry() {
    if ($("open-schedule-btn")) return;
    var grid = document.querySelector("#page-profile .profile-grid");
    if (!grid) return;

    var legacy = findLegacyCard(grid);
    if (legacy) {
      replaceShikeText(legacy);
      legacy.setAttribute("data-card-action", "open-schedule-btn");
      legacy.setAttribute("aria-label", "打开日程提醒");
      var hiddenBtn = document.createElement("button");
      hiddenBtn.type = "button";
      hiddenBtn.id = "open-schedule-btn";
      hiddenBtn.hidden = true;
      hiddenBtn.setAttribute("aria-hidden", "true");
      legacy.appendChild(hiddenBtn);
      hiddenBtn.addEventListener("click", openModal);
      return;
    }

    var card = document.createElement("div");
    card.className = "panel " + TAG + "-entry-card";
    card.id = TAG + "-entry-card";
    card.setAttribute("role", "button");
    card.setAttribute("tabindex", "0");
    card.setAttribute("aria-label", "打开日程提醒");
    card.setAttribute("data-card-action", "open-schedule-btn");
    card.innerHTML =
      '<div class="export-head"><h3>日程提醒</h3><span class="export-badge">新历 / 农历</span></div>' +
      '<p class="debts-hint">节假日、生日与重要日子，按日历查、到日子提醒。</p>' +
      '<div class="profile-actions">' +
      '<button class="btn btn-light btn-sm" type="button" id="open-schedule-btn">查看日程提醒 →</button>' +
      "</div>";
    grid.appendChild(card);
    $("open-schedule-btn").addEventListener("click", openModal);
  }

  /* ---------- 弹窗 ---------- */
  function buildModal() {
    if (nodes.root) return;
    var root = document.createElement("div");
    root.id = TAG + "-modal";
    root.className = TAG + " is-hidden";
    root.hidden = true;
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-labelledby", TAG + "-title");
    root.innerHTML =
      '<div class="' + TAG + '__backdrop" data-' + TAG + '-close></div>' +
      '<div class="' + TAG + '__dialog" role="document">' +
        '<header class="' + TAG + '__head">' +
          '<div><h3 id="' + TAG + '-title">日程提醒</h3>' +
          '<p class="' + TAG + '__sub">法定节假日已自动加入，可添加自己的提醒</p></div>' +
          '<button class="' + TAG + '__close" type="button" id="' + TAG + '-close" aria-label="关闭日程提醒">×</button>' +
        '</header>' +
        '<div class="' + TAG + '__body">' +
          '<section class="' + TAG + '__listpane" aria-label="日程列表">' +
            '<div class="' + TAG + '__listhead">' +
              '<strong>全部日程 <span id="' + TAG + '-count">0</span></strong>' +
              '<button class="btn btn-sm btn-outline-primary" type="button" id="' + TAG + '-add">+ 新增</button>' +
            '</div>' +
            '<div class="' + TAG + '__list" id="' + TAG + '-list"></div>' +
          '</section>' +
          '<section class="' + TAG + '__formpane" aria-label="新增或编辑日程">' +
            '<h4 id="' + TAG + '-formtitle">新增提醒</h4>' +
            '<div class="' + TAG + '__err" id="' + TAG + '-form-error" role="alert" hidden></div>' +
            '<label class="' + TAG + '__label" for="' + TAG + '-title-input">标题' +
              '<input id="' + TAG + '-title-input" type="text" maxlength="60" placeholder="例如：妈妈生日">' +
            '</label>' +
            '<div class="' + TAG + '__tabs" role="group" aria-label="日历类型">' +
              '<button type="button" class="is-active" id="' + TAG + '-tab-solar">新历</button>' +
              '<button type="button" id="' + TAG + '-tab-lunar">农历</button>' +
            '</div>' +
            '<label class="' + TAG + '__label" id="' + TAG + '-solar-wrap" for="' + TAG + '-date">公历日期' +
              '<input id="' + TAG + '-date" type="date" min="1900-01-01" max="2100-12-31">' +
            '</label>' +
            '<div class="' + TAG + '__lunar" id="' + TAG + '-lunar-wrap" hidden>' +
              '<span class="' + TAG + '__label">农历日期</span>' +
              '<div class="' + TAG + '__lunar-row">' +
                '<input id="' + TAG + '-lunar-year" type="number" min="1900" max="2100" value="2026" aria-label="农历年">' +
                '<input id="' + TAG + '-lunar-month" type="number" min="1" max="12" value="1" aria-label="农历月">' +
                '<input id="' + TAG + '-lunar-day" type="number" min="1" max="30" value="1" aria-label="农历日">' +
              '</div>' +
              '<label class="' + TAG + '__check"><input id="' + TAG + '-lunar-leap" type="checkbox"> 闰月</label>' +
              '<p class="' + TAG + '__hint" id="' + TAG + '-lunar-preview">提交时自动换算为公历日期</p>' +
            '</div>' +
            '<div class="' + TAG + '__row">' +
              '<label class="' + TAG + '__label" for="' + TAG + '-time">时间' +
                '<input id="' + TAG + '-time" type="time" value="09:00"></label>' +
              '<label class="' + TAG + '__label" for="' + TAG + '-repeat">重复' +
                '<select id="' + TAG + '-repeat">' +
                  '<option value="none">不重复</option><option value="yearly">每年</option>' +
                  '<option value="monthly">每月</option>' +
                '</select></label>' +
            '</div>' +
            '<label class="' + TAG + '__label" for="' + TAG + '-note">备注' +
              '<textarea id="' + TAG + '-note" rows="2" maxlength="200" placeholder="选填"></textarea></label>' +
            '<div class="' + TAG + '__actions">' +
              '<button class="btn btn-primary btn-sm" type="button" id="' + TAG + '-save">保存提醒</button>' +
              '<button class="btn btn-light btn-sm" type="button" id="' + TAG + '-reset">重置</button>' +
            '</div>' +
          '</section>' +
        '</div>' +
      '</div>';
    document.body.appendChild(root);

    nodes.root = root;
    nodes.dialog = root.querySelector("." + TAG + "__dialog");
    nodes.list = $(TAG + "-list");
    nodes.count = $(TAG + "-count");
    nodes.formError = $(TAG + "-form-error");
    nodes.formTitle = $(TAG + "-formtitle");
    nodes.title = $(TAG + "-title-input") || $(TAG + "-title");
    nodes.date = $(TAG + "-date");
    nodes.time = $(TAG + "-time");
    nodes.repeat = $(TAG + "-repeat");
    nodes.note = $(TAG + "-note");
    nodes.solarWrap = $(TAG + "-solar-wrap");
    nodes.lunarWrap = $(TAG + "-lunar-wrap");
    nodes.lunarYear = $(TAG + "-lunar-year");
    nodes.lunarMonth = $(TAG + "-lunar-month");
    nodes.lunarDay = $(TAG + "-lunar-day");
    nodes.lunarLeap = $(TAG + "-lunar-leap");
    nodes.lunarPreview = $(TAG + "-lunar-preview");
    nodes.tabSolar = $(TAG + "-tab-solar");
    nodes.tabLunar = $(TAG + "-tab-lunar");
    nodes.save = $(TAG + "-save");

    $(TAG + "-close").addEventListener("click", closeModal);
    $(TAG + "-add").addEventListener("click", function () { resetForm(); nodes.title.focus(); });
    nodes.save.addEventListener("click", save);
    $(TAG + "-reset").addEventListener("click", resetForm);
    nodes.tabSolar.addEventListener("click", function () { setFormType("solar"); });
    nodes.tabLunar.addEventListener("click", function () { setFormType("lunar"); });
    [nodes.lunarYear, nodes.lunarMonth, nodes.lunarDay, nodes.lunarLeap].forEach(function (el) {
      if (el) el.addEventListener("change", updateLunarPreview);
      if (el && el.tagName === "INPUT") el.addEventListener("input", updateLunarPreview);
    });
    root.addEventListener("click", function (e) {
      if (e.target && e.target.hasAttribute("data-" + TAG + "-close")) closeModal();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && state.modalOpen) closeModal();
    });
  }

  function setFormType(type) {
    state.formType = type === "lunar" ? "lunar" : "solar";
    var lunar = state.formType === "lunar";
    if (nodes.solarWrap) nodes.solarWrap.hidden = lunar;
    if (nodes.lunarWrap) nodes.lunarWrap.hidden = !lunar;
    nodes.tabSolar.classList.toggle("is-active", !lunar);
    nodes.tabLunar.classList.toggle("is-active", lunar);
    nodes.tabSolar.setAttribute("aria-pressed", String(!lunar));
    nodes.tabLunar.setAttribute("aria-pressed", String(lunar));
    updateLunarPreview();
  }

  function updateLunarPreview() {
    if (!nodes.lunarPreview || state.formType !== "lunar") return;
    var y = parseInt(nodes.lunarYear.value, 10);
    var m = parseInt(nodes.lunarMonth.value, 10);
    var d = parseInt(nodes.lunarDay.value, 10);
    var solar = solarFromLunar(y, m, d, !!nodes.lunarLeap.checked);
    nodes.lunarPreview.textContent = solar
      ? "换算为公历 " + solar
      : (lunarAvailable() ? "该农历日期无法换算，请检查" : "农历组件未加载，暂无法换算");
  }

  function resetForm(item) {
    state.editingId = item ? String(item.id || "") : "";
    showFormError("");
    setFormType(item && item.calendar_type === "lunar" ? "lunar" : "solar");
    nodes.formTitle.textContent = item ? "编辑提醒" : "新增提醒";
    nodes.title.value = item ? item.title : "";
    nodes.time.value = item && item.time ? item.time : "09:00";
    nodes.repeat.value = item && REPEATS[item.repeat] ? item.repeat : "none";
    nodes.note.value = item ? item.note : "";
    nodes.date.value = item ? item.date : todayKey();
    try {
      nodes.date.dispatchEvent(new Event("change", { bubbles: true }));
    } catch (e) { /* 忽略 */ }

    var info = null;
    if (item && item.calendar_type === "lunar") {
      info = {
        lunarYear: item.lunar_year, lunarMonth: item.lunar_month, lunarDay: item.lunar_day,
        lunarLeapMonth: item.lunar_is_leap
      };
      if (!info || !info.lunarYear || !info.lunarMonth || !info.lunarDay) {
        info = lunarFromSolar(item.date);
      }
    }
    nodes.lunarYear.value = String((info && info.lunarYear) || new Date().getFullYear());
    nodes.lunarMonth.value = String((info && info.lunarMonth) || 1);
    nodes.lunarDay.value = String((info && info.lunarDay) || 1);
    nodes.lunarLeap.checked = !!(info && Number(info.lunarLeapMonth) === 1);
    updateLunarPreview();
    setBusy(false);
  }

  function renderList() {
    if (!nodes.list) return;
    nodes.count.textContent = String(state.items.length);

    var html = "";
    if (state.loading && !state.ready) {
      html = '<div class="' + TAG + '__state">正在加载日程…</div>';
    } else if (state.denied) {
      html = '<div class="' + TAG + '__state is-error">登录状态失效或无权限，请重新登录。</div>';
    } else if (state.error) {
      html = '<div class="' + TAG + '__state is-error">' + esc(state.error) +
        '</div><button class="btn btn-sm btn-outline-primary" type="button" data-' + TAG + '-retry>重试</button>';
    } else if (!state.items.length) {
      html = '<div class="' + TAG + '__state">还没有日程。点右上「+ 新增」添加第一条提醒。</div>';
    } else {
      html = sortedItems(state.items).map(function (it) {
        var lb = dateLabel(it);
        var badges = '<span class="' + TAG + '__badge">' +
          (it.calendar_type === "lunar" ? "农历" : "新历") + "</span>";
        if (it.is_holiday) badges += '<span class="' + TAG + '__badge is-holiday">法定节假日</span>';
        return '<article class="' + TAG + '__item" data-id="' + esc(it.id) + '">' +
          '<div class="' + TAG + '__itemmain">' +
            '<div class="' + TAG + '__itemtitle">' + esc(it.title) + badges + "</div>" +
            '<div class="' + TAG + '__itemdate">' + esc(lb.main) +
              (lb.sub ? '<span class="' + TAG + '__itemsol">（' + esc(lb.sub) + "）</span>" : "") +
            "</div>" +
            (it.note ? '<div class="' + TAG + '__itemnote">' + esc(it.note) + "</div>" : "") +
          "</div>" +
          '<div class="' + TAG + '__itemmeta">' +
            '<span>' + esc(it.time || "全天") + "</span><span>" +
            esc(REPEATS[it.repeat] || "不重复") + "</span>" +
            '<button type="button" class="' + TAG + '__mini" data-' + TAG + '-edit="' + esc(it.id) + '">编辑</button>' +
            '<button type="button" class="' + TAG + '__mini is-del" data-' + TAG + '-del="' + esc(it.id) + '">' +
              (state.confirmDeleteId === it.id ? "确认删除?" : "删除") + "</button>" +
          "</div>" +
        "</article>";
      }).join("");
    }
    nodes.list.innerHTML = html;
  }

  function openModal(prefillDate) {
    buildModal();
    state.lastFocus = document.activeElement;
    state.modalOpen = true;
    nodes.prevBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    nodes.root.hidden = false;
    nodes.root.classList.remove("is-hidden");
    resetForm();
    // v0.18.1：从日历「+ 添加日程」进入时，预填所选日期
    if (typeof prefillDate === "string" && validDate(prefillDate)) {
      nodes.date.value = prefillDate;
    }
    // v0.18.1：日期输入被 fix-dates 包装成只读展示框，程序改 value 后要派发 change 才会同步显示
    try {
      nodes.date.dispatchEvent(new Event("change", { bubbles: true }));
    } catch (e) { /* 老浏览器不支持 Event 构造时忽略 */ }
    renderList();
    nodes.title.focus();
    load({ silentToast: true, toast: false });
  }

  function closeModal() {
    if (!nodes.root) return;
    state.modalOpen = false;
    state.editingId = "";
    state.confirmDeleteId = null;
    nodes.root.classList.add("is-hidden");
    nodes.root.hidden = true;
    document.body.style.overflow = nodes.prevBodyOverflow;
    if (state.lastFocus && typeof state.lastFocus.focus === "function") {
      try { state.lastFocus.focus(); } catch (e) { /* 焦点已失效 */ }
    }
  }

  /* ---------- 日历格子叠加层：日程标题碎片（圆点升级版） ----------
   * 用户反馈「日历上显示的信息太少了，还必须看下面才知道是什么内容」，
   * 所以把原来的小圆点换成真·文字：每格最多 2 行、每行按可用宽度截断，
   * 节假日优先、超出条数用 +N 角标。
   * 铁律：格子高度绝对不能变 —— 全部节点 position:absolute，不参与 flex 布局。
   */
  var CELL_FONT = 9;       // px，与 .zhz-sched-celllabel 的 font-size 一致
  var CELL_LINE = 10;      // px，与 .zhz-sched-celllabel 的 line-height 一致
  var CELL_MAX_LINES = 2;  // 桌面最多 2 行
  var CELL_MAX_CHARS = 4;  // 桌面每条最多 4 个字（超出补 …）

  function toChars(text) {
    var str = String(text == null ? "" : text);
    if (typeof Array.from === "function") {
      try { return Array.from(str); } catch (e) { /* 老内核降级 */ }
    }
    return str.split("");
  }

  function clipText(text, budget) {
    var chars = toChars(text);
    var max = Math.max(1, budget);
    if (chars.length <= max) return chars.join("");
    return chars.slice(0, Math.max(1, max - 1)).join("") + "…";
  }

  /* 手机窄格专用：不加省略号，硬取前 n 个字。
     21px 内宽放不下「银…」（省略号自己就占一格），但放得下「银行」两个字。 */
  function clipTight(text, n) {
    var chars = toChars(text);
    return chars.slice(0, Math.max(1, n)).join("");
  }

  /* 格子内排序：节假日优先 → 当天精确命中的优先（比"重复推导出来的"更可信）
     → 时间早的优先 → 标题短的优先（窄格里更可能完整显示） */
  function cellOrder(list, key) {
    return list.slice().sort(function (a, b) {
      return (Number(!!b.is_holiday) - Number(!!a.is_holiday)) ||
        (Number(b.date === key) - Number(a.date === key)) ||
        String(a.time || "99:99").localeCompare(String(b.time || "99:99")) ||
        shortTitle(a).length - shortTitle(b).length;
    });
  }

  function applyDots() {
    var cells = document.querySelectorAll("#calendar-grid .cal-cell[data-date]");
    for (var i = 0; i < cells.length; i += 1) {
      var cell = cells[i];
      var olds = cell.querySelectorAll("." + TAG + "-dots, ." + TAG + "-celllabels, ." +
        TAG + "-cellmore");
      for (var o = 0; o < olds.length; o += 1) {
        if (olds[o].parentNode) olds[o].parentNode.removeChild(olds[o]);
      }
      var key = cell.getAttribute("data-date");
      var list = state.items.filter(function (it) { return occursOn(it, key); });
      if (!list.length) continue; // 无日程日：不留任何占位符

      var wrap = document.createElement("span");
      wrap.className = TAG + "-celllabels";
      wrap.setAttribute("aria-hidden", "true");
      cell.appendChild(wrap);

      // 量出真实可用空间：从日期数字下方，到「收支结」数字上方（没有数字就到格子底部）
      var dayEl = cell.querySelector(".cal-day");
      var dayBottom = dayEl ? dayEl.offsetTop + dayEl.offsetHeight : 18;
      var top = Math.ceil(dayBottom + 1);
      var fig = cell.querySelector(".cal-figures");
      var limit = fig && fig.offsetTop > top ? fig.offsetTop : cell.clientHeight;
      // 手机窄格：右下角留给 +N 角标，字数区域再往上收 9px，避免和角标贴在一起
      var compact = cell.clientWidth < 46;
      var reserve = compact ? 9 : 0;
      wrap.style.top = top + "px";
      var avail = limit - top - 2 - reserve;
      var lines = Math.floor(avail / CELL_LINE);
      if (lines > CELL_MAX_LINES) lines = CELL_MAX_LINES;
      if (lines < 0) lines = 0;
      var rest = 0;
      wrap.style.maxHeight = (lines * CELL_LINE) + "px";

      if (lines > 0) {
        // 桌面按「最多 4 个字 + …」截断；手机窄格只放得下 2 个字，就不浪费一格放省略号
        var budget = compact ? 2 : CELL_MAX_CHARS;
        var ordered = cellOrder(list, key);
        // 只对「节假日」去重：跨年重复的「元旦 2026 / 元旦 2027」在格子里都只是「元旦」，
        // 显示两遍会像 BUG。普通日程即便标题相同也逐条列出（可能是两件不同的事），
        // 超出的部分交回 +N 角标，条数不丢。
        var uniq = [];
        var seenLabel = {};
        for (var u = 0; u < ordered.length; u += 1) {
          var txt = compact ? clipTight(shortTitle(ordered[u]), 2)
            : clipText(shortTitle(ordered[u]), budget);
          var dupKey = ordered[u].is_holiday ? "H:" + txt : "";
          if (dupKey && seenLabel[dupKey]) continue;
          if (dupKey) seenLabel[dupKey] = 1;
          uniq.push({ text: txt, holiday: !!ordered[u].is_holiday });
        }
        var shown = Math.min(lines, uniq.length);
        var html = "";
        for (var j = 0; j < shown; j += 1) {
          html += '<b class="' + TAG + '-celllabel' +
            (uniq[j].holiday ? " is-holiday" : "") + '">' +
            esc(uniq[j].text) + "</b>";
        }
        wrap.innerHTML = html;
        rest = uniq.length - shown;
      } else {
        // 一点空间都没有（极少见）：撤掉文字，只留 +N 角标
        if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
        rest = list.length;
      }

      if (rest > 0) {
        var more = document.createElement("i");
        more.className = TAG + "-cellmore";
        more.textContent = "+" + rest;
        cell.appendChild(more);
      }
    }
  }

  function decorateDaySub(list) {
    var sub = $("day-sub");
    if (!sub) return;
    var tag = sub.querySelector("." + TAG + "-subcount");
    if (!list.length) {
      if (tag) tag.parentNode.removeChild(tag);
      return;
    }
    if (!tag) {
      tag = document.createElement("span");
      tag.className = TAG + "-subcount";
      sub.appendChild(tag);
    }
    var text = " · 日程 " + list.length + " 条";
    if (tag.textContent !== text) tag.textContent = text;
  }

  function renderDaySchedule() {
    var panel = $("home-day-panel");
    if (!panel) return;
    var box = $(TAG + "-day");
    if (!box) {
      box = document.createElement("div");
      box.id = TAG + "-day";
      box.className = TAG + "-day";
      panel.prepend(box);
    }
    var selected = document.querySelector("#calendar-grid .cal-cell.is-selected[data-date]");
    var key = selected ? selected.getAttribute("data-date") : todayKey();
    var list = state.items.filter(function (it) { return occursOn(it, key); });
    var labels = sortedItems(list).map(function (it) {
      var lb = dateLabel(it);
      return '<li class="' + TAG + '-dayrow">' +
        '<span class="' + TAG + '-daytime">' + esc(it.time || "全天") + "</span>" +
        '<span class="' + TAG + '-daytitle">' + esc(it.title) + "</span>" +
        '<span class="' + TAG + '-daytag">' + esc(lb.main) + "</span>" +
        (it.is_holiday ? '<span class="' + TAG + '-dayholiday">节假日</span>' : "") +
        "</li>";
    }).join("");
    box.innerHTML =
      '<div class="' + TAG + '-dayhead">' +
      '<span class="' + TAG + '-dayhead-main">' + (selected ? esc(key) + " 日程" : "今日日程") +
      '<span class="' + TAG + '-daycount">' + list.length + " 条</span></span>" +
      '<button type="button" class="' + TAG + '-dayadd" data-' + TAG + '-add-day="' + esc(key) + '">+ 添加日程</button>' +
      "</div>" +
      (labels ? '<ul class="' + TAG + '-daylist">' + labels + "</ul>" :
        '<p class="' + TAG + '-dayempty">' + (state.loading ? "日程加载中…" : "这一天没有日程") + "</p>");
    var addBtn = box.querySelector("[data-" + TAG + "-add-day]");
    if (addBtn) {
      addBtn.addEventListener("click", function () {
        openModal(addBtn.getAttribute("data-" + TAG + "-add-day") || key);
      });
    }
    decorateDaySub(list);
  }

  function applyDecorations() {
    applyDots();
    renderDaySchedule();
  }

  function watchCalendar() {
    var grid = $("calendar-grid");
    if (grid && !grid.__zhzSchedWatched) {
      grid.__zhzSchedWatched = true;
      if (window.MutationObserver) {
        var g = new MutationObserver(function () { applyDecorations(); });
        g.observe(grid, { childList: true });
        observers.push(g);
      }
    }
    var feed = $("day-records");
    if (feed && !feed.__zhzSchedWatched) {
      feed.__zhzSchedWatched = true;
      if (window.MutationObserver) {
        var f = new MutationObserver(function () { renderDaySchedule(); });
        f.observe(feed, { childList: true });
        observers.push(f);
      }
    }
    var sub = $("day-sub");
    if (sub && !sub.__zhzSchedWatched) {
      sub.__zhzSchedWatched = true;
      if (window.MutationObserver) {
        var s = new MutationObserver(function () {
          decorateDaySub(state.items.filter(function (it) {
            var el = document.querySelector("#calendar-grid .cal-cell.is-selected[data-date]");
            return occursOn(it, el ? el.getAttribute("data-date") : todayKey());
          }));
        });
        s.observe(sub, { childList: true, characterData: true, subtree: true });
        observers.push(s);
      }
    }
    // 切页/按年等视图切换会替换格子以外的节点，补一个轻量定时兜底（低频）
    if (!state.pollTimer) {
      state.pollTimer = window.setInterval(function () {
        if (state.modalOpen) return;
        /* v0.16.66：日历页不可见时不做任何查询（旧版在首页/账单页也每 900ms 数一遍格子） */
        var calPage = document.getElementById("page-calendar");
        if (calPage && !calPage.classList.contains("active")) return;
        var n = document.querySelectorAll("#calendar-grid .cal-cell[data-date]").length;
        if (n !== state.lastCellCount) {
          state.lastCellCount = n;
          applyDecorations();
        }
      }, 900);
    }
  }

  /* ---------- 启动 ---------- */
  function boot() {
    buildModal();
    injectEntry();
    watchCalendar();
    nodes.list = $(TAG + "-list");
    if (nodes.list) {
      nodes.list.addEventListener("click", function (e) {
        var t = e.target;
        if (!t || !t.getAttribute) return;
        var edit = t.getAttribute("data-" + TAG + "-edit");
        var del = t.getAttribute("data-" + TAG + "-del");
        if (t.hasAttribute("data-" + TAG + "-retry")) { load({ silentToast: true, toast: true }); return; }
        if (edit) {
          var found = state.items.filter(function (it) { return String(it.id) === edit; })[0];
          if (found) { resetForm(found); nodes.title.focus(); }
          return;
        }
        if (del) removeItem(del);
      });
    }
    applyDecorations();
    load({ silentToast: false, toast: false });
  }

  window.__zhzSchedule = {
    version: "v024",
    getState: function () {
      return {
        items: state.items.slice(), ready: state.ready, loading: state.loading,
        error: state.error, denied: state.denied, formType: state.formType,
        modalOpen: state.modalOpen, editingId: state.editingId
      };
    },
    lunarToSolar: function (y, m, d, leap) { return solarFromLunar(y, m, d, leap); },
    solarToLunar: function (date) { return lunarFromSolar(date); },
    reload: function () { return load({ silentToast: true }); },
    open: openModal,
    close: closeModal
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
