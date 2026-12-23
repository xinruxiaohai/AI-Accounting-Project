/* ==================================================================
 * v0.16.37 · 新 3D 小幽灵图片替换（不改任何既有文件）
 * 1) FAB：把静态 svg.fab-mascot 换成 <img class="fab-mascot-img">，
 *    保留 .fab-mascot-wrap 容器（漂浮/透视/尺寸逻辑全在它和 --mascot-w 上）。
 * 2) 动态头像：script.js 用 mascotSvgHtml() 注入的 svg（气泡头像 / 聊天头像 /
 *    对话消息头像 / 空态插画）用 MutationObserver 观察，出现即在旁边补一张
 *    <img class="mascot-img-avatar">，CSS 隐藏 svg。
 * 3) 点击旋转：script.js 给旧 svg.fab-mascot 加 .is-spin，这里转发到 img。
 * ================================================================== */
(function () {
  "use strict";

  var SRC = "/static/images/zhz-mascot-transparent.png?v=0.16.57";

  function makeImg(cls) {
    var img = document.createElement("img");
    img.className = cls;
    img.src = SRC;
    img.alt = "";
    img.setAttribute("aria-hidden", "true");
    img.draggable = false;
    return img;
  }

  /* ---- 1. FAB 主视觉 ---- */
  function replaceFab() {
    var wrap = document.querySelector("#fab-ball .fab-mascot-wrap");
    if (!wrap || wrap.querySelector(".fab-mascot-img")) return;
    var old = wrap.querySelector("svg.fab-mascot");
    var img = makeImg("fab-mascot-img");
    if (old) {
      // 插在旧 svg 后面；旧 svg 由 CSS display:none 隐藏，位置/尺寸仍由 wrap 网格居中。
      old.parentNode.insertBefore(img, old.nextSibling);
    } else {
      wrap.appendChild(img);
    }
    // script.js 的点击旋转监听绑在旧 svg 上；这里转发 class 到 img。
    if (old) {
      var observer = new MutationObserver(function () {
        if (old.classList.contains("is-spin")) {
          img.classList.remove("is-spin");
          void img.offsetWidth; // 强制重排，保证连点重放
          img.classList.add("is-spin");
        } else {
          img.classList.remove("is-spin");
        }
      });
      observer.observe(old, { attributes: true, attributeFilter: ["class"] });
    }
  }

  /* ---- 2. 动态头像 ---- */
  var AVATAR_SELECTORS = ".bubble-avatar, .mascot-chat-avatar, .mascot-msg-avatar, .ledger-empty-art";

  function injectAvatar(host) {
    if (!host || host.querySelector(".mascot-img-avatar")) return;
    // 只处理 mascotSvgHtml 生成的 svg（class=mascot-svg），避免误伤别的图标。
    if (!host.querySelector("svg.mascot-svg")) return;
    host.appendChild(makeImg("mascot-img-avatar"));
  }

  function scanAvatars(root) {
    var nodes = root.querySelectorAll ? root.querySelectorAll(AVATAR_SELECTORS) : [];
    for (var i = 0; i < nodes.length; i++) injectAvatar(nodes[i]);
  }

  /* ---- 3. 待机动画空闲休眠（v0.18 节能） ----
   * 待机漂浮 / 呼吸是无限 CSS 动画，页面静止时也会让合成器持续出帧（实测空闲 GPU 占用主要来源）。
   * 页面静止 IDLE_REST_MS 后给 #fab 挂 is-resting 停在静止姿态（静态观感不变）；
   * 指针悬停 / 按下 / 聚焦、说话 / 抚摸 / 拖动、切回可见页时立即唤醒并重新计时。 */
  var IDLE_REST_MS = 5000;
  var restTimer = 0;
  var fabWatching = false;

  function fabNode() {
    return document.getElementById("fab");
  }

  function fabBusy(fab) {
    return !!(fab && (fab.classList.contains("is-talking") ||
      fab.classList.contains("is-petting") ||
      fab.classList.contains("is-dragging")));
  }

  function armMascotRest() {
    window.clearTimeout(restTimer);
    restTimer = window.setTimeout(function () {
      var fab = fabNode();
      if (!fab || document.hidden || fabBusy(fab)) {
        armMascotRest();
        return;
      }
      fab.classList.add("is-resting");
    }, IDLE_REST_MS);
  }

  function wakeMascot() {
    var fab = fabNode();
    if (!fab) return;
    if (fab.classList.contains("is-resting")) {
      fab.classList.remove("is-resting");
    }
    armMascotRest();
  }

  function bindMascotRest() {
    if (fabWatching) return;
    var fab = fabNode();
    if (!fab) return;
    fabWatching = true;
    ["pointerenter", "pointerdown", "focusin"].forEach(function (evt) {
      fab.addEventListener(evt, wakeMascot, { passive: true });
    });
    if (window.MutationObserver) {
      new MutationObserver(function () {
        if (fabBusy(fab)) wakeMascot();
      }).observe(fab, { attributes: true, attributeFilter: ["class"] });
    }
    document.addEventListener("visibilitychange", function () {
      var node = fabNode();
      if (!node) return;
      if (document.hidden) {
        window.clearTimeout(restTimer);
        node.classList.add("is-resting");
      } else {
        wakeMascot();
      }
    });
    armMascotRest();
  }

  function boot() {
    replaceFab();
    scanAvatars(document);
    bindMascotRest();
    var mo = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var m = mutations[i];
        if (m.type === "childList") {
          var added = m.addedNodes;
          for (var j = 0; j < added.length; j++) {
            var node = added[j];
            if (node.nodeType !== 1) continue;
            if (node.matches && node.matches(AVATAR_SELECTORS)) injectAvatar(node);
            if (node.querySelectorAll) scanAvatars(node);
          }
        }
      }
      // 旧 svg 可能因 innerHTML 重建，FAB 图片若被冲掉则补回。
      replaceFab();
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
