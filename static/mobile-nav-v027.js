/* ==========================================================================
 * 智汇账 · v0.16.27（Q1）· 手机端导航 / 日历独立页 / 账户详情页入口
 *
 * 两件事，全部只在 ≤768px 生效，桌面 1920×1080 一条不命中：
 *
 * 一、账户行点击 → 页面式账户详情
 *   根因（实测，不是猜的）：static/account-manager-v024.js 在 document 上用捕获阶段
 *   监听 click，命中 #account-groups .account-row 就 stopPropagation + 打开「编辑账户」
 *   表单，script.js 的 selectAccount 永远收不到事件 —— 这就是「点账户不跳页」的真因，
 *   也是 mobile-stack-v0152 明明加载成功却不触发的原因（包装函数没被调用）。
 *   修法不动 account-manager：本文件在 window 上挂捕获监听，window 捕获早于 document
 *   捕获，先一步拦下并转交 window.selectAccount（v0.15.2 已把 selectAccount 包装成
 *   「窄屏 + 用户真点了行 → 复用 .assets-right 全屏二级页」，不复制 DOM）。
 *
 * 二、手机底栏「日历」第二位
 *   底栏顺序由 templates/index.html 直接重排（首页 / 日历 / 资产 / 图表 / 我的），
 *   #page-calendar 为新增空壳页；本文件在 ≤768px 时把 #home-calendar-panel 与
 *   #home-day-panel 两个「原节点」整体搬进 #page-calendar（同一份 DOM，id 全不变，
 *   renderCalendar 的 getElementById 绑定零改动），回到桌面宽度再原样搬回首页右栏。
 *   全程不复制节点、不重建节点，日历圆点 / 农历 / 当日账单数据天然一致。
 * ========================================================================== */
