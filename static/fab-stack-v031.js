/* ==========================================================================
 * v0.16.31 · F1 · 手机端 FAB / 账小幽层级补丁（配套 fab-stack-v031.css）
 *
 * 只做两件 CSS 做不到的事：
 *   1) 给 body 打 zhz-fab-modal-open，作为 :has(.modal.show) 的兜底；
 *   2) 用 visualViewport 粗判软键盘可见，给 body 打 zhz-fab-keyboard-open。
 * 不改任何现有 JS / DOM，桌面端不加类。
 * ========================================================================== */
(function () {
  "use strict";

  var doc = document;
  var body = doc.body;
  if (!body) {
    return;
  }

  var mq = window.matchMedia ? window.matchMedia("(max-width: 767.98px)") : null;
  var MODAL_CLASS = "zhz-fab-modal-open";
  var KEYBOARD_CLASS = "zhz-fab-keyboard-open";
  var observer = null;

  function isMobile() {
    return !!(mq && mq.matches);
  }

  function syncModal() {
    var open = !!doc.querySelector(".modal.show, .modal.in");
    /* v0.16.68：桌面端也维护 zhz-modal-show，替代 style.css / fab-stack-v031.css 里的
       body:has(.modal.show) —— :has() 会让每次弹窗开关都把整棵 BODY 子树标记为待重算。 */
    if (body.classList.contains("zhz-modal-show") !== open) {
      body.classList.toggle("zhz-modal-show", open);
    }
    if (!isMobile()) {
      /* v0.16.66：桌面端没有该类时绝不调用 classList.remove —— 对不存在的 class
         调用 remove() 仍会改写 body 的 class 属性并触发本文件的 MutationObserver，
         形成 60fps 自触发死循环（每帧一次 rAF + 全页样式重算）。 */
      if (body.classList.contains(MODAL_CLASS)) {
        body.classList.remove(MODAL_CLASS);
      }
      return false;
    }
    if (body.classList.contains(MODAL_CLASS) !== open) {
      body.classList.toggle(MODAL_CLASS, open);
    }
    return open;
  }

  function keyboardInset() {
    if (!isMobile()) {
      return 0;
    }
    var vv = window.visualViewport;
    if (!vv || !vv.height) {
      return 0;
    }
    var layoutH = window.innerHeight || doc.documentElement.clientHeight || 0;
    var inset = layoutH - vv.height - Math.max(0, vv.offsetTop || 0);
    return inset > 120 ? Math.round(inset) : 0;
  }

  function syncKeyboard(forceInset) {
    if (!isMobile()) {
      if (body.classList.contains(KEYBOARD_CLASS)) {
        body.classList.remove(KEYBOARD_CLASS);
      }
      return 0;
    }
    var inset = typeof forceInset === "number" ? Math.max(0, Math.round(forceInset)) : keyboardInset();
    var open = inset > 120;
    if (body.classList.contains(KEYBOARD_CLASS) !== open) {
      body.classList.toggle(KEYBOARD_CLASS, open);
    }
    try {
      var nextInset = open ? inset + "px" : "0px";
      if (doc.documentElement.style.getPropertyValue("--zhz-fab-kb-inset") !== nextInset) {
        doc.documentElement.style.setProperty("--zhz-fab-kb-inset", nextInset);
      }
    } catch (error) {
      /* 老浏览器不支持 setProperty 时只影响诊断变量，不影响隐藏逻辑 */
    }
    return inset;
  }

  function syncAll() {
    syncModal();
    syncKeyboard();
  }

  /* S3-2（Q1 P1-5）：全文档 class MutationObserver 原本每次变动都同步跑一遍
     syncModal()（内含全文档 querySelector('.modal.show, .modal.in')，实测 ~0.9ms/次）。
     这里加 rAF 去抖：同一帧内多次 class 变动合并成一次扫描。仅约束观察器回调，
     syncModal / syncKeyboard / F1 的 z-index 层级与 modal/keyboard 让位策略一律不变。 */
  var syncPending = false;
  function requestSyncModal() {
    if (syncPending) {
      return;
    }
    syncPending = true;
    var run = function () {
      syncPending = false;
      syncModal();
    };
    if (window.requestAnimationFrame) {
      window.requestAnimationFrame(run);
    } else {
      window.setTimeout(run, 16);
    }
  }

  try {
    observer = new MutationObserver(requestSyncModal);
    observer.observe(doc.documentElement, { subtree: true, attributes: true, attributeFilter: ["class"] });
  } catch (error) {
    /* MutationObserver 不可用时退化为事件兜底 */
  }

  window.addEventListener("resize", syncAll, { passive: true });
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", syncAll, { passive: true });
    window.visualViewport.addEventListener("scroll", syncAll, { passive: true });
  }
  window.addEventListener("focusin", syncAll, { passive: true });
  window.addEventListener("focusout", syncAll, { passive: true });
  /* 弹窗事件（冒泡到 document）第一时间同步 zhz-modal-show，不依赖 class 观察器时序 */
  ["show.bs.modal", "shown.bs.modal", "hide.bs.modal", "hidden.bs.modal"].forEach(function (name) {
    doc.addEventListener(name, requestSyncModal, true);
  });

  syncAll();

  window.__zhzFABPatch = {
    version: "v031",
    syncModal: syncModal,
    syncKeyboard: syncKeyboard,
    state: function () {
      return {
        mobile: isMobile(),
        modalOpen: body.classList.contains(MODAL_CLASS),
        keyboardOpen: body.classList.contains(KEYBOARD_CLASS),
        keyboardInset: keyboardInset()
      };
    }
  };
})();
