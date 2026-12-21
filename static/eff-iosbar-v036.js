/* ==========================================================================
 * eff-iosbar-v036.js — 手机底部「iOS 液态底栏（Liquid Pill）」行为
 * 配套 CSS：static/eff-iosbar-v036.css
 *
 * 改写自 dsh-design-studio/assets/motion/ios-pill-tabbar.html 的 <script data-comp>
 * 本体（只取 data-comp 逻辑，未取 meta / data-stage 演示脚本）。
 * 4 个标签复用既有 #mobile-tabbar 的 .mtab-item（首页 / 日历 / 资产 / 我的），
 * 切页仍走 script.js 的 switchPage()，本文件只负责液态胶囊的滑移与搜索展开。
 * 桌面（>768px）不驻留任何节点、不设任何属性，零变化。
 * ========================================================================== */
(function () {
  "use strict";

  var MQ = "(max-width: 768px)";
  var mq = window.matchMedia ? window.matchMedia(MQ) : null;

  /* 液态底栏逻辑：胶囊两缘各一条阻尼弹簧（ζ≈.74，过冲<5%），前缘劲大先到、后缘后跟 → 先拉长再收拢 */
  var TABS = [
    { page: "home", label: "首页" },
    { page: "calendar", label: "日历" },
    { page: "assets", label: "资产" },
    { page: "profile", label: "我的" }
  ];

  var W = 230 / TABS.length;
  var installed = false;
  var tabbar = null;
  var bar = null;
  var row = null;
  var lens = null;
  var find = null;
  var items = [];
  var cur = 0;
  var L = 0, R = W, vl = 0, vr = 0, tl = 0, tr = W;
  var kl = 300, kr = 300, raf = 0, last = 0;
  var activeObserver = null;
  var sizeObserver = null;

  function isPhone() {
    return !!(mq && mq.matches);
  }

  function ok() {
    var rm = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)");
    return !(rm && rm.matches) && !document.documentElement.classList.contains("paused");
  }

  function paint() {
    // 越拉越扁，像被拖动的液滴
    var width = Math.max(W * .82, R - L);
    var stretch = Math.min(1, Math.max(0, width - W) / W);
    lens.style.width = width.toFixed(2) + "px";
    lens.style.setProperty("--flow", stretch.toFixed(3));
    lens.style.transform = "translateX(" + L.toFixed(2) + "px) scaleY(" +
      (1 - stretch * .24).toFixed(4) + ")";
  }

  function halt() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    L = tl; R = tr; vl = vr = 0;
    paint();
  }

  function step(now) {
    if (!ok()) return halt();
    var dt = last ? Math.min(.017, (now - last) / 2e3) : .008;
    last = now;
    for (var n = 0; n < 2; n++) {
      vl += (-kl * (L - tl) - 1.37 * Math.sqrt(kl) * vl) * dt; L += vl * dt;
      vr += (-kr * (R - tr) - 1.37 * Math.sqrt(kr) * vr) * dt; R += vr * dt;
    }
    if (Math.abs(L - tl) + Math.abs(R - tr) + Math.abs(vl) + Math.abs(vr) < .04) return halt();
    raf = requestAnimationFrame(step);
    paint();
  }

  function pop(svg) {
    if (svg && ok() && typeof svg.animate === "function") {
      svg.animate(
        [{ scale: "1" }, { scale: ".82" }, { scale: "1.12" }, { scale: "1" }],
        { duration: 460, easing: "ease-out" }
      );
    }
  }

  function go(i, anim) {
    if (i < 0 || i >= items.length) return;
    var dir = Math.sign(i - cur);
    cur = i;
    tl = i * W; tr = tl + W;
    tabbar.style.setProperty("--i", i);
    items.forEach(function (t, k) {
      t.setAttribute("aria-selected", k === i ? "true" : "false");
      t.tabIndex = k === i ? 0 : -1;
    });
    if (anim === false || !ok()) return halt();
    kl = dir > 0 ? 125 : 570;
    kr = dir > 0 ? 570 : 125;
    pop(items[i].querySelector("svg"));
    if (!raf) { last = 0; raf = requestAnimationFrame(step); }
  }

  function syncWidth() {
    if (!row || tabbar.hasAttribute("data-search")) return;
    var width = row.getBoundingClientRect().width / items.length;
    if (!(width > 0) || Math.abs(W - width) < .01) return;
    W = width;
    row.style.setProperty("--w", W + "px");
    go(cur, false);
  }

  function search(on, anim) {
    if (on) tabbar.setAttribute("data-search", "");
    else tabbar.removeAttribute("data-search");
    find.setAttribute("aria-expanded", on ? "true" : "false");
    find.setAttribute("aria-label", on ? "收起搜索" : "搜索账单");
    if (anim !== false) pop(find.querySelector("svg"));
  }

  /* ---------- DOM 组装：把既有 4 个 .mtab-item 搬进液态胶囊 ---------- */
  function build() {
    tabbar = document.getElementById("mobile-tabbar");
    if (!tabbar) return false;

    var pool = {};
    Array.prototype.forEach.call(tabbar.querySelectorAll(".mtab-item"), function (b) {
      pool[b.getAttribute("data-page")] = b;
    });
    items = [];
    for (var i = 0; i < TABS.length; i++) {
      var b = pool[TABS[i].page];
      if (!b) return false; // 既有底栏尚未就绪，交给下一次重试
      items.push(b);
    }

    bar = document.createElement("div");
    bar.className = "pt-bar";
    bar.setAttribute("role", "tablist");
    bar.setAttribute("aria-label", "主导航");

    row = document.createElement("div");
    row.className = "pt-row";
    row.style.setProperty("--w", W + "px");
    lens = document.createElement("span");
    lens.className = "pt-lens";
    lens.setAttribute("aria-hidden", "true");
    row.appendChild(lens);

    items.forEach(function (b, k) {
      b.classList.add("pt-tab");
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", k === 0 ? "true" : "false");
      b.tabIndex = k === 0 ? 0 : -1;
      if (!b.querySelector("span")) {
        var s = document.createElement("span");
        s.textContent = TABS[k].label;
        b.appendChild(s);
      }
      row.appendChild(b);
    });
    bar.appendChild(row);

    find = document.createElement("button");
    find.className = "pt-search";
    find.type = "button";
    find.setAttribute("aria-label", "搜索账单");
    find.setAttribute("aria-expanded", "false");
    find.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"></circle><path d="m16 16 4 4"></path></svg>' +
      '<i class="pt-caret" aria-hidden="true"></i><span class="pt-q">搜索账单</span>';

    tabbar.classList.add("iosbar");
    tabbar.appendChild(bar);
    tabbar.appendChild(find);

    /* 搜索展开时点主胶囊任意处都是收起 */
    bar.addEventListener("click", function (e) {
      var k = items.indexOf(e.target.closest(".pt-tab"));
      if (tabbar.hasAttribute("data-search")) search(false);
      else if (k >= 0 && k !== cur) go(k);
    });
    bar.addEventListener("keydown", function (e) {
      var d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (!d || tabbar.hasAttribute("data-search")) return;
      e.preventDefault();
      var n = (cur + d + items.length) % items.length;
      go(n);
      items[n].focus();
      /* 键盘切页与鼠标一致：复用既有切页入口 */
      if (typeof window.switchPage === "function") window.switchPage(items[n].getAttribute("data-page"));
    });
    find.addEventListener("click", function () {
      search(!tabbar.hasAttribute("data-search"));
    });

    /* script.js 外部切页也驱动同一个弹簧，已更新的标签不会重复触发 */
    if (typeof MutationObserver === "function") {
      activeObserver = new MutationObserver(function () {
        var act = items.findIndex(function (b) { return b.classList.contains("active"); });
        if (act >= 0 && act !== cur) go(act);
      });
      activeObserver.observe(tabbar, { subtree: true, attributes: true, attributeFilter: ["class"] });
    }

    cur = items.findIndex(function (b) { return b.classList.contains("active"); });
    if (cur < 0) cur = 0;
    go(cur, false);
    syncWidth();
    if (typeof ResizeObserver === "function") {
      sizeObserver = new ResizeObserver(syncWidth);
      sizeObserver.observe(row);
    }
    return true;
  }

  function install() {
    if (installed || !isPhone()) return;
    if (!build()) return; // DOM 未就绪，等待 load / 下一次 sync
    installed = true;
  }

  function uninstall() {
    if (!installed) return;
    installed = false;
    if (activeObserver) activeObserver.disconnect();
    activeObserver = null;
    if (sizeObserver) sizeObserver.disconnect();
    sizeObserver = null;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (find && find.parentNode) find.parentNode.removeChild(find);
    if (bar && bar.parentNode) bar.parentNode.removeChild(bar);
    if (tabbar) {
      tabbar.removeAttribute("data-search");
      tabbar.classList.remove("iosbar");
      tabbar.style.removeProperty("--i");
      items.forEach(function (b) {
        b.classList.remove("pt-tab");
        b.removeAttribute("role");
        b.removeAttribute("aria-selected");
        b.removeAttribute("tabindex");
        if (tabbar) tabbar.appendChild(b);
      });
    }
    bar = row = lens = find = tabbar = null;
    items = [];
  }

  function sync() {
    if (isPhone()) install();
    else uninstall();
  }

  window.__iosbarV036 = {
    isPhone: isPhone,
    installed: function () { return installed; },
    tabs: function () {
      return items.map(function (b) { return b.getAttribute("data-page"); });
    },
    go: go,
    search: search,
    reapply: function () { uninstall(); sync(); }
  };

  function boot() {
    sync();
    if (!installed && isPhone()) {
      /* 等待 script.js / mobile-pill-v036.js 完成 DOM 重排 */
      var tries = 0;
      var timer = setInterval(function () {
        sync();
        if (installed || ++tries > 40 || !isPhone()) clearInterval(timer);
      }, 50);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
  window.addEventListener("load", boot);
  if (mq) {
    if (typeof mq.addEventListener === "function") mq.addEventListener("change", sync);
    else if (typeof mq.addListener === "function") mq.addListener(sync);
  }
})();
