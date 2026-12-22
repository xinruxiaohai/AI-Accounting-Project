/* ==========================================================================
 * 智汇账 · 记一笔「内置数字键盘」补丁（record-keypad v031）
 * 文件：static/record-keypad-v031.js
 * 作者：G1（2026-12-12）
 * --------------------------------------------------------------------------
 * 这个文件只做三件事：
 *   1) 给手机端「记一笔」装一套自绘数字键盘（不依赖系统软键盘）；
 *   2) 键盘按键**只往 #amount 里写文本并派发 input 事件**，绝不自己算金额；
 *   3) 顺手维护两个纯展示属性：#record-modal[data-type]（给双卡 / 皮肤用）、
 *      转账双卡右侧的 −¥/+¥ 数字（只读 #amount 的展示镜像，不参与账务）。
 *
 * 因此下面这条链一行都没动，全部原样跑：
 *   #amount.value → amountFromInput() → collectRecordValues() → saveRecord()
 * 保存 = 直接 document.getElementById('save-btn').click()（同一个保存入口、同一把锁）。
 *
 * 硬约束：static/script.js / style.css / mobile-layout-v025.css 零改动。
 * ========================================================================== */
(function () {
  "use strict";

  var MODAL_ID = "record-modal";
  var KEYPAD_ID = "record-keypad";
  var AMOUNT_ID = "amount";
  var MAX_LEN = 40;              // 防手滑输超长
  var SAVE_GUARD_MS = 350;       // 键盘「保存」双击保护（saveRecord 自身还有 lockAction）

  var state = {
    fx: false,          // 当前是否处于算式层
    lastSaveAt: 0,      // 上一次点键盘保存的时间
    origPlaceholder: null,
    origNotePlaceholder: null,
    bound: false,
    closeOptions: null,   // 由 bindEntryOptions 注入：保存前收起内联快捷项，键盘目标回到金额
  };

  function $(id) {
    return document.getElementById(id);
  }

  function modalEl() {
    return $(MODAL_ID);
  }

  function amountEl() {
    return $(AMOUNT_ID);
  }

  function isMobile() {
    try {
      return window.matchMedia("(max-width: 768px)").matches;
    } catch (error) {
      return window.innerWidth <= 768;
    }
  }

  /* ------------------------------------------- 大金额宽度自适应（展示层） */

  /**
   * #amount 是 input，宽度不会跟着内容走：手机上默认 20ch，会把 ¥ 推到最左边、
   * 数字贴最右边，中间空一大片。这里用一个离屏 span 量一下当前文本宽度，
   * 把 input 的 width 设成实测值，让「¥ 12.5」紧贴右对齐。
   * 只改 style.width，不碰 value / 不参与账务。
   */
  function fitAmountWidth() {
    var input = amountEl();
    if (!input) {
      return;
    }
    if (!isMobile()) {
      input.style.width = "";
      return;
    }
    var probe = $("rk-amount-probe");
    if (!probe) {
      probe = document.createElement("span");
      probe.id = "rk-amount-probe";
      probe.setAttribute("aria-hidden", "true");
      probe.style.cssText =
        "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;pointer-events:none;";
      document.body.appendChild(probe);
    }
    var style = window.getComputedStyle(input);
    probe.style.font = style.font;
    probe.style.fontFamily = style.fontFamily;
    probe.style.fontSize = style.fontSize;
    probe.style.fontWeight = style.fontWeight;
    probe.style.letterSpacing = style.letterSpacing;
    var text = String(input.value || "");
    if (!text) {
      probe.style.fontSize = window.getComputedStyle(input, "::placeholder").fontSize || "20px";
      text = input.getAttribute("placeholder") || "0.00";
    }
    probe.textContent = text;
    var width = Math.ceil(probe.getBoundingClientRect().width) + 6;
    input.style.width = Math.max(84, width) + "px";
  }

  /* ---------------------------------------------------------------- 写值 */

  /**
   * 唯一写值入口：写 #amount.value + 派发 input。
   * 派发 input 之后，script.js 里已有的两处监听会自动跑：
   *   · $("amount").input → updateAmountHint()（公式提示）
   *   · bindErrorClearing() 在 .form-control 上的 input → 清红框
   */
  /** 当前键盘写入目标：手机端打开手续费内联输入时写 #fee，否则写 #amount。 */
  function padTarget() {
    var modal = modalEl();
    if (modal && modal.dataset.padTarget === "fee" && isMobile()) {
      var fee = $("fee");
      if (fee && !fee.disabled && !fee.closest(".d-none")) {
        return fee;
      }
    }
    return amountEl();
  }

  function writeTarget(input, next) {
    if (!input) {
      return;
    }
    var text = String(next === null || next === undefined ? "" : next);
    if (text.length > MAX_LEN) {
      return;
    }
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    if (input === amountEl()) {
      syncCardAmounts();
      fitAmountWidth();
    }
  }

  function writeAmount(next) {
    writeTarget(amountEl(), next);
  }

  function currentValue(input) {
    input = input || amountEl();
    return input ? String(input.value || "") : "";
  }

  /** 末尾「数字段」——从串尾往前找到第一个运算符，取其后子串 */
  function tailSegment(text) {
    var match = String(text || "").match(/[+\-*/()%]([^+\-*/()%]*)$/);
    return match ? match[1] : String(text || "");
  }

  function appendKey(k) {
    var input = padTarget();
    var value = currentValue(input);
    if (input !== amountEl()) {
      // 手续费等简单小数输入：只收数字与一个小数点，不参与公式
      if (k === ".") {
        if (value.indexOf(".") !== -1) {
          return;
        }
        if (!value || value === "0") {
          writeTarget(input, "0.");
          return;
        }
        writeTarget(input, value + ".");
        return;
      }
      if (!/^\d$/.test(k)) {
        return;
      }
      if (value === "0") {
        writeTarget(input, k);
        return;
      }
      writeTarget(input, value + k);
      return;
    }
    if (k === ".") {
      var seg = tailSegment(value);
      if (seg.indexOf(".") !== -1) {
        return; // 这一段已经有小数点了，忽略
      }
      if (!seg.length) {
        writeAmount(value + "0.");
        return;
      }
    }
    writeAmount(value + k);
  }

  function backspace() {
    var input = padTarget();
    var value = currentValue(input);
    if (!value.length) {
      return;
    }
    if (input !== amountEl()) {
      writeTarget(input, value.length === 1 ? "" : value.slice(0, -1));
      return;
    }
    writeAmount(value.slice(0, -1));
  }

  /* ---------------------------------------------------- 转账双卡的 −¥/+¥ */

  /** 把 #amount 的文本变成展示用金额（只读，绝不参与校验） */
  function displayAmount(text) {
    var raw = String(text || "").trim();
    var num = null;
    if (!raw) {
      num = 0;
    } else if (/^\d+(\.\d+)?$/.test(raw)) {
      num = Number(raw);
    } else if (typeof window.amountFromInput === "function") {
      var parsed = window.amountFromInput(raw);
      if (parsed && parsed.ok) {
        num = parsed.value;
      }
    }
    if (num === null || !Number.isFinite(num)) {
      return "—";
    }
    var symbol = document.querySelector("#amount-col .input-group-text");
    return (symbol ? symbol.textContent.trim() : "¥") + Number(num).toFixed(2);
  }

  /* v0.16.64：转出 / 转入卡片左侧显示对应账户图标（与账户列表同一套 entityIconHtml），
     换账户、交换、编辑回显、连续记账后自动刷新；名字没变时不重写 DOM。 */
  var lastCardIconKey = "";
  function syncCardIcons() {
    var outSel = $("account");
    var inSel = $("to-account");
    var outName = outSel ? outSel.value : "";
    var inName = inSel ? inSel.value : "";
    var key = outName + "\u0001" + inName;
    if (key === lastCardIconKey) {
      return;
    }
    lastCardIconKey = key;
    var render = typeof window.entityIconHtml === "function" ? window.entityIconHtml : null;
    var paint = function (hostId, name) {
      var host = $(hostId);
      if (!host) {
        return;
      }
      host.innerHTML = render ? render("account", name || "账户", 32, "solid") : "";
    };
    paint("rk-out-ico", outName);
    paint("rk-in-ico", inName);
  }

  function syncCardAmounts() {
    syncCardIcons();
    var text = currentValue();
    var shown = displayAmount(text);
    var out = $("rk-out-amount");
    var into = $("rk-in-amount");
    if (out) {
      out.textContent = "−" + shown;
    }
    if (into) {
      into.textContent = "+" + shown;
    }
  }

  /* ------------------------------------------------------------- 键盘层 */

  function setPadLayer(useFx) {
    var pad = $(KEYPAD_ID);
    if (!pad) {
      return;
    }
    state.fx = !!useFx;
    var num = pad.querySelector(".rk-pad-num");
    var fx = pad.querySelector(".rk-pad-fx");
    if (num) {
      num.hidden = state.fx;
    }
    if (fx) {
      fx.hidden = !state.fx;
    }
  }

  /* --------------------------------------------------------- 保存 / 再记 */

  /**
   * 保存 = 复用 #save-btn 的点击（script.js 的唯一保存入口 saveRecord()）。
   * 「再记」= 先勾上 #continuous-mode 再点保存 —— 连续记账是既有能力，
   * 保存成功后由 prepareNextContinuousRecord() 清金额、保留分类 / 账户 / 时间。
   */
  function doSave(continuous) {
    var btn = $("save-btn");
    if (!btn) {
      return;
    }
    var now = Date.now();
    if (now - state.lastSaveAt < SAVE_GUARD_MS) {
      return;
    }
    state.lastSaveAt = now;

    var toggle = $("continuous-mode");
    if (toggle) {
      toggle.checked = !!continuous;
    }
    if (typeof state.closeOptions === "function") {
      state.closeOptions(false);
    }
    btn.click();

    // 连续记账保存后 prepareNextContinuousRecord() 直接清空 #amount.value（不派发 input），
    // 这里补两次延迟同步，让双卡上的 −¥/+¥ 跟着回到 0（纯展示，无账务影响）。
    window.setTimeout(syncCardAmounts, 420);
    window.setTimeout(syncCardAmounts, 1200);
  }

  /* ------------------------------------------------------------- 按键派发 */

  function handleKey(k) {
    if (k === null || k === undefined || k === "") {
      return;
    }
    if (/^\d$/.test(k)) {
      appendKey(k);
      return;
    }
    switch (k) {
      case ".":
        appendKey(".");
        break;
      case "+":
      case "-":
      case "*":
      case "/":
      case "(":
      case ")":
      case "%":
        appendKey(k);
        break;
      case "del":
        backspace();
        break;
      case "clear":
        writeTarget(padTarget(), "");
        break;
      case "fx":
        if (padTarget() === amountEl()) setPadLayer(true);
        break;
      case "back":
        if (padTarget() === amountEl()) setPadLayer(false);
        break;
      case "again":
        doSave(true);
        break;
      case "save":
        doSave(false);
        break;
      default:
        break;
    }
  }

  /* ------------------------------------- 分类网格内部滚动 → 浮层定位补偿 */

  /**
   * 手机端 21 个支出分类会把大金额顶出首屏，所以 #category-grid 被 CSS 封顶 3 行、
   * 自己滚。script.js 的 positionCategoryFlyout() 用 item.offsetTop 定位
   * （相对 #cat-picker，不含栅格自身的 scrollTop），滚动后浮层会高位错开。
   * 这里只做一次展示层补偿：点分类后把浮层的 top 减掉 scrollTop，别的都不碰。
   */
  function bindGridScrollFix() {
    var grid = $("category-grid");
    if (!grid || grid.dataset.rkFix === "1") {
      return;
    }
    grid.dataset.rkFix = "1";
    grid.addEventListener("click", function () {
      var scrolled = grid.scrollTop;
      if (!scrolled) {
        return;
      }
      window.setTimeout(function () {
        var flyout = $("category-flyout");
        if (!flyout || flyout.classList.contains("d-none")) {
          return;
        }
        var top = parseFloat(flyout.style.top || "0");
        if (Number.isFinite(top)) {
          flyout.style.top = Math.max(0, top - scrolled) + "px";
        }
      }, 0);
    });
  }

  /* ---------------------------------------------------------------- 绑定 */

  function bindKeypad() {
    var pad = $(KEYPAD_ID);
    if (!pad || pad.dataset.bound === "1") {
      return;
    }
    pad.dataset.bound = "1";

    // 按下时不让焦点跳走（否则移动端可能把页面滚回顶部）。
    // 用 mousedown 而不是 pointerdown：一定不会吞掉随后的 click。
    pad.addEventListener(
      "mousedown",
      function (event) {
        var key = event.target && event.target.closest ? event.target.closest(".rk-key") : null;
        if (key) {
          event.preventDefault();
        }
      },
      false
    );

    // 容器级委托（同 bindRecordShortcuts / bindCategoryPicker 的风格）
    pad.addEventListener("click", function (event) {
      var key = event.target && event.target.closest ? event.target.closest(".rk-key") : null;
      if (!key) {
        return;
      }
      event.preventDefault();
      handleKey(key.getAttribute("data-k"));
    });
  }

  function bindSwap() {
    var swap = $("rk-swap");
    if (!swap || swap.dataset.bound === "1") {
      return;
    }
    swap.dataset.bound = "1";
    swap.addEventListener("click", function () {
      var from = $("account");
      var to = $("to-account");
      if (!from || !to) {
        return;
      }
      var tmp = from.value;
      from.value = to.value;
      to.value = tmp;
      // 两个 select 都由 fillAccountSelects() 灌了全量账户，交换 value 一定命中
      from.dispatchEvent(new Event("change", { bubbles: true }));
      syncCardAmounts();
    });
  }

  /* -------------------------------------------------------- 手机 / 桌面模式 */

  /**
   * 手机：显示内置键盘 + #amount 只读（readonly 才是真正不弹系统软键盘的原因，
   *       inputmode="none" 只是补充；readonly 仍可 focus / setSelectionRange，
   *       所以 applyAmountShortcut() 与 focusAmountAfterContinuousSave() 都不会报错）。
   * 桌面：键盘隐藏，#amount 恢复自由输入（公式照旧手打），行为与今天完全一致。
   */
  function syncMode() {
    var input = amountEl();
    var pad = $(KEYPAD_ID);
    if (!input || !pad) {
      return;
    }
    var on = isMobile();

    pad.hidden = !on;
    if (on) {
      if (state.origPlaceholder === null) {
        state.origPlaceholder = input.getAttribute("placeholder");
      }
      input.setAttribute("readonly", "readonly");
      input.setAttribute("inputmode", "none");
      input.setAttribute("tabindex", "-1");
      input.setAttribute("placeholder", "0.00");

      var note = $("note");
      if (note) {
        if (state.origNotePlaceholder === null) {
          state.origNotePlaceholder = note.getAttribute("placeholder");
        }
        note.setAttribute("placeholder", "点击输入备注或分类名");
      }
    } else {
      input.removeAttribute("readonly");
      input.setAttribute("inputmode", "decimal");
      input.removeAttribute("tabindex");
      if (state.origPlaceholder !== null) {
        input.setAttribute("placeholder", state.origPlaceholder);
      }
      var noteEl = $("note");
      if (noteEl && state.origNotePlaceholder !== null) {
        noteEl.setAttribute("placeholder", state.origNotePlaceholder);
      }
    }
    var fee = $("fee");
    if (fee) {
      if (on) {
        if (!fee.dataset.rkType) fee.dataset.rkType = fee.type || "number";
        if (fee.type !== "text") fee.type = "text";
        fee.setAttribute("readonly", "readonly");
        fee.setAttribute("inputmode", "none");
        fee.setAttribute("tabindex", "-1");
        if (!fee.getAttribute("placeholder")) fee.setAttribute("placeholder", "0.00");
      } else {
        var feeVal = String(fee.value || "").trim();
        if (/\.$/.test(feeVal)) fee.value = feeVal.slice(0, -1);
        if (fee.value === "") fee.value = "0";
        if (fee.dataset.rkType) fee.type = fee.dataset.rkType;
        fee.removeAttribute("readonly");
        fee.removeAttribute("inputmode");
        fee.removeAttribute("tabindex");
      }
    }
    setPadLayer(false);
    syncCardAmounts();
    fitAmountWidth();
  }

  /* --------------------------------------------------- 类型态：纯展示属性 */

  /**
   * applyTypeUi()（script.js）负责所有字段的显隐；
   * 这里只维护 #record-modal[data-type] 供 CSS 画双卡 / 皮肤，以及交换钮的可用性。
   */
  function syncTypeState() {
    var modal = modalEl();
    if (!modal) {
      return;
    }
    var checked = document.querySelector('input[name="record-type"]:checked');
    var type = checked ? checked.value : "expense";
    if (modal.dataset.type !== type) modal.dataset.type = type;

    var outTag = $("rk-out-tag");
    if (outTag) {
      outTag.textContent = type === "transfer" ? "转出" : "账户";
    }
    var swap = $("rk-swap");
    if (swap) {
      var from = $("account");
      var to = $("to-account");
      var enough = !!(from && to && from.options && from.options.length >= 2);
      swap.hidden = !(type === "transfer" && enough);
    }
    syncCardIcons();
    syncCardAmounts();
  }

  /* -------------------------------------------------------------- 初始化 */

  function bindEntryOptions(modal) {
    var row = modal.querySelector("#record-form > .row.g-3");
    if (!row) return;
    var desktop = window.matchMedia("(min-width: 769px)");
    var toolbar = document.createElement("div");
    toolbar.className = "entry-options";
    toolbar.setAttribute("role", "group");
    toolbar.setAttribute("aria-label", "记账快捷设置");

    var methods = document.createElement("div");
    methods.className = "entry-option-scroll";
    toolbar.appendChild(methods);
    var media = document.createElement("div");
    media.className = "entry-option-media";
    toolbar.appendChild(media);
    var imageMenu = document.createElement("div");
    imageMenu.className = "entry-image-menu";
    imageMenu.hidden = true;
    imageMenu.innerHTML = '<button type="button" data-image-source="album">相册</button>' +
      '<button type="button" data-image-source="camera">拍照</button>';
    row.appendChild(imageMenu);

    var specs = [
      ["account-col", "账户", "select"],
      ["time-col", "时间", "input"],
      ["mtc-form-tags", "标签", "button"],
      ["record-reimb-col", "报销", "select"],
      ["fee-wrap", "手续费", "input"],
      ["cur-record-col", "币种", "input"],
      ["amount-shortcut-col", "常用金额", "button"],
      ["mtc-inst-enable", "分期", "input"],
      ["exclude-stats-col", "不计入统计", "input"],
      ["debt-due-wrap", "还款日", "input"],
      ["debt-interest-wrap", "利息", "input"],
      ["record-receipt-col", "图片附件", 'input[type="file"]'],
      ["debt-voucher-wrap", "凭证图片", 'input[type="file"]']
    ];
    var icons = {
      "account-col": '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M3 10h18m-6 5h3"/>',
      "time-col": '<rect x="4" y="6" width="16" height="15" rx="2"/><path d="M8 3v6m8-6v6M4 12h16"/>',
      "mtc-form-tags": '<path d="M4 5h8l8 8-7 7-8-8zM8 9h.01"/>',
      "record-reimb-col": '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 9h6m-3-3v6"/>',
      "fee-wrap": '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M9 12h6m-3-3v6"/>',
      "mtc-inst-enable": '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6m-6 4h6m-6 4h4"/>'
    };
    var active = null;
    var entries = specs.map(function (spec) {
      var button = document.createElement("button");
      button.type = "button";
      button.className = "entry-option";
      button.textContent = spec[1];
      if (icons[spec[0]]) {
        button.insertAdjacentHTML("afterbegin", '<svg class="entry-option-icon" viewBox="0 0 24 24" aria-hidden="true">' + icons[spec[0]] + '</svg>');
      }
      button.hidden = true;
      button.setAttribute("aria-expanded", "false");
      if (spec[2] === 'input[type="file"]') {
        button.classList.add("entry-option-camera");
        button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 6h3l2-2h4l2 2h3a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z"/><circle cx="12" cy="13" r="3.5"/></svg>';
        button.setAttribute("aria-label", spec[1]);
      }
      (spec[2] === 'input[type="file"]' ? media : methods).appendChild(button);
      return { id: spec[0], label: spec[1], selector: spec[2], button: button };
    });
    row.appendChild(toolbar);
    row.classList.add("has-entry-options");

    // Touch uses native scrolling; mouse drags are captured after crossing a small threshold.
    let drag = null;
    let suppressClick = false;
    methods.addEventListener("pointerdown", function (event) {
      if (event.pointerType !== "mouse" || event.button !== 0 || methods.scrollWidth <= methods.clientWidth) return;
      suppressClick = false;
      drag = { id: event.pointerId, x: event.clientX, left: methods.scrollLeft, moved: false };
    });
    methods.addEventListener("pointermove", function (event) {
      if (!drag || drag.id !== event.pointerId) return;
      const delta = event.clientX - drag.x;
      if (!drag.moved && Math.abs(delta) < 6) return;
      drag.moved = true;
      methods.setPointerCapture(event.pointerId);
      methods.scrollLeft = drag.left - delta;
      event.preventDefault();
    });
    function stopDrag(event) {
      if (!drag || drag.id !== event.pointerId) return;
      suppressClick = drag.moved;
      drag = null;
    }
    window.addEventListener("pointerup", stopDrag);
    window.addEventListener("pointercancel", stopDrag);
    methods.addEventListener("click", function (event) {
      if (!suppressClick) return;
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
    }, true);
    methods.addEventListener("wheel", function (event) {
      if (methods.scrollWidth <= methods.clientWidth || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      const before = methods.scrollLeft;
      methods.scrollLeft += event.deltaY;
      if (methods.scrollLeft !== before) event.preventDefault();
    }, { passive: false });

    function normalizeFee() {
      var fee = $("fee");
      if (!fee) return;
      var value = String(fee.value || "").trim();
      if (!value || !Number.isFinite(Number(value))) {
        fee.value = "0";
      } else if (/\.$/.test(value)) {
        fee.value = value.slice(0, -1);
      }
    }

    function revealInline(entry) {
      if (!entry || !entry.field || entry.field.parentNode !== methods) return;
      var sr = methods.getBoundingClientRect();
      var fr = entry.field.getBoundingClientRect();
      if (!sr.width || !fr.width) return;
      var gap = 4;
      if (fr.width > sr.width - gap * 2) {
        var br = entry.button.getBoundingClientRect();
        methods.scrollLeft += br.left - sr.left - 4;
        return;
      }
      if (fr.right > sr.right - gap) {
        methods.scrollLeft += fr.right - sr.right + gap;
      } else if (fr.left < sr.left + gap) {
        methods.scrollLeft -= sr.left - fr.left + gap;
      }
    }

    function close(restoreFocus) {
      imageMenu.hidden = true;
      if (!active) return;
      var previous = active;
      active = null;
      var field = previous.field;
      if (field) {
        field.classList.remove("entry-option-inline");
        if (previous.home && field.parentNode !== previous.home.parent) {
          var next = previous.home.next;
          if (next && next.parentNode !== previous.home.parent) next = null;
          if (!next && toolbar.parentNode === previous.home.parent) next = toolbar;
          previous.home.parent.insertBefore(field, next);
        }
        field.classList.remove("entry-option-open");
      }
      previous.button.setAttribute("aria-expanded", "false");
      delete modal.dataset.padTarget;
      modal.classList.remove("is-fee-editing");
      normalizeFee();
      if (restoreFocus) previous.button.focus({ preventScroll: true });
    }
    state.closeOptions = close;

    function refresh() {
      entries.forEach(function (entry) {
        var node = $(entry.id);
        var field = node && (node.closest(".mtc-field") || node);
        if (!field) return;
        entry.field = field;
        entry.control = field.querySelector(entry.selector);
        if (!entry.home && field.parentNode && !toolbar.contains(field)) {
          entry.home = { parent: field.parentNode, next: field.nextSibling };
        }
        var transferAccount = entry.id === "account-col" && modal.dataset.type === "transfer";
        var debtReceipt = entry.id === "record-receipt-col" && modal.dataset.type === "debt";
        field.classList.toggle("entry-option-field", !transferAccount);
        if (!field.id) field.id = entry.id + "-entry-field";
        entry.button.setAttribute("aria-controls", field.id);
        entry.button.hidden = transferAccount || debtReceipt || field.hidden || field.classList.contains("d-none");
        var file = entry.control && entry.control.type === "file" && entry.control.files[0];
        entry.button.classList.toggle("has-attachment", !!file);
        entry.button.title = file ? file.name : entry.label;
        if (entry.id === "record-reimb-col") {
          const enabled = Boolean(entry.control?.value);
          entry.button.classList.toggle("has-reimbursement", enabled);
        }
        if (entry.selector === 'input[type="file"]') {
          entry.button.setAttribute("aria-label", file ? entry.label + "，已选择 " + file.name : entry.label);
        }
      });
    }

    toolbar.addEventListener("click", function (event) {
      var entry = entries.find(function (item) { return item.button === event.target.closest("button"); });
      if (!entry || !entry.field) return;
      if (entry === active) return close(true);
      close(false);
      if (entry.control?.type === "file" && !desktop.matches) {
        active = entry;
        entry.button.setAttribute("aria-expanded", "true");
        imageMenu.querySelector('[data-image-source="remove"]')?.remove();
        if (entry.control.files.length && entry.id === "record-receipt-col") {
          const remove = document.createElement("button");
          remove.type = "button";
          remove.dataset.imageSource = "remove";
          remove.textContent = "移除附件";
          imageMenu.appendChild(remove);
        }
        imageMenu.hidden = false;
        return;
      }
      if (entry.control?.type === "file" && !entry.control.files.length) {
        entry.control.click();
        return;
      }
      active = entry;
      entry.button.setAttribute("aria-expanded", "true");
      if (!desktop.matches && entry.home && entry.field) {
        entry.field.classList.add("entry-option-open", "entry-option-inline");
        methods.insertBefore(entry.field, entry.button.nextSibling);
        if (entry.id === "fee-wrap") {
          modal.dataset.padTarget = "fee";
          modal.classList.add("is-fee-editing");
          entry.control?.focus({ preventScroll: true });
        }
        window.requestAnimationFrame(function () {
          if (active === entry) revealInline(entry);
        });
        return;
      }
      entry.field.classList.add("entry-option-open");
      if (desktop.matches) entry.control?.focus({ preventScroll: true });
      else entry.field.scrollIntoView({ block: "nearest" });
    });

    imageMenu.addEventListener("click", function (event) {
      const source = event.target.closest("[data-image-source]")?.dataset.imageSource;
      if (!source || !active?.control) return;
      const input = active.control;
      close(true);
      if (source === "remove") {
        $("record-receipt-clear")?.click();
        refresh();
        return;
      }
      if (source === "camera") input.setAttribute("capture", "environment");
      else input.removeAttribute("capture");
      input.click();
    });

    row.addEventListener("change", function (event) {
      var field = event.target.closest(".entry-option-field");
      if (active && field === active.field &&
          ((event.target.matches('select, input[type="file"], input[type="datetime-local"], input[type="date"]') && field.id !== "record-reimb-col") ||
            field.id === "exclude-stats-col")) {
        close(true);
      }
      refresh();
    });

    row.addEventListener("click", function (event) {
      if (desktop.matches && active && event.target.closest("#mtc-form-tags [data-tag-id], #amount-shortcuts button")) {
        close(true);
      }
    });

    modal.addEventListener("keydown", function (event) {
      if (!active) return;
      if (event.key === "Escape" || (event.key === "Enter" && event.target.matches('input[type="number"]'))) {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }
    }, true);

    document.addEventListener("pointerdown", function (event) {
      var pad = $("record-keypad");
      if (active && !active.field.contains(event.target) && !toolbar.contains(event.target) &&
          !imageMenu.contains(event.target) && !(pad && pad.contains(event.target))) {
        close(false);
      }
    });

    modal.addEventListener("shown.bs.modal", refresh);
    modal.addEventListener("hidden.bs.modal", function () { close(false); });
    new MutationObserver(function () {
      close(false);
      refresh();
    }).observe(modal, { attributes: true, attributeFilter: ["data-type"] });
    new MutationObserver(refresh).observe(row, { childList: true });
    refresh();
  }

  function init() {
    var modal = modalEl();
    if (!modal) {
      return;
    }

    bindKeypad();
    bindSwap();
    bindGridScrollFix();
    bindEntryOptions(modal);
    syncMode();
    syncTypeState();

    // 手机 / 桌面切换：重新决定键盘显隐与 #amount 只读态
    var mq = window.matchMedia("(max-width: 768px)");
    var onModeChange = function () {
      if (typeof state.closeOptions === "function") state.closeOptions(false);
      syncMode();
    };
    if (mq.addEventListener) {
      mq.addEventListener("change", onModeChange);
    } else if (mq.addListener) {
      mq.addListener(onModeChange);
    }

    var prefix = document.querySelector("#amount-col .input-group-text");
    if (prefix && typeof MutationObserver === "function") {
      new MutationObserver(syncCardAmounts).observe(prefix, { childList: true, characterData: true, subtree: true });
    }

    var typeAnimation;
    // 收支类型切换（bubble 阶段，晚于 script.js 绑在各 radio 上的 applyTypeUi）
    document.addEventListener(
      "change",
      function (event) {
        var target = event.target;
        if (target && target.name === "record-type") {
          syncTypeState();
          var fields = modal.querySelector(".modal-body");
          if (fields && fields.animate && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            if (typeAnimation) typeAnimation.cancel();
            typeAnimation = fields.animate(
              [{ opacity: 0.65, translate: "0 6px" }, { opacity: 1, translate: "0 0" }],
              { duration: 210, easing: "cubic-bezier(.2,.7,.2,1)" }
            );
          }
        }
      },
      false
    );

    // 任何来源写 #amount（键盘 / 常用金额 chip / 编辑回显）都刷新双卡数字
    document.addEventListener(
      "input",
      function (event) {
        var target = event.target;
        if (target && target.id === AMOUNT_ID) {
          syncCardAmounts();
          fitAmountWidth();
        }
      },
      false
    );

    // 弹窗打开：resetRecordForm() 已跑完，重新同步只读态与双卡
    modal.addEventListener("shown.bs.modal", function () {
      syncMode();
      syncTypeState();
      window.setTimeout(syncCardAmounts, 60);
      window.setTimeout(fitAmountWidth, 80);
    });
    modal.addEventListener("hidden.bs.modal", function () {
      setPadLayer(false);
      state.lastSaveAt = 0;
    });

    // 账户下拉重建（fillAccountSelects）后，交换钮是否可用要重算
    document.addEventListener(
      "change",
      function (event) {
        var target = event.target;
        if (target && (target.id === "account" || target.id === "to-account")) {
          syncTypeState();
        }
      },
      false
    );
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
