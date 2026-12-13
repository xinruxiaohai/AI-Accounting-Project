/* 智汇账 · v0.16.24（E1）账户管理 / 三类型账户表单
 * ------------------------------------------------------------------
 * 独立文件：只动态注入 UI，不改模板账户卡片 DOM、不改资产 hero。
 * 依赖：auth-v012.js 已包装 window.fetch（自动带 Authorization）。
 * 文件边界：本文件只读 script.js 的全局 loadAccounts / toast / state，不写它们。
 *
 * 后端契约（Z1）：
 *   GET  /api/accounts                    -> {accounts:[...], groups:[...], group_names:[...]}
 *   POST /api/accounts                    -> account
 *   PUT  /api/accounts/<name>             -> account（支持 new_name / balance / group_name / type）
 *   DELETE /api/accounts/<name>           -> {deleted}
 *   PUT  /api/accounts/order              -> {ok:true} body {names:[...]}
 *
 * 三类型字段（设计文档，兼容多别名读取）：
 *   account_kind / account_type : normal | credit | family
 *   credit_limit / bill_day / repay_day / monthly_limit / used_this_month / giver
 *   balance：信贷账户存负数欠款，表单对用户输入取绝对值后取负。
 */
(function () {
  "use strict";

  var FOOTER_ID = "account-manager-footer";
  var MGMT_ID = "account-manager-modal";
  var FORM_ID = "account-form-modal";
  var COLORS = [
    "#2563eb", "#7c3aed", "#db2777", "#dc2626",
    "#ea580c", "#059669", "#0891b2", "#475569"
  ];
  var DEFAULT_GROUP_NAMES = ["资金账户", "储蓄账户", "投资账户"];
  var KIND_TEXT = {
    normal: "普通账户",
    credit: "信贷账户",
    family: "亲情账户"
  };

  // 余额提示三态：普通账户计入净资产，不能显示成亲情账户的「不计入」文案（N1 兜底验收发现的误导）
  function balanceHint(kind) {
    if (kind === "credit") return "填欠款正数，保存后按负债计入净资产";
    if (kind === "family") return "亲情账户余额仅作记账参考，不计入净资产";
    return "该余额会计入净资产";
  }

  var state = {
    accounts: [],
    groupNames: DEFAULT_GROUP_NAMES.slice(),
    mgmtOpen: false,
    mgmtEdit: null, // {type:'rename'|'balance', name:''}
    formMode: "create",
    editName: "",
    editAccount: null,
    kind: "normal",
    color: COLORS[0],
    draft: {},
    loading: false
  };

  function $(id) { return document.getElementById(id); }
  function q(sel, root) { return (root || document).querySelector(sel); }
  function qa(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function numOr(value, fallback) {
    var n = Number(value);
    return isFinite(n) ? n : fallback;
  }

  function money(value) {
    var n = numOr(value, 0);
    return "¥" + n.toFixed(2);
  }

  function dayOr(value, fallback) {
    var n = parseInt(value, 10);
    return isFinite(n) && n >= 1 && n <= 28 ? n : fallback;
  }

  function clampDay(value) {
    return Math.max(1, Math.min(28, dayOr(value, 1)));
  }

  function shade(hex, amount) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ""));
    if (!m) return "#1d4ed8";
    var n = parseInt(m[1], 16);
    var r = Math.max(0, Math.min(255, ((n >> 16) & 255) + amount));
    var g = Math.max(0, Math.min(255, ((n >> 8) & 255) + amount));
    var b = Math.max(0, Math.min(255, (n & 255) + amount));
    return "#" + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
  }

  function accountKind(account) {
    if (!account) return "normal";
    var kind = account.account_kind || account.account_type || account.kind;
    if (kind === "credit" || kind === "family") return kind;
    return "normal";
  }

  function kindLabel(account) {
    var kind = accountKind(account);
    var label = KIND_TEXT[kind];
    if (account && account.type === "investment") label += " · 投资";
    return label;
  }

  function currentUid() {
    try {
      var user = JSON.parse(localStorage.getItem("ai_accounting_user") || "null");
      if (user && (user.uid || user.id)) return String(user.uid || user.id);
    } catch (e) { /* ignore */ }
    try {
      var token = localStorage.getItem("ai_accounting_token") || "";
      var part = token.split(".")[1];
      if (part) {
        var payload = JSON.parse(decodeURIComponent(escape(window.atob(part.replace(/-/g, "+").replace(/_/g, "/")))));
        if (payload && (payload.uid || payload.sub || payload.user_id)) {
          return String(payload.uid || payload.sub || payload.user_id);
        }
      }
    } catch (e) { /* ignore */ }
    return "anon";
  }

  function colorStoreKey() {
    return "zhz_account_colors_v024_uid_" + currentUid();
  }

  function readColorStore() {
    try {
      var raw = localStorage.getItem(colorStoreKey());
      var obj = raw ? JSON.parse(raw) : null;
      return obj && typeof obj === "object" ? obj : {};
    } catch (e) { return {}; }
  }

  function writeColorStore(store) {
    try { localStorage.setItem(colorStoreKey(), JSON.stringify(store)); }
    catch (e) { /* 隐私模式下静默降级 */ }
  }

  function getSavedColor(name) {
    var store = readColorStore();
    return store[name] || "";
  }

  function setSavedColor(name, color) {
    if (!name) return;
    var store = readColorStore();
    store[name] = color;
    writeColorStore(store);
  }

  function applySavedColors() {
    qa("#account-groups .account-row").forEach(function (row) {
      var name = row.getAttribute("data-account");
      var color = name ? getSavedColor(name) : "";
      var icon = row.querySelector(".account-row-icon");
      if (!icon) return;
      if (color) {
        icon.style.setProperty("--amf-color", color);
        icon.classList.add("amf-tinted");
      } else {
        icon.style.removeProperty("--amf-color");
        icon.classList.remove("amf-tinted");
      }
    });
  }

  function notify(message, type) {
    try {
      if (typeof window.toast === "function") { window.toast(message, type || "info"); return; }
    } catch (e) { /* ignore */ }
    try { window.alert(message); } catch (e) { /* ignore */ }
  }

  async function fetchJson(path, options) {
    var response = await window.fetch(path, options);
    var data = null;
    try { data = await response.json(); } catch (e) { data = null; }
    if (!response.ok) {
      var error = new Error((data && data.error) || ("请求失败（HTTP " + response.status + "）"));
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function jsonOptions(method, body) {
    return {
      method: method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    };
  }

  async function loadAccounts() {
    var data = await fetchJson("/api/accounts");
    state.accounts = Array.isArray(data.accounts) ? data.accounts : [];
    state.groupNames = Array.isArray(data.group_names) && data.group_names.length
      ? data.group_names : DEFAULT_GROUP_NAMES.slice();
    return data;
  }

  // 调宿主 script.js 的 loadAccounts 刷新账户列表；失败也不影响本模块自身的列表。
  async function refreshAll() {
    try { await loadAccounts(); } catch (e) { /* 由调用方提示 */ }
    try {
      if (typeof window.loadAccounts === "function") {
        var result = window.loadAccounts();
        if (result && typeof result.then === "function") await result;
      }
    } catch (e) { /* ignore */ }
    window.setTimeout(applySavedColors, 0);
  }

  function findAccount(name) {
    if (!name) return null;
    var fromHost = window.state && Array.isArray(window.state.accounts) ? window.state.accounts : [];
    var list = fromHost.length ? fromHost : state.accounts;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].name === name) return list[i];
    }
    return null;
  }

  /* ==================== 一、列表底部两个按钮 ==================== */

  function injectFooter() {
    var box = $("account-groups");
    if (!box || $(FOOTER_ID)) return false;
    var footer = document.createElement("div");
    footer.id = FOOTER_ID;
    footer.className = "am-footer";
    footer.innerHTML =
      '<button type="button" class="am-footer-btn am-footer-add" id="am-footer-add" ' +
      'title="新增账户" aria-label="新增账户">＋</button>' +
      '<button type="button" class="am-footer-btn am-footer-settings" id="am-footer-settings" ' +
      'title="账户管理" aria-label="账户管理">设置</button>';
    box.parentNode.insertBefore(footer, box.nextSibling);

    $("am-footer-add").addEventListener("click", function () { openForm("create"); });
    $("am-footer-settings").addEventListener("click", function () { openManagement(); });
    return true;
  }

  /* ==================== 二、账户管理窗口 ==================== */

  function ensureManagementModal() {
    if ($(MGMT_ID)) return $(MGMT_ID);
    var modal = document.createElement("div");
    modal.id = MGMT_ID;
    modal.className = "amm-modal";
    modal.hidden = true;
    modal.innerHTML =
      '<div class="amm-backdrop" data-mm-close="1"></div>' +
      '<section class="amm-dialog" role="dialog" aria-modal="true" aria-labelledby="amm-title">' +
        '<header class="amm-head">' +
          '<div><h2 id="amm-title">账户管理</h2>' +
          '<p class="amm-sub">重命名 / 改余额 / 删除 / 排序（账单会保留）</p></div>' +
          '<button type="button" class="amm-close" data-mm-close="1" aria-label="关闭">×</button>' +
        '</header>' +
        '<div class="amm-body" id="amm-body"></div>' +
        '<footer class="amm-foot">' +
          '<span class="amm-foot-hint">上移 / 下移会同步到资产页账户顺序</span>' +
          '<button type="button" class="amm-refresh" data-mm-action="refresh">刷新</button>' +
        '</footer>' +
      '</section>';
    document.body.appendChild(modal);

    modal.addEventListener("click", function (event) {
      if (event.target.closest("[data-mm-close]")) {
        closeManagement();
        return;
      }
      var btn = event.target.closest("[data-mm-action]");
      if (!btn) return;
      handleManagementAction(btn.getAttribute("data-mm-action"), btn.getAttribute("data-mm-name"));
    });
    return modal;
  }

  function openManagement() {
    var modal = ensureManagementModal();
    state.mgmtOpen = true;
    state.mgmtEdit = null;
    modal.hidden = false;
    document.body.classList.add("amm-modal-open");
    renderManagement();
    loadAccounts().then(function () {
      if (state.mgmtOpen) renderManagement();
    }).catch(function (error) {
      notify(error.message, "error");
      if (state.mgmtOpen) renderManagement("加载失败：" + error.message);
    });
  }

  function closeManagement() {
    var modal = $(MGMT_ID);
    if (modal) modal.hidden = true;
    state.mgmtOpen = false;
    state.mgmtEdit = null;
    document.body.classList.remove("amm-modal-open");
  }

  function mgmtBalanceText(account) {
    var kind = accountKind(account);
    var balance = numOr(account.balance, 0);
    if (kind === "credit") return "欠款 " + money(Math.abs(balance));
    if (kind === "family") {
      return "已用 " + money(account.used_this_month) + " / " + money(account.monthly_limit || 3000);
    }
    return money(balance);
  }

  function renderManagement(errorText) {
    var body = $("amm-body");
    if (!body) return;
    if (errorText) {
      body.innerHTML = '<div class="amm-empty amm-error">' + esc(errorText) + "</div>";
      return;
    }
    if (!state.accounts.length) {
      body.innerHTML = '<div class="amm-empty">还没有账户。先点下面的「＋」建一个吧。</div>';
      return;
    }

    body.innerHTML = state.accounts.map(function (account, index) {
      var name = account.name;
      var editing = state.mgmtEdit && state.mgmtEdit.name === name;
      var nameCell = editing && state.mgmtEdit.type === "rename"
        ? '<input class="amm-inline-input" data-mm-inline="rename" maxlength="30" value="' + esc(name) + '" aria-label="新账户名">'
        : '<span class="amm-name">' + esc(name) + "</span>";
      var balanceCell = editing && state.mgmtEdit.type === "balance"
        ? '<input class="amm-inline-input" type="number" step="0.01" data-mm-inline="balance" value="' +
          esc(accountKind(account) === "credit" ? Math.abs(numOr(account.balance, 0)).toFixed(2) : numOr(account.balance, 0).toFixed(2)) +
          '" aria-label="新余额">'
        : '<span class="amm-balance">' + esc(mgmtBalanceText(account)) + "</span>";
      var badge = '<span class="amm-kind amm-kind-' + accountKind(account) + '">' + esc(kindLabel(account)) + "</span>";
      var actions = editing
        ? '<button type="button" class="amm-act amm-act-primary" data-mm-action="inline-save" data-mm-name="' + esc(name) + '">保存</button>' +
          '<button type="button" class="amm-act" data-mm-action="inline-cancel">取消</button>'
        : '<button type="button" class="amm-act" data-mm-action="rename" data-mm-name="' + esc(name) + '" title="重命名" aria-label="重命名 ' + esc(name) + '">✎</button>' +
          '<button type="button" class="amm-act" data-mm-action="balance" data-mm-name="' + esc(name) + '" title="改余额" aria-label="改余额 ' + esc(name) + '">¥</button>' +
          '<button type="button" class="amm-act" data-mm-action="up" data-mm-name="' + esc(name) + '" title="上移" aria-label="上移 ' + esc(name) + '"' + (index === 0 ? " disabled" : "") + '>↑</button>' +
          '<button type="button" class="amm-act" data-mm-action="down" data-mm-name="' + esc(name) + '" title="下移" aria-label="下移 ' + esc(name) + '"' + (index === state.accounts.length - 1 ? " disabled" : "") + '>↓</button>' +
          '<button type="button" class="amm-act amm-act-danger" data-mm-action="delete" data-mm-name="' + esc(name) + '" title="删除" aria-label="删除 ' + esc(name) + '">×</button>';
      return (
        '<div class="amm-row' + (editing ? " is-editing" : "") + '" data-mm-row="' + esc(name) + '">' +
          '<div class="amm-cell amm-cell-name">' + nameCell + badge + "</div>" +
          '<div class="amm-cell amm-cell-balance">' + balanceCell + "</div>" +
          '<div class="amm-cell amm-cell-group">' + esc(account.group_name || "资金账户") + "</div>" +
          '<div class="amm-cell amm-cell-actions">' + actions + "</div>" +
        "</div>"
      );
    }).join("");
  }

  async function handleManagementAction(action, name) {
    if (action === "refresh") {
      try {
        await loadAccounts();
        renderManagement();
        notify("账户列表已刷新", "success");
      } catch (error) { notify(error.message, "error"); }
      return;
    }
    if (action === "inline-cancel") {
      state.mgmtEdit = null;
      renderManagement();
      return;
    }
    if (action === "rename" || action === "balance") {
      state.mgmtEdit = { type: action, name: name };
      renderManagement();
      var input = q('[data-mm-inline="' + action + '"]', $(MGMT_ID));
      if (input) { input.focus(); input.select(); }
      return;
    }
    if (action === "inline-save") {
      var edit = state.mgmtEdit;
      if (!edit) return;
      var inputEl = q('[data-mm-inline="' + edit.type + '"]', $(MGMT_ID));
      if (!inputEl) return;
      var value = String(inputEl.value || "").trim();
      if (!value) { notify("请输入有效值", "error"); return; }
      try {
        if (edit.type === "rename") {
          await fetchJson("/api/accounts/" + encodeURIComponent(edit.name), jsonOptions("PUT", { new_name: value }));
          setSavedColor(value, getSavedColor(edit.name));
        } else {
          var amount = Number(value);
          if (!isFinite(amount)) { notify("余额必须是数字", "error"); return; }
          var target = findAccount(edit.name);
          if (target && accountKind(target) === "credit") amount = -Math.abs(amount);
          await fetchJson("/api/accounts/" + encodeURIComponent(edit.name), jsonOptions("PUT", { balance: amount }));
        }
        state.mgmtEdit = null;
        await refreshAll();
        renderManagement();
        notify("已保存", "success");
      } catch (error) { notify(error.message, "error"); }
      return;
    }
    if (action === "delete") {
      if (!window.confirm("删除账户？账单会保留但不能再选")) return;
      try {
        await fetchJson("/api/accounts/" + encodeURIComponent(name), { method: "DELETE" });
        await refreshAll();
        renderManagement();
        notify("账户已删除，历史账单仍保留", "success");
      } catch (error) { notify(error.message, "error"); }
      return;
    }
    if (action === "up" || action === "down") {
      var names = state.accounts.map(function (item) { return item.name; });
      var index = names.indexOf(name);
      var next = action === "up" ? index - 1 : index + 1;
      if (index < 0 || next < 0 || next >= names.length) return;
      var temp = names[index];
      names[index] = names[next];
      names[next] = temp;
      try {
        await fetchJson("/api/accounts/order", jsonOptions("PUT", { names: names }));
        await refreshAll();
        renderManagement();
        notify("顺序已更新", "success");
      } catch (error) { notify(error.message, "error"); }
    }
  }

  /* ==================== 三、创建 / 编辑表单 ==================== */

  function ensureFormModal() {
    if ($(FORM_ID)) return $(FORM_ID);
    var modal = document.createElement("div");
    modal.id = FORM_ID;
    modal.className = "amf-modal";
    modal.hidden = true;
    modal.innerHTML =
      '<div class="amf-backdrop" data-f-close="1"></div>' +
      '<section class="amf-dialog" role="dialog" aria-modal="true" aria-labelledby="amf-title">' +
        '<header class="amf-head">' +
          '<button type="button" class="amf-back" data-f-close="1" aria-label="返回">‹</button>' +
          '<h2 id="amf-title">创建账户</h2>' +
          '<button type="button" class="amf-head-save" data-f-action="save">保存</button>' +
        '</header>' +
        '<div class="amf-body" id="amf-body"></div>' +
        '<footer class="amf-foot">' +
          '<button type="button" class="amf-primary" data-f-action="save" id="amf-primary-btn">创建</button>' +
        '</footer>' +
      '</section>';
    document.body.appendChild(modal);

    modal.addEventListener("click", function (event) {
      if (event.target.closest("[data-f-close]")) { closeForm(); return; }
      var colorBtn = event.target.closest("[data-f-color]");
      if (colorBtn) {
        state.color = colorBtn.getAttribute("data-f-color");
        updatePreview();
        qa("[data-f-color]", modal).forEach(function (btn) {
          btn.classList.toggle("is-active", btn.getAttribute("data-f-color") === state.color);
        });
        return;
      }
      var kindBtn = event.target.closest("[data-f-kind]");
      if (kindBtn) {
        captureDraft();
        state.kind = kindBtn.getAttribute("data-f-kind");
        qa("[data-f-kind]", modal).forEach(function (btn) {
          var active = btn.getAttribute("data-f-kind") === state.kind;
          btn.classList.toggle("is-active", active);
          btn.setAttribute("aria-pressed", active ? "true" : "false");
        });
        var balanceLabel = q('#amf-balance', modal);
        if (balanceLabel && balanceLabel.parentNode) {
          var label = balanceLabel.parentNode.querySelector("label");
          if (label) label.textContent = state.kind === "credit" ? "欠款金额" : "余额";
          // 提示文字同步跟随三态，避免切到普通账户仍显示亲情文案
          var hint = balanceLabel.parentNode.querySelector(".amf-row-hint");
          if (hint) hint.textContent = balanceHint(state.kind);
        }
        renderKindFields();
        restoreDraft();
        updateSummaries();
        return;
      }
      var actionBtn = event.target.closest("[data-f-action]");
      if (actionBtn && actionBtn.getAttribute("data-f-action") === "save") saveForm();
    });

    modal.addEventListener("input", function (event) {
      var id = event.target.id;
      if (id === "amf-balance" || id === "amf-credit-limit" ||
          id === "amf-monthly-limit" || id === "amf-used") {
        updateSummaries();
      }
    });
    return modal;
  }

  function openForm(mode, account) {
    var modal = ensureFormModal();
    state.formMode = mode;
    state.editAccount = account || null;
    state.editName = account ? account.name : "";
    state.kind = accountKind(account);
    state.color = (account && account.color) || getSavedColor(state.editName) || COLORS[0];
    state.draft = {};

    $("amf-title").textContent = mode === "edit" ? "编辑账户" : "创建账户";
    $("amf-primary-btn").textContent = mode === "edit" ? "保存" : "创建";

    loadAccounts().catch(function (error) { notify(error.message, "error"); });
    renderForm();
    modal.hidden = false;
    document.body.classList.add("amf-modal-open");
    window.setTimeout(function () {
      var input = $("amf-name");
      if (input) input.focus();
    }, 40);
  }

  function closeForm() {
    var modal = $(FORM_ID);
    if (modal) modal.hidden = true;
    document.body.classList.remove("amf-modal-open");
  }

  function renderForm() {
    var body = $("amf-body");
    if (!body) return;
    var account = state.editAccount || {};
    var groups = state.groupNames.length ? state.groupNames : DEFAULT_GROUP_NAMES;
    var group = account.group_name || DEFAULT_GROUP_NAMES[0];
    var balance = accountKind(account) === "credit"
      ? Math.abs(numOr(account.balance, 0)).toFixed(2)
      : numOr(account.balance, 0).toFixed(2);

    var groupOptions = groups.map(function (item) {
      return '<option value="' + esc(item) + '"' + (item === group ? " selected" : "") + ">" + esc(item) + "</option>";
    }).join("");

    var colorBlocks = COLORS.map(function (color) {
      return '<button type="button" class="amf-color' + (color === state.color ? " is-active" : "") +
        '" data-f-color="' + color + '" style="--swatch:' + color + '" aria-label="选择颜色 ' + color + '"></button>';
    }).join("");

    var kindButtons = ["normal", "credit", "family"].map(function (kind) {
      return '<button type="button" class="amf-kind-btn' + (kind === state.kind ? " is-active" : "") +
        '" data-f-kind="' + kind + '" aria-pressed="' + (kind === state.kind ? "true" : "false") + '">' +
        '<span class="amf-kind-ico">' + (kind === "normal" ? "¥" : kind === "credit" ? "卡" : "亲") + "</span>" +
        "<span>" + KIND_TEXT[kind] + "</span></button>";
    }).join("");

    body.innerHTML =
      '<div class="amf-preview" id="amf-preview">' +
        '<div class="amf-preview-top">' +
          '<span class="amf-preview-icon">🧧</span>' +
          '<div class="amf-preview-meta"><span class="amf-preview-title">账户预览</span>' +
          '<span class="amf-preview-sub">选个颜色，记账时一眼认出它</span></div>' +
        '</div>' +
        '<div class="amf-colors">' + colorBlocks + "</div>" +
        '<label class="amf-cardno">输入卡号（选填）<span aria-hidden="true">✎</span>' +
          '<input type="text" id="amf-card" maxlength="32" autocomplete="off" placeholder="例如 6222 **** 1234" value="' +
          esc(account.card_no || account.cardNo || "") + '"></label>' +
      '</div>' +
      '<div class="amf-section">' +
        '<h3 class="amf-section-title">基本信息</h3>' +
        '<div class="amf-row"><label for="amf-name">账户名称</label>' +
          '<input type="text" id="amf-name" maxlength="30" autocomplete="off" value="' + esc(account.name || "") + '"></div>' +
        '<div class="amf-row"><label for="amf-group">分组</label>' +
          '<select id="amf-group">' + groupOptions + "</select></div>" +
        '<div class="amf-row"><label for="amf-currency">币种</label>' +
          '<input type="text" id="amf-currency" value="CNY" readonly aria-label="币种 CNY"></div>' +
        '<div class="amf-row"><label for="amf-balance">' + (state.kind === "credit" ? "欠款金额" : "余额") + "</label>" +
          '<input type="number" id="amf-balance" step="0.01" value="' + esc(balance) + '">' +
          '<span class="amf-row-hint">' + balanceHint(state.kind) + "</span></div>" +
        '<div class="amf-kind-wrap"><span class="amf-label">账户类型</span>' +
          '<div class="amf-kind-grid">' + kindButtons + "</div></div>" +
      '</div>' +
      '<div id="amf-kind-fields"></div>' +
      '<div class="amf-section">' +
        '<h3 class="amf-section-title">账期设置</h3>' +
        '<div class="amf-row"><label for="amf-cycle-day">账期开始日</label>' +
          '<select id="amf-cycle-day">' + dayOptions(account.cycle_day || account.statement_day || 1) + "</select>" +
          '<span class="amf-row-hint">每月从这一天开始计账，支持 1–28 日</span></div>' +
      '</div>' +
      '<details class="amf-more">' +
        '<summary>更多设置 <span aria-hidden="true">⌄</span></summary>' +
        '<div class="amf-more-body">' +
          '<div class="amf-row"><label for="amf-note">备注（仅本机保存）</label>' +
            '<input type="text" id="amf-note" maxlength="60" placeholder="写点只有自己看得见的说明" value="' + esc(readNote(state.editName)) + '"></div>' +
          '<p class="amf-tip">改名后，原账户名下的历史账单不会消失；删除账户会先二次确认。</p>' +
        '</div>' +
      '</details>' +
      '<div class="amf-error" id="amf-error" role="alert" hidden></div>';

    updatePreview();
    renderKindFields();
    updateSummaries();
  }

  function dayOptions(selected) {
    var day = clampDay(selected);
    var html = "";
    for (var i = 1; i <= 28; i++) {
      html += '<option value="' + i + '"' + (i === day ? " selected" : "") + ">" + i + " 日</option>";
    }
    return html;
  }

  function renderKindFields() {
    var host = $("amf-kind-fields");
    if (!host) return;
    var account = state.editAccount || {};
    var html = "";
    if (state.kind === "credit") {
      html =
        '<div class="amf-section amf-kind-section">' +
          '<h3 class="amf-section-title">信贷账户设置</h3>' +
          '<div class="amf-row"><label for="amf-credit-limit">信用额度</label>' +
            '<input type="number" id="amf-credit-limit" step="0.01" min="0.01" placeholder="例如 50000" value="' +
            esc(account.credit_limit ? Number(account.credit_limit).toFixed(2) : "") + '"></div>' +
          '<div class="amf-row"><label for="amf-bill-day">账单日</label>' +
            '<select id="amf-bill-day">' + dayOptions(account.bill_day || 5) + "</select></div>" +
          '<div class="amf-row"><label for="amf-repay-day">还款日</label>' +
            '<select id="amf-repay-day">' + dayOptions(account.repay_day || 20) + "</select></div>" +
          '<div class="amf-summary amf-summary-credit" id="amf-credit-summary"></div>' +
          '<p class="amf-tip">欠款按负债计入净资产；还款后额度恢复，账单日 / 还款日仅支持 1–28 日。</p>' +
        '</div>';
    } else if (state.kind === "family") {
      html =
        '<div class="amf-section amf-kind-section">' +
          '<h3 class="amf-section-title">亲情账户设置</h3>' +
          '<div class="amf-row"><label for="amf-giver">赠卡人（选填）</label>' +
            '<input type="text" id="amf-giver" maxlength="30" placeholder="例如 妈妈" value="' + esc(account.giver || "") + '"></div>' +
          '<div class="amf-row"><label for="amf-monthly-limit">每月额度</label>' +
            '<input type="number" id="amf-monthly-limit" step="0.01" min="0.01" value="' +
            esc(account.monthly_limit ? Number(account.monthly_limit).toFixed(2) : "3000.00") + '"></div>' +
          '<div class="amf-row"><label for="amf-used">本月已用</label>' +
            '<input type="number" id="amf-used" step="0.01" min="0" value="' +
            esc(numOr(account.used_this_month, 0).toFixed(2)) + '"></div>' +
          '<div class="amf-summary amf-summary-family" id="amf-family-summary"></div>' +
          '<p class="amf-tip">亲情账户每月自动恢复，无需还款；退款由用户自行记账调整已用额度。</p>' +
        '</div>';
    } else {
      html =
        '<div class="amf-section amf-kind-section">' +
          '<div class="amf-summary amf-summary-normal">' +
            '<span class="amf-summary-value">自有资金 · 余额计入净资产</span>' +
            '<span class="amf-summary-hint">收支会直接改变账户余额，行为与原有账户一致。</span>' +
          '</div>' +
        '</div>';
    }
    host.innerHTML = html;
  }

  function captureDraft() {
    var ids = ["amf-name", "amf-group", "amf-card", "amf-balance", "amf-credit-limit",
      "amf-bill-day", "amf-repay-day", "amf-giver", "amf-monthly-limit", "amf-used",
      "amf-cycle-day", "amf-note"];
    ids.forEach(function (id) {
      var el = $(id);
      if (el) state.draft[id] = el.value;
    });
  }

  function restoreDraft() {
    var ids = ["amf-balance", "amf-credit-limit", "amf-giver", "amf-monthly-limit", "amf-used", "amf-card", "amf-note"];
    ids.forEach(function (id) {
      var el = $(id);
      if (el && state.draft[id] != null) el.value = state.draft[id];
    });
    ["amf-group", "amf-bill-day", "amf-repay-day", "amf-cycle-day"].forEach(function (id) {
      var el = $(id);
      if (el && state.draft[id] != null) el.value = state.draft[id];
    });
  }

  function updatePreview() {
    var preview = $("amf-preview");
    if (!preview) return;
    preview.style.background = "linear-gradient(135deg," + shade(state.color, 18) + " 0%," +
      state.color + " 52%," + shade(state.color, -36) + " 100%)";
  }

  function updateSummaries() {
    var creditHost = $("amf-credit-summary");
    if (creditHost) {
      var limit = numOr($("amf-credit-limit") && $("amf-credit-limit").value, 0);
      var debt = Math.abs(numOr($("amf-balance") && $("amf-balance").value, 0));
      var available = Math.max(0, limit - debt);
      var billDay = $("amf-bill-day") ? dayOr($("amf-bill-day").value, 1) : 1;
      var repayDay = $("amf-repay-day") ? dayOr($("amf-repay-day").value, 20) : 20;
      creditHost.innerHTML =
        '<div class="amf-summary-line"><span>欠款 / 额度</span><strong>' + money(debt) + " / " + money(limit) + "</strong></div>" +
        '<div class="amf-summary-line"><span>可用额度</span><strong class="' + (debt > limit ? "is-warn" : "") + '">' + money(available) + "</strong></div>" +
        '<div class="amf-summary-line"><span>账单日 / 还款日</span><strong>' + billDay + " 日 · " + repayDay + " 日</strong></div>" +
        (debt > limit ? '<div class="amf-warn">已超过信用额度，请核对欠款</div>' : "");
    }
    var familyHost = $("amf-family-summary");
    if (familyHost) {
      var monthly = numOr($("amf-monthly-limit") && $("amf-monthly-limit").value, 3000);
      var used = Math.max(0, numOr($("amf-used") && $("amf-used").value, 0));
      var pct = monthly > 0 ? Math.min(100, (used / monthly) * 100) : 100;
      familyHost.innerHTML =
        '<div class="amf-summary-line"><span>本月已用 / 额度</span><strong>' + money(used) + " / " + money(monthly) + "</strong></div>" +
        '<div class="amf-progress" role="progressbar" aria-valuenow="' + Math.round(pct) + '" aria-valuemin="0" aria-valuemax="100">' +
          '<span style="width:' + pct.toFixed(1) + '%"></span></div>' +
        '<span class="amf-no-net">不计入净资产</span>' +
        (used >= monthly && monthly > 0 ? '<div class="amf-warn">本月额度已用完</div>' : "");
    }
  }

  function showFormError(message) {
    var host = $("amf-error");
    if (!host) return;
    host.textContent = message;
    host.hidden = false;
  }

  function clearFormError() {
    var host = $("amf-error");
    if (host) { host.textContent = ""; host.hidden = true; }
  }

  function readNote(name) {
    try {
      var raw = localStorage.getItem("zhz_account_notes_v024_uid_" + currentUid());
      var obj = raw ? JSON.parse(raw) : null;
      return (obj && obj[name]) || "";
    } catch (e) { return ""; }
  }

  function writeNote(name, note) {
    try {
      var key = "zhz_account_notes_v024_uid_" + currentUid();
      var raw = localStorage.getItem(key);
      var obj = raw ? JSON.parse(raw) : {};
      if (note) obj[name] = note; else delete obj[name];
      localStorage.setItem(key, JSON.stringify(obj));
    } catch (e) { /* ignore */ }
  }

  function readFormValues() {
    function val(id) { var el = $(id); return el ? el.value : ""; }
    return {
      name: String(val("amf-name") || "").trim(),
      group_name: val("amf-group") || DEFAULT_GROUP_NAMES[0],
      card_no: String(val("amf-card") || "").trim(),
      balanceRaw: val("amf-balance"),
      cycle_day: dayOr(val("amf-cycle-day"), 1),
      credit_limit: val("amf-credit-limit"),
      bill_day: dayOr(val("amf-bill-day"), 1),
      repay_day: dayOr(val("amf-repay-day"), 20),
      giver: String(val("amf-giver") || "").trim(),
      monthly_limit: val("amf-monthly-limit"),
      used: val("amf-used"),
      note: String(val("amf-note") || "").trim()
    };
  }

  function validateForm(v) {
    if (!v.name) return "请输入账户名称";
    if (v.name.length > 30) return "账户名称不能超过 30 个字";
    var balance = Number(v.balanceRaw);
    if (v.balanceRaw === "" || !isFinite(balance)) return "请输入有效余额";
    if (state.kind === "credit") {
      var limit = Number(v.credit_limit);
      if (v.credit_limit === "" || !isFinite(limit) || limit <= 0) return "信用额度必须大于 0";
      if (!v.bill_day || v.bill_day < 1 || v.bill_day > 28) return "账单日只能是 1–28 日";
      if (!v.repay_day || v.repay_day < 1 || v.repay_day > 28) return "还款日只能是 1–28 日";
    }
    if (state.kind === "family") {
      var monthly = Number(v.monthly_limit);
      if (v.monthly_limit === "" || !isFinite(monthly) || monthly <= 0) return "每月额度必须大于 0";
      var used = Number(v.used || 0);
      if (!isFinite(used) || used < 0) return "本月已用不能为负数";
    }
    return "";
  }

  async function saveForm() {
    clearFormError();
    var values = readFormValues();
    var error = validateForm(values);
    if (error) { showFormError(error); notify(error, "error"); return; }

    var primary = $("amf-primary-btn");
    if (primary) { primary.disabled = true; primary.textContent = "保存中…"; }
    var balance = Number(values.balanceRaw);
    if (state.kind === "credit") balance = -Math.abs(balance);

    var payload = {
      name: values.name,
      group_name: values.group_name,
      balance: balance,
      type: (state.editAccount && state.editAccount.type) || "normal",
      currency: "CNY",
      card_no: values.card_no,
      color: state.color,
      cycle_day: values.cycle_day,
      statement_day: values.cycle_day,
      account_kind: state.kind,
      account_type: state.kind
    };
    if (state.kind === "credit") {
      payload.credit_limit = Number(values.credit_limit);
      payload.bill_day = values.bill_day;
      payload.repay_day = values.repay_day;
    } else if (state.kind === "family") {
      payload.giver = values.giver;
      payload.monthly_limit = Number(values.monthly_limit);
      payload.used_this_month = Number(values.used || 0);
    }

    try {
      if (state.formMode === "edit" && state.editName) {
        payload.new_name = values.name;
        await fetchJson("/api/accounts/" + encodeURIComponent(state.editName), jsonOptions("PUT", payload));
        if (state.editName !== values.name) setSavedColor(values.name, state.color);
      } else {
        await fetchJson("/api/accounts", jsonOptions("POST", payload));
      }
      setSavedColor(values.name, state.color);
      writeNote(values.name, values.note);
      closeForm();
      await refreshAll();
      notify(state.formMode === "edit" ? "账户已更新" : "账户已创建", "success");
    } catch (err) {
      showFormError(err.message || "保存失败");
      notify(err.message || "保存失败", "error");
    } finally {
      if (primary) { primary.disabled = false; primary.textContent = state.formMode === "edit" ? "保存" : "创建"; }
    }
  }

  /* ==================== 四、桌面/手机账户行交互分流 ==================== */
  // 断点与 style.css 的 (max-width:768px) / (min-width:769px) 一致；
  // 用 769px 避开 768 边界：桌面（>768px）绝不拦截账户行，交给 script.js 切账户。
  function isDesktopViewport() {
    if (window.matchMedia) return window.matchMedia("(min-width: 769px)").matches;
    return (window.innerWidth || 0) > 768;
  }

  // 统一编辑入口：保留既有行内编辑习惯，同时确保真正的编辑弹窗打开。
  function openAccountEdit(name) {
    if (!name) return;
    if (typeof window.startAccountEdit === "function") window.startAccountEdit(name);
    var modal = $(FORM_ID);
    if (!modal || modal.hidden) openForm("edit", findAccount(name) || { name: name });
  }

  function onRowClickCapture(event) {
    if (isDesktopViewport()) {
      // 桌面：行本身交给 script.js 的 selectAccount；铅笔按钮保留编辑入口。
      var editBtn = event.target.closest && event.target.closest("[data-edit-account]");
      if (editBtn) {
        var editName = editBtn.getAttribute("data-edit-account");
        if (editName) {
          openAccountEdit(editName);
          event.stopPropagation();
          event.preventDefault();
        }
      }
      return;
    }
    var box = $("account-groups");
    if (!box || !box.contains(event.target)) return;
    if (event.target.closest("[data-edit-account],[data-adjust-balance],[data-del-account]," +
        "[data-batch-account],.account-group-head,.account-edit-form,[data-mm-close],[data-f-close]")) {
      return; // 让 script.js 的行内编辑 / 快捷改余额 / 分组折叠照常工作
    }
    if (window.state && window.state.batchMode === "accounts") return;
    var row = event.target.closest(".account-row,.account-card");
    if (!row) return;
    var name = row.getAttribute("data-account");
    if (!name) return;
    event.stopPropagation();
    event.preventDefault();
    var account = findAccount(name) || { name: name };
    openForm("edit", account);
  }

  function onRowKeydownCapture(event) {
    if (isDesktopViewport()) return; // 桌面：键盘命中账户行同样交给 script.js 切账户
    if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") return;
    var row = event.target.closest && event.target.closest(".account-row,.account-card");
    if (!row || !$("account-groups").contains(row)) return;
    if (event.target.closest("[data-edit-account],[data-adjust-balance],[data-del-account],.account-group-head")) return;
    var name = row.getAttribute("data-account");
    if (!name) return;
    event.stopPropagation();
    event.preventDefault();
    openForm("edit", findAccount(name) || { name: name });
  }

  // script.js 的 state 是顶层 const，不挂 window；间接 eval 才能读到全局词法绑定。
  function currentDetailAccount() {
    try {
      var host = window.eval("typeof state !== 'undefined' && state ? state : null");
      if (host && host.detailAccount) return host.detailAccount;
    } catch (e) { /* ignore */ }
    var el = $("account-balance-name");
    var name = el && el.textContent ? String(el.textContent).trim() : "";
    return name && name !== "请选择账户" ? name : "";
  }

  // 桌面右侧余额卡空白处 = 编辑当前选中账户；手机端整段不生效（交互由 mobile 模块接管）。
  function onBalanceCardClickCapture(event) {
    if (!isDesktopViewport()) return;
    var card = $("account-balance-card");
    if (!card || card.hidden || !card.contains(event.target)) return;
    // 不抢「改余额」按钮及卡片内任何交互子元素
    if (event.target.closest &&
        event.target.closest("#account-balance-adjust,button,a,input,select,textarea,label")) return;
    var name = currentDetailAccount();
    if (!name) return;
    openAccountEdit(name);
  }

  function onGlobalKeydown(event) {
    if (event.key !== "Escape") return;
    if ($(FORM_ID) && !$(FORM_ID).hidden) { closeForm(); return; }
    if ($(MGMT_ID) && !$(MGMT_ID).hidden) closeManagement();
  }

  function init() {
    injectFooter();
    document.addEventListener("click", onRowClickCapture, true);
    document.addEventListener("click", onBalanceCardClickCapture, true);
    document.addEventListener("keydown", onRowKeydownCapture, true);
    document.addEventListener("keydown", onGlobalKeydown);
    loadAccounts().then(applySavedColors).catch(function () { /* 首屏加载失败不阻塞 UI */ });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  // 供验收脚本 / 其他模块只读调用，不改宿主全局状态。
  window.ZhzAccountManagerV024 = {
    openForm: openForm,
    openManagement: openManagement,
    reload: refreshAll,
    version: "0.16.24-E1"
  };
})();
