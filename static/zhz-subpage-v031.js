/* ==========================================================================
 * v0.16.31 · B1 · 通用「全屏跳转式子页」框架（ZhzSubpage）
 *
 * 设计目标：
 *   把「我的」页功能卡原来用 Bootstrap modal 打开的界面，改成手机端原生 App 式的
 *   全屏二级页（顶部返回栏 + 侧滑动画 + 浏览器/系统后退），且不改任何业务 JS。
 *
 * 不重造轮子：
 *   返回栈 / 滚动锁 / 左滑手势 / 安全区与跑马灯补偿，全部沿用 static/mobile-stack-v0152.js
 *   已验证的做法；只是把「复用 .assets-right 那份 DOM」换成「把目标 modal 的
 *   .modal-dialog 节点临时搬进全屏子页」，关闭时原样搬回。
 *
 * 为什么不克隆：
 *   各功能模块的事件监听很多是直接绑在 modal 内部节点上的，cloneNode 会丢监听器。
 *   这里搬的是同一批真实节点，因此原有 JS 仍按原 selector / 原 id 正常工作。
 *   modal 根节点永远留在原 DOM 位置（只是孩子被临时移走），B2 不需要改任何业务代码。
 *
 * 桌面策略：
 *   只在 (max-width:768px) 走子页；桌面 open() 返回 false，调用方回退到原 modal。
 *   这是为了避免破坏桌面既有交互（用户只要求手机端改）。
 *
 * API（B2 接入契约）：
 *   window.ZhzSubpage.open(modalSelector, {title, onShow, onHide}) -> boolean
 *   window.ZhzSubpage.close()                                      -> void
 *   window.ZhzSubpage.isOpen()                                     -> boolean
 *   window.ZhzSubpage.isMobile()                                   -> boolean
 *   window.__zhzSubpage                                            -> 只读诊断
 *
 *   B2 典型写法（Bootstrap modal 类卡片）：
 *     function openCard(selector, title){
 *       if (window.ZhzSubpage && window.ZhzSubpage.open(selector, {title:title})) return;
 *       var el = document.querySelector(selector);
 *       if (el && window.bootstrap) new bootstrap.Modal(el).show();
 *     }
 *
 *   B2 典型写法（黄金 / 订阅 / 日程 / 投资收益等 JS 注入卡的自定义面板）：
 *     ZhzSubpage.open('gold-sheet', {
 *       title:'黄金',
 *       mount:function(host, ctx){
 *         // 把你的面板真实节点 append 到 host；ctx.close() 可关页
 *         host.appendChild(myPanelNode);
 *       },
 *       onShow:function(box, host){ 原业务初始化逻辑放这里 },
 *       onHide:function(host, box){ 清理监听 / 归还节点 }
 *     });
 *   注意：外币卡已是全屏 sheet（C1 增强），B 模块不要接管。
 * ========================================================================== */
