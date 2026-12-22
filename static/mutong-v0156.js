/* ==========================================================================
 * 智汇账 · v0.16 Phase 2「木桶补短板」前端脚本（mutong-v0156.js）
 *
 * 7 项功能：标签 / 预算 / 分账 / 分期 / 合并 / 首页卡片自定义 / 退款。
 *
 * 三条铁律（本文件所有实现都围绕这三条）：
 *   1. 不改既有骨架：不碰 script.js / style.css / motion-v0154，全部 UI 由本文件
 *      在运行时注入到既有卡片的既有位置，5 tab、资产四宫格、既有设计体系原样保留。
 *   2. 动效极克制：本文件不写任何动画，只做显隐与文字更新；CSS 侧只有颜色过渡。
 *   3. 优雅降级：后端接口未就绪（404 / 500 / 网络失败）时，UI 元素照常渲染，
 *      用空态与提示兜住，绝不白屏、绝不抛错打断 script.js 的主流程。
 *
 * 兼容：ES5 语法（var / function / 无箭头函数 / 无可选链），
 *      WebView2 与 Android WebView 均可直接运行；所有 DOM 操作都用 closest 兜底判断。
 * ========================================================================== */

(function () {
  "use strict";

  if (window.__mtcReady) {
    return;
  }
  window.__mtcReady = true;

  /* ======================================================================
   * 0. 基础工具
   * ====================================================================== */

  function $(id) {
    return document.getElementById(id);
  }

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function esc(value) {
    return String(value === undefined || value === null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function num(value) {
    var n = parseFloat(String(value === undefined || value === null ? "" : value).replace(/[^0-9.\-]/g, ""));
    return isFinite(n) ? n : 0;
  }

  function money(value) {
    var n = num(value);
    return "¥" + n.toFixed(2);
  }

  function clampPct(value) {
    var n = num(value);
    if (n < 0) {
      return 0;
    }
    return n > 100 ? 100 : n;
  }

  function safeColor(color) {
    var text = String(color || "").trim();
    return /^#[0-9a-fA-F]{3,8}$/.test(text) ? text : "#5b8def";
  }

  function attr(el, name) {
    return el && el.getAttribute ? el.getAttribute(name) : null;
  }

  function closest(el, selector) {
    if (!el) {
      return null;
    }
    if (el.closest) {
      return el.closest(selector);
    }
    var node = el;
    while (node && node.nodeType === 1) {
      if (node.matches && node.matches(selector)) {
        return node;
      }
      node = node.parentNode;
    }
    return null;
  }

  /** 当前自然月 period：YYYY-MM */
  function currentPeriod() {
    var now = new Date();
    var month = now.getMonth() + 1;
    return now.getFullYear() + "-" + (month < 10 ? "0" + month : month);
  }

  /** 极简 Toast：复用 #toast-stack 与 .toast-item 既有样式 */
  function toast(text, kind) {
    var stack = $("toast-stack");
    var message = String(text || "").trim();
    if (!stack || !message) {
      return;
    }
    var tone = kind === "error" ? "error" : kind === "warn" ? "warn" : "success";
    var item = document.createElement("div");
    item.className = "toast-item toast-" + tone;
    item.setAttribute("data-toast-kind", tone);
    item.setAttribute("role", tone === "error" ? "alert" : "status");
    item.textContent = message;
    stack.appendChild(item);
    window.setTimeout(function () {
      item.className = item.className + " show";
    }, 16);
    window.setTimeout(function () {
      if (item.parentNode) {
        item.parentNode.removeChild(item);
      }
    }, tone === "error" ? 3600 : 2400);
  }

  /* ======================================================================
   * 1. 请求封装（fetch 已被 auth-v012.js 包过一层，自动带 Bearer Token）
   * ====================================================================== */

  var TIMEOUT_MS = 10000;

  function request(path, options, timeoutMs) {
    var wait = Number(timeoutMs) || TIMEOUT_MS;
    var opts = {};
    if (options) {
      for (var key in options) {
        if (hasOwn(options, key)) {
          opts[key] = options[key];
        }
      }
    }
    var controller = null;
    var timer = null;
    if (window.AbortController) {
      controller = new window.AbortController();
      opts.signal = controller.signal;
      timer = window.setTimeout(function () {
        try {
          controller.abort();
        } catch (error) {
          /* 忽略 */
        }
      }, wait);
    }

    return window.fetch(path, opts).then(
      function (response) {
        if (timer) {
          window.clearTimeout(timer);
        }
        return response.json().then(
          function (data) {
            if (!response.ok) {
              var error = new Error((data && data.error) || "请求失败（HTTP " + response.status + "）");
              error.status = response.status;
              throw error;
            }
            return data;
          },
          function () {
            if (!response.ok) {
              var error = new Error("请求失败（HTTP " + response.status + "）");
              error.status = response.status;
              throw error;
            }
            return null;
          }
        );
      },
      function (error) {
        if (timer) {
          window.clearTimeout(timer);
        }
        if (error && error.name === "AbortError") {
          throw new Error("请求超时，请稍后重试");
        }
        if (error instanceof TypeError) {
          throw new Error("网络连接失败，请确认后端服务已启动");
        }
        throw error;
      }
    );
  }

  function jsonBody(method, body) {
    return {
      method: method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {})
    };
  }

  function getJSON(path) {
    return request(path, { method: "GET" });
  }

  function postJSON(path, body) {
    return request(path, jsonBody("POST", body));
  }

  function putJSON(path, body) {
    return request(path, jsonBody("PUT", body));
  }

  function delJSON(path) {
    return request(path, { method: "DELETE" });
  }

  /* ======================================================================
   * 2. 共享状态
   * ====================================================================== */

  var ST = {
    tags: [], // [{id,name,color}]
    tagsLoaded: false,
    // recordId -> {tags:[], tagsLoaded, inst:obj|null, instLoaded, refund:obj|null, refundLoaded, members:[], membersLoaded}
    meta: {},
    budget: null, // /api/budgets/status 的 status
    budgetInfo: null, // /api/budgets 的原始列表
    cards: [], // [{id,visible,order}]
    cardsLoaded: false,
    cardsDirty: false, // 编辑器中已有未保存改动：此时接口回包不再重绘，避免吞掉用户操作
    pending: null, // 记账表单里待落库的标签 / 分期
    editingId: 0,
    pendingRecordId: 0, // 点「保存」那一刻的编辑目标 id（弹窗关闭后 editingId 会清零）
    detailId: 0,
    baselineMaxId: 0,
    combined: {}, // 仅本会话的合并标记
    contacts: null,
    categories: null,
    enriching: false,
    suppressObserver: false
  };

  // 首页卡片的可管理清单。注意：后端白名单只认这 6 个 id（DEFAULT_HOME_CARDS），
  // 「按天明细」(home-day-panel) 不在白名单里，所以不放进编辑器，避免保存后被后端丢掉。
  var HOME_CARDS = [
    { id: "hero", dom: "home-hero-card", label: "本月支出主卡", col: "center" },
    { id: "recent", dom: "home-recent-panel", label: "近 7 天账单", col: "center" },
    { id: "budget", dom: "home-budget-card", label: "预算卡", col: "center" },
    { id: "charts", dom: "home-charts-panel", label: "数据可视化", col: "center" },
    { id: "records", dom: "home-records-panel", label: "全部账单", col: "center" },
    { id: "calendar", dom: "home-calendar-panel", label: "日历", col: "rail" }
  ];

  // 兼容后端可能返回的 DOM id 写法（home-hero-card 等）
  var CARD_ALIAS = {};
  (function () {
    for (var i = 0; i < HOME_CARDS.length; i += 1) {
      CARD_ALIAS[HOME_CARDS[i].id] = HOME_CARDS[i].id;
      CARD_ALIAS[HOME_CARDS[i].dom] = HOME_CARDS[i].id;
    }
  })();

  function cardById(id) {
    for (var i = 0; i < HOME_CARDS.length; i += 1) {
      if (HOME_CARDS[i].id === id) {
        return HOME_CARDS[i];
      }
    }
    return null;
  }

  function metaOf(recordId) {
    var key = String(recordId);
    if (!ST.meta[key]) {
      ST.meta[key] = {
        tags: [],
        tagsLoaded: false,
        inst: null,
        instLoaded: false,
        refund: null,
        refundLoaded: false,
        members: [],
        membersLoaded: false
      };
    }
    return ST.meta[key];
  }

  /* ======================================================================
   * 3. 通用弹窗外壳（Bootstrap 5 已在页面上，直接复用）
   * ====================================================================== */

  var shellEl = null;
  var shellInstance = null;

  function ensureShell() {
    if (shellEl) {
      return shellEl;
    }
    shellEl = document.createElement("div");
    shellEl.className = "modal fade";
    shellEl.id = "mtc-modal";
    shellEl.tabIndex = -1;
    shellEl.setAttribute("aria-hidden", "true");
    shellEl.setAttribute("aria-labelledby", "mtc-modal-title");
    shellEl.innerHTML =
      '<div class="modal-dialog modal-dialog-centered">' +
      '<div class="modal-content">' +
      '<div class="modal-header">' +
      '<h5 class="modal-title" id="mtc-modal-title">设置</h5>' +
      '<button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="关闭"></button>' +
      "</div>" +
      '<div class="modal-body mtc-modal-body" id="mtc-modal-body"></div>' +
      '<div class="modal-footer" id="mtc-modal-footer"></div>' +
      "</div></div>";
    document.body.appendChild(shellEl);
    return shellEl;
  }

  function hideShell() {
    if (shellInstance) {
      shellInstance.hide();
    }
  }

  /**
   * 统一的弹窗打开器。
   * opts: { title, body, footer, onMount(bodyEl) }
   */
  function openShell(opts) {
    var el = ensureShell();
    var titleEl = $("mtc-modal-title");
    var bodyEl = $("mtc-modal-body");
    var footEl = $("mtc-modal-footer");
    if (!titleEl || !bodyEl || !footEl) {
      return;
    }
    titleEl.textContent = opts.title || "";
    bodyEl.innerHTML = opts.body || "";
    footEl.innerHTML = opts.footer === undefined ? '<button type="button" class="btn btn-light" data-bs-dismiss="modal">关闭</button>' : opts.footer;

    if (!shellInstance && window.bootstrap && window.bootstrap.Modal) {
      shellInstance = new window.bootstrap.Modal(el, { backdrop: true, keyboard: true });
    }
    if (opts.onMount) {
      try {
        opts.onMount(bodyEl);
      } catch (error) {
        /* 挂载失败不影响弹窗本身 */
      }
    }
    if (shellInstance) {
      shellInstance.show();
    }
  }

  /* ======================================================================
   * 4. 标签：数据 + 选择器
   * ====================================================================== */

  function loadTags(force) {
    if (ST.tagsLoaded && !force) {
      return Promise.resolve(ST.tags);
    }
    return getJSON("/api/tags").then(
      function (data) {
        var list = (data && data.tags) || [];
        ST.tags = [];
        for (var i = 0; i < list.length; i += 1) {
          var item = list[i] || {};
          if (item.id === undefined || item.id === null) {
            continue;
          }
          ST.tags.push({
            id: Number(item.id),
            name: String(item.name || ""),
            color: safeColor(item.color)
          });
        }
        ST.tagsLoaded = true;
        renderTagPicker();
        return ST.tags;
      },
      function (error) {
        ST.tagsLoaded = true; // 已经尝试过，避免无限重试
        ST.tags = [];
        renderTagPicker();
        if (error && error.status && error.status !== 404) {
          // 静默：标签接口失败不能打断记账主流程
          console.warn("[v0.16] 标签列表加载失败", error.message);
        }
        return [];
      }
    );
  }

  function tagOf(tagId) {
    for (var i = 0; i < ST.tags.length; i += 1) {
      if (ST.tags[i].id === Number(tagId)) {
        return ST.tags[i];
      }
    }
    return null;
  }

  /** 记账表单里的标签多选器：一次性注入，之后只更新状态 */
  function injectFormFields() {
    var form = $("record-form");
    if (!form || form.getAttribute("data-mtc-form") === "1") {
      return;
    }
    form.setAttribute("data-mtc-form", "1");
    var row = form.querySelector(".row.g-3") || form;

    var tagCol = document.createElement("div");
    tagCol.className = "col-12 mtc-field";
    tagCol.innerHTML =
      '<label class="form-label">标签</label>' +
      '<div class="mtc-chips" id="mtc-form-tags" role="group" aria-label="选择标签"></div>' +
      '<p class="mtc-hint" id="mtc-form-tags-hint">可多选，保存账单后一起写入。</p>';
    row.appendChild(tagCol);

    var instCol = document.createElement("div");
    instCol.className = "col-12 mtc-field";
    instCol.innerHTML =
      '<label class="form-label">分期（可选）</label>' +
      '<label class="mtc-check-line" for="mtc-inst-enable">' +
      '<input type="checkbox" id="mtc-inst-enable">' +
      "<span>这笔账是分期付款</span>" +
      "</label>" +
      '<div class="mtc-inst-grid" id="mtc-inst-grid" hidden>' +
      '<div><label class="form-label" for="mtc-inst-total">总期数</label>' +
      '<input class="form-control" id="mtc-inst-total" type="number" min="1" step="1" inputmode="numeric" placeholder="12"></div>' +
      '<div><label class="form-label" for="mtc-inst-paid">已还期数</label>' +
      '<input class="form-control" id="mtc-inst-paid" type="number" min="0" step="1" inputmode="numeric" placeholder="3"></div>' +
      '<div><label class="form-label" for="mtc-inst-month">每期金额</label>' +
      '<input class="form-control" id="mtc-inst-month" type="number" min="0" step="0.01" inputmode="decimal" placeholder="自动均摊"></div>' +
      "</div>" +
      '<p class="mtc-hint">只做展示标记，不影响本月收支统计。</p>';
    row.appendChild(instCol);

    var enable = $("mtc-inst-enable");
    if (enable) {
      enable.addEventListener("change", function () {
        var grid = $("mtc-inst-grid");
        if (grid) {
          grid.hidden = !enable.checked;
        }
        if (enable.checked) {
          fillMonthlyFromAmount();
        }
        markPendingInst();
      });
    }
    ["mtc-inst-total", "mtc-inst-paid", "mtc-inst-month"].forEach(function (id) {
      var input = $(id);
      if (input) {
        input.addEventListener("input", function () {
          if (id === "mtc-inst-total") {
            fillMonthlyFromAmount();
          }
          markPendingInst();
        });
      }
    });

    // 新建标签：走一个轻量输入弹窗，避免 window.prompt 在 WebView 里被拦
    document.addEventListener("click", function (event) {
      var target = closest(event.target, "[data-mtc-tag]");
      if (!target) {
        return;
      }
      var action = attr(target, "data-mtc-tag");
      if (action === "new") {
        event.preventDefault();
        openNewTagModal();
      } else if (action === "pick") {
        event.preventDefault();
        target.classList.toggle("is-on");
        target.setAttribute("aria-pressed", target.classList.contains("is-on") ? "true" : "false");
        // 只有记账表单里的选择器才进入「待落库」状态；详情页标签弹窗自己保存
        if (closest(target, "#mtc-form-tags")) {
          markPendingTags();
        }
      }
    });
  }

  function renderTagPicker() {
    var box = $("mtc-form-tags");
    var hint = $("mtc-form-tags-hint");
    if (!box) {
      return;
    }
    if (!ST.tags.length) {
      box.innerHTML =
        '<button type="button" class="mtc-chip mtc-chip-new" data-mtc-tag="new">＋ 新建标签</button>';
      if (hint) {
        hint.textContent = "还没有标签，点「新建标签」创建第一个。";
      }
      return;
    }
    var html = "";
    for (var i = 0; i < ST.tags.length; i += 1) {
      var tag = ST.tags[i];
      html +=
        '<button type="button" class="mtc-chip" data-mtc-tag="pick" data-tag-id="' +
        tag.id +
        '" aria-pressed="false">' +
        '<span class="mtc-chip-dot" style="background:' +
        esc(tag.color) +
        '"></span>' +
        esc(tag.name) +
        "</button>";
    }
    html += '<button type="button" class="mtc-chip mtc-chip-new" data-mtc-tag="new">＋ 新建标签</button>';
    box.innerHTML = html;
    if (hint) {
      hint.textContent = "可多选，保存账单后一起写入。";
    }
    if (ST.pending && ST.pending.tags) {
      setPickerSelection(ST.pending.tags);
    }
  }

  function setPickerSelection(tagIds) {
    var box = $("mtc-form-tags");
    if (!box) {
      return;
    }
    var ids = tagIds || [];
    var chips = box.querySelectorAll("[data-tag-id]");
    for (var i = 0; i < chips.length; i += 1) {
      var on = ids.indexOf(Number(attr(chips[i], "data-tag-id"))) >= 0;
      chips[i].classList.toggle("is-on", on);
      chips[i].setAttribute("aria-pressed", on ? "true" : "false");
    }
  }

  function readPickerSelection() {
    var box = $("mtc-form-tags");
    var ids = [];
    if (!box) {
      return ids;
    }
    var chips = box.querySelectorAll("[data-tag-id].is-on");
    for (var i = 0; i < chips.length; i += 1) {
      ids.push(Number(attr(chips[i], "data-tag-id")));
    }
    return ids;
  }

  function markPendingTags() {
    if (!ST.pending) {
      ST.pending = {};
    }
    ST.pending.tags = readPickerSelection();
  }

  function readInstForm() {
    var enable = $("mtc-inst-enable");
    if (!enable || !enable.checked) {
      return null;
    }
    var total = Math.max(0, Math.round(num($("mtc-inst-total") ? $("mtc-inst-total").value : 0)));
    if (total < 1) {
      return null;
    }
    var paid = Math.min(total, Math.max(0, Math.round(num($("mtc-inst-paid") ? $("mtc-inst-paid").value : 0))));
    var monthly = num($("mtc-inst-month") ? $("mtc-inst-month").value : 0);
    if (!monthly) {
      // 金额框只有纯数字才拿来均摊（里面可能有公式，不做猜测）
      var rawAmount = $("amount") ? String($("amount").value || "").trim() : "";
      if (/^[0-9]+(\.[0-9]+)?$/.test(rawAmount)) {
        monthly = Number((num(rawAmount) / total).toFixed(2));
        if ($("mtc-inst-month")) {
          $("mtc-inst-month").value = monthly.toFixed(2);
        }
      }
    }
    return {
      total_periods: total,
      paid_periods: paid,
      monthly_amount: Number(monthly.toFixed(2))
    };
  }

  function markPendingInst() {
    if (!ST.pending) {
      ST.pending = {};
    }
    ST.pending.inst = readInstForm();
    if (ST.pending.inst && ST.pending.inst.total_periods < 1) {
      ST.pending.inst = null;
    }
  }

  function fillMonthlyFromAmount() {
    var totalInput = $("mtc-inst-total");
    var monthInput = $("mtc-inst-month");
    var amountInput = $("amount");
    if (!totalInput || !monthInput || !amountInput) {
      return;
    }
    var total = Math.round(num(totalInput.value));
    var amount = num(amountInput.value);
    if (total > 0 && amount > 0 && !num(monthInput.value)) {
      monthInput.value = (amount / total).toFixed(2);
    }
  }

  function resetFormExtras() {
    ST.pending = null;
    ST.editingId = 0;
    var enable = $("mtc-inst-enable");
    if (enable) {
      enable.checked = false;
    }
    var grid = $("mtc-inst-grid");
    if (grid) {
      grid.hidden = true;
    }
    ["mtc-inst-total", "mtc-inst-paid", "mtc-inst-month"].forEach(function (id) {
      var el = $(id);
      if (el) {
        el.value = "";
      }
    });
    var box = $("mtc-form-tags");
    if (box) {
      var chips = box.querySelectorAll(".mtc-chip.is-on");
      for (var i = 0; i < chips.length; i += 1) {
        chips[i].classList.remove("is-on");
        chips[i].setAttribute("aria-pressed", "false");
      }
    }
  }

  function openNewTagModal() {
    var palette = ["#5b8def", "#ef4444", "#f59e0b", "#10b981", "#8b5cf6", "#06b6d4", "#64748b"];
    var color = palette[ST.tags.length % palette.length];
    openShell({
      title: "新建标签",
      body:
        '<label class="form-label" for="mtc-newtag-name">名称</label>' +
        '<input class="form-control" id="mtc-newtag-name" type="text" maxlength="12" placeholder="例如：报销 / 家庭 / 旅行">' +
        '<label class="form-label mt-2" for="mtc-newtag-color">颜色</label>' +
        '<input class="form-control form-control-color" id="mtc-newtag-color" type="color" value="' +
        color +
        '" aria-label="标签颜色">' +
        '<p class="mtc-error" id="mtc-newtag-error" hidden></p>',
      footer:
        '<button type="button" class="btn btn-light" data-bs-dismiss="modal">取消</button>' +
        '<button type="button" class="btn btn-primary" id="mtc-newtag-save">创建</button>',
      onMount: function () {
        var saveBtn = $("mtc-newtag-save");
        var nameInput = $("mtc-newtag-name");
        if (!saveBtn || !nameInput) {
          return;
        }
        nameInput.focus();
        saveBtn.addEventListener("click", function () {
          var name = String(nameInput.value || "").trim();
          var errorEl = $("mtc-newtag-error");
          if (!name) {
            if (errorEl) {
              errorEl.textContent = "标签名称不能为空";
              errorEl.hidden = false;
            }
            return;
          }
          saveBtn.disabled = true;
          postJSON("/api/tags", { name: name, color: $("mtc-newtag-color").value || color }).then(
            function (data) {
              var tag = (data && data.tag) || {};
              if (tag && tag.id !== undefined && tag.id !== null) {
                ST.tags.push({ id: Number(tag.id), name: String(tag.name || name), color: safeColor(tag.color || color) });
                renderTagPicker();
                var newChip = document.querySelector('#mtc-form-tags [data-tag-id="' + Number(tag.id) + '"]');
                if (newChip) {
                  newChip.classList.add("is-on");
                  newChip.setAttribute("aria-pressed", "true");
                }
                markPendingTags();
              }
              hideShell();
              toast("标签已创建");
            },
            function (error) {
              saveBtn.disabled = false;
              if (errorEl) {
                errorEl.textContent = error.message || "创建失败";
                errorEl.hidden = false;
              }
            }
          );
        });
      }
    });
  }

  /* ======================================================================
   * 5. 记录元数据（标签 / 分期 / 分账）——按需拉取 + 会话内缓存
   * ====================================================================== */

  var enrichQueue = [];
  var enrichBusy = 0;
  var ENRICH_CONCURRENCY = 3;

  function needsEnrich(recordId) {
    var meta = metaOf(recordId);
    return !meta.tagsLoaded || !meta.instLoaded || !meta.refundLoaded;
  }

  function enqueueEnrich(recordIds) {
    var i;
    for (i = 0; i < recordIds.length; i += 1) {
      var id = Number(recordIds[i]);
      if (!id || !needsEnrich(id)) {
        continue;
      }
      if (enrichQueue.indexOf(id) >= 0) {
        continue;
      }
      enrichQueue.push(id);
    }
    pumpEnrich();
  }

  function pumpEnrich() {
    if (enrichBusy > 0 || !enrichQueue.length) {
      return;
    }
    // v0.16.61：批量拉取（每批 120 条，3 条 SQL 出全量），替代逐条 3 次请求。
    // 批量接口不可用时自动回退到逐条 enrichOne，展示与缓存语义完全不变。
    var batch = enrichQueue.splice(0, 120);
    enrichBusy += 1;
    getJSON("/api/records/meta?ids=" + batch.join(",")).then(
      function (data) {
        var items = (data && data.items) || {};
        for (var j = 0; j < batch.length; j += 1) {
          var id = batch[j];
          var meta = metaOf(id);
          var item = items[String(id)] || {};
          var list = item.tags || [];
          meta.tags = [];
          for (var k = 0; k < list.length; k += 1) {
            var it = list[k] || {};
            if (it.id !== undefined && it.id !== null) {
              meta.tags.push({
                id: Number(it.id),
                name: String(it.name || ""),
                color: safeColor(it.color)
              });
            }
          }
          var inst = item.installment;
          meta.inst = inst && num(inst.total_periods) > 0 ? inst : null;
          var refund = item.refund;
          meta.refund = refund && num(refund.refund_amount) > 0 ? refund : null;
          meta.tagsLoaded = true;
          meta.instLoaded = true;
          meta.refundLoaded = true;
        }
        enrichBusy -= 1;
        decorateSoon();
        pumpEnrich();
      },
      function () {
        var index = 0;
        var fallback = function () {
          if (index >= batch.length) {
            enrichBusy -= 1;
            pumpEnrich();
            return;
          }
          enrichOne(batch[index]).then(fallback);
        };
        fallback();
      }
    );
  }

  function enrichOne(recordId) {
    var meta = metaOf(recordId);
    var jobs = [];
    if (!meta.tagsLoaded) {
      jobs.push(
        getJSON("/api/records/" + recordId + "/tags").then(
          function (data) {
            var list = (data && data.tags) || [];
            meta.tags = [];
            for (var i = 0; i < list.length; i += 1) {
              var item = list[i] || {};
              if (item.id !== undefined && item.id !== null) {
                meta.tags.push({ id: Number(item.id), name: String(item.name || ""), color: safeColor(item.color) });
              }
            }
            meta.tagsLoaded = true;
          },
          function () {
            meta.tagsLoaded = true; // 接口未就绪：不阻塞，空态展示
          }
        )
      );
    }
    if (!meta.instLoaded) {
      jobs.push(
        getJSON("/api/records/" + recordId + "/installment").then(
          function (data) {
            var inst = data && data.installment;
            meta.inst = inst && num(inst.total_periods) > 0 ? inst : null;
            meta.instLoaded = true;
          },
          function () {
            meta.instLoaded = true;
          }
        )
      );
    }
    if (!meta.refundLoaded) {
      jobs.push(
        getJSON("/api/records/" + recordId + "/refund").then(
          function (data) {
            var refund = data && data.refund;
            meta.refund = refund && num(refund.refund_amount) > 0 ? refund : null;
            meta.refundLoaded = true;
          },
          function () {
            meta.refundLoaded = true; // 接口未就绪：不阻塞，空态展示
          }
        )
      );
    }
    return Promise.all(jobs).then(function () {
      decorateSoon();
    });
  }

  /* ---------- 账单行装饰：标签徽标 / 分期徽标 / 合并标记 ---------- */

  var decorateTimer = null;

  function decorateSoon() {
    if (decorateTimer) {
      return;
    }
    decorateTimer = window.setTimeout(function () {
      decorateTimer = null;
      decorateRows();
    }, 60);
  }

  function decorateRows() {
    var rows = document.querySelectorAll(
      "#record-list .feed-row[data-id], #day-records .feed-row[data-id], #account-records .feed-row[data-id], #bills-tbody tr[data-record-id]"
    );
    var pendingIds = [];
    ST.suppressObserver = true;
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var idText = attr(row, "data-id") || attr(row, "data-record-id");
      var recordId = Number(idText);
      if (!recordId) {
        continue;
      }
      var html = badgesHtml(recordId);
      var existing = row.querySelector("[data-mtc-badges]");
      if (!html) {
        if (existing && existing.parentNode) {
          existing.parentNode.removeChild(existing);
        }
      } else if (existing) {
        if (existing.innerHTML !== html) {
          existing.innerHTML = html;
        }
      } else {
        var host = row.classList.contains("feed-row") ? row.querySelector(".feed-main") : null;
        if (!host) {
          // 表格行：塞进「备注」这一格（最后一个 td），不动列结构
          var cells = row.querySelectorAll("td");
          host = cells.length ? cells[cells.length - 1] : null;
        }
        if (host) {
          var span = document.createElement("span");
          span.className = "mtc-tagline";
          span.setAttribute("data-mtc-badges", "1");
          span.innerHTML = html;
          host.appendChild(span);
        }
      }
      if (needsEnrich(recordId) && pendingIds.length < 30) {
        pendingIds.push(recordId);
      }
    }
    ST.suppressObserver = false;
    if (pendingIds.length) {
      enqueueEnrich(pendingIds);
    }
    applyTagFilterIfActive();
  }

  function badgesHtml(recordId) {
    var meta = metaOf(recordId);
    var html = "";
    var i;
    for (i = 0; i < meta.tags.length; i += 1) {
      var tag = meta.tags[i];
      html +=
        '<span class="mtc-badge" title="' +
        esc(tag.name) +
        '"><span class="mtc-badge-dot" style="background:' +
        esc(tag.color) +
        '"></span>' +
        esc(tag.name) +
        "</span>";
    }
    if (meta.inst && num(meta.inst.total_periods) > 0) {
      html +=
        '<span class="mtc-badge mtc-badge-inst">分期 ' +
        Math.round(num(meta.inst.paid_periods)) +
        "/" +
        Math.round(num(meta.inst.total_periods)) +
        "</span>";
    }
    if (meta.refund && num(meta.refund.refund_amount) > 0) {
      html += '<span class="mtc-badge mtc-badge-refund">已退款</span>';
    }
    if (ST.combined[String(recordId)]) {
      html += '<span class="mtc-badge mtc-badge-combined">已合并</span>';
    }
    return html;
  }

  /* ======================================================================
   * 6. 记账表单：打开时预填 / 保存后落库
   * ====================================================================== */

  function parseIdFromTitle(text) {
    var match = String(text || "").match(/#(\d+)/);
    return match ? Number(match[1]) : 0;
  }

  function onRecordModalShown() {
    injectFormFields();
    var title = $("record-modal-title") ? $("record-modal-title").textContent : "";
    var editingId = parseIdFromTitle(title);
    resetFormExtras();
    ST.editingId = editingId;
    loadTags().then(function () {
      if (editingId) {
        prefillFormTags(editingId);
      }
    });
    // 记账时间改动不会影响待落库字段，这里只需要一个「当前最大 id」基线，
    // 用于判断保存成功后新增的到底是哪一条（POST /api/records 不返回完整记录时兜底）。
    getJSON("/api/records").then(
      function (data) {
        var rows = (data && data.records) || [];
        var maxId = 0;
        for (var i = 0; i < rows.length; i += 1) {
          var id = Number(rows[i] && rows[i].id);
          if (id > maxId) {
            maxId = id;
          }
        }
        ST.baselineMaxId = maxId;
        // 顺手把列表里已经出现过的标签/分期信息缓存起来（若后端在列表里返回，则零额外请求）
        for (var j = 0; j < rows.length; j += 1) {
          absorbRecordMeta(rows[j]);
        }
      },
      function () {
        ST.baselineMaxId = 0;
      }
    );
  }

  /** 若后端在 /api/records 的每一行里内联返回 tags / installment，直接吸收进缓存 */
  function absorbRecordMeta(record) {
    if (!record || record.id === undefined || record.id === null) {
      return;
    }
    var meta = metaOf(record.id);
    if (!meta.tagsLoaded && Object.prototype.toString.call(record.tags) === "[object Array]") {
      meta.tags = [];
      for (var i = 0; i < record.tags.length; i += 1) {
        var item = record.tags[i] || {};
        if (item.id !== undefined && item.id !== null) {
          meta.tags.push({ id: Number(item.id), name: String(item.name || ""), color: safeColor(item.color) });
        }
      }
      meta.tagsLoaded = true;
    }
    if (!meta.instLoaded && record.installment && typeof record.installment === "object") {
      meta.inst = num(record.installment.total_periods) > 0 ? record.installment : null;
      meta.instLoaded = true;
    }
  }

  function prefillFormTags(recordId) {
    var meta = metaOf(recordId);
    if (!meta.tagsLoaded) {
      getJSON("/api/records/" + recordId + "/tags").then(
        function (data) {
          var list = (data && data.tags) || [];
          meta.tags = [];
          for (var i = 0; i < list.length; i += 1) {
            var item = list[i] || {};
            if (item.id !== undefined && item.id !== null) {
              meta.tags.push({ id: Number(item.id), name: String(item.name || ""), color: safeColor(item.color) });
            }
          }
          meta.tagsLoaded = true;
          setPickerSelection(
            meta.tags.map(function (tag) {
              return tag.id;
            })
          );
        },
        function () {
          meta.tagsLoaded = true;
        }
      );
    } else {
      setPickerSelection(
        meta.tags.map(function (tag) {
          return tag.id;
        })
      );
    }
    prefillFormInstallment(recordId);
  }

  function prefillFormInstallment(recordId) {
    var meta = metaOf(recordId);
    var apply = function (inst) {
      if (!inst || num(inst.total_periods) < 1) {
        return;
      }
      var enable = $("mtc-inst-enable");
      var grid = $("mtc-inst-grid");
      if (enable) {
        enable.checked = true;
      }
      if (grid) {
        grid.hidden = false;
      }
      if ($("mtc-inst-total")) {
        $("mtc-inst-total").value = String(Math.round(num(inst.total_periods)));
      }
      if ($("mtc-inst-paid")) {
        $("mtc-inst-paid").value = String(Math.round(num(inst.paid_periods)));
      }
      if ($("mtc-inst-month")) {
        $("mtc-inst-month").value = num(inst.monthly_amount).toFixed(2);
      }
    };
    if (meta.instLoaded) {
      apply(meta.inst);
      return;
    }
    getJSON("/api/records/" + recordId + "/installment").then(
      function (data) {
        meta.inst = data && data.installment && num(data.installment.total_periods) > 0 ? data.installment : null;
        meta.instLoaded = true;
        apply(meta.inst);
      },
      function () {
        meta.instLoaded = true;
      }
    );
  }

  /** 保存成功（Toast 文案命中）后，把表单里的标签 / 分期写到刚保存的这条账上 */
  function flushPendingMeta(kind) {
    var pending = ST.pending;
    if (!pending || (!pending.tags && !pending.inst)) {
      return;
    }
    ST.pending = null;

    if (kind === "update" && ST.pendingRecordId) {
      applyMeta(ST.pendingRecordId, pending);
      return;
    }

    getJSON("/api/records").then(
      function (data) {
        var rows = (data && data.records) || [];
        var maxId = 0;
        for (var i = 0; i < rows.length; i += 1) {
          var id = Number(rows[i] && rows[i].id);
          if (id > maxId) {
            maxId = id;
          }
        }
        // 只认「保存前基线之后新出现的 id」，避免把别的账写脏
        if (maxId > ST.baselineMaxId) {
          applyMeta(maxId, pending);
          ST.baselineMaxId = maxId;
        }
      },
      function () {
        /* 拿不到 id 就放弃，绝不猜 */
      }
    );
  }

  function applyMeta(recordId, pending) {
    var tasks = [];
    var meta = metaOf(recordId);
    if (pending.tags) {
      tasks.push(
        postJSON("/api/records/" + recordId + "/tags", { tag_ids: pending.tags }).then(
          function () {
            meta.tagsLoaded = false;
            meta.tags = [];
          },
          function (error) {
            toast("标签保存失败：" + (error.message || ""), "error");
          }
        )
      );
    }
    if (pending.inst) {
      tasks.push(
        postJSON("/api/records/" + recordId + "/installment", pending.inst).then(
          function () {
            meta.instLoaded = false;
          },
          function (error) {
            toast("分期保存失败：" + (error.message || ""), "error");
          }
        )
      );
    }
    Promise.all(tasks).then(function () {
      enqueueEnrich([recordId]);
      loadBudgetStatus();
    });
  }

  /* ======================================================================
   * 7. 账单详情：标签 / 分账 / 分期入口
   * ====================================================================== */

  function injectDetailExtra() {
    var modal = $("record-detail-modal");
    if (!modal || modal.getAttribute("data-mtc-detail") === "1") {
      return;
    }
    modal.setAttribute("data-mtc-detail", "1");
    var body = modal.querySelector(".modal-body");
    if (!body) {
      return;
    }
    var extra = document.createElement("div");
    extra.className = "mtc-detail-extra";
    extra.id = "mtc-detail-extra";
    extra.innerHTML =
      '<div class="mtc-block-head">' +
      '<span class="mtc-block-title">标签</span>' +
      '<span class="mtc-actions"><button type="button" class="mtc-mini" data-mtc-detail-act="edit-tags">编辑标签</button></span>' +
      "</div>" +
      '<div class="mtc-chips" id="mtc-detail-tags"></div>' +
      '<div class="mtc-block-head">' +
      '<span class="mtc-block-title">分账 / 分期 / 退款</span>' +
      '<span class="mtc-actions">' +
      '<button type="button" class="mtc-mini" data-mtc-detail-act="members">分账</button>' +
      '<button type="button" class="mtc-mini" data-mtc-detail-act="installment">分期</button>' +
      '<button type="button" class="mtc-mini" data-mtc-detail-act="refund">退款</button>' +
      "</span></div>" +
      '<div id="mtc-detail-members"></div>' +
      '<div id="mtc-detail-inst"></div>' +
      '<div id="mtc-detail-refund"></div>';
    body.appendChild(extra);
  }

  function onDetailShown() {
    injectDetailExtra();
    var title = $("record-detail-title") ? $("record-detail-title").textContent : "";
    ST.detailId = parseIdFromTitle(title);
    if (!ST.detailId) {
      return;
    }
    var meta = metaOf(ST.detailId);
    renderDetailTags();
    renderDetailMembers();
    renderDetailInst();
    renderDetailRefund();
    if (!meta.tagsLoaded) {
      getJSON("/api/records/" + ST.detailId + "/tags").then(
        function (data) {
          absorbTags(meta, data && data.tags);
          meta.tagsLoaded = true;
          renderDetailTags();
          decorateSoon();
        },
        function () {
          meta.tagsLoaded = true;
          renderDetailTags();
        }
      );
    }
    if (!meta.instLoaded) {
      getJSON("/api/records/" + ST.detailId + "/installment").then(
        function (data) {
          meta.inst = data && data.installment && num(data.installment.total_periods) > 0 ? data.installment : null;
          meta.instLoaded = true;
          renderDetailInst();
          decorateSoon();
        },
        function () {
          meta.instLoaded = true;
          renderDetailInst();
        }
      );
    }
    if (!meta.membersLoaded) {
      loadMembers(ST.detailId).then(null, function () {
        /* 空态兜住 */
      });
    }
    if (!meta.refundLoaded) {
      getJSON("/api/records/" + ST.detailId + "/refund").then(
        function (data) {
          var refund = data && data.refund;
          meta.refund = refund && num(refund.refund_amount) > 0 ? refund : null;
          meta.refundLoaded = true;
          renderDetailRefund();
          decorateSoon();
        },
        function () {
          meta.refundLoaded = true;
          renderDetailRefund();
        }
      );
    }
  }

  function absorbTags(meta, list) {
    meta.tags = [];
    var items = list || [];
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i] || {};
      if (item.id !== undefined && item.id !== null) {
        meta.tags.push({ id: Number(item.id), name: String(item.name || ""), color: safeColor(item.color) });
      }
    }
  }

  function renderDetailTags() {
    var box = $("mtc-detail-tags");
    if (!box) {
      return;
    }
    var meta = metaOf(ST.detailId);
    if (!meta.tagsLoaded) {
      box.innerHTML = '<span class="mtc-hint">正在读取…</span>';
      return;
    }
    if (!meta.tags.length) {
      box.innerHTML = '<span class="mtc-hint">还没有标签</span>';
      return;
    }
    var html = "";
    for (var i = 0; i < meta.tags.length; i += 1) {
      var tag = meta.tags[i];
      html +=
        '<span class="mtc-chip is-on">' +
        '<span class="mtc-chip-dot" style="background:' +
        esc(tag.color) +
        '"></span>' +
        esc(tag.name) +
        "</span>";
    }
    box.innerHTML = html;
  }

  function renderDetailMembers() {
    var box = $("mtc-detail-members");
    if (!box) {
      return;
    }
    var meta = metaOf(ST.detailId);
    if (!meta.membersLoaded) {
      box.innerHTML = '<p class="mtc-hint">正在读取分账信息…</p>';
      return;
    }
    if (!meta.members.length) {
      box.innerHTML = '<p class="mtc-hint">这笔账还没有分账。点「分账」可以记录谁付的钱、谁一起分摊。</p>';
      return;
    }
    var total = 0;
    var payer = "";
    var parts = [];
    for (var i = 0; i < meta.members.length; i += 1) {
      var member = meta.members[i];
      var amount = num(member.amount);
      total += amount;
      if (Number(member.is_payer) === 1) {
        payer = String(member.member_name || "我");
      }
      parts.push(esc(member.member_name || "我") + " " + money(amount));
    }
    box.innerHTML =
      '<div class="mtc-kv"><span class="mtc-kv-key">付款人</span><span class="mtc-kv-val">' +
      esc(payer || "未指定") +
      "</span></div>" +
      '<div class="mtc-kv"><span class="mtc-kv-key">分摊</span><span class="mtc-kv-val">' +
      parts.join(" · ") +
      "</span></div>" +
      '<div class="mtc-kv"><span class="mtc-kv-key">合计</span><span class="mtc-kv-val">' +
      money(total) +
      "</span></div>";
  }

  function renderDetailInst() {
    var box = $("mtc-detail-inst");
    if (!box) {
      return;
    }
    var meta = metaOf(ST.detailId);
    if (!meta.instLoaded) {
      box.innerHTML = '<p class="mtc-hint">正在读取分期信息…</p>';
      return;
    }
    if (!meta.inst) {
      box.innerHTML = '<p class="mtc-hint">未设置分期。点「分期」记录总期数与已还期数。</p>';
      return;
    }
    var inst = meta.inst;
    var total = Math.round(num(inst.total_periods));
    var paid = Math.round(num(inst.paid_periods));
    box.innerHTML =
      '<div class="mtc-kv"><span class="mtc-kv-key">分期进度</span><span class="mtc-kv-val">' +
      '<span class="mtc-badge mtc-badge-inst">分期 ' +
      paid +
      "/" +
      total +
      "</span> 每期 " +
      money(inst.monthly_amount) +
      "</span></div>";
  }

  /** 后端退款日期可能是 YYYY-MM-DD HH:MM，展示与回填只取日期部分 */
  function shortDate(value) {
    var text = String(value === undefined || value === null ? "" : value).trim();
    return text.length > 10 ? text.slice(0, 10) : text;
  }

  /** 今天 YYYY-MM-DD（<input type="date"> 的取值格式） */
  function todayText() {
    var now = new Date();
    var month = now.getMonth() + 1;
    var day = now.getDate();
    return now.getFullYear() + "-" + (month < 10 ? "0" + month : month) + "-" + (day < 10 ? "0" + day : day);
  }

  function renderDetailRefund() {
    var box = $("mtc-detail-refund");
    if (!box) {
      return;
    }
    var meta = metaOf(ST.detailId);
    if (!meta.refundLoaded) {
      box.innerHTML = '<p class="mtc-hint">正在读取退款信息…</p>';
      return;
    }
    if (!meta.refund) {
      box.innerHTML = '<p class="mtc-hint">未退款。点「退款」可以登记退回来的金额与日期（只做标记，不影响收支统计）。</p>';
      return;
    }
    box.innerHTML =
      '<div class="mtc-kv"><span class="mtc-kv-key">退款</span><span class="mtc-kv-val">' +
      '<span class="mtc-badge mtc-badge-refund">已退款</span> ' +
      money(meta.refund.refund_amount) +
      "（" +
      esc(shortDate(meta.refund.refund_date) || "未填日期") +
      "）</span></div>";
  }

  function detailRecordAmount() {
    var val = document.querySelector("#detail-body .detail-val.is-amount");
    if (!val) {
      return 0;
    }
    return Math.abs(num(val.textContent));
  }

  document.addEventListener("click", function (event) {
    var target = closest(event.target, "[data-mtc-detail-act]");
    if (!target) {
      return;
    }
    var action = attr(target, "data-mtc-detail-act");
    if (!ST.detailId) {
      return;
    }
    if (action === "edit-tags") {
      openTagEditModal(ST.detailId);
    } else if (action === "members") {
      openMembersModal(ST.detailId, detailRecordAmount());
    } else if (action === "installment") {
      openInstallmentModal(ST.detailId);
    } else if (action === "refund") {
      openRefundModal(ST.detailId);
    }
  });

  /* ---------- 标签编辑弹窗（对已有账单） ---------- */

  function openTagEditModal(recordId) {
    loadTags().then(function () {
      var meta = metaOf(recordId);
      var selected = meta.tagsLoaded
        ? meta.tags.map(function (tag) {
            return tag.id;
          })
        : [];
      var chips = "";
      if (!ST.tags.length) {
        chips = '<p class="mtc-hint">还没有标签，先新建一个。</p>';
      } else {
        chips = '<div class="mtc-chips" id="mtc-edit-tags">';
        for (var i = 0; i < ST.tags.length; i += 1) {
          var tag = ST.tags[i];
          var on = selected.indexOf(tag.id) >= 0;
          chips +=
            '<button type="button" class="mtc-chip' +
            (on ? " is-on" : "") +
            '" data-mtc-tag="pick" data-tag-id="' +
            tag.id +
            '" aria-pressed="' +
            (on ? "true" : "false") +
            '"><span class="mtc-chip-dot" style="background:' +
            esc(tag.color) +
            '"></span>' +
            esc(tag.name) +
            "</button>";
        }
        chips += "</div>";
      }
      openShell({
        title: "编辑标签 #" + recordId,
        body: chips + '<p class="mtc-hint">点选即可切换，保存后立即生效。</p>',
        footer:
          '<button type="button" class="btn btn-light" data-bs-dismiss="modal">取消</button>' +
          '<button type="button" class="btn btn-primary" id="mtc-edit-tags-save">保存</button>',
        onMount: function (bodyEl) {
          var saveBtn = $("mtc-edit-tags-save");
          if (!saveBtn) {
            return;
          }
          saveBtn.addEventListener("click", function () {
            var ids = [];
            var on = bodyEl.querySelectorAll("[data-tag-id].is-on");
            for (var i = 0; i < on.length; i += 1) {
              ids.push(Number(attr(on[i], "data-tag-id")));
            }
            saveBtn.disabled = true;
            postJSON("/api/records/" + recordId + "/tags", { tag_ids: ids }).then(
              function () {
                var meta = metaOf(recordId);
                meta.tags = [];
                for (var i = 0; i < ST.tags.length; i += 1) {
                  if (ids.indexOf(ST.tags[i].id) >= 0) {
                    meta.tags.push(ST.tags[i]);
                  }
                }
                meta.tagsLoaded = true;
                hideShell();
                renderDetailTags();
                decorateSoon();
                toast("标签已更新");
              },
              function (error) {
                saveBtn.disabled = false;
                toast(error.message || "保存失败", "error");
              }
            );
          });
        }
      });
    });
  }

  /* ---------- 分期弹窗（对已有账单） ---------- */

  function openInstallmentModal(recordId) {
    var meta = metaOf(recordId);
    var inst = meta.inst || {};
    openShell({
      title: "分期 #" + recordId,
      body:
        '<div class="mtc-inst-grid" style="margin-top:0">' +
        '<div><label class="form-label" for="mtc-m-inst-total">总期数</label>' +
        '<input class="form-control" id="mtc-m-inst-total" type="number" min="1" step="1" inputmode="numeric" value="' +
        (num(inst.total_periods) ? String(Math.round(num(inst.total_periods))) : "") +
        '" placeholder="12"></div>' +
        '<div><label class="form-label" for="mtc-m-inst-paid">已还期数</label>' +
        '<input class="form-control" id="mtc-m-inst-paid" type="number" min="0" step="1" inputmode="numeric" value="' +
        (num(inst.paid_periods) ? String(Math.round(num(inst.paid_periods))) : "") +
        '" placeholder="3"></div>' +
        '<div><label class="form-label" for="mtc-m-inst-month">每期金额</label>' +
        '<input class="form-control" id="mtc-m-inst-month" type="number" min="0" step="0.01" inputmode="decimal" value="' +
        (num(inst.monthly_amount) ? num(inst.monthly_amount).toFixed(2) : "") +
        '" placeholder="自动均摊"></div>' +
        "</div>" +
        '<p class="mtc-hint">分期只做展示，不改变本月收支统计。总期数至少 1 期，每期金额留空会按「账单金额 ÷ 期数」自动算。</p>' +
        '<p class="mtc-error" id="mtc-m-inst-error" hidden></p>',
      footer:
        '<button type="button" class="btn btn-light" data-bs-dismiss="modal">取消</button>' +
        '<button type="button" class="btn btn-primary" id="mtc-m-inst-save">保存</button>',
      onMount: function () {
        var saveBtn = $("mtc-m-inst-save");
        if (!saveBtn) {
          return;
        }
        saveBtn.addEventListener("click", function () {
          var errorEl = $("mtc-m-inst-error");
          var total = Math.round(num($("mtc-m-inst-total").value));
          var paid = Math.round(num($("mtc-m-inst-paid").value));
          var monthly = num($("mtc-m-inst-month").value);
          if (total < 1) {
            if (errorEl) {
              errorEl.textContent = "总期数至少填 1 期";
              errorEl.hidden = false;
            }
            return;
          }
          if (paid > total) {
            if (errorEl) {
              errorEl.textContent = "已还期数不能大于总期数";
              errorEl.hidden = false;
            }
            return;
          }
          if (!monthly) {
            var amount = detailRecordAmount();
            if (amount > 0) {
              monthly = Number((amount / total).toFixed(2));
            }
          }
          if (!monthly || monthly < 0.01) {
            if (errorEl) {
              errorEl.textContent = "每期金额至少 0.01 元";
              errorEl.hidden = false;
            }
            return;
          }
          saveBtn.disabled = true;
          postJSON("/api/records/" + recordId + "/installment", {
            total_periods: total,
            paid_periods: paid,
            monthly_amount: Number(monthly.toFixed(2))
          }).then(
            function (data) {
              saveBtn.disabled = false;
              var saved = data && data.installment;
              meta.inst =
                saved && num(saved.total_periods) > 0
                  ? saved
                  : { total_periods: total, paid_periods: paid, monthly_amount: monthly };
              meta.instLoaded = true;
              hideShell();
              renderDetailInst();
              decorateSoon();
              toast("分期已保存");
            },
            function (error) {
              saveBtn.disabled = false;
              if (errorEl) {
                errorEl.textContent = error.message || "保存失败";
                errorEl.hidden = false;
              }
            }
          );
        });
      }
    });
  }

  /* ---------- 退款弹窗（对已有账单） ---------- */

  function openRefundModal(recordId) {
    var meta = metaOf(recordId);
    var refund = meta.refund || {};
    var recordTotal = detailRecordAmount();
    openShell({
      title: "退款 #" + recordId,
      body:
        '<div class="mtc-modal-row" style="margin-top:0">' +
        '<div class="mtc-grow"><label class="form-label" for="mtc-m-refund-amount">退款金额</label>' +
        '<input class="form-control" id="mtc-m-refund-amount" type="number" min="0.01" step="0.01" inputmode="decimal" value="' +
        (num(refund.refund_amount) ? num(refund.refund_amount).toFixed(2) : "") +
        '" placeholder="' +
        (recordTotal > 0 ? recordTotal.toFixed(2) : "0.00") +
        '"></div>' +
        '<div class="mtc-grow"><label class="form-label" for="mtc-m-refund-date">退款日期</label>' +
        '<input class="form-control" id="mtc-m-refund-date" type="date" value="' +
        esc(shortDate(refund.refund_date) || todayText()) +
        '"></div>' +
        "</div>" +
        '<p class="mtc-hint">' +
        (recordTotal > 0 ? "这笔账金额 " + money(recordTotal) + "，退款金额不能超过它。" : "") +
        "日期留空按今天算。退款只做展示标记，不改变账单金额与收支统计。</p>" +
        '<p class="mtc-error" id="mtc-m-refund-error" hidden></p>',
      footer:
        '<button type="button" class="btn btn-light" data-bs-dismiss="modal">取消</button>' +
        '<button type="button" class="btn btn-primary" id="mtc-m-refund-save">保存</button>',
      onMount: function () {
        var saveBtn = $("mtc-m-refund-save");
        if (!saveBtn) {
          return;
        }
        saveBtn.addEventListener("click", function () {
          var errorEl = $("mtc-m-refund-error");
          var amountEl = $("mtc-m-refund-amount");
          var dateEl = $("mtc-m-refund-date");
          var amount = num(amountEl ? amountEl.value : 0);
          var dateText = dateEl ? String(dateEl.value || "").trim() : "";
          if (!amount || amount < 0.01) {
            if (errorEl) {
              errorEl.textContent = "退款金额至少填 0.01 元";
              errorEl.hidden = false;
            }
            return;
          }
          if (recordTotal > 0 && amount - recordTotal > 0.01) {
            if (errorEl) {
              errorEl.textContent = "退款金额不能超过账单金额 " + money(recordTotal);
              errorEl.hidden = false;
            }
            return;
          }
          saveBtn.disabled = true;
          postJSON("/api/records/" + recordId + "/refund", {
            refund_amount: Number(amount.toFixed(2)),
            refund_date: dateText
          }).then(
            function (data) {
              saveBtn.disabled = false;
              var saved = data && data.refund;
              meta.refund =
                saved && num(saved.refund_amount) > 0
                  ? saved
                  : { record_id: recordId, refund_amount: Number(amount.toFixed(2)), refund_date: dateText || todayText() };
              meta.refundLoaded = true;
              hideShell();
              renderDetailRefund();
              decorateSoon();
              toast("退款已保存");
            },
            function (error) {
              saveBtn.disabled = false;
              if (errorEl) {
                errorEl.textContent = error.message || "保存失败";
                errorEl.hidden = false;
              }
            }
          );
        });
      }
    });
  }

  /* ======================================================================
   * 8. 分账
   * ====================================================================== */

  function loadContacts() {
    if (ST.contacts) {
      return Promise.resolve(ST.contacts);
    }
    return getJSON("/api/contacts").then(
      function (data) {
        var list = (data && data.contacts) || [];
        ST.contacts = [];
        for (var i = 0; i < list.length; i += 1) {
          var item = list[i] || {};
          if (!item.name) {
            continue;
          }
          ST.contacts.push({ id: item.id === undefined ? null : Number(item.id), name: String(item.name) });
        }
        return ST.contacts;
      },
      function () {
        ST.contacts = [];
        return ST.contacts;
      }
    );
  }

  function loadMembers(recordId) {
    var meta = metaOf(recordId);
    return getJSON("/api/records/" + recordId + "/members").then(
      function (data) {
        meta.members = (data && data.members) || [];
        meta.membersLoaded = true;
        renderDetailMembers();
        return meta.members;
      },
      function () {
        meta.membersLoaded = true;
        meta.members = [];
        renderDetailMembers();
        return [];
      }
    );
  }

  function openMembersModal(recordId, amount) {
    Promise.all([loadContacts(), loadMembers(recordId)]).then(function () {
      var meta = metaOf(recordId);
      var existing = meta.members || [];
      var total = num(amount);

      var options = '<option value="">我</option>';
      for (var i = 0; i < ST.contacts.length; i += 1) {
        options +=
          '<option value="' + esc(String(ST.contacts[i].id)) + '">' + esc(ST.contacts[i].name) + "</option>";
      }

      var body =
        '<div class="mtc-modal-row">' +
        '<div class="mtc-grow"><label class="form-label" for="mtc-mem-payer">付款人</label>' +
        '<select class="form-select" id="mtc-mem-payer">' +
        options +
        "</select></div>" +
        '<div class="mtc-fixed"><span class="mtc-mini" id="mtc-mem-total" style="cursor:default">总额 ' +
        money(total) +
        "</span></div></div>" +
        '<p class="mtc-hint">勾选参与分摊的人（含付款人），金额默认均摊，可逐项改。</p>' +
        '<div id="mtc-mem-list"></div>' +
        '<p class="mtc-error" id="mtc-mem-error" hidden></p>' +
        '<div class="mtc-block"><div class="mtc-block-head">' +
        '<span class="mtc-block-title">合计</span>' +
        '<span class="mtc-actions"><strong id="mtc-mem-sum">¥0.00</strong>' +
        '<button type="button" class="mtc-mini" id="mtc-mem-split">均摊</button></span>' +
        "</div></div>";

      openShell({
        title: "分账 #" + recordId,
        body: body,
        footer:
          '<button type="button" class="btn btn-light" data-bs-dismiss="modal">取消</button>' +
          '<button type="button" class="btn btn-primary" id="mtc-mem-save">保存分账</button>',
        onMount: function () {
          var people = [{ key: "", name: "我", contactId: null }];
          for (var i = 0; i < ST.contacts.length; i += 1) {
            people.push({
              key: String(ST.contacts[i].id),
              name: ST.contacts[i].name,
              contactId: ST.contacts[i].id
            });
          }
          // 已有分账：按已有付款人预选
          var payerKey = "";
          var pickedMap = {};
          for (var j = 0; j < existing.length; j += 1) {
            var item = existing[j] || {};
            var key = item.contact_id === null || item.contact_id === undefined ? "" : String(item.contact_id);
            pickedMap[key] = num(item.amount);
            if (Number(item.is_payer) === 1) {
              payerKey = key;
            }
          }
          if (existing.length) {
            if ($("mtc-mem-payer")) {
              $("mtc-mem-payer").value = payerKey;
            }
          } else {
            pickedMap[""] = total; // 默认只有「我」全额
          }

          var listEl = $("mtc-mem-list");
          var html = "";
          for (var k = 0; k < people.length; k += 1) {
            var person = people[k];
            var picked = hasOwn(pickedMap, person.key);
            html +=
              '<div class="mtc-member-row" data-mem-key="' +
              esc(person.key) +
              '" data-mem-name="' +
              esc(person.name) +
              '">' +
              '<input type="checkbox" class="form-check-input" data-mem-check' +
              (picked ? " checked" : "") +
              ' aria-label="选择' +
              esc(person.name) +
              '">' +
              '<span class="mtc-member-name">' +
              esc(person.name) +
              "</span>" +
              '<input type="number" class="form-control form-control-sm mtc-member-amount" data-mem-amount' +
              ' step="0.01" min="0" inputmode="decimal" value="' +
              (picked ? num(pickedMap[person.key]).toFixed(2) : "") +
              '"' +
              (picked ? "" : " disabled") +
              ">" +
              "</div>";
          }
          if (listEl) {
            listEl.innerHTML = html || '<p class="mtc-empty">还没有联系人，可先在「我的 → 联系人」里添加。</p>';
          }

          var refreshSum = function () {
            var sum = 0;
            var rows = document.querySelectorAll("#mtc-mem-list .mtc-member-row");
            for (var r = 0; r < rows.length; r += 1) {
              var check = rows[r].querySelector("[data-mem-check]");
              var amountInput = rows[r].querySelector("[data-mem-amount]");
              if (check && check.checked) {
                sum += num(amountInput ? amountInput.value : 0);
              }
            }
            sum = Number(sum.toFixed(2));
            var sumEl = $("mtc-mem-sum");
            if (sumEl) {
              sumEl.textContent = money(sum);
              sumEl.style.color = Math.abs(sum - total) <= 0.01 ? "" : "var(--color-expense)";
            }
            return sum;
          };

          if (listEl) {
            listEl.addEventListener("change", function (event) {
              var check = closest(event.target, "[data-mem-check]");
              if (check) {
                var row = closest(check, ".mtc-member-row");
                var amountInput = row ? row.querySelector("[data-mem-amount]") : null;
                if (amountInput) {
                  amountInput.disabled = !check.checked;
                  if (check.checked && !num(amountInput.value)) {
                    amountInput.value = "0.00";
                  }
                }
              }
              refreshSum();
            });
            listEl.addEventListener("input", function (event) {
              if (closest(event.target, "[data-mem-amount]")) {
                refreshSum();
              }
            });
          }

          var splitBtn = $("mtc-mem-split");
          if (splitBtn) {
            splitBtn.addEventListener("click", function () {
              var rows = document.querySelectorAll("#mtc-mem-list .mtc-member-row");
              var picked = [];
              for (var r = 0; r < rows.length; r += 1) {
                var check = rows[r].querySelector("[data-mem-check]");
                if (check && check.checked) {
                  picked.push(rows[r]);
                }
              }
              if (!picked.length || total <= 0) {
                return;
              }
              var base = Math.floor((total / picked.length) * 100) / 100;
              var rest = Number((total - base * picked.length).toFixed(2));
              for (var p = 0; p < picked.length; p += 1) {
                var input = picked[p].querySelector("[data-mem-amount]");
                if (input) {
                  input.value = (p === 0 ? Number((base + rest).toFixed(2)) : base).toFixed(2);
                }
              }
              refreshSum();
            });
          }

          refreshSum();

          var saveBtn = $("mtc-mem-save");
          if (saveBtn) {
            saveBtn.addEventListener("click", function () {
              var errorEl = $("mtc-mem-error");
              var payerValue = $("mtc-mem-payer") ? $("mtc-mem-payer").value : "";
              var members = [];
              var sum = 0;
              var rows = document.querySelectorAll("#mtc-mem-list .mtc-member-row");
              for (var r = 0; r < rows.length; r += 1) {
                var check = rows[r].querySelector("[data-mem-check]");
                if (!check || !check.checked) {
                  continue;
                }
                var key = attr(rows[r], "data-mem-key") || "";
                var name = attr(rows[r], "data-mem-name") || "我";
                var amountInput = rows[r].querySelector("[data-mem-amount]");
                var amountValue = num(amountInput ? amountInput.value : 0);
                sum += amountValue;
                members.push({
                  contact_id: key === "" ? null : Number(key),
                  member_name: name,
                  amount: Number(amountValue.toFixed(2)),
                  is_payer: key === payerValue ? 1 : 0
                });
              }
              if (!members.length) {
                if (errorEl) {
                  errorEl.textContent = "至少选择一位参与人";
                  errorEl.hidden = false;
                }
                return;
              }
              if (total > 0 && Math.abs(Number(sum.toFixed(2)) - total) > 0.01) {
                if (errorEl) {
                  errorEl.textContent = "各人金额合计 " + money(sum) + " 与账单金额 " + money(total) + " 不一致（误差需 ≤ 0.01）";
                  errorEl.hidden = false;
                }
                return;
              }
              saveBtn.disabled = true;
              postJSON("/api/records/" + recordId + "/members", { members: members }).then(
                function (data) {
                  meta.members = (data && data.members) || members;
                  meta.membersLoaded = true;
                  hideShell();
                  renderDetailMembers();
                  toast("分账已保存");
                },
                function (error) {
                  saveBtn.disabled = false;
                  if (errorEl) {
                    errorEl.textContent = error.message || "保存失败";
                    errorEl.hidden = false;
                  }
                }
              );
            });
          }
        }
      });
    });
  }

  /* ======================================================================
   * 9. 预算：首页预算卡增强 + 预算设置弹窗
   * ====================================================================== */

  function injectBudgetBlock() {
    var card = $("home-budget-card");
    if (!card || card.getAttribute("data-mtc-budget") === "1") {
      return;
    }
    var right = card.querySelector(".budget-right");
    if (!right) {
      return;
    }
    card.setAttribute("data-mtc-budget", "1");
    var block = document.createElement("div");
    block.className = "mtc-budget-extra";
    block.id = "mtc-budget-extra";
    block.innerHTML =
      '<div class="mtc-budget-remain" id="mtc-budget-remain">' +
      '<span>剩余</span><strong>—</strong>' +
      '<span class="mtc-hint">正在读取预算…</span>' +
      "</div>" +
      '<div class="mtc-block-head">' +
      '<span class="mtc-block-title">分类预算</span>' +
      '<span class="mtc-actions">' +
      '<button type="button" class="mtc-mini" id="mtc-budget-btn">预算设置</button>' +
      "</span></div>" +
      '<div class="mtc-cat-list" id="mtc-cat-list">' +
      '<p class="mtc-empty">正在读取预算…</p>' +
      "</div>";
    right.appendChild(block);

    var btn = $("mtc-budget-btn");
    if (btn) {
      btn.addEventListener("click", function () {
        openBudgetModal();
      });
    }
  }

  function loadBudgetStatus() {
    var period = currentPeriod();
    return getJSON("/api/budgets/status?period=" + encodeURIComponent(period)).then(
      function (data) {
        ST.budget = (data && data.status) || null;
        renderBudgetBlock();
        syncBudgetToLocalStorage();
        return ST.budget;
      },
      function () {
        ST.budget = null;
        renderBudgetBlock();
        return null;
      }
    );
  }

  /** 服务端总预算若与本地预算不一致，写回 localStorage 并触发一次刷新，让环形卡同步 */
  function syncBudgetToLocalStorage() {
    if (!ST.budget || !ST.budget.total) {
      return;
    }
    var amount = num(ST.budget.total.amount);
    if (amount <= 0) {
      return;
    }
    var key = "ai-accounting-budget";
    var saved = 0;
    try {
      saved = num(window.localStorage.getItem(key));
    } catch (error) {
      return;
    }
    if (Math.abs(saved - amount) < 0.005) {
      return;
    }
    try {
      window.localStorage.setItem(key, String(amount));
    } catch (error) {
      return;
    }
    if (typeof window.__zhRefresh === "function") {
      window.__zhRefresh("mtc-budget-sync");
    }
  }

  /** 读页面上已经渲染好的金额文本（script.js 的预算卡），解析成数字；读不到返回 null */
  function readDomMoney(id) {
    var el = $(id);
    if (!el) {
      return null;
    }
    var n = parseFloat(String(el.textContent || "").replace(/[^0-9.\-]/g, ""));
    return isFinite(n) ? n : null;
  }

  /** 本地预算：script.js 的 readBudget() 读的就是 localStorage 的 ai-accounting-budget */
  function readLocalBudget() {
    var n = 0;
    try {
      n = num(window.localStorage.getItem("ai-accounting-budget"));
    } catch (error) {
      n = 0;
    }
    return n > 0 ? n : 0;
  }

  function renderBudgetBlock() {
    var remainEl = $("mtc-budget-remain");
    var listEl = $("mtc-cat-list");
    if (!remainEl || !listEl) {
      return;
    }
    var status = ST.budget;
    var total = status && status.total ? status.total : null;
    var amount = total ? num(total.amount) : 0;
    var used = total ? num(total.used) : 0;
    var remain = total ? num(total.remaining) : 0;

    /* v0.16.25（S1）：服务端预算表里没有总预算时，以前这里写「还没有设置总预算」，
       但同一张卡上面（script.js 的 renderBudget）明明写着「预算 ¥3,000.00」——
       两处文案自相矛盾，用户会以为页面坏了。
       现在：只要预算卡上已经显示了一个 > 0 的预算值，就按同一个数算出剩余，
       两处永远一致；只有连预算卡都读不到预算值时，才退回「还没有设置总预算」。 */
    var fallbackAmount = 0;
    var fallbackUsed = 0;
    var fallbackPending = false;
    if (!(total && amount > 0)) {
      var domLimit = readDomMoney("budget-limit");
      if (domLimit !== null && domLimit > 0) {
        fallbackAmount = domLimit;
      } else {
        fallbackAmount = readLocalBudget();
        fallbackPending = !(fallbackAmount > 0);
      }
      var domSpent = readDomMoney("budget-spent");
      fallbackUsed = domSpent === null ? 0 : domSpent;
    }

    if (total && amount > 0) {
      remainEl.className = "mtc-budget-remain" + (remain < 0 ? " is-over" : "");
      remainEl.innerHTML =
        "<span>剩余</span><strong>" +
        money(remain) +
        "</strong>" +
        '<span class="mtc-hint">已用 ' +
        Math.round(clampPct(total.pct !== undefined ? total.pct : (used / amount) * 100)) +
        "%</span>";
    } else if (fallbackAmount > 0) {
      var fbRemain = fallbackAmount - fallbackUsed;
      var fbPct = (fallbackUsed / fallbackAmount) * 100;
      remainEl.className = "mtc-budget-remain" + (fbRemain < 0 ? " is-over" : "");
      remainEl.innerHTML =
        "<span>剩余</span><strong>" +
        money(fbRemain) +
        "</strong>" +
        '<span class="mtc-hint">已用 ' +
        Math.round(clampPct(fbPct)) +
        "%</span>";
    } else {
      remainEl.className = "mtc-budget-remain";
      remainEl.innerHTML =
        "<span>剩余</span><strong>—</strong>" +
        '<span class="mtc-hint">还没有设置总预算</span>';
      if (fallbackPending) {
        // 预算卡可能还没渲染出来，稍后再对一次账
        window.setTimeout(function () {
          try {
            renderBudgetBlock();
          } catch (error) {
            /* 忽略：下一轮刷新会再算 */
          }
        }, 900);
      }
    }

    var cats = status && status.categories ? status.categories : [];
    if (!cats.length) {
      listEl.innerHTML = '<p class="mtc-empty">还没有分类预算，点「预算设置」添加。</p>';
      return;
    }
    var html = "";
    for (var i = 0; i < cats.length; i += 1) {
      var cat = cats[i] || {};
      var catAmount = num(cat.amount);
      var catUsed = num(cat.used);
      var catPct = cat.pct !== undefined ? clampPct(cat.pct) : catAmount > 0 ? clampPct((catUsed / catAmount) * 100) : 0;
      var over = catAmount > 0 && catUsed > catAmount;
      html +=
        '<div class="mtc-cat-item">' +
        '<div class="mtc-cat-top">' +
        '<span class="mtc-cat-name">' +
        esc(cat.name || "未命名分类") +
        "</span>" +
        '<span class="mtc-cat-val' +
        (over ? " is-over" : "") +
        '">' +
        money(catUsed) +
        " / " +
        money(catAmount) +
        "</span></div>" +
        '<div class="mtc-bar"><div class="mtc-bar-fill' +
        (over ? " is-over" : "") +
        '" style="width:' +
        catPct +
        '%"></div></div>' +
        "</div>";
    }
    listEl.innerHTML = html;
  }

  function loadCategories() {
    if (ST.categories) {
      return Promise.resolve(ST.categories);
    }
    return getJSON("/api/categories").then(
      function (data) {
        var tree = (data && data.categories) || [];
        ST.categories = [];
        for (var i = 0; i < tree.length; i += 1) {
          var node = tree[i] || {};
          if (node.id === undefined || node.id === null) {
            continue;
          }
          ST.categories.push({ id: Number(node.id), name: String(node.name || "") });
        }
        return ST.categories;
      },
      function () {
        ST.categories = [];
        return ST.categories;
      }
    );
  }

  function openBudgetModal() {
    var period = currentPeriod();
    Promise.all([
      loadCategories(),
      getJSON("/api/budgets?period=" + encodeURIComponent(period)).then(
        function (data) {
          return (data && data.budgets) || [];
        },
        function () {
          return [];
        }
      ),
      loadBudgetStatus()
    ]).then(function (results) {
      var budgets = results[1] || [];
      var totalBudget = null;
      var catBudgets = [];
      for (var i = 0; i < budgets.length; i += 1) {
        var item = budgets[i] || {};
        if (item.scope === "total") {
          totalBudget = item;
        } else if (item.scope === "category") {
          catBudgets.push(item);
        }
      }
      var nameOfCategory = function (categoryId) {
        for (var c = 0; c < ST.categories.length; c += 1) {
          if (ST.categories[c].id === Number(categoryId)) {
            return ST.categories[c].name;
          }
        }
        var cats = (ST.budget && ST.budget.categories) || [];
        for (var d = 0; d < cats.length; d += 1) {
          if (Number(cats[d].category_id) === Number(categoryId)) {
            return String(cats[d].name || "");
          }
        }
        return "分类 #" + categoryId;
      };

      var rows = "";
      for (var j = 0; j < catBudgets.length; j += 1) {
        var cat = catBudgets[j];
        rows +=
          '<div class="mtc-budget-row" data-budget-id="' +
          esc(String(cat.id)) +
          '" data-category-id="' +
          esc(String(cat.category_id)) +
          '">' +
          '<span class="mtc-budget-row-name">' +
          esc(nameOfCategory(cat.category_id)) +
          "</span>" +
          '<input type="number" class="form-control form-control-sm" data-budget-amount step="0.01" min="0" inputmode="decimal" value="' +
          num(cat.amount).toFixed(2) +
          '">' +
          '<button type="button" class="mtc-mini" data-budget-remove>删除</button>' +
          "</div>";
      }

      var options = '<option value="">选择分类</option>';
      for (var k = 0; k < ST.categories.length; k += 1) {
        options +=
          '<option value="' + esc(String(ST.categories[k].id)) + '">' + esc(ST.categories[k].name) + "</option>";
      }

      openShell({
        title: "预算设置 · " + period,
        body:
          '<div class="mtc-modal-row">' +
          '<div class="mtc-grow"><label class="form-label" for="mtc-budget-total-input">本月总预算（元）</label>' +
          '<input class="form-control" id="mtc-budget-total-input" type="number" min="0" step="0.01" inputmode="decimal" value="' +
          (totalBudget ? num(totalBudget.amount).toFixed(2) : "") +
          '" placeholder="例如 3000"></div></div>' +
          '<div class="mtc-block-head" style="margin-top:12px">' +
          '<span class="mtc-block-title">分类预算</span></div>' +
          '<div class="mtc-scroll" id="mtc-budget-rows">' +
          (rows || '<p class="mtc-empty">还没有分类预算</p>') +
          "</div>" +
          '<div class="mtc-modal-row" style="margin-top:10px">' +
          '<div class="mtc-grow"><label class="form-label" for="mtc-budget-cat">新增分类</label>' +
          '<select class="form-select" id="mtc-budget-cat">' +
          options +
          "</select></div>" +
          '<div class="mtc-fixed" style="flex:0 0 110px"><label class="form-label" for="mtc-budget-cat-amount">金额</label>' +
          '<input class="form-control" id="mtc-budget-cat-amount" type="number" min="0" step="0.01" inputmode="decimal" placeholder="500"></div>' +
          '<div class="mtc-fixed"><button type="button" class="btn btn-outline-secondary" id="mtc-budget-add">添加</button></div>' +
          "</div>" +
          '<p class="mtc-hint">分类预算用于对照「已花 / 预算」，合计不受总预算限制。金额填 0 保存即删除该项。</p>' +
          '<p class="mtc-error" id="mtc-budget-error" hidden></p>',
        footer:
          '<button type="button" class="btn btn-light" data-bs-dismiss="modal">取消</button>' +
          '<button type="button" class="btn btn-primary" id="mtc-budget-save">保存</button>',
        onMount: function (bodyEl) {
          var rowsEl = $("mtc-budget-rows");
          var addBtn = $("mtc-budget-add");
          if (addBtn && rowsEl) {
            addBtn.addEventListener("click", function () {
              var catId = $("mtc-budget-cat") ? $("mtc-budget-cat").value : "";
              var amountValue = num($("mtc-budget-cat-amount") ? $("mtc-budget-cat-amount").value : 0);
              if (!catId) {
                return;
              }
              if (amountValue <= 0) {
                return;
              }
              var empty = rowsEl.querySelector(".mtc-empty");
              if (empty && empty.parentNode) {
                empty.parentNode.removeChild(empty);
              }
              // 已存在同名分类：直接改金额
              var existingRow = rowsEl.querySelector('[data-category-id="' + catId + '"]');
              if (existingRow) {
                var input = existingRow.querySelector("[data-budget-amount]");
                if (input) {
                  input.value = amountValue.toFixed(2);
                }
              } else {
                var div = document.createElement("div");
                div.className = "mtc-budget-row";
                div.setAttribute("data-budget-id", "");
                div.setAttribute("data-category-id", catId);
                var label = "";
                for (var c = 0; c < ST.categories.length; c += 1) {
                  if (String(ST.categories[c].id) === String(catId)) {
                    label = ST.categories[c].name;
                  }
                }
                div.innerHTML =
                  '<span class="mtc-budget-row-name">' +
                  esc(label) +
                  "</span>" +
                  '<input type="number" class="form-control form-control-sm" data-budget-amount step="0.01" min="0" value="' +
                  amountValue.toFixed(2) +
                  '">' +
                  '<button type="button" class="mtc-mini" data-budget-remove>删除</button>';
                rowsEl.appendChild(div);
              }
              if ($("mtc-budget-cat-amount")) {
                $("mtc-budget-cat-amount").value = "";
              }
            });
          }
          if (rowsEl) {
            rowsEl.addEventListener("click", function (event) {
              var removeBtn = closest(event.target, "[data-budget-remove]");
              if (!removeBtn) {
                return;
              }
              var rowEl = closest(removeBtn, ".mtc-budget-row");
              if (!rowEl) {
                return;
              }
              var removeErrorEl = $("mtc-budget-error");
              var removeBudgetId = attr(rowEl, "data-budget-id");
              removeBudgetId = removeBudgetId ? String(removeBudgetId).trim() : "";
              // 未落库的新增行：无 id 可删，直接移除 DOM 即可
              if (!removeBudgetId) {
                if (rowEl.parentNode) {
                  rowEl.parentNode.removeChild(rowEl);
                }
                return;
              }
              // 已落库的行：点击即真正删除，避免行从 DOM 移除后保存逻辑永远发不出 DELETE
              if (removeBtn.disabled) {
                return;
              }
              removeBtn.disabled = true;
              rowEl.setAttribute("data-budget-deleting", "1");
              delJSON("/api/budgets/" + encodeURIComponent(removeBudgetId)).then(
                function () {
                  rowEl.removeAttribute("data-budget-deleting");
                  if (rowEl.parentNode) {
                    rowEl.parentNode.removeChild(rowEl);
                  }
                  if (rowsEl && !rowsEl.querySelector(".mtc-budget-row")) {
                    rowsEl.innerHTML = '<p class="mtc-empty">还没有分类预算</p>';
                  }
                  if (removeErrorEl) {
                    removeErrorEl.textContent = "";
                    removeErrorEl.hidden = true;
                  }
                  toast("分类预算已删除");
                  loadBudgetStatus();
                },
                function (error) {
                  removeBtn.disabled = false;
                  rowEl.removeAttribute("data-budget-deleting");
                  if (removeErrorEl) {
                    removeErrorEl.textContent = (error && error.message) || "删除失败，请稍后重试";
                    removeErrorEl.hidden = false;
                  }
                  toast("删除失败：" + ((error && error.message) || "请稍后重试"), "error");
                }
              );
            });
          }

          var saveBtn = $("mtc-budget-save");
          if (saveBtn) {
            saveBtn.addEventListener("click", function () {
              var totalValue = num($("mtc-budget-total-input") ? $("mtc-budget-total-input").value : 0);
              var jobs = [];
              if (totalValue > 0) {
                jobs.push(
                  postJSON("/api/budgets", {
                    scope: "total",
                    category_id: null,
                    period: period,
                    amount: totalValue
                  })
                );
              } else if (totalBudget && totalBudget.id !== undefined) {
                // 总预算填 0 = 取消总预算
                jobs.push(delJSON("/api/budgets/" + totalBudget.id).then(null, function () {
                  return null;
                }));
              }
              var rowEls = document.querySelectorAll("#mtc-budget-rows .mtc-budget-row");
              for (var r = 0; r < rowEls.length; r += 1) {
                // 正在删除中的行跳过，避免与在途 DELETE 竞态时被重新 POST 回来
                if (attr(rowEls[r], "data-budget-deleting")) {
                  continue;
                }
                var amountInput = rowEls[r].querySelector("[data-budget-amount]");
                var categoryId = attr(rowEls[r], "data-category-id");
                var rowAmount = num(amountInput ? amountInput.value : 0);
                var rowBudgetId = attr(rowEls[r], "data-budget-id");
                if (rowAmount > 0) {
                  jobs.push(
                    postJSON("/api/budgets", {
                      scope: "category",
                      category_id: Number(categoryId),
                      period: period,
                      amount: rowAmount
                    }).then(null, function () {
                      return null;
                    })
                  );
                } else if (rowBudgetId) {
                  jobs.push(
                    delJSON("/api/budgets/" + rowBudgetId).then(null, function () {
                      return null;
                    })
                  );
                }
              }
              saveBtn.disabled = true;
              Promise.all(jobs).then(
                function () {
                  saveBtn.disabled = false;
                  hideShell();
                  toast("预算已保存");
                  loadBudgetStatus();
                },
                function (error) {
                  saveBtn.disabled = false;
                  var errorEl = $("mtc-budget-error");
                  if (errorEl) {
                    errorEl.textContent = error.message || "保存失败";
                    errorEl.hidden = false;
                  }
                }
              );
            });
          }
        }
      });
    });
  }

  /* ======================================================================
   * 10. 合并：复用既有批量管理选中状态
   * ====================================================================== */

  function ensureCombineButton() {
    var bar = $("batch-bar");
    if (!bar) {
      return;
    }
    var actions = bar.querySelector(".batch-bar-actions");
    if (!actions || $("mtc-combine-btn")) {
      syncCombineButton();
      return;
    }
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-sm btn-outline-secondary";
    btn.id = "mtc-combine-btn";
    btn.textContent = "合并账单";
    actions.insertBefore(btn, actions.firstChild);
    btn.addEventListener("click", function () {
      var checks = document.querySelectorAll("#bills-tbody .batch-check:checked");
      var ids = [];
      for (var i = 0; i < checks.length; i += 1) {
        var id = Number(attr(checks[i], "data-batch-record"));
        if (id) {
          ids.push(id);
        }
      }
      if (ids.length < 2) {
        toast("至少选择 2 笔账单才能合并", "warn");
        return;
      }
      btn.disabled = true;
      postJSON("/api/records/combine", { record_ids: ids }).then(
        function (data) {
          btn.disabled = false;
          var groupId = (data && data.group_id) || "";
          for (var j = 0; j < ids.length; j += 1) {
            ST.combined[String(ids[j])] = groupId || "1";
          }
          decorateSoon();
          toast("已合并 " + ids.length + " 笔账单");
        },
        function (error) {
          btn.disabled = false;
          toast(error.message || "合并失败", "error");
        }
      );
    });
    syncCombineButton();
  }

  function syncCombineButton() {
    var btn = $("mtc-combine-btn");
    if (!btn) {
      return;
    }
    var hasRecordChecks = !!document.querySelector("#bills-tbody .batch-check");
    btn.hidden = !hasRecordChecks;
  }

  /* ======================================================================
   * 11. 首页卡片自定义
   * ====================================================================== */

  function defaultCards() {
    var list = [];
    for (var i = 0; i < HOME_CARDS.length; i += 1) {
      list.push({ id: HOME_CARDS[i].id, visible: true, order: i });
    }
    return list;
  }

  function normalizeCards(raw) {
    var result = [];
    var seen = {};
    var list = Object.prototype.toString.call(raw) === "[object Array]" ? raw : [];
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i] || {};
      var rawId = String(item.id === undefined || item.id === null ? "" : item.id);
      var id = hasOwn(CARD_ALIAS, rawId) ? CARD_ALIAS[rawId] : "";
      if (!id || seen[id]) {
        continue;
      }
      seen[id] = true;
      result.push({
        id: id,
        visible: item.visible === undefined ? true : !!item.visible,
        order: num(item.order)
      });
    }
    // 补齐后端没返回的卡片，保证 7 张卡都有落点
    for (var j = 0; j < HOME_CARDS.length; j += 1) {
      if (!seen[HOME_CARDS[j].id]) {
        result.push({ id: HOME_CARDS[j].id, visible: true, order: j });
      }
    }
    // 同栏按 order 稳定排序（中栏在前、右栏在后），再把 order 归一成 0..n，
    // 后端对 order 的上限是 99，归一化顺便避免越界 400。
    var rank = function (id) {
      var info = cardById(id);
      return info && info.col === "rail" ? 1 : 0;
    };
    result.sort(function (a, b) {
      var ra = rank(a.id);
      var rb = rank(b.id);
      if (ra !== rb) {
        return ra - rb;
      }
      return a.order - b.order;
    });
    for (var k = 0; k < result.length; k += 1) {
      result[k].order = k;
    }
    return result;
  }

  function loadHomeCards() {
    return getJSON("/api/home-cards").then(
      function (data) {
        // 用户在编辑器里已经改过：以用户当前操作为准，不被迟到的回包覆盖
        if (!ST.cardsDirty) {
          ST.cards = normalizeCards(data && data.cards);
          applyHomeCards();
          renderCardEditor();
        }
        ST.cardsLoaded = true;
        return ST.cards;
      },
      function () {
        if (!ST.cardsDirty) {
          ST.cards = normalizeCards(defaultCards());
          applyHomeCards();
          renderCardEditor();
        }
        ST.cardsLoaded = true;
        return ST.cards;
      }
    );
  }

  function applyHomeCards() {
    var counters = { center: 0, rail: 0 };
    for (var i = 0; i < ST.cards.length; i += 1) {
      var entry = ST.cards[i];
      var card = cardById(entry.id);
      if (!card) {
        continue;
      }
      var node = $(card.dom);
      if (!node) {
        continue;
      }
      node.classList.toggle("mtc-card-hidden", !entry.visible);
      node.style.order = String(counters[card.col] !== undefined ? counters[card.col] : 0);
      counters[card.col] = (counters[card.col] || 0) + 1;
    }
  }

  function injectHomeTools() {
    var home = $("page-home");
    if (!home || $("mtc-home-tools")) {
      return;
    }
    var tools = document.createElement("div");
    tools.className = "mtc-home-tools";
    tools.id = "mtc-home-tools";
    tools.innerHTML =
      '<button type="button" class="btn btn-sm btn-outline-secondary" id="mtc-cards-toggle" aria-expanded="false">编辑卡片</button>';

    var editor = document.createElement("div");
    editor.className = "mtc-card-editor";
    editor.id = "mtc-card-editor";
    editor.hidden = true;
    editor.innerHTML =
      '<div id="mtc-card-rows"></div>' +
      '<div class="mtc-editor-foot">' +
      '<span class="mtc-hint">勾选=显示；↑↓ 只在同一栏内调整顺序（桌面两栏布局）。</span>' +
      '<span class="mtc-actions">' +
      '<button type="button" class="btn btn-sm btn-light" id="mtc-cards-reset">恢复默认</button>' +
      '<button type="button" class="btn btn-sm btn-primary" id="mtc-cards-save">保存</button>' +
      "</span></div>";

    var grid = home.querySelector(".dash-grid");
    if (grid) {
      home.insertBefore(tools, grid);
      home.insertBefore(editor, grid);
    } else {
      home.appendChild(tools);
      home.appendChild(editor);
    }

    var toggle = $("mtc-cards-toggle");
    if (toggle) {
      toggle.addEventListener("click", function () {
        var el = $("mtc-card-editor");
        if (!el) {
          return;
        }
        el.hidden = !el.hidden;
        toggle.setAttribute("aria-expanded", el.hidden ? "false" : "true");
        toggle.textContent = el.hidden ? "编辑卡片" : "收起编辑";
        if (!el.hidden) {
          ST.cardsDirty = false;
          loadHomeCards();
        }
      });
    }

    var rowsBox = $("mtc-card-rows");
    if (rowsBox) {
      rowsBox.addEventListener("change", function () {
        ST.cardsDirty = true;
      });
    }
    var save = $("mtc-cards-save");
    if (save) {
      save.addEventListener("click", function () {
        var rows = document.querySelectorAll("#mtc-card-rows [data-card-row]");
        var next = [];
        // 编辑器按「中栏 → 右栏」分组展示，保存时用全局连续 order，
        // 后端的扁平 order 才不会把两栏交错排到一起。
        for (var i = 0; i < rows.length; i += 1) {
          var id = attr(rows[i], "data-card-row");
          if (!cardById(id)) {
            continue;
          }
          var check = rows[i].querySelector("input[type=checkbox]");
          next.push({
            id: id,
            visible: !!(check && check.checked),
            order: next.length
          });
        }
        save.disabled = true;
        postJSON("/api/home-cards", { cards: next }).then(
          function (data) {
            save.disabled = false;
            ST.cardsDirty = false;
            ST.cards = normalizeCards((data && data.cards) || next);
            applyHomeCards();
            renderCardEditor();
            toast("首页布局已保存");
          },
          function (error) {
            save.disabled = false;
            // 接口未就绪时也把本地结果应用上，至少本次会话可用
            ST.cards = normalizeCards(next);
            applyHomeCards();
            ST.cardsDirty = true;
            toast(error.message || "保存失败，已仅在本页生效", "warn");
          }
        );
      });
    }
    var reset = $("mtc-cards-reset");
    if (reset) {
      reset.addEventListener("click", function () {
        ST.cardsDirty = true;
        ST.cards = normalizeCards(defaultCards());
        applyHomeCards();
        renderCardEditor();
        toast("已恢复默认布局，记得点保存");
      });
    }
  }

  function renderCardEditor() {
    var box = $("mtc-card-rows");
    if (!box || !ST.cards.length) {
      return;
    }
    var cols = [
      { key: "center", label: "中栏" },
      { key: "rail", label: "右栏" }
    ];
    var html = "";
    for (var c = 0; c < cols.length; c += 1) {
      var group = [];
      for (var i = 0; i < ST.cards.length; i += 1) {
        var card = cardById(ST.cards[i].id);
        if (card && card.col === cols[c].key) {
          group.push(ST.cards[i]);
        }
      }
      if (!group.length) {
        continue;
      }
      html +=
        '<div class="mtc-editor-group">' + cols[c].label + "</div>";
      for (var g = 0; g < group.length; g += 1) {
        var entry = group[g];
        var info = cardById(entry.id);
        html +=
          '<div class="mtc-editor-row" data-card-row="' +
          esc(entry.id) +
          '">' +
          '<label class="mtc-editor-label"><input type="checkbox"' +
          (entry.visible ? " checked" : "") +
          "><span>" +
          esc(info ? info.label : entry.id) +
          "</span></label>" +
          '<span class="mtc-editor-move">' +
          '<button type="button" data-card-move="up" aria-label="上移"' +
          (g === 0 ? " disabled" : "") +
          ">↑</button>" +
          '<button type="button" data-card-move="down" aria-label="下移"' +
          (g === group.length - 1 ? " disabled" : "") +
          ">↓</button>" +
          "</span></div>";
      }
    }
    box.innerHTML = html;
  }

  document.addEventListener("click", function (event) {
    var btn = closest(event.target, "[data-card-move]");
    if (!btn || btn.disabled) {
      return;
    }
    var row = closest(btn, "[data-card-row]");
    if (!row) {
      return;
    }
    var id = attr(row, "data-card-row");
    var direction = attr(btn, "data-card-move") === "up" ? -1 : 1;
    var card = cardById(id);
    if (!card) {
      return;
    }
    var sameCol = [];
    for (var i = 0; i < ST.cards.length; i += 1) {
      var info = cardById(ST.cards[i].id);
      if (info && info.col === card.col) {
        sameCol.push(ST.cards[i]);
      }
    }
    var index = -1;
    for (var j = 0; j < sameCol.length; j += 1) {
      if (sameCol[j].id === id) {
        index = j;
      }
    }
    var target = index + direction;
    if (index < 0 || target < 0 || target >= sameCol.length) {
      return;
    }
    var moved = sameCol[index];
    sameCol[index] = sameCol[target];
    sameCol[target] = moved;
    // 把重排结果写回全局数组（同栏的相对位置变化）
    var queue = sameCol.slice();
    var next = [];
    var used = 0;
    for (var k = 0; k < ST.cards.length; k += 1) {
      var entryInfo = cardById(ST.cards[k].id);
      if (entryInfo && entryInfo.col === card.col) {
        next.push(queue[used]);
        used += 1;
      } else {
        next.push(ST.cards[k]);
      }
    }
    ST.cards = next;
    ST.cardsDirty = true;
    applyHomeCards();
    renderCardEditor();
  });

  /* ======================================================================
   * 12. 账单页「按标签」筛选
   * ====================================================================== */

  var tagFilterActive = 0;
  var tagFilterIds = null; // {recordId:true} 全库命中集合；null = 未取到（退回按页判断）

  function injectBillTagFilter() {
    var body = $("bills-filters-body");
    if (!body || $("mtc-tag-filter")) {
      return;
    }
    var wrap = body.querySelector(".bills-filters") || body;
    var select = document.createElement("select");
    select.className = "form-select form-select-sm mtc-filter-select";
    select.id = "mtc-tag-filter";
    select.setAttribute("aria-label", "按标签筛选");
    select.innerHTML = '<option value="">全部标签</option>';
    wrap.appendChild(select);

    var hint = document.createElement("p");
    hint.className = "mtc-hint";
    hint.id = "mtc-tag-filter-hint";
    hint.hidden = true;
    var panel = $("bills-filter-panel");
    if (panel) {
      panel.appendChild(hint);
    }

    select.addEventListener("change", function () {
      applyTagFilter(Number(select.value) || 0);
    });
    refreshTagFilterOptions();
  }

  function refreshTagFilterOptions() {
    var select = $("mtc-tag-filter");
    if (!select) {
      return;
    }
    var keep = select.value;
    var html = '<option value="">全部标签</option>';
    for (var i = 0; i < ST.tags.length; i += 1) {
      html += '<option value="' + ST.tags[i].id + '">' + esc(ST.tags[i].name) + "</option>";
    }
    select.innerHTML = html;
    if (keep) {
      select.value = keep;
    }
  }

  /** 切换标签筛选：优先用「按标签取全库账单 id」，拿不到再退回按页判断 */
  function applyTagFilter(tagId) {
    tagFilterActive = tagId;
    if (!tagId) {
      tagFilterIds = null;
      paintTagFilter();
      return;
    }
    getJSON("/api/tags/" + tagId + "/records").then(
      function (data) {
        var ids = (data && data.record_ids) || [];
        var map = {};
        for (var i = 0; i < ids.length; i += 1) {
          map[String(ids[i])] = true;
        }
        tagFilterIds = map;
        // 命中集合是权威的，顺手把当前页这些账的徽标也拉齐
        var rows = document.querySelectorAll("#bills-tbody tr[data-record-id]");
        var need = [];
        for (var j = 0; j < rows.length && need.length < 40; j += 1) {
          need.push(Number(attr(rows[j], "data-record-id")));
        }
        enqueueEnrich(need);
        paintTagFilter();
      },
      function () {
        // 接口未就绪：退回「当前页按每笔标签判断」
        tagFilterIds = null;
        var rows = document.querySelectorAll("#bills-tbody tr[data-record-id]");
        var need = [];
        for (var k = 0; k < rows.length && need.length < 40; k += 1) {
          need.push(Number(attr(rows[k], "data-record-id")));
        }
        enqueueEnrich(need);
        paintTagFilter();
      }
    );
  }

  function paintTagFilter() {
    var rows = document.querySelectorAll("#bills-tbody tr[data-record-id]");
    var hint = $("mtc-tag-filter-hint");
    if (!tagFilterActive) {
      for (var i = 0; i < rows.length; i += 1) {
        rows[i].style.display = "";
      }
      if (hint) {
        hint.hidden = true;
      }
      return;
    }
    var shown = 0;
    var unknown = 0;
    var totalHit = tagFilterIds ? Object.keys(tagFilterIds).length : 0;
    for (var j = 0; j < rows.length; j += 1) {
      var recordId = Number(attr(rows[j], "data-record-id"));
      if (tagFilterIds) {
        var hit = !!tagFilterIds[String(recordId)];
        rows[j].style.display = hit ? "" : "none";
        if (hit) {
          shown += 1;
        }
        continue;
      }
      var meta = metaOf(recordId);
      if (!meta.tagsLoaded) {
        unknown += 1;
        rows[j].style.display = "";
        continue;
      }
      var matched = false;
      for (var t = 0; t < meta.tags.length; t += 1) {
        if (meta.tags[t].id === tagFilterActive) {
          matched = true;
        }
      }
      rows[j].style.display = matched ? "" : "none";
      if (matched) {
        shown += 1;
      }
    }
    if (hint) {
      hint.hidden = false;
      hint.textContent = tagFilterIds
        ? "按标签筛选：全库命中 " + totalHit + " 笔，本页显示 " + shown + " 笔（翻页后继续生效）。"
        : "按标签筛选：本页命中 " + shown + " 笔" + (unknown ? "（还有 " + unknown + " 笔正在读取）" : "") + "。";
    }
  }

  /** 兼容旧名：装饰完账单行后重新套一次筛选 */
  function applyTagFilterIfActive() {
    if (!tagFilterActive) {
      return;
    }
    paintTagFilter();
  }

  /* ======================================================================
   * 13. 事件绑定与观察器
   * ====================================================================== */

  function bindModalHooks() {
    var recordModal = $("record-modal");
    if (recordModal) {
      recordModal.addEventListener("show.bs.modal", function () {
        onRecordModalShown();
      });
      // 点「保存」时先把当前表单状态记成待落库数据，再用 Toast 的成功文案确认落库
      recordModal.addEventListener(
        "click",
        function (event) {
          if (closest(event.target, "#save-btn")) {
            ST.pending = null;
            ST.pendingRecordId = ST.editingId;
            var tagIds = readPickerSelection();
            if (tagIds.length) {
              ST.pending = ST.pending || {};
              ST.pending.tags = tagIds;
            }
            var inst = readInstForm();
            if (inst && inst.total_periods > 0) {
              ST.pending = ST.pending || {};
              ST.pending.inst = inst;
            }
          }
        },
        true
      );
      recordModal.addEventListener("hidden.bs.modal", function () {
        // 弹窗关掉后清掉表单侧状态；待落库数据要留到 Toast 回来
        ST.editingId = 0;
      });
    }

    var detailModal = $("record-detail-modal");
    if (detailModal) {
      detailModal.addEventListener("shown.bs.modal", function () {
        onDetailShown();
      });
    }
  }

  function bindToastWatcher() {
    var stack = $("toast-stack");
    if (!stack || !window.MutationObserver) {
      return;
    }
    var observer = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i += 1) {
        var added = mutations[i].addedNodes || [];
        for (var j = 0; j < added.length; j += 1) {
          var node = added[j];
          if (!node || node.nodeType !== 1) {
            continue;
          }
          var text = String(node.textContent || "");
          if (text.indexOf("已保存修改") >= 0) {
            flushPendingMeta("update");
          } else if (text.indexOf("记账成功") >= 0) {
            flushPendingMeta("create");
            loadBudgetStatus();
          }
        }
      }
    });
    observer.observe(stack, { childList: true });
  }

  function bindRowObservers() {
    if (!window.MutationObserver) {
      window.setInterval(decorateSoon, 1500);
      window.setInterval(syncCombineButton, 1500);
      return;
    }
    var ids = ["record-list", "bills-tbody", "day-records", "account-records"];
    var observer = new MutationObserver(function () {
      if (ST.suppressObserver) {
        return;
      }
      decorateSoon();
      syncCombineButton();
    });
    for (var i = 0; i < ids.length; i += 1) {
      var node = $(ids[i]);
      if (node) {
        observer.observe(node, { childList: true, subtree: false });
      }
    }
    var tbody = $("bills-tbody");
    if (tbody) {
      // 行是直接重建的（innerHTML），childList 即可覆盖
      observer.observe(tbody, { childList: true });
    }
  }

  function bindBatchBarObserver() {
    if (!window.MutationObserver) {
      window.setInterval(ensureCombineButton, 1500);
      ensureCombineButton();
      return;
    }
    var observer = new MutationObserver(function () {
      ensureCombineButton();
    });
    observer.observe(document.body, { childList: true });
    ensureCombineButton();
  }

  function bindBudgetWatcher() {
    var spent = $("budget-spent");
    if (!spent || !window.MutationObserver) {
      return;
    }
    var timer = null;
    var observer = new MutationObserver(function () {
      if (timer) {
        window.clearTimeout(timer);
      }
      timer = window.setTimeout(function () {
        timer = null;
        loadBudgetStatus();
      }, 500);
    });
    observer.observe(spent, { childList: true, characterData: true, subtree: true });
  }

  function bindGlobalEvents() {
    // 内联「按标签筛选」下拉需要标签数据
    var select = $("mtc-tag-filter");
    if (select) {
      select.addEventListener("focus", function () {
        loadTags().then(refreshTagFilterOptions);
      });
    }
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) {
        decorateSoon();
      }
    });
  }

  /* ======================================================================
   * 14. 启动
   * ====================================================================== */

  function boot() {
    injectFormFields();
    injectDetailExtra();
    injectBudgetBlock();
    /* v0.16.34.15：首页卡片编辑入口（#mtc-home-tools / #mtc-cards-toggle）按用户要求移除，
       卡片显示与排序改由设置页管理；函数保留但不调用，避免其他地方引用报错。 */
    /* injectHomeTools(); */
    injectBillTagFilter();
    bindModalHooks();
    bindToastWatcher();
    bindRowObservers();
    bindBatchBarObserver();
    bindBudgetWatcher();
    bindGlobalEvents();

    loadTags().then(refreshTagFilterOptions);
    loadHomeCards();
    loadBudgetStatus();
    decorateSoon();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  // 便于排查：控制台里能看到本模块状态
  window.__mtc = {
    version: "0.16",
    state: ST,
    reload: function () {
      loadTags(true).then(refreshTagFilterOptions);
      loadHomeCards();
      loadBudgetStatus();
    }
  };
})();
