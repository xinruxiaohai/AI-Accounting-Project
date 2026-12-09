/* 智汇账 · v0.16.23.1（C1）卡片封面选择器
 * ------------------------------------------------------------------
 * 独立文件：只读 window.ZhzCoverStore（script.js 在允许的 10820-10890 区域暴露），
 * 不改任何业务脚本的其它区域，不引外链图片，离线可用。
 *
 * - 8 款官方封面：CSS 渐变 / 内联 SVG dataURL；每张都自带统一深青遮罩，
 *   保证白字标题 / 数值在任意封面下对比度 >= 4.5:1。
 * - 两张卡各自独立记忆：#home-hero-card / #assets-hero，key 由 store 按 uid + 卡片 id 生成。
 * - 自定义上传走 store.pick（复用现有 1600px / JPEG 压缩逻辑）。
 * - 点封面即时生效并落盘；「恢复默认」清掉当前卡的 key。
 */
(function () {
  "use strict";

  // 统一遮罩：铺满整卡、无渐变方向变化，最坏情况（纯白底）合成亮度 ~0.144，
  // 白字对比度 ~5.4:1，深/浅色主题都安全。
  var SCRIM = "linear-gradient(rgba(9,14,30,0.62),rgba(9,14,30,0.62))";

  function svgData(svg) {
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }

  var SVG_GEO =
    '<svg xmlns="http://www.w3.org/2000/svg" width="220" height="220" viewBox="0 0 220 220">' +
    '<rect width="220" height="220" fill="#0f172a"/>' +
    '<path d="M0 0h110v110H0z" fill="#1e3a8a"/>' +
    '<path d="M110 110h110v110H110z" fill="#4c1d95"/>' +
    '<path d="M110 0l110 110H110z" fill="#075985"/>' +
    '<path d="M0 110l110 110H0z" fill="#115e59"/>' +
    '<circle cx="110" cy="110" r="9" fill="#e0e7ff" opacity=".5"/></svg>';

  var SVG_WAVE =
    '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">' +
    '<rect width="320" height="180" fill="#172554"/>' +
    '<path d="M0 34c42-30 82 30 160 0s118-30 160 0v146H0z" fill="#4338ca"/>' +
    '<path d="M0 84c42-30 82 30 160 0s118-30 160 0v96H0z" fill="#0369a1" opacity=".78"/>' +
    '<path d="M0 132c42-24 82 24 160 0s118-24 160 0v48H0z" fill="#0f766e" opacity=".7"/></svg>';

  var SVG_STARS =
    '<svg xmlns="http://www.w3.org/2000/svg" width="260" height="260" viewBox="0 0 260 260">' +
    '<rect width="260" height="260" fill="#0b1220"/>' +
    '<circle cx="24" cy="36" r="2" fill="#fff"/><circle cx="86" cy="18" r="1.4" fill="#fff"/>' +
    '<circle cx="148" cy="52" r="2.2" fill="#fff"/><circle cx="222" cy="28" r="1.6" fill="#fff"/>' +
    '<circle cx="52" cy="104" r="1.6" fill="#fff"/><circle cx="196" cy="118" r="2" fill="#fff"/>' +
    '<circle cx="116" cy="148" r="1.4" fill="#fff"/><circle cx="240" cy="182" r="2" fill="#fff"/>' +
    '<circle cx="38" cy="212" r="2.2" fill="#fff"/><circle cx="164" cy="232" r="1.6" fill="#fff"/>' +
    '<path d="M118 20l3 7 7 3-7 3-3 7-3-7-7-3 7-3z" fill="#fde68a" opacity=".9"/>' +
    '<path d="M212 214l3 7 7 3-7 3-3 7-3-7-7-3 7-3z" fill="#fde68a" opacity=".9"/></svg>';

  function layers(image, size, repeat) {
    var n = (image.match(/linear-gradient|radial-gradient|url\(/g) || []).length;
    var sizes = [], reps = [], pos = [];
    for (var i = 0; i < n; i += 1) {
      sizes.push(i === 0 ? "cover" : (size || "cover"));
      reps.push(i === 0 ? "no-repeat" : (repeat || "no-repeat"));
      pos.push("center");
    }
    return {
      image: SCRIM + "," + image,
      size: sizes.join(", "),
      repeat: reps.join(", "),
      position: pos.join(", ")
    };
  }

  // 8 款官方封面：渐变 4 + 图案 3 + 简约柔光 1
  var COVERS = [
    Object.assign({ id: "warm-sunset", name: "暖橙日落", group: "渐变" },
      layers("linear-gradient(135deg,#fb923c 0%,#f97316 42%,#e11d48 100%)", "cover")),
    Object.assign({ id: "blue-violet", name: "蓝紫星云", group: "渐变" },
      layers("linear-gradient(135deg,#1d4ed8 0%,#4f46e5 48%,#7c3aed 100%)", "cover")),
    Object.assign({ id: "teal-mint", name: "青薄荷绿", group: "渐变" },
      layers("linear-gradient(135deg,#0f766e 0%,#059669 52%,#0891b2 100%)", "cover")),
    Object.assign({ id: "rose-purple", name: "玫瑰粉紫", group: "渐变" },
      layers("linear-gradient(135deg,#be185d 0%,#9333ea 55%,#6d28d9 100%)", "cover")),
    Object.assign({ id: "geo-grid", name: "几何拼格", group: "图案" },
      layers('url("' + svgData(SVG_GEO) + '")', "220px 220px", "repeat")),
    Object.assign({ id: "soft-wave", name: "流线波浪", group: "图案" },
      layers('url("' + svgData(SVG_WAVE) + '")', "320px 180px", "repeat")),
    Object.assign({ id: "starry-night", name: "星点夜空", group: "图案" },
      layers('url("' + svgData(SVG_STARS) + '")', "260px 260px", "repeat")),
    Object.assign({ id: "aurora-glow", name: "极光柔光", group: "简约" },
      layers("radial-gradient(circle at 78% 18%,rgba(125,211,252,.75),transparent 52%)," +
        "linear-gradient(120deg,#334155 0%,#0f766e 48%,#1e40af 100%)", "cover"))
  ];

  var CARD_NAMES = {
    "home-hero-card": "本月支出主卡",
    "assets-hero": "总净资产卡",
    // v0.16.24（A2）：黄金 / 投资收益入口卡接入官方封面库，key 仍由 store 按 uid + cardId 隔离
    "gold-entry-card": "黄金",
    "invest-return-card": "投资收益"
  };

  var store = null;
  var modal = null;
  var activeCard = null;
  var lastTrigger = null;

  function $(id) { return document.getElementById(id); }

  function ensureStore() {
    if (store) { return true; }
    store = window.ZhzCoverStore || null;
    return !!store;
  }

  function buildModal() {
    if (modal) { return modal; }
    modal = document.createElement("div");
    modal.className = "zhz-cover";
    modal.id = "zhz-cover-modal";
    modal.hidden = true;
    modal.setAttribute("aria-hidden", "true");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "zhz-cover-title");
    modal.innerHTML =
      '<div class="zhz-cover__backdrop" data-zhz-close></div>' +
      '<div class="zhz-cover__panel" role="document">' +
        '<header class="zhz-cover__head">' +
          '<div class="zhz-cover__headtxt">' +
            '<h3 id="zhz-cover-title">设置卡片封面</h3>' +
            '<p class="zhz-cover__sub" id="zhz-cover-target"></p>' +
          '</div>' +
          '<button type="button" class="zhz-cover__close" data-zhz-close aria-label="关闭封面选择器">×</button>' +
        '</header>' +
        '<div class="zhz-cover__body" id="zhz-cover-body">' +
          '<section class="zhz-cover__section">' +
            '<h4 class="zhz-cover__secttl">官方封面 <span class="zhz-cover__count" id="zhz-cover-count"></span></h4>' +
            '<div class="zhz-cover__grid" id="zhz-cover-grid"></div>' +
          '</section>' +
          '<section class="zhz-cover__section">' +
            '<h4 class="zhz-cover__secttl">自定义上传</h4>' +
            '<label class="zhz-cover__upload" for="zhz-cover-file">' +
              '<span class="zhz-cover__upload-ico" aria-hidden="true">＋</span>' +
              '<span>点击选择图片（自动压缩到 1600px / JPEG，单图 ≤300KB）</span>' +
            '</label>' +
            '<input type="file" id="zhz-cover-file" accept="image/*" class="visually-hidden">' +
            '<p class="zhz-cover__tip">图片只存本机，且仅当前账号（uid）可见，不会跨账号串封面。</p>' +
          '</section>' +
          '<section class="zhz-cover__section">' +
            '<button type="button" class="zhz-cover__reset" id="zhz-cover-reset">恢复默认封面</button>' +
          '</section>' +
        '</div>' +
        '<footer class="zhz-cover__foot">' +
          '<span class="zhz-cover__status" id="zhz-cover-status" aria-live="polite">点选封面即时生效并保存</span>' +
          '<button type="button" class="zhz-cover__done" data-zhz-close>完成</button>' +
        '</footer>' +
      '</div>';
    document.body.appendChild(modal);

    var grid = $("zhz-cover-grid");
    COVERS.forEach(function (cover) {
      var item = document.createElement("button");
      item.type = "button";
      item.className = "zhz-cover__item";
      item.setAttribute("data-cover-id", cover.id);
      item.setAttribute("aria-label", cover.name + "封面");
      item.title = cover.name;
      var thumb = document.createElement("span");
      thumb.className = "zhz-cover__thumb";
      thumb.style.backgroundImage = cover.image;
      thumb.style.backgroundSize = "cover";
      thumb.style.backgroundPosition = "center";
      var name = document.createElement("span");
      name.className = "zhz-cover__name";
      name.textContent = cover.name;
      item.appendChild(thumb);
      item.appendChild(name);
      grid.appendChild(item);
    });
    $("zhz-cover-count").textContent = COVERS.length + " 款";

    grid.addEventListener("click", function (event) {
      var btn = event.target.closest && event.target.closest("[data-cover-id]");
      if (!btn || !activeCard || !ensureStore()) { return; }
      var cover = COVERS.filter(function (c) { return c.id === btn.getAttribute("data-cover-id"); })[0];
      if (!cover) { return; }
      var saved = {
        v: 1, kind: "official", id: cover.id, name: cover.name,
        image: cover.image, size: cover.size, position: cover.position,
        repeat: cover.repeat, ts: Date.now()
      };
      if (!store.write(activeCard, saved)) { return; }
      store.applyCard(activeCard);
      syncSelection();
      setStatus("已保存：" + cover.name + "（刷新后保持）");
    });

    $("zhz-cover-file").addEventListener("change", function (event) {
      if (!activeCard || !ensureStore()) { return; }
      var before = store.read(activeCard);
      store.pick(event, activeCard);
      // onHeroBgPick 内部异步完成，成功后会派发 zhz:coverchange；此处只给即时反馈
      setStatus("正在压缩并保存自定义图片…");
      window.setTimeout(function () {
        var after = store.read(activeCard);
        if (after && after.kind === "custom" && (!before || before.ts !== after.ts)) {
          syncSelection();
          setStatus("已保存：自定义图片（仅当前账号可见）");
        } else if (String($("zhz-cover-status").textContent).indexOf("正在压缩") === 0) {
          setStatus("未保存，请换一张更小的图片");
        }
      }, 1400);
    });

    $("zhz-cover-reset").addEventListener("click", function () {
      if (!activeCard || !ensureStore()) { return; }
      store.remove(activeCard);
      store.applyCard(activeCard);
      syncSelection();
      setStatus("已恢复默认封面");
    });

    modal.addEventListener("click", function (event) {
      if (event.target.closest && event.target.closest("[data-zhz-close]")) { closePicker(); }
    });
    return modal;
  }

  function setStatus(text) {
    var el = $("zhz-cover-status");
    if (el) { el.textContent = text; }
  }

  function syncSelection() {
    var current = ensureStore() ? store.read(activeCard) : null;
    var items = document.querySelectorAll("#zhz-cover-grid [data-cover-id]");
    Array.prototype.forEach.call(items, function (item) {
      var on = !!current && current.kind === "official" && current.id === item.getAttribute("data-cover-id");
      item.classList.toggle("is-selected", on);
      item.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  function openPicker(cardId) {
    if (!ensureStore() || !CARD_NAMES[cardId]) { return false; }
    buildModal();
    activeCard = cardId;
    lastTrigger = document.activeElement;
    $("zhz-cover-target").textContent = CARD_NAMES[cardId] + " · UID " + (store.uid ? store.uid() : "—");
    setStatus("点选封面即时生效并保存");
    syncSelection();
    modal.hidden = false;
    modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("zhz-cover-open");
    window.setTimeout(function () {
      var first = modal.querySelector(".zhz-cover__item.is-selected") || modal.querySelector(".zhz-cover__close");
      if (first) { first.focus(); }
    }, 0);
    return true;
  }

  function closePicker() {
    if (!modal || modal.hidden) { return; }
    modal.hidden = true;
    modal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("zhz-cover-open");
    activeCard = null;
    if (lastTrigger && lastTrigger.focus) { lastTrigger.focus(); }
    lastTrigger = null;
  }

  // 资产卡原按钮在 script.js:9646 直接触发 file input；这里在 document 捕获阶段
  // 抢先拦截，从而在「不修改 9646 行」的前提下改成打开选择器。
  document.addEventListener("click", function (event) {
    if (!event.target || !event.target.closest) { return; }
    var assetBtn = event.target.closest("#hero-bg-btn");
    if (assetBtn) {
      event.preventDefault();
      event.stopPropagation();
      openPicker("assets-hero");
      return;
    }
    var homeBtn = event.target.closest("#home-cover-btn");
    if (homeBtn) {
      event.preventDefault();
      event.stopPropagation();
      openPicker("home-hero-card");
    }
  }, true);

  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && modal && !modal.hidden) {
      event.preventDefault();
      closePicker();
    }
  }, true);

  window.addEventListener("zhz:coverchange", function (event) {
    if (event && event.detail && event.detail.cardId === activeCard) {
      syncSelection();
      setStatus("已保存：自定义图片（仅当前账号可见）");
    }
  });

  function init() {
    buildModal();
    if (ensureStore()) { store.apply(); }
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }

  // 供真机验收脚本读取，不改业务全局
  window.ZhzCoverPicker = {
    covers: COVERS,
    open: openPicker,
    close: closePicker,
    activeCard: function () { return activeCard; }
  };
})();