(function () {
  "use strict";

  var MOBILE_QUERY = "(max-width: 768px)";
  /* 必须与 zhz-subpage-v031.css 的 --zhz-subpage-ms 保持一致 */
  var ANIM_MS = 280;
  var HISTORY_KEY = "zhzSubpage";
  var HISTORY_VALUE = 1;
  var FALLBACK_MS = 700;

  var doc = document;
  var mq = window.matchMedia ? window.matchMedia(MOBILE_QUERY) : null;
  var reduceMq = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

  /* 手机端从脚本加载起就接管滚动恢复：否则 history.back() 时浏览器会按历史条目
     再改一次 scrollY，和本模块的精确恢复打架（实测会差 10px 以上）。桌面不动。 */
  try {
    if (mq && mq.matches && "scrollRestoration" in window.history) {
      window.history.scrollRestoration = "manual";
    }
  } catch (error) {
    /* 老浏览器不支持时无影响 */
  }

  var els = {};
  /* 自定义内容模式的渲染器注册表：key -> options，供浏览器前进时重开同一页 */
  var mountRegistry = {};
  var state = {
    ready: false,
    active: false,
    closing: false,
    pushed: false,
    fromPop: false,
    selector: "",
    custom: false,
    customKey: "",
    customHost: null,
    options: null,
    opener: null,
    moved: null,
    anchor: null,
    movedNodes: null,
    modal: null,
    title: "",
    scrollY: 0,
    closeTimer: 0,
    fallbackTimer: 0,
    swipe: null
  };

  function isMobile() {
    return !!(mq && mq.matches);
  }

  function animMs() {
    return reduceMq && reduceMq.matches ? 0 : ANIM_MS;
  }

  function raf(fn) {
    if (window.requestAnimationFrame) {
      window.requestAnimationFrame(fn);
    } else {
      window.setTimeout(fn, 16);
    }
  }

  /* 全局跑马灯（#global-marquee）与刘海屏共用顶部补偿，做法与 mobile-stack-v0152 一致 */
  function syncTopExtra() {
    var bar = doc.getElementById("global-marquee");
    var extra = 0;
    if (bar && !bar.hasAttribute("hidden")) {
      var rect = bar.getBoundingClientRect();
      if (rect.height > 0 && doc.defaultView.getComputedStyle(bar).display !== "none") {
        extra = Math.round(rect.height);
      }
    }
    doc.documentElement.style.setProperty("--zhz-subpage-top-extra", extra + "px");
  }

  function deriveTitle(modal) {
    if (!modal) return "详情";
    var labelled = modal.getAttribute("aria-labelledby");
    if (labelled) {
      var t = doc.getElementById(labelled);
      if (t && t.textContent.trim()) return t.textContent.trim();
    }
    var titleEl = modal.querySelector(".modal-title");
    if (titleEl && titleEl.textContent.trim()) return titleEl.textContent.trim();
    return "详情";
  }

  function buildContainer() {
    var box = doc.createElement("div");
    box.className = "zhz-subpage";
    box.id = "zhz-subpage-root";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-hidden", "true");
    box.setAttribute("tabindex", "-1");

    var bar = doc.createElement("div");
    bar.className = "zhz-subpage__bar";
    bar.innerHTML =
      '<button class="zhz-subpage__back" type="button" aria-label="返回">' +
      '<span class="zhz-subpage__chevron" aria-hidden="true"></span>' +
      '<span class="zhz-subpage__back-label">返回</span>' +
      "</button>" +
      '<div class="zhz-subpage__title" role="heading" aria-level="2"></div>' +
      '<div class="zhz-subpage__spacer" aria-hidden="true"></div>';

    var scroll = doc.createElement("div");
    scroll.className = "zhz-subpage__scroll";

    box.appendChild(bar);
    box.appendChild(scroll);
    doc.body.appendChild(box);

    return {
      box: box,
      bar: bar,
      back: bar.querySelector(".zhz-subpage__back"),
      title: bar.querySelector(".zhz-subpage__title"),
      scroll: scroll
    };
  }

  function ensure() {
    if (state.ready) return true;
    if (!doc.body) return false;
    els = buildContainer();
    /* popstate 时不要让浏览器按历史条目自行改 scrollY，滚动位置完全由本模块恢复 */
    try {
      if ("scrollRestoration" in window.history) window.history.scrollRestoration = "manual";
    } catch (error) {
      /* 老浏览器不支持时无影响 */
    }
    bindEvents();
    state.ready = true;
    return true;
  }

  function setTitle(text) {
    state.title = String(text || (state.modal ? deriveTitle(state.modal) : "详情"));
    if (els.title) els.title.textContent = state.title;
    if (els.box) els.box.setAttribute("aria-label", state.title);
    if (els.back) els.back.setAttribute("aria-label", "返回：" + state.title);
  }

  /* ---------------------- 滚动锁 / 恢复（沿用 mobile-stack 思路） ---------------------- */

  function lockScroll() {
    state.scrollY = window.scrollY || doc.documentElement.scrollTop || doc.body.scrollTop || 0;
    doc.body.style.top = -state.scrollY + "px";
    doc.body.classList.add("zhz-subpage-open");
    doc.documentElement.classList.add("zhz-subpage-open");
  }

  function unlockScroll() {
    doc.body.classList.remove("zhz-subpage-open");
    doc.documentElement.classList.remove("zhz-subpage-open");
    doc.body.style.top = "";
    var target = state.scrollY;
    window.scrollTo(0, target);
    function reAlign() {
      if (!state.active && Math.abs((window.scrollY || 0) - target) > 2) {
        window.scrollTo(0, target);
      }
    }
    raf(reAlign);
    /* body 从 position:fixed 回到静态流的那一帧，浏览器滚动锚定可能再微调一次；
       分三次补对齐，覆盖 popstate 的延迟回滚，确保误差 ≤2px。 */
    window.setTimeout(reAlign, 40);
    window.setTimeout(reAlign, 120);
    window.setTimeout(reAlign, 260);
  }

  /* ---------------------- 搬运 / 归还 modal 真实节点 ---------------------- */

  function hideBootstrapModal(modal) {
    if (!modal) return;
    try {
      if (window.bootstrap && window.bootstrap.Modal) {
        var inst = window.bootstrap.Modal.getInstance(modal);
        if (inst) inst.hide();
      }
    } catch (error) {
      /* Bootstrap 未加载或实例状态异常时，下面的手动兜底保证内容能搬走 */
    }
    modal.classList.remove("show");
    modal.setAttribute("aria-hidden", "true");
    modal.style.display = "";
  }

  function detachModal(modal) {
    var dialog = modal.querySelector(".modal-dialog");
    if (dialog && dialog.parentNode) {
      var anchor = doc.createComment("zhz-subpage-anchor");
      dialog.parentNode.insertBefore(anchor, dialog);
      els.scroll.appendChild(dialog);
      state.moved = dialog;
      state.anchor = anchor;
      state.movedNodes = null;
      return;
    }
    /* 极少数 modal 没有 .modal-dialog：整体搬走它的子节点，根节点保持原位 */
    var nodes = Array.prototype.slice.call(modal.childNodes);
    var holder = doc.createElement("div");
    holder.className = "zhz-subpage__fallback";
    nodes.forEach(function (node) {
      holder.appendChild(node);
    });
    els.scroll.appendChild(holder);
    state.moved = holder;
    state.anchor = null;
    state.movedNodes = { modal: modal, nodes: nodes };
  }

  function restoreModal() {
    /* 自定义内容模式：节点本来就是业务创建的，这里只摘掉临时宿主，
       业务如需回收节点，用 onHide(host, box) 自己接管。 */
    if (state.customHost) {
      if (state.customHost.parentNode) state.customHost.parentNode.removeChild(state.customHost);
      state.customHost = null;
      state.modal = null;
      return;
    }
    if (!state.moved) return;
    if (state.modal?.id === "settings-modal" && els.box) {
      els.box.setAttribute("role", "dialog");
      els.box.setAttribute("aria-modal", "true");
    }
    if (state.anchor && state.anchor.parentNode) {
      state.anchor.parentNode.insertBefore(state.moved, state.anchor);
      state.anchor.parentNode.removeChild(state.anchor);
    } else if (state.movedNodes) {
      var modal = state.movedNodes.modal;
      state.movedNodes.nodes.forEach(function (node) {
        modal.appendChild(node);
      });
      if (state.moved.parentNode) state.moved.parentNode.removeChild(state.moved);
    } else if (state.moved.parentNode) {
      state.moved.parentNode.removeChild(state.moved);
    }
    state.moved = null;
    state.anchor = null;
    state.movedNodes = null;
    state.modal = null;
  }

  /* ---------------------- 焦点管理 ---------------------- */

  function focusables() {
    var nodes = els.box.querySelectorAll(
      'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),' +
      'textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'
    );
    return Array.prototype.filter.call(nodes, function (node) {
      return node.offsetParent !== null || node === doc.activeElement;
    });
  }

  function trapTab(event) {
    if (event.key !== "Tab" || !state.active) return;
    var list = focusables();
    if (!list.length) {
      event.preventDefault();
      els.box.focus({ preventScroll: true });
      return;
    }
    var first = list[0];
    var last = list[list.length - 1];
    if (event.shiftKey && doc.activeElement === first) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!event.shiftKey && doc.activeElement === last) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  }

  function restoreFocus() {
    var opener = state.opener;
    if (opener && doc.contains(opener) && typeof opener.focus === "function") {
      opener.focus({ preventScroll: true });
    }
  }

  /* ---------------------- 关闭收尾 ---------------------- */

  function teardown(options) {
    var opts = options || {};

    window.clearTimeout(state.closeTimer);
    window.clearTimeout(state.fallbackTimer);
    state.closeTimer = 0;
    state.fallbackTimer = 0;

    if (els.box) {
      els.box.classList.remove("is-active", "is-open", "has-settings-tabs");
      els.box.setAttribute("aria-hidden", "true"); parkContainer();
      doc.body.classList.remove("zhz-subpage-settings");
    }

    var host = state.customHost;
    restoreModal();
    unlockScroll();

    var cb = state.options && state.options.onHide;
    var opener = state.opener;
    state.active = false;
    state.closing = false;
    state.pushed = false;
    state.fromPop = false;
    state.selector = "";
    state.custom = false;
    state.customKey = "";
    state.options = null;
    state.opener = null;
    state.swipe = null;

    if (!opts.skipFocus && opener && doc.contains(opener) && typeof opener.focus === "function") {
      opener.focus({ preventScroll: true });
    }
    if (typeof cb === "function") {
      try {
        cb(host || state.modal, els.box);
      } catch (error) {
        /* 业务回调异常不应阻塞子页关闭 */
      }
    }
  }

  function finalizeClose(options) {
    teardown(options);
  }

  function finishClose(options) {
    if (!state.active) return;
    if (animMs() <= 0) {
      finalizeClose(options);
      return;
    }
    window.clearTimeout(state.closeTimer);
    state.closeTimer = window.setTimeout(function () {
      state.closeTimer = 0;
      finalizeClose(options);
    }, animMs() + 24);
  }

  /* 统一返回入口：页面返回键 / 左滑 / Esc / 系统后退都走这里。
     pushState 那一层由 popstate 收尾，保证所有返回路径行为一致。 */
  function requestClose() {
    if (!state.active || state.closing) return;
    state.closing = true;
    if (state.pushed) {
      window.clearTimeout(state.fallbackTimer);
      state.fallbackTimer = window.setTimeout(function () {
        state.fallbackTimer = 0;
        if (state.active) finishClose();
      }, FALLBACK_MS);
      try {
        window.history.back();
      } catch (error) {
        finishClose();
      }
    } else {
      finishClose();
    }
  }

  /* S3-3（Q1 P1-6）停泊/唤醒：关闭动画结束后撤掉 will-change 合成层提示并置
     visibility:hidden（此前只靠 translateX(390px) 移出视口、visibility 仍 visible，
     节点常驻合成层且干扰命中测试）。节点保留在 DOM，避免破坏 B1 的返回栈/焦点陷阱/
     浏览器前进重开（mountRegistry）。ANIM_MS=280 与 z-index 阶梯都不动。
     函数声明提升，故可在上方 teardown 里先调用、在此处定义，不影响定时器登记行号。 */
  function parkContainer() {
    if (!els.box) return;
    els.box.style.willChange = "auto";
    els.box.style.visibility = "hidden";
  }

  function wakeContainer() {
    if (!els.box) return;
    els.box.style.willChange = "";
    els.box.style.visibility = "";
  }

  /* ---------------------- 打开 ---------------------- */

  function open(selector, options) {
    if (!ensure()) return false;
    if (!isMobile()) return false;

    var opts = options || {};
    /* 自定义内容模式：传了 mount 回调就不再找 DOM modal，selector 只作为历史 key */
    var custom = typeof opts.mount === "function";
    var customKey = custom ? String(selector || opts.key || "") : "";
    var modal = custom ? null : (typeof selector === "string" ? doc.querySelector(selector) : selector);
    if (!custom && !modal) return false;

    var reuseHistory = state.active && state.pushed;
    var wasOpen = state.active;

    /* 已在子页：同一个目标只更新标题；换目标则先瞬间归还上一页内容 */
    if (wasOpen) {
      var sameTarget = custom
        ? (state.custom && state.customKey === customKey)
        : (!state.custom && state.modal === modal);
      if (sameTarget) {
        setTitle(opts.title || state.title);
        return true;
      }
      window.clearTimeout(state.closeTimer);
      window.clearTimeout(state.fallbackTimer);
      state.closeTimer = 0;
      state.fallbackTimer = 0;
      els.box.classList.remove("is-active", "is-open");
      els.box.setAttribute("aria-hidden", "true");
      restoreModal();
      unlockScroll();
      /* 不触发旧 onHide，避免业务误以为整页已退出 */
      state.active = false;
      state.closing = false;
      state.pushed = false;
      state.options = null;
      state.opener = state.opener || doc.activeElement;
    }

    state.active = true;
    state.closing = false;
    state.fromPop = !!opts.fromPop;
    state.custom = custom;
    state.customKey = customKey;
    state.selector = custom ? "" : (typeof selector === "string" ? selector : "");
    state.options = opts;
    state.modal = modal;
    state.opener = state.opener || doc.activeElement;

    setTitle(opts.title);
    syncTopExtra();
    var host = null;
    if (custom) {
      host = doc.createElement("div");
      host.className = "zhz-subpage__custom";
      els.scroll.appendChild(host);
      state.customHost = host;
      if (customKey) mountRegistry[customKey] = opts;
      try {
        opts.mount(host, { close: requestClose, container: els.box, setTitle: setTitle });
      } catch (error) {
        /* 渲染失败也要保证返回按钮可用，用户不会被困住 */
      }
    } else {
      hideBootstrapModal(modal);
      detachModal(modal);
    }
    lockScroll();

    /* S3-3：入场前唤醒（清掉停泊内联样式，让 CSS 类规则重新接管） */
    wakeContainer();

    /* 入场：先瞬时推到 100%，下一帧交回 CSS 过渡滑到 0（沿用 mobile-stack 做法） */
    els.box.style.transition = "none";
    els.box.classList.add("is-active");
    els.box.setAttribute("aria-hidden", "false");
    void els.box.offsetWidth;
    els.box.style.transition = "";
    els.box.classList.add("is-open");
    /* v0.16.68：用类名替代 CSS 里的 :has() —— #zhz-subpage-root.has-settings-tabs
       对应原 #zhz-subpage-root:has(.settings-tabs)；body.zhz-subpage-settings 隐藏 #fab，
       对应原 body:has(#zhz-subpage-root.is-open .settings-page-dialog) #fab。 */
    var isSettings = !custom && !!modal && modal.id === "settings-modal";
    els.box.classList.toggle("has-settings-tabs", isSettings);
    doc.body.classList.toggle("zhz-subpage-settings", isSettings);

    var historyState = {
      zhzSubpage: HISTORY_VALUE,
      selector: state.selector,
      custom: custom,
      key: customKey,
      title: state.title
    };
    if (!opts.fromPop && !state.fromPop) {
      try {
        if (reuseHistory) {
          window.history.replaceState(historyState, "", window.location.href);
        } else {
          window.history.pushState(historyState, "", window.location.href);
        }
        state.pushed = true;
      } catch (error) {
        state.pushed = false;
      }
    } else {
      state.pushed = !!(window.history.state && window.history.state[HISTORY_KEY]);
    }

    raf(function () {
      if (state.active && els.back) els.back.focus({ preventScroll: true });
    });

    if (!custom && modal.id === "settings-modal") {
      els.box.setAttribute("role", "main");
      els.box.removeAttribute("aria-modal");
      modal.dispatchEvent(new Event("shown.bs.modal", { bubbles: true }));
    }
    if (typeof opts.onShow === "function") {
      try {
        opts.onShow(els.box, host || modal);
      } catch (error) {
        /* 业务回调异常不应把用户卡在半开状态 */
      }
    }
    return true;
  }

  /* ---------------------- 事件绑定 ---------------------- */

  function bindEvents() {
    els.back.addEventListener("click", function (event) {
      event.preventDefault();
      requestClose();
    });

    els.box.addEventListener("click", function (event) {
      if (!event.target.closest('.settings-page-dialog [data-bs-dismiss="modal"]')) return;
      event.preventDefault();
      event.stopPropagation();
      requestClose();
    });

    doc.addEventListener("keydown", function (event) {
      if (!state.active) return;
      if (event.key === "Escape") {
        event.preventDefault();
        requestClose();
      } else {
        trapTab(event);
      }
    });

    /* 左缘起手 + 水平位移显著大于垂直位移才返回，阈值与 mobile-stack-v0152 一致 */
    els.box.addEventListener(
      "pointerdown",
      function (event) {
        if (!state.active || state.closing) return;
        if (event.pointerType === "mouse") return;
        if (event.clientX > 32) return;
        state.swipe = { x: event.clientX, y: event.clientY };
      },
      { passive: true }
    );

    els.box.addEventListener(
      "pointerup",
      function (event) {
        if (!state.swipe) return;
        var dx = event.clientX - state.swipe.x;
        var dy = Math.abs(event.clientY - state.swipe.y);
        state.swipe = null;
        if (dx > 72 && dy < 60 && dx > dy * 1.4) requestClose();
      },
      { passive: true }
    );

    /* 注意：触屏滚动时 Chrome 会在 pointerdown 后立刻派发 pointercancel，
       此时不能清掉 swipe，否则 touchend 兜底收不到左滑；由 pointerup / touchend
       各自消费并清空，requestClose 自带 closing 幂等保护。 */
    els.box.addEventListener("pointercancel", function () {
      /* 保留 state.swipe，交给 touchend 兜底判定 */
    });

    /* 触屏兜底：部分 WebView / 老版 iOS 只派发 touch 事件不派发 pointer 事件，
       这里用同一套阈值再接一次，requestClose 自带 closing 幂等保护，不会重复返回。 */
    els.box.addEventListener(
      "touchstart",
      function (event) {
        if (!state.active || state.closing) return;
        var touch = event.changedTouches && event.changedTouches[0];
        if (!touch || touch.clientX > 32) return;
        state.swipe = { x: touch.clientX, y: touch.clientY };
      },
      { passive: true }
    );

    els.box.addEventListener(
      "touchend",
      function (event) {
        if (!state.swipe) return;
        var touch = event.changedTouches && event.changedTouches[0];
        if (!touch) return;
        var dx = touch.clientX - state.swipe.x;
        var dy = Math.abs(touch.clientY - state.swipe.y);
        state.swipe = null;
        if (dx > 72 && dy < 60 && dx > dy * 1.4) requestClose();
      },
      { passive: true }
    );

    /* popstate 是返回的真相源：系统返回键 / 顶部返回 / Esc / 左滑最终都收敛到这里 */
    window.addEventListener("popstate", function (event) {
      var historyState = event.state || {};
      if (historyState[HISTORY_KEY]) {
        if (!state.active && isMobile()) {
          if (historyState.custom && historyState.key && mountRegistry[historyState.key]) {
            var saved = mountRegistry[historyState.key];
            open(historyState.key, {
              title: historyState.title || saved.title,
              mount: saved.mount,
              onShow: saved.onShow,
              onHide: saved.onHide,
              fromPop: true
            });
          } else if (!historyState.custom && historyState.selector) {
            open(historyState.selector, { title: historyState.title, fromPop: true });
          }
        }
        return;
      }
      if (state.active) finishClose();
    });

    window.addEventListener("resize", function () {
      if (state.active && !isMobile()) requestClose();
      else if (state.active) syncTopExtra();
    });

    if (mq) {
      var onChange = function () {
        if (state.active && !isMobile()) requestClose();
      };
      if (typeof mq.addEventListener === "function") mq.addEventListener("change", onChange);
      else if (typeof mq.addListener === "function") mq.addListener(onChange);
    }
  }

  /* ---------------------- 对外 API ---------------------- */

  window.ZhzSubpage = {
    open: open,
    close: requestClose,
    isOpen: function () {
      return state.active;
    },
    isMobile: isMobile,
    /** 仅供验收脚本读取，业务代码不要依赖 */
    _state: function () {
      return {
        ready: state.ready,
        active: state.active,
        closing: state.closing,
        pushed: state.pushed,
        title: state.title,
        selector: state.selector,
        custom: state.custom,
        customKey: state.customKey,
        moved: !!state.moved
      };
    }
  };

  /* 与 mobile-stack 的 __zhzMobileStack 保持同样风格，方便主控做集成验收 */
  window.__zhzSubpage = window.ZhzSubpage;
})();
