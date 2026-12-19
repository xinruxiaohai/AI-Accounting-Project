/* v0.15.4 · 移动端资产页：顶栏搜索「图标 → 浮层」
 * ----------------------------------------------------------------------------
 * 只干一件事：≤575.98px 时把整行搜索栏收成顶栏里的一枚图标，点开再浮出来。
 * 输入框本身没有移动、没有复制，仍是 #global-search —— script.js 的
 * onSearchInput / initGlobalSearchPopover / 结果浮层（z-index 4000）全部照旧，
 * 这里只负责给它换个「容器位置」，不碰任何搜索业务逻辑。
 */
(function () {
  "use strict";

  var MQ = "(max-width: 768px)";

  function ready() {
    var btn = document.getElementById("topbar-search-btn");
    var wrap = document.querySelector(".topbar-search");
    var input = document.getElementById("global-search");
    if (!btn || !wrap || !input) {
      return;
    }

    function isMobile() {
      return !window.matchMedia || window.matchMedia(MQ).matches;
    }

    function onKey(event) {
      if (event.key === "Escape") {
        event.stopPropagation();
        close();
        document.querySelector('#zhz-topbar-pill [data-nav-key="search"]')?.focus();
      }
    }

    function onOutside(event) {
      if (wrap.contains(event.target) || btn.contains(event.target) ||
          event.target.closest?.('#zhz-topbar-pill [data-nav-key="search"]')) {
        return;
      }
      /* 结果列表是挂在 body 上的独立浮层，点它不算「点外面」 */
      if (event.target.closest && event.target.closest(".search-popover")) {
        return;
      }
      close();
    }

    function setExpanded(expanded) {
      btn.setAttribute("aria-expanded", String(expanded));
      document.querySelector('#zhz-topbar-pill [data-nav-key="search"]')
        ?.setAttribute("aria-expanded", String(expanded));
    }

    function open() {
      wrap.classList.add("is-open");
      setExpanded(true);
      document.addEventListener("keydown", onKey, true);
      document.addEventListener("pointerdown", onOutside, true);
      input.focus({ preventScroll: true });
    }

    function close() {
      if (!wrap.classList.contains("is-open")) {
        return;
      }
      wrap.classList.remove("is-open");
      setExpanded(false);
      if (typeof closeSearchPopover === "function") closeSearchPopover();
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onOutside, true);
      try { input.blur(); } catch (error) { /* 忽略 */ }
    }

    btn.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (!isMobile()) {
        return;
      }
      if (wrap.classList.contains("is-open")) {
        close();
      } else {
        open();
      }
    });

    /* 点搜索结果是「完成一次搜索」，浮层收起来；点底部 tab 切页同理 */
    document.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || !target.closest) {
        return;
      }
      if (target.closest(".search-pop-item") || target.closest(".mtab-item")) {
        close();
      }
    });

    /* 从手机宽度拖回桌面：把残留的浮层状态清掉，避免它变成固定层挡内容 */
    if (window.matchMedia) {
      var mq = window.matchMedia(MQ);
      var onChange = function () {
        if (!mq.matches) {
          close();
        }
      };
      if (mq.addEventListener) {
        mq.addEventListener("change", onChange);
      } else if (mq.addListener) {
        mq.addListener(onChange);
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", ready, true);
  } else {
    ready();
  }
})();
