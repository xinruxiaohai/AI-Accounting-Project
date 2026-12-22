/*
 * v0.16.24（B2）· 订阅管理（自动扣款 + 扣款前 5 天提醒）
 * ------------------------------------------------------------------
 * 独立文件：只读 DOM 与 localStorage 登录态；fetch 由 auth-v012.js 全局包装，
 * 自动补 Authorization: Bearer <token>，本文件不手拼 JWT、不传 uid。
 *
 * 后端真实契约（Z1，见 temp/20261209_Z1_report.md §2；与早期推测文档的差异已在适配层兼容）：
 *   GET    /api/subscriptions?status=         -> {ok:true, count, subscriptions:[...]}
 *   POST   /api/subscriptions                 -> {ok:true, subscription}
 *   PUT    /api/subscriptions/<id>            -> {ok:true, subscription}
 *   DELETE /api/subscriptions/<id>            -> {ok:true, deleted:true, keepHistory:true}
 *   POST   /api/subscriptions/check-due       -> {ok:true, debited:[...], reminders:[{...,daysUntilCharge}], skipped:[...], checkedAt}
 *   POST   /api/subscriptions/<id>/respond    -> {ok:true, subscription, message} body {action:"kept"|"cancelled"}
 *   GET    /api/subscriptions/audit?limit=50  -> {ok:true, count, logs:[...]}
 * 兼容早期推测字段名 items / daysLeft / charged / cancel，字段缺失一律降级「—」，不抛错、不污染 console。
 */