(function () {
  "use strict";

  var MQ = "(max-width: 768px)";
  var mq = window.matchMedia ? window.matchMedia(MQ) : null;

  function isPhone() {
    return !!(mq && mq.matches);
  }

  function $id(id) {
    return document.getElementById(id);
  }

  /* ======================================================================
   * 一、账户行 → 页面式详情（修复被 account-manager 捕获吞掉的点击）
   * ====================================================================== */

  var INTERACTIVE =
    "button, a, input, select, textarea, form, label, .account-row-adjust," +
    ".account-row-edit, .account-row-del, .account-group-head, .batch-check," +
    ".account-edit-form";

  function batchModeOn() {
    try {
      return typeof state !== "undefined" && state.batchMode === "accounts";
    } catch (error) {
      return false;
    }
  }

  function onRowClickCapture(event) {
    if (!isPhone()) {
      return;
    }
    var target = event.target;
    if (!target || !target.closest) {
      return;
    }
    var row = target.closest("#account-groups .account-row");
    if (!row) {
      return;
    }
    if (target.closest(INTERACTIVE)) {
      return; /* 行内按钮 / 批量勾选 / 编辑表单：保持 script.js 原有行为 */
    }
    if (document.body.classList.contains("zhz-stack-open")) {
      return; /* 详情页已经打开，再点不重复入栈 */
    }
    if (batchModeOn()) {
      return; /* 批量管理态下点击 = 勾选，交给 script.js */
    }
    var name = row.getAttribute("data-account");
    if (!name) {
      return;
    }
    /* 在 window 捕获阶段截断：document 上的 account-manager 捕获监听收不到这次 click */
    event.stopPropagation();
    event.preventDefault();

    var fn = window.selectAccount;
    if (typeof fn !== "function") {
      return;
    }
    var pending = fn(name);
    /* selectAccount 内部渲染流水是异步的；v0.15.2 的包装会在同一 tick 入栈。
       若因故没入栈（被别的模块覆盖了包装），退化为直接调它的公开入口。 */
    window.setTimeout(function () {
      if (!document.body.classList.contains("zhz-stack-open") &&
          window.__zhzMobileStack &&
          typeof window.__zhzMobileStack.open === "function" &&
          window.__zhzMobileStack.isMobileStackViewport &&
          window.__zhzMobileStack.isMobileStackViewport()) {
        window.__zhzMobileStack.open(String(name));
      }
    }, 380);
    if (pending && typeof pending.catch === "function") {
      pending.catch(function () {});
    }
  }

  /* ======================================================================
   * 二、日历独立页：原节点搬家（不复制 DOM）
   * ====================================================================== */

  function rail() {
    return document.querySelector("#page-home .dash-rail");
  }

  function moveIntoCalendarPage() {
    var mount = $id("calendar-page-mount");
    var cal = $id("home-calendar-panel");
    var day = $id("home-day-panel");
    if (!mount || !cal || mount.contains(cal)) {
      return;
    }
    mount.appendChild(cal);
    if (day) {
      mount.appendChild(day);
    }
  }

  function moveBackToHome() {
    var box = rail();
    var cal = $id("home-calendar-panel");
    var day = $id("home-day-panel");
    if (!box || !cal || box.contains(cal)) {
      return;
    }
    /* 首页右栏原始次序：入口按钮 → 日历 → 当日明细（appendChild 保序） */
    box.appendChild(cal);
    if (day) {
      box.appendChild(day);
    }
  }

  function syncCalendarPlacement() {
    if (isPhone()) {
      moveIntoCalendarPage();
    } else {
      moveBackToHome();
    }
  }

  /* ======================================================================
   * 三、首页入口（日历 › / 全部账单 ›）
   * ====================================================================== */

  function goPage(page) {
    if (typeof window.switchPage === "function") {
      window.switchPage(page);
      var mainScroll = document.querySelector(".main");
      if (mainScroll) {
        mainScroll.scrollTop = 0;
      }
      var content = document.querySelector(".content");
      if (content) {
        content.scrollTop = 0;
      }
      window.scrollTo(0, 0);
      /* 账单页在手机底栏没有自己的 tab（按产品裁决移除），视觉上归属首页：
         进入账单时把「首页」保持高亮，避免底栏 5 个 tab 全部灰掉。 */
      if (page === "bills" && isPhone()) {
        document.querySelectorAll("#mobile-tabbar .mtab-item").forEach(function (item) {
          item.classList.toggle("active", item.getAttribute("data-page") === "home");
        });
      }
    }
  }

  function bindEntry(id, page) {
    var node = $id(id);
    if (!node || node.__q1Bound) {
      return;
    }
    node.__q1Bound = true;
    node.addEventListener("click", function (event) {
      event.preventDefault();
      goPage(page);
    });
  }

  function bindEntries() {
    bindEntry("home-calendar-link", "calendar");
    bindEntry("home-bills-link", "bills");
  }

  /* ======================================================================
   * 四、初始化
   * ====================================================================== */

  var ready = false;

  function init() {
    if (ready) {
      syncCalendarPlacement();
      bindEntries();
      return;
    }
    ready = true;
    try {
      window.addEventListener("click", onRowClickCapture, true);
    } catch (error) {
      /* 不支持捕获参数时退化为冒泡（现代浏览器不会走到这里） */
      window.addEventListener("click", onRowClickCapture);
    }
    syncCalendarPlacement();
    bindEntries();
    if (mq) {
      var onChange = function () {
        syncCalendarPlacement();
      };
      if (typeof mq.addEventListener === "function") {
        mq.addEventListener("change", onChange);
      } else if (typeof mq.addListener === "function") {
        mq.addListener(onChange);
      }
    }
    window.addEventListener("resize", function () {
      syncCalendarPlacement();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  /* 登录后 script.js 会重建首页 DOM，节点若被重建则补搬一次（幂等） */
  window.addEventListener("load", function () {
    init();
  });

  /* 供验收脚本读状态（只读） */
  window.__zhzMobileNavV027 = {
    isPhone: isPhone,
    calendarInPage: function () {
      var mount = $id("calendar-page-mount");
      return !!(mount && mount.contains($id("home-calendar-panel")));
    },
    tabOrder: function () {
      return Array.prototype.map.call(
        document.querySelectorAll("#mobile-tabbar .mtab-item"),
        function (item) {
          return item.getAttribute("data-page");
        }
      );
    }
  };
})();
