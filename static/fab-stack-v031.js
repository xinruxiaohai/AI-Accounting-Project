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
    if (!isMobile()) {
      body.classList.remove(MODAL_CLASS);
      return false;
    }
    var open = !!doc.querySelector(".modal.show, .modal.in");
    body.classList.toggle(MODAL_CLASS, open);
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
      body.classList.remove(KEYBOARD_CLASS);
      return 0;
    }
    var inset = typeof forceInset === "number" ? Math.max(0, Math.round(forceInset)) : keyboardInset();
    body.classList.toggle(KEYBOARD_CLASS, inset > 120);
    try {
      doc.documentElement.style.setProperty("--zhz-fab-kb-inset", inset > 120 ? inset + "px" : "0px");
    } catch (error) {
      /* 老浏览器不支持 setProperty 时只影响诊断变量，不影响隐藏逻辑 */
    }
    return inset;
  }

  function syncAll() {
    syncModal();
    syncKeyboard();
  }

  try {
    observer = new MutationObserver(syncModal);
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
