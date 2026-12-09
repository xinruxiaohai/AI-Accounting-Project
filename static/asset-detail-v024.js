/* 智汇账 · D1 资产明细浮层（v0.24 独立脚本，不改 script.js）
 *
 * 需求：鼠标停在净资产金额 / 净资产卡上 600ms 显示明细浮层；
 *       手机端点问号按钮 #asset-detail-btn 开关同一浮层。
 *
 * 硬约束：
 *   - 所有数字**只从现有 DOM 节点读**（#asset-total / #asset-borrow /
 *     #asset-lend / #reimb-pending / #asset-net），不碰 state，不重算，
 *     不改 renderAssetsHero。小眼睛隐藏后这些节点本身是 ¥••••，
 *     浮层跟着隐藏，不会绕过隐私开关。
 *   - 浮层挂 document.body（.assets-hero 有 overflow:hidden，放里面会被裁）。
 *   - 只监听 hover:true 的指针，手机不误触。
 */
(function () {
  "use strict";

  var HOVER_DELAY = 600;
  var LEAVE_DELAY = 300;
  var POP_ID = "asset-detail-popover";
  var BTN_ID = "asset-detail-btn";
  var NET_ID = "asset-net";
  var HERO_ID = "assets-hero";

  var hoverTimer = null;
  var leaveTimer = null;
  var pinned = false; // 由问号按钮点开（手机）时为 true，hover 不能自动关
  var ready = false;

  function byId(id) {
    return document.getElementById(id);
  }

  function textOf(id) {
    var el = byId(id);
    return el ? (el.textContent || "").trim() : "";
  }

  /* ---------- 数字格式化：只做字符串解析，不参与业务计算 ---------- */
  function parseAmount(s) {
    if (!s || /[•·]/.test(s)) {
      return null;
    }
    var n = parseFloat(String(s).replace(/[^0-9.\-]/g, ""));
    return isFinite(n) ? n : null;
  }

  function fmt(n) {
    var neg = n < 0;
    var fixed = Math.abs(n).toFixed(2).split(".");
    var intPart = fixed[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return (neg ? "-¥" : "¥") + intPart + "." + (fixed[1] || "00");
  }

  /* ---------- 浮层 DOM ---------- */
  var ROWS = [
    { key: "account", label: "资产账户", group: "main" },
    { key: "borrow", label: "借入", group: "main" },
    { key: "lend", label: "借出", group: "main" },
    { key: "reimb", label: "未报销", group: "main" },
    { key: "divider", group: "divider" },
    { key: "total", label: "总资产", group: "sum" },
    { key: "pending", label: "待收", group: "sum" },
    { key: "net", label: "净资产", group: "sum" }
  ];

  function buildPopover() {
    if (byId(POP_ID)) {
      return byId(POP_ID);
    }
    var pop = document.createElement("div");
    pop.id = POP_ID;
    pop.className = "asset-detail-popover";
    pop.setAttribute("role", "tooltip");
    pop.hidden = true;

    var head = document.createElement("div");
    head.className = "adp-head";
    var title = document.createElement("span");
    title.textContent = "资产明细";
    var hint = document.createElement("span");
    hint.className = "adp-hint";
    hint.textContent = "Esc / 点击外部关闭";
    head.appendChild(title);
    head.appendChild(hint);
    pop.appendChild(head);

    var list = document.createElement("dl");
    list.className = "adp-list";
    ROWS.forEach(function (row) {
      if (row.group === "divider") {
        var hr = document.createElement("div");
        hr.className = "adp-divider";
        list.appendChild(hr);
        return;
      }
      var line = document.createElement("div");
      line.className = "adp-row";
      line.setAttribute("data-key", row.key);
      if (row.group === "sum") {
        line.setAttribute("data-group", "sum");
      }
      var dt = document.createElement("dt");
      dt.textContent = row.label;
      var dd = document.createElement("dd");
      dd.textContent = "¥0.00";
      line.appendChild(dt);
      line.appendChild(dd);
      list.appendChild(line);
    });
    pop.appendChild(list);

    (document.body || document.documentElement).appendChild(pop);
    return pop;
  }

  function setRow(pop, key, value) {
    var row = pop.querySelector('.adp-row[data-key="' + key + '"] dd');
    if (row) {
      row.textContent = value;
    }
  }

  /** 从现有 DOM 读数填表；每次打开都重读，保证和 hero 完全同步 */
  function refresh() {
    var pop = byId(POP_ID);
    if (!pop) {
      return;
    }

    var totalTxt = textOf("asset-total") || "¥0.00";
    var borrowTxt = textOf("asset-borrow") || "¥0.00";
    var lendTxt = textOf("asset-lend") || "¥0.00";
    var reimbTxt = textOf("reimb-pending") || "¥0.00";
    var netTxt = textOf(NET_ID) || "¥0.00";

    var totalVal = parseAmount(totalTxt);
    var lendVal = parseAmount(lendTxt);
    var borrowVal = parseAmount(borrowTxt);

    // renderAssetsHero: 总资产 = 正数账户 + 借出(待收)
    // 所以「资产账户」= 总资产 - 借出 = accounts 正数合计。
    // 小眼睛隐藏时节点是 ¥••••，解析失败 → 直接沿用隐藏串，不泄密。
    var accountTxt = totalTxt;
    if (totalVal !== null && lendVal !== null) {
      accountTxt = fmt(totalVal - lendVal);
    }

    // 借入按竞品显示为负号；隐藏态则显示 -¥••••，保持隐蔽。
    // 注意不能写 fmt(-Math.abs(v))：-0 < 0 为 false，零会丢掉负号，
    // 这里显式拼 "-"，保证 ¥0.00 也显示为 -¥0.00。
    var borrowOut = borrowVal !== null ? "-" + fmt(Math.abs(borrowVal)) : "-" + borrowTxt;

    setRow(pop, "account", accountTxt);
    setRow(pop, "borrow", borrowOut);
    setRow(pop, "lend", lendTxt);
    setRow(pop, "reimb", reimbTxt);
    setRow(pop, "total", totalTxt);
    setRow(pop, "pending", lendTxt); // 待收 = 借出
    setRow(pop, "net", netTxt);
  }

  /* ---------- 定位：不遮挡金额， clamp 在视口内 ---------- */
  function place() {
    var pop = byId(POP_ID);
    var hero = byId(HERO_ID);
    if (!pop || pop.hidden || !hero) {
      return;
    }
    // 切到别的页面时 hero 不可见，直接收起浮层
    if (!hero.offsetParent && getComputedStyle(hero).position !== "fixed") {
      close();
      return;
    }

    var anchor = byId(NET_ID) || hero;
    var r = anchor.getBoundingClientRect();
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var pw = pop.offsetWidth;
    var ph = pop.offsetHeight;
    var margin = 12;

    var left = r.left;
    var top = r.bottom + 10;

    // 宽屏优先放金额右侧（竞品「侧边」形态），竖向对齐金额中心；
    // 放不下就退回金额下方。
    if (vw >= 900 && r.right + 16 + pw <= vw - margin) {
      left = r.right + 16;
      top = r.top + (r.height - ph) / 2;
    }

    if (top + ph > vh - margin) {
      var above = r.top - ph - 10;
      top = above >= margin ? above : Math.max(margin, vh - ph - margin);
    }
    top = Math.max(margin, top);
    left = Math.max(margin, Math.min(left, vw - pw - margin));

    pop.style.left = Math.round(left) + "px";
    pop.style.top = Math.round(top) + "px";
  }

  function syncButton() {
    var btn = byId(BTN_ID);
    if (btn) {
      btn.setAttribute("aria-expanded", pinned ? "true" : "false");
    }
  }

  function open(fromButton) {
    var pop = buildPopover();
    refresh();
    pop.hidden = false;
    pop.classList.add("is-open");
    if (fromButton) {
      pinned = true;
    }
    syncButton();
    place();
  }

  function close() {
    clearTimers();
    var pop = byId(POP_ID);
    if (pop) {
      pop.hidden = true;
      pop.classList.remove("is-open");
    }
    pinned = false;
    syncButton();
  }

  function isOpen() {
    var pop = byId(POP_ID);
    return !!pop && !pop.hidden;
  }

  function clearTimers() {
    if (hoverTimer) {
      clearTimeout(hoverTimer);
      hoverTimer = null;
    }
    if (leaveTimer) {
      clearTimeout(leaveTimer);
      leaveTimer = null;
    }
  }

  function scheduleOpen() {
    if (pinned || isOpen() || hoverTimer) {
      return;
    }
    clearTimers();
    hoverTimer = setTimeout(function () {
      hoverTimer = null;
      if (!pinned && !isOpen()) {
        open(false);
      }
    }, HOVER_DELAY);
  }

  function scheduleClose() {
    if (pinned) {
      return;
    }
    if (hoverTimer) {
      clearTimeout(hoverTimer);
      hoverTimer = null;
    }
    if (leaveTimer) {
      clearTimeout(leaveTimer);
    }
    leaveTimer = setTimeout(function () {
      leaveTimer = null;
      if (!pinned) {
        close();
      }
    }, LEAVE_DELAY);
  }

  function cancelClose() {
    if (leaveTimer) {
      clearTimeout(leaveTimer);
      leaveTimer = null;
    }
  }

  /* ---------- 事件绑定 ---------- */
  function bind() {
    if (ready) {
      return;
    }
    var hero = byId(HERO_ID);
    var net = byId(NET_ID);
    var btn = byId(BTN_ID);
    if (!hero || !btn) {
      return;
    }
    ready = true;

    // hover 只在非粗指针环境注册，手机（pointer:coarse）点按不会误触发。
    // 不用 (hover:hover)&&(pointer:fine)：headless/部分桌面浏览器会报 none，
    // 那样桌面 hover 就永远不生效；只排除明确的触屏粗指针更稳。
    var isCoarse = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
    if (!isCoarse) {
      [hero, net].forEach(function (el) {
        if (!el) {
          return;
        }
        el.addEventListener("mouseenter", function () {
          cancelClose();
          scheduleOpen();
        });
        el.addEventListener("mouseleave", function () {
          scheduleClose();
        });
      });
    }

    // 问号按钮：点/触摸切换（手机主路径）
    btn.addEventListener("click", function (e) {
      if (e && e.stopPropagation) {
        e.stopPropagation();
      }
      clearTimers();
      if (isOpen() && pinned) {
        close();
      } else {
        open(true);
      }
    });

    // 浮层自身：鼠标移入时暂停关闭，移出后再给 300ms 缓冲
    var pop = buildPopover();
    pop.addEventListener("mouseenter", cancelClose);
    pop.addEventListener("mouseleave", function () {
      if (!pinned) {
        scheduleClose();
      }
    });

    // 点外部关闭。
    // 用 capture 阶段的 pointerdown 兜底：手机 tap 与部分卡片自己的
    // stopPropagation() 都不会吞掉捕获阶段事件；click 版本保留给键盘/辅助设备。
    function outside(e) {
      if (!isOpen()) {
        return;
      }
      var target = e && e.target;
      if (!target) {
        return;
      }
      // 注意按钮内部有 svg/path，必须 contains 而不是 ===
      if ((btn.contains && btn.contains(target)) || (pop.contains && pop.contains(target))) {
        return;
      }
      close();
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("click", outside);

    // Esc 关闭
    document.addEventListener("keydown", function (e) {
      if (e && (e.key === "Escape" || e.keyCode === 27) && isOpen()) {
        close();
        btn.focus && btn.focus();
      }
    });

    window.addEventListener("resize", place, { passive: true });
    window.addEventListener("scroll", place, { passive: true, capture: true });
  }

  // script.js 在前面同步加载，这里 DOM 已就绪；仍兜一层 DOMContentLoaded。
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bind);
  } else {
    bind();
  }

  // 只读调试 / 验收接口，不碰业务全局
  window.ZhzAssetDetail = {
    open: function () { open(true); },
    close: close,
    toggle: function () { if (isOpen()) { close(); } else { open(true); } },
    refresh: refresh,
    values: function () {
      var pop = buildPopover();
      refresh();
      var out = {};
      Array.prototype.forEach.call(pop.querySelectorAll(".adp-row"), function (row) {
        out[row.getAttribute("data-key")] = (row.querySelector("dd") || {}).textContent;
      });
      return out;
    },
    state: function () { return { open: isOpen(), pinned: pinned }; }
  };
})();