(function () {
  "use strict";

  var VER = "v024";
  var MODAL_ID = "zhz-sub";
  var REM_ID = "zhz-sub-reminders";
  var TIP_ID = "zhz-sub-tip";
  var TOAST_ID = "zhz-sub-toast";
  var RESP_KEY = "zhz_sub_responded_" + VER;
  var NOTIFY_KEY = "zhz_sub_notif_asked_" + VER;

  var state = {
    items: [],
    listStatus: "idle", // idle | loading | ready | empty | error
    listError: "",
    view: "list", // list | form
    editingId: null,
    opened: false,
    busy: false,
    checking: false,
    returnFocus: null,
    bodyOverflow: null
  };

  var els = {};
  var reminderNodes = {};
  var toastTimer = null;
  var checkTimer = null;

  /* ==================== 基础工具 ==================== */

  function $(id) { return document.getElementById(id); }

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function isBlank(value) {
    return value === undefined || value === null || value === "";
  }

  function field(value) {
    return isBlank(value) ? "—" : String(value);
  }

  function cash(value) {
    if (isBlank(value)) { return "—"; }
    var n = Number(value);
    if (!isFinite(n)) { return "—"; }
    return "¥" + (Math.abs(n - Math.round(n)) < 0.005
      ? Math.round(n).toLocaleString("zh-CN")
      : n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ","));
  }

  function cycleText(value) {
    var map = { monthly: "每月", quarterly: "每季", yearly: "每年", custom: "自定义" };
    if (isBlank(value)) { return "—"; }
    return map[String(value)] || String(value);
  }

  function statusText(item) {
    var s = item && item.status;
    if (String(s).toLowerCase() === "cancelled") { return "已取消"; }
    if (String(s).toLowerCase() === "paused") { return "已暂停"; }
    if (isBlank(s)) { return "—"; }
    return item.auto_debit ? "扣款中" : "手动";
  }

  function parseDate(value) {
    if (isBlank(value)) { return null; }
    var m = String(value).slice(0, 10).match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (!m) { return null; }
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  function daysUntil(value) {
    var d = parseDate(value);
    if (!d) { return null; }
    var today = new Date();
    today.setHours(0, 0, 0, 0);
    return Math.round((d.getTime() - today.getTime()) / 86400000);
  }

  function sessionGet(key) {
    try { return sessionStorage.getItem(key); } catch (e) { return null; }
  }
  function sessionSet(key, value) {
    try { sessionStorage.setItem(key, value); } catch (e) { /* 隐私模式忽略 */ }
  }

  function loadResponded() {
    try {
      var raw = sessionGet(RESP_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  var responded = loadResponded();

  function markResponded(key) {
    if (responded.indexOf(key) === -1) {
      responded.push(key);
      sessionSet(RESP_KEY, JSON.stringify(responded));
    }
  }

  function hasToken() {
    if (window.dshAuth && typeof window.dshAuth.token === "function" && window.dshAuth.token()) {
      return true;
    }
    try { return !!localStorage.getItem("ai_accounting_token"); } catch (e) { return false; }
  }

  function adaptItem(raw) {
    raw = raw || {};
    var amount = isBlank(raw.amount) ? null : Number(raw.amount);
    return {
      id: isBlank(raw.id) ? null : raw.id,
      name: field(raw.name),
      amount: (amount != null && isFinite(amount)) ? amount : null,
      account: field(raw.account),
      billing_cycle: isBlank(raw.billing_cycle) ? "—" : String(raw.billing_cycle),
      next_charge_date: field(raw.next_charge_date),
      auto_debit: raw.auto_debit === true || raw.auto_debit === 1 || raw.auto_debit === "1",
      status: field(raw.status),
      reminder_state: field(raw.reminder_state)
    };
  }

  /* fetch 已被 auth-v012.js 包过一层，自动补 JWT；uid 只由服务端从 token 取。 */
  function api(path, method, body) {
    var init = { method: method || "GET", cache: "no-store", headers: { Accept: "application/json" } };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    return window.fetch(path, init).then(function (res) {
      return res.text().then(function (raw) {
        var data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch (e) { data = null; }
        if (!res.ok || (data && data.ok === false)) {
          var msg = (data && (data.error || data.message)) || ("请求失败（HTTP " + res.status + "）");
          var err = new Error(msg);
          err.status = res.status;
          throw err;
        }
        return data || {};
      });
    });
  }

  function toast(message, isError) {
    if (!els.toast) { return; }
    clearTimeout(toastTimer);
    els.toastText.textContent = String(message || "");
    els.toastText.classList.toggle("is-error", !!isError);
    els.toast.classList.add("is-open");
    toastTimer = setTimeout(function () { els.toast.classList.remove("is-open"); }, 3200);
  }

  /* ==================== DOM 构建 ==================== */

  function buildOverlays() {
    if (els.modal) { return; }

    els.modal = document.createElement("div");
    els.modal.className = "zhz-sub-overlay";
    els.modal.id = MODAL_ID;
    els.modal.setAttribute("role", "dialog");
    els.modal.setAttribute("aria-modal", "true");
    els.modal.setAttribute("aria-labelledby", "zhz-sub-title");
    els.modal.innerHTML =
      '<div class="sub-sheet">' +
        '<header class="sub-sheet__head">' +
          '<div><h3 class="sub-sheet__title" id="zhz-sub-title">订阅管理</h3>' +
          '<p class="sub-sheet__sub">自动扣款与到期提醒 · 关闭续费不会被悄悄扣款</p></div>' +
          '<button type="button" class="sub-sheet__close" data-act="close" aria-label="关闭订阅管理">×</button>' +
        '</header>' +
        '<div class="sub-sheet__body" id="zhz-sub-body"></div>' +
        '<footer class="sub-sheet__foot">' +
          '<span class="sub-foot-note" id="zhz-sub-footnote">关闭自动续费后请到对应 App / 银行卡手动关闭服务；历史账单保留。</span>' +
          '<button type="button" class="sub-btn" data-act="close">关闭</button>' +
          '<button type="button" class="sub-btn sub-btn--primary" data-act="add">＋ 新增订阅</button>' +
        '</footer>' +
      '</div>';

    els.reminders = document.createElement("div");
    els.reminders.className = "zhz-sub-overlay";
    els.reminders.id = REM_ID;
    els.reminders.setAttribute("role", "region");
    els.reminders.setAttribute("aria-label", "订阅扣款提醒（未处理会一直保留）");

    els.tip = document.createElement("div");
    els.tip.className = "zhz-sub-overlay";
    els.tip.id = TIP_ID;
    els.tip.setAttribute("role", "dialog");
    els.tip.setAttribute("aria-modal", "true");
    els.tip.setAttribute("aria-labelledby", "zhz-sub-tip-title");
    els.tip.innerHTML =
      '<div class="sub-tip-card">' +
        '<div class="sub-tip__icon" aria-hidden="true">🔔</div>' +
        '<h3 class="sub-tip__title" id="zhz-sub-tip-title">已停止本应用的自动扣款</h3>' +
        '<p class="sub-tip__text">请到<em>对应 App / 银行卡的续费管理页</em>手动关闭服务，避免平台侧继续扣费。' +
        '已产生的历史扣费账单会全部保留，不会删除。</p>' +
        '<div class="sub-tip__foot"><button type="button" class="sub-btn sub-btn--primary" data-act="tip-ok">我知道了</button></div>' +
      '</div>';

    els.toast = document.createElement("div");
    els.toast.id = TOAST_ID;
    els.toast.innerHTML = '<div class="sub-toast-inner" id="zhz-sub-toast-text"></div>';
    // 此时节点还没进 DOM，必须从这个游离节点内部取，document.getElementById 会拿到 null
    els.toastText = els.toast.querySelector(".sub-toast-inner");

    document.body.appendChild(els.modal);
    document.body.appendChild(els.tip);
    document.body.appendChild(els.reminders);
    document.body.appendChild(els.toast);

    els.body = $("zhz-sub-body");
    els.footNote = $("zhz-sub-footnote");

    els.modal.addEventListener("click", onModalClick);
    els.modal.addEventListener("change", onModalChange);
    els.tip.addEventListener("click", function (e) {
      if (e.target && e.target.closest && e.target.closest('[data-act="tip-ok"]')) { closeTip(); }
    });
    els.reminders.addEventListener("click", onReminderClick);
  }

  function injectEntryCard() {
    var grid = document.querySelector("#page-profile .profile-grid");
    if (!grid || $("sub-entry-card")) { return; }
    var card = document.createElement("div");
    card.className = "panel sub-entry-card";
    card.id = "sub-entry-card";
    card.setAttribute("role", "button");
    card.setAttribute("tabindex", "0");
    card.setAttribute("aria-label", "打开订阅管理");
    card.setAttribute("data-card-action", "open-subscription-btn");
    card.innerHTML =
      '<div class="export-head"><h3>订阅管理</h3><span class="sub-entry-badge">自动扣款 · 提醒</span></div>' +
      '<p class="debts-hint sub-entry-hint"><span class="sub-entry-dot" aria-hidden="true"></span>' +
      '记录自动续费，扣款前 5 天提醒你，随时可以关掉。</p>' +
      '<div class="profile-actions"><button class="btn btn-light btn-sm" type="button" id="open-subscription-btn">管理我的订阅 →</button></div>';
    grid.appendChild(card);
    $("open-subscription-btn").addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      openManager();
    });
    card.addEventListener("keydown", function (e) {
      if (e.target === card && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        openManager();
      }
    });
  }

  /* ==================== 列表 / 表单渲染 ==================== */

  function setListStatus(status, error) {
    state.listStatus = status;
    state.listError = error || "";
    renderList();
  }

  function stateBlock(icon, title, desc, button) {
    return '<div class="sub-state">' +
      '<div class="sub-state__icon" aria-hidden="true">' + icon + '</div>' +
      '<h4 class="sub-state__title">' + esc(title) + '</h4>' +
      '<p class="sub-state__desc">' + esc(desc) + '</p>' +
      (button || "") + '</div>';
  }

  function cell(label, cls, content) {
    return '<div class="sub-cell ' + cls + '" data-label="' + esc(label) + '">' + content + '</div>';
  }

  function renderList() {
    if (!els.body || state.view !== "list") { return; }
    var html = "";
    if (state.listStatus === "loading") {
      html = '<div class="sub-table">' +
        '<div class="sub-table__head"><span>订阅名</span><span>金额</span><span>账户</span><span>周期</span><span>下次扣款</span><span>状态 / 操作</span></div>' +
        '<div class="sub-skel"></div><div class="sub-skel"></div><div class="sub-skel"></div></div>';
    } else if (state.listStatus === "error") {
      html = stateBlock("⚠️", "订阅列表加载失败", state.listError || "请稍后重试。",
        '<button type="button" class="sub-btn sub-btn--primary" data-act="retry">重新加载</button>');
    } else if (state.listStatus === "empty") {
      html = stateBlock("🧾", "还没有订阅", "点右下角「新增订阅」，把自动续费记下来，扣款前 5 天我们会提醒你。",
        '<button type="button" class="sub-btn sub-btn--primary" data-act="add">＋ 新增订阅</button>');
    } else {
      var rows = "";
      state.items.forEach(function (it) {
        var days = daysUntil(it.next_charge_date);
        var rowCls = "sub-row" + (days != null && days < 0 ? " is-overdue" : (days != null && days <= 5 ? " is-near" : ""));
        var dateHtml = field(it.next_charge_date) === "—"
          ? "—"
          : '<span class="' + (days != null && days < 0 ? "sub-cell--danger" : (days != null && days <= 5 ? "sub-cell--warn" : "")) + '">' +
            esc(it.next_charge_date) + (days != null && days >= 0 && days <= 5 ? "（" + days + "天后）" : "") + '</span>';
        var statusHtml = '<span class="sub-tag ' + (it.auto_debit ? "sub-tag--on" : "sub-tag--off") + '">' + esc(statusText(it)) + '</span>';
        var stopBtn = it.auto_debit
          ? '<button type="button" class="sub-btn sub-btn--sm sub-btn--danger" data-act="stop" data-id="' + esc(it.id) + '">关闭自动续费</button>'
          : "";
        rows +=
          '<div class="' + rowCls + '" data-id="' + esc(it.id) + '">' +
            cell("订阅名", "sub-cell--name", esc(it.name)) +
            cell("金额", "sub-cell--amount", esc(cash(it.amount))) +
            cell("账户", "sub-cell--muted", esc(it.account)) +
            cell("周期", "sub-cell--muted", esc(cycleText(it.billing_cycle))) +
            cell("下次扣款", "sub-cell--muted", dateHtml) +
            '<div class="sub-cell sub-cell--actions" data-label="状态 / 操作">' +
              statusHtml +
              '<label class="sub-switch" title="自动扣款开关">' +
                '<input type="checkbox" data-act="toggle" data-id="' + esc(it.id) + '"' + (it.auto_debit ? " checked" : "") +
                ' aria-label="自动扣款开关"><span class="sub-switch__track"></span>' +
              '</label>' +
              '<button type="button" class="sub-btn sub-btn--sm sub-btn--ghost" data-act="edit" data-id="' + esc(it.id) + '">编辑</button>' +
              '<button type="button" class="sub-btn sub-btn--sm sub-btn--ghost sub-btn--danger" data-act="del" data-id="' + esc(it.id) + '">删除</button>' +
              stopBtn +
            '</div>' +
          '</div>';
      });
      html = '<div class="sub-table">' +
        '<div class="sub-table__head"><span>订阅名</span><span>金额</span><span>账户</span><span>周期</span><span>下次扣款</span><span>状态 / 操作</span></div>' +
        rows + '</div>';
    }
    els.body.innerHTML = html;
    if (els.footNote) {
      els.footNote.textContent = "共 " + state.items.length + " 项 · 关闭自动续费后请到对应 App / 银行卡手动关闭服务；历史账单保留。";
    }
  }

  function renderForm() {
    if (!els.body) { return; }
    var editing = state.editingId != null;
    var it = editing
      ? (state.items.filter(function (x) { return String(x.id) === String(state.editingId); })[0] || null)
      : null;
    var cycles = [["monthly", "每月"], ["quarterly", "每季"], ["yearly", "每年"], ["custom", "自定义"]];
    var opts = cycles.map(function (pair) {
      var selected = it && it.billing_cycle === pair[0];
      return '<option value="' + pair[0] + '"' + (selected ? " selected" : "") + '>' + pair[1] + '</option>';
    }).join("");
    var cycleOk = it && ["monthly", "quarterly", "yearly", "custom"].indexOf(it.billing_cycle) !== -1;
    if (it && !cycleOk) {
      opts = '<option value="' + esc(it.billing_cycle) + '" selected>' + esc(it.billing_cycle) + '</option>' + opts;
    }
    els.body.innerHTML =
      '<form class="sub-form" id="zhz-sub-form" novalidate>' +
        '<div class="sub-field"><label for="sub-f-name">订阅名称<span class="sub-req">*</span></label>' +
          '<input class="sub-input" id="sub-f-name" maxlength="80" placeholder="例如：Netflix" value="' + esc(it ? it.name : "") + '"></div>' +
        '<div class="sub-field"><label for="sub-f-amount">金额（元）<span class="sub-req">*</span></label>' +
          '<input class="sub-input" id="sub-f-amount" inputmode="decimal" placeholder="例如：68" value="' +
          esc(it && it.amount != null ? it.amount : "") + '"></div>' +
        '<div class="sub-field"><label for="sub-f-account">扣款账户</label>' +
          '<input class="sub-input" id="sub-f-account" maxlength="60" placeholder="例如：微信 / 招商银行" value="' +
          esc(it ? (it.account === "—" ? "" : it.account) : "") + '"></div>' +
        '<div class="sub-field"><label for="sub-f-cycle">扣款周期</label>' +
          '<select class="sub-input" id="sub-f-cycle">' + opts + '</select></div>' +
        '<div class="sub-field"><label for="sub-f-date">下次扣款日<span class="sub-req">*</span></label>' +
          '<input class="sub-input" type="date" id="sub-f-date" value="' +
          esc(it && it.next_charge_date !== "—" ? it.next_charge_date : "") + '"></div>' +
        '<div class="sub-field"><label for="sub-f-auto">自动扣款</label>' +
          '<label class="sub-switch" style="margin-top:6px"><input type="checkbox" id="sub-f-auto"' +
          (it && it.auto_debit ? " checked" : "") + ' aria-label="自动扣款"><span class="sub-switch__track"></span></label></div>' +
        '<p class="sub-form__tip">到期时会生成一条支出账单（备注含订阅名），并推进到下一周期；关闭自动扣款后不再扣款，历史账单保留。</p>' +
        '<p class="sub-error" id="sub-f-error" role="alert" hidden></p>' +
        '<div class="sub-form__actions">' +
          '<button type="button" class="sub-btn" data-act="form-cancel">取消</button>' +
          '<button type="button" class="sub-btn sub-btn--primary" data-act="form-save">' + (editing ? "保存修改" : "新增订阅") + '</button>' +
        '</div>' +
      '</form>';
    if (els.footNote) {
      els.footNote.textContent = editing ? "编辑订阅 · uid 由登录态决定，不跨账号。" : "新增订阅 · 保存后可随时编辑或关闭自动续费。";
    }
  }

  /* ==================== 业务动作 ==================== */

  function loadItems(silent) {
    return api("/api/subscriptions", "GET").then(function (data) {
      // 契约文档写 items，Z1 实际返回 subscriptions；两种都接，字段缺失降级「—」
      var arr = (data && Array.isArray(data.items)) ? data.items
        : ((data && Array.isArray(data.subscriptions)) ? data.subscriptions
          : (Array.isArray(data) ? data : []));
      state.items = arr.map(adaptItem).filter(function (it) { return it.id != null; });
      if (!silent) { setListStatus(state.items.length ? "ready" : "empty"); }
      return state.items;
    }).catch(function (err) {
      if (!silent) { setListStatus("error", err && err.message); }
      return [];
    });
  }

  function openManager() {
    buildOverlays();
    state.returnFocus = document.activeElement;
    state.view = "list";
    state.opened = true;
    state.bodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    els.modal.classList.add("is-open");
    renderList();
    loadItems(false);
  }

  function closeManager() {
    if (!els.modal) { return; }
    els.modal.classList.remove("is-open");
    state.opened = false;
    state.editingId = null;
    document.body.style.overflow = state.bodyOverflow == null ? "" : state.bodyOverflow;
    if (state.returnFocus && state.returnFocus.focus) { state.returnFocus.focus(); }
  }

  function findItem(id) {
    return state.items.filter(function (it) { return String(it.id) === String(id); })[0] || null;
  }

  function onModalClick(e) {
    var target = e.target && e.target.closest ? e.target.closest("[data-act]") : null;
    if (!target) { return; }
    var act = target.getAttribute("data-act");
    var id = target.getAttribute("data-id");
    if (act === "close") { closeManager(); return; }
    if (act === "add") {
      state.view = "form"; state.editingId = null; renderForm(); return;
    }
    if (act === "form-cancel") {
      state.view = "list"; state.editingId = null; renderList(); return;
    }
    if (act === "retry") { setListStatus("loading"); loadItems(false); return; }
    if (act === "edit") {
      state.view = "form"; state.editingId = id; renderForm(); return;
    }
    if (act === "del") {
      if (target.getAttribute("data-confirm") === "1") {
        deleteItem(id);
      } else {
        target.setAttribute("data-confirm", "1");
        target.textContent = "确认删除？";
        setTimeout(function () {
          if (target.isConnected) { target.removeAttribute("data-confirm"); target.textContent = "删除"; }
        }, 4000);
      }
      return;
    }
    if (act === "stop") { respondAction(id, "cancel"); return; }
    if (act === "form-save") { saveForm(); return; }
  }

  function onModalChange(e) {
    var input = e.target && e.target.closest ? e.target.closest('[data-act="toggle"]') : null;
    if (!input) { return; }
    var id = input.getAttribute("data-id");
    var item = findItem(id);
    if (!item) { return; }
    var next = !!input.checked;
    var before = item.auto_debit;
    item.auto_debit = next;
    renderList();
    api("/api/subscriptions/" + encodeURIComponent(id), "PUT", { auto_debit: next ? 1 : 0 })
      .catch(function (err) {
        item.auto_debit = before;
        renderList();
        toast("更新自动扣款失败：" + (err && err.message ? err.message : "请重试"), true);
      });
  }

  function formError(message) {
    var el = $("sub-f-error");
    if (!el) { return; }
    el.textContent = message || "";
    el.hidden = !message;
  }

  function saveForm() {
    if (state.busy) { return; }
    var nameEl = $("sub-f-name"), amountEl = $("sub-f-amount");
    var accountEl = $("sub-f-account"), cycleEl = $("sub-f-cycle");
    var dateEl = $("sub-f-date"), autoEl = $("sub-f-auto");
    var name = nameEl ? nameEl.value.trim() : "";
    var amountRaw = amountEl ? amountEl.value.trim() : "";
    var amount = Number(amountRaw);
    var date = dateEl ? dateEl.value : "";
    if (!name) { formError("请填写订阅名称。"); nameEl.focus(); return; }
    if (amountRaw === "" || !isFinite(amount) || amount < 0) { formError("请填写有效金额（不小于 0）。"); amountEl.focus(); return; }
    if (!date) { formError("请选择下次扣款日。"); dateEl.focus(); return; }
    formError("");
    var payload = {
      name: name,
      amount: amount,
      account: accountEl ? accountEl.value.trim() : "",
      billing_cycle: cycleEl ? cycleEl.value : "monthly",
      next_charge_date: date,
      auto_debit: autoEl && autoEl.checked ? 1 : 0
    };
    var editing = state.editingId != null;
    var path = editing ? "/api/subscriptions/" + encodeURIComponent(state.editingId) : "/api/subscriptions";
    state.busy = true;
    api(path, editing ? "PUT" : "POST", payload).then(function () {
      state.busy = false;
      state.view = "list";
      state.editingId = null;
      toast(editing ? "订阅已更新" : "订阅已新增");
      renderList();
      loadItems(false);
    }).catch(function (err) {
      state.busy = false;
      formError("保存失败：" + (err && err.message ? err.message : "请稍后重试"));
    });
  }

  function deleteItem(id) {
    api("/api/subscriptions/" + encodeURIComponent(id), "DELETE").then(function () {
      toast("订阅已删除");
      loadItems(false);
    }).catch(function (err) {
      toast("删除失败：" + (err && err.message ? err.message : "请重试"), true);
    });
  }

  /* ==================== 扣款前提醒 ==================== */

  function openTip(message) {
    buildOverlays();
    // 后端 respond 返回的 message 原样展示（Z1: 「请到对应 App / 银行卡的续费管理页手动关闭服务」）
    if (message) {
      var tipText = els.tip.querySelector(".sub-tip__text");
      if (tipText) {
        tipText.innerHTML = '<em>' + esc(message) + '</em>。已产生的历史扣费账单会全部保留，不会删除。';
      }
    }
    els.tip.classList.add("is-open");
  }

  function closeTip() {
    if (els.tip) { els.tip.classList.remove("is-open"); }
  }

  function reminderKey(raw) {
    if (raw && !isBlank(raw.id)) { return "id:" + String(raw.id); }
    return "n:" + String(raw && raw.name) + "|" + String(raw && raw.next_charge_date);
  }

  function reminderText(raw) {
    var item = !isBlank(raw.id) ? findItem(raw.id) : null;
    var name = !isBlank(raw.name) ? String(raw.name) : (item ? item.name : "—");
    var amount = !isBlank(raw.amount) ? cash(raw.amount) : (item ? cash(item.amount) : "—");
    // Z1 实际返回 daysUntilCharge / nextChargeDate；契约文档写 daysLeft，二者兼容
    var days = !isBlank(raw.daysUntilCharge) ? String(raw.daysUntilCharge)
      : (!isBlank(raw.daysLeft) ? String(raw.daysLeft) : null);
    if (days == null && item) {
      var d = !isBlank(item.days_until_charge) ? String(item.days_until_charge) : daysUntil(item.next_charge_date);
      days = (d == null || d === "9999") ? null : String(d);
    }
    var account = !isBlank(raw.account) ? String(raw.account) : (item && item.account !== "—" ? item.account : "绑定账户");
    var dayText = days != null
      ? '<strong class="sub-days">' + esc(days) + ' 天</strong>后'
      : '<strong class="sub-days">—</strong>后';
    return '「<strong>' + esc(name) + '</strong>」' + esc(amount) + ' 将在 ' + dayText +
      '从<strong>' + esc(account) + '</strong>扣款，还需要吗？';
  }

  function presentReminder(raw) {
    if (!raw || typeof raw !== "object") { return; }
    var key = reminderKey(raw);
    if (responded.indexOf(key) !== -1 || reminderNodes[key]) { return; }
    buildOverlays();

    var card = document.createElement("div");
    card.className = "sub-remind-card";
    card.setAttribute("role", "group");
    card.setAttribute("data-key", key);
    card.innerHTML =
      '<div class="sub-remind__top">' +
        '<span class="sub-remind__icon" aria-hidden="true">⏰</span>' +
        '<h4 class="sub-remind__title">扣款前提醒</h4>' +
        '<span class="sub-remind__badge">5 天内</span>' +
      '</div>' +
      '<p class="sub-remind__text">' + reminderText(raw) + '</p>' +
      '<div class="sub-remind__actions">' +
        '<button type="button" class="sub-btn sub-btn--primary" data-act="kept">还需要，本次不再提醒</button>' +
        '<button type="button" class="sub-btn sub-btn--danger" data-act="cancel">关闭自动续费</button>' +
      '</div>';
    els.reminders.appendChild(card);
    reminderNodes[key] = card;
    els.reminders.classList.add("is-open");

    var text = card.querySelector(".sub-remind__text").textContent;
    maybeNotify(text, !isBlank(raw.id) ? String(raw.id) : key);
  }

  function onReminderClick(e) {
    var btn = e.target && e.target.closest ? e.target.closest("[data-act]") : null;
    if (!btn) { return; }
    var act = btn.getAttribute("data-act");
    if (act !== "kept" && act !== "cancel") { return; }
    var card = btn.closest(".sub-remind-card");
    if (!card) { return; }
    var key = card.getAttribute("data-key");
    var rawId = key.indexOf("id:") === 0 ? key.slice(3) : null;
    btn.disabled = true;
    respondAction(rawId, act, key);
  }

  function respondAction(id, action, keyOverride) {
    var key = keyOverride || (isBlank(id) ? null : "id:" + String(id));
    if (!isBlank(id)) {
      var path = "/api/subscriptions/" + encodeURIComponent(id) + "/respond";
      // 内部 UI 动作用 "cancel"，发给后端的 action 必须是 "cancelled"（双 l），不要发单 l。
      api(path, "POST", { action: action === "cancel" ? "cancelled" : action })
        .then(function (data) {
          finishRespond(key, action, data && data.message);
        }).catch(function (err) {
          toast("记录响应失败：" + (err && err.message ? err.message : "请重试"), true);
          var card = key && reminderNodes[key];
          if (card) {
            card.querySelectorAll("button").forEach(function (b) { b.disabled = false; });
          }
        });
    } else {
      finishRespond(key, action);
    }
  }

  function finishRespond(key, action, backendMessage) {
    if (key) {
      markResponded(key);
      var card = reminderNodes[key];
      if (card && card.parentNode) { card.parentNode.removeChild(card); }
      delete reminderNodes[key];
    }
    if (els.reminders && !els.reminders.querySelector(".sub-remind-card")) {
      els.reminders.classList.remove("is-open");
    }
    if (action === "cancel") {
      openTip(backendMessage);
      if (state.opened) { loadItems(true).then(renderList); }
    } else {
      toast(backendMessage || "已记录，本次扣费不再提醒");
    }
  }

  function fallbackNotify(text) {
    try { new Notification("智汇账 · 订阅扣款提醒", { body: text, tag: "zhz-sub" }); } catch (e) { /* 无权限仅站内提醒 */ }
  }

  function showNotification(text, id) {
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.ready && navigator.serviceWorker.ready.then) {
        navigator.serviceWorker.ready.then(function (reg) {
          if (reg && typeof reg.showNotification === "function") {
            var p = reg.showNotification("智汇账 · 订阅扣款提醒", {
              body: text,
              tag: "zhz-sub-" + id,
              icon: "/static/images/logo-main.png?v=0.16.57",
              data: { subscriptionId: id }
            });
            if (p && p.catch) { p.catch(function () { fallbackNotify(text); }); }
          } else { fallbackNotify(text); }
        }).catch(function () { fallbackNotify(text); });
      } else { fallbackNotify(text); }
    } catch (e) { fallbackNotify(text); }
  }

  /* 权限只申请一次；无权限就只用站内提醒卡，不反复弹权限请求。 */
  function maybeNotify(text, id) {
    try {
      if (typeof Notification === "undefined") { return; }
      var asked = sessionGet(NOTIFY_KEY) === "1";
      if (Notification.permission === "default" && !asked) {
        sessionSet(NOTIFY_KEY, "1");
        var result = Notification.requestPermission();
        if (result && typeof result.then === "function") {
          result.then(function (perm) { if (perm === "granted") { showNotification(text, id); } });
        }
        return;
      }
      if (Notification.permission === "granted") { showNotification(text, id); }
    } catch (e) { /* 浏览器不支持通知：站内提醒已足够 */ }
  }

  var lastCheckAt = 0;

  function runCheck() {
    if (!hasToken() || state.checking) { return Promise.resolve(null); }
    state.checking = true;
    lastCheckAt = Date.now();
    return api("/api/subscriptions/check-due", "POST", {})
      .then(function (data) {
        var list = (data && Array.isArray(data.reminders)) ? data.reminders : [];
        list.forEach(presentReminder);
        var charged = (data && Array.isArray(data.debited)) ? data.debited
          : ((data && Array.isArray(data.charged)) ? data.charged : []);
        if (charged.length) {
          var total = 0;
          charged.forEach(function (row) {
            var n = Number(row && row.amount);
            if (isFinite(n)) { total += n; }
          });
          toast(charged.length === 1
            ? "已扣款 " + cash(total) + "，已生成账单"
            : "已扣款 " + charged.length + " 笔（合计 " + cash(total) + "），已生成账单");
        }
        return data;
      })
      .catch(function () { return null; })
      .then(function (data) { state.checking = false; return data; });
  }

  function scheduleCheck(delay) {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(runCheck, typeof delay === "number" ? delay : 140);
  }

  /* ==================== 初始化与事件挂载 ==================== */

  function bindGlobalEvents() {
    window.addEventListener("pageshow", function () { scheduleCheck(120); });
    window.addEventListener("hashchange", function () { scheduleCheck(120); });
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) { scheduleCheck(120); }
    });
    document.addEventListener("zh:data-refresh", function () { scheduleCheck(180); });
    // 切页：侧栏与移动端底栏都带 data-page，捕获阶段监听，不修改 script.js
    // v0.16.62：切页改为 45s 节流（桌面每次切页都打一次 POST /api/subscriptions/check-due，
    // 既拖慢切页又没必要——订阅是否到期不因切页变化）。pageshow / 可见性变化 /
    // zh:data-refresh 仍立即检查，不受节流影响。
    document.addEventListener("click", function (e) {
      var pageTab = e.target && e.target.closest ? e.target.closest("[data-page], .mtab-item") : null;
      if (pageTab && Date.now() - lastCheckAt > 45000) { scheduleCheck(160); }
    }, true);
    window.addEventListener("storage", function (e) {
      if (e && e.key === "ai_accounting_token") { scheduleCheck(200); }
    });
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") { return; }
      if (els.tip && els.tip.classList.contains("is-open")) { closeTip(); return; }
      // 提醒卡不可被 Esc 关掉：不响应不消失
      if (state.opened && !(els.reminders && els.reminders.classList.contains("is-open"))) { closeManager(); }
    });
  }

  function init() {
    try { injectEntryCard(); } catch (e) { /* 入口注入失败不应阻断其他模块 */ }
    buildOverlays();
    bindGlobalEvents();
    if (hasToken()) {
      loadItems(true);
      scheduleCheck(260);
    }
  }

  /* 供 CDP 验收调用的只读/受控入口，不影响普通用户交互 */
  window.ZhzSub = {
    version: VER,
    open: openManager,
    close: closeManager,
    check: runCheck,
    reminders: function () { return Object.keys(reminderNodes); },
    responded: function () { return responded.slice(); },
    items: function () { return state.items.slice(); },
    _reset: function () {
      responded.length = 0;
      try { sessionStorage.removeItem(RESP_KEY); sessionStorage.removeItem(NOTIFY_KEY); } catch (e) {}
      Object.keys(reminderNodes).forEach(function (k) {
        var node = reminderNodes[k];
        if (node && node.parentNode) { node.parentNode.removeChild(node); }
        delete reminderNodes[k];
      });
      if (els.reminders) { els.reminders.classList.remove("is-open"); }
      if (els.tip) { els.tip.classList.remove("is-open"); }
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
