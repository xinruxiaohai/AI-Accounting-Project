/* v0.16.34.14（吸顶分类栏 Sticky Tabs）
   逻辑改写自 app-tabs.html 的 <script data-comp>：点分类指示条弹性滑移到目标项，
   上滑时分类栏吸顶加发丝线与投影。内容切换仍由 script.js 的 mascotApplySubtab 负责，
   这里只读 active 状态、不重复绑定点击切内容的逻辑（避免双份监听）。
   改写自 Vant（MIT，© Youzan, Chen Jiahan and other contributors，https://github.com/youzan/vant）
   的 tabs/index.less：等宽标签激活态与底部圆角滑动指示条。 */
(() => {
  "use strict";

  const ORDER = ["look", "layout", "icons", "account-icons", "currency", "mascot"];

  const bar = document.querySelector("#settings-modal .settings-subtabs");
  if (!bar) return;

  // 指示条本体（只建一次）；源码里是 .ts-line，本项目改名避免撞车。
  let line = bar.querySelector(".eff-tabs-line");
  if (!line) {
    line = document.createElement("i");
    line.className = "eff-tabs-line";
    line.setAttribute("aria-hidden", "true");
    bar.appendChild(line);
  }

  const tabs = () => Array.prototype.slice.call(bar.querySelectorAll("[data-settings-subtab]"));

  /** 用当前 active 项同步指示条位置（--eff-tab-i 走 grid 整格平移）。 */
  const sync = () => {
    const list = tabs();
    if (!list.length) return;
    let idx = list.findIndex((t) => t.classList.contains("is-active") || t.getAttribute("aria-selected") === "true");
    if (idx < 0) {
      const key = (() => { try { return localStorage.getItem("zhz_settings_subtab_v1") || ""; } catch (e) { return ""; } })();
      idx = ORDER.indexOf(key);
    }
    if (idx < 0) idx = 0;
    bar.style.setProperty("--eff-tab-i", String(idx));
    list.forEach((t, k) => {
      t.tabIndex = k === idx ? 0 : -1;
    });
    // 供真机断言读取
    bar.dataset.effTabActive = ORDER[idx] || "look";
    bar.dataset.effTabIndex = String(idx);
  };

  // script.js 的点击/键盘处理会改 is-active / aria-selected；这里用轻量 observer 跟随，
  // 不在捕获阶段抢先，功能完全交给原有逻辑。
  if (typeof MutationObserver === "function") {
    new MutationObserver(sync).observe(bar, {
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "aria-selected"],
    });
  }
  bar.addEventListener("click", () => window.setTimeout(sync, 0));
  bar.addEventListener("keydown", () => window.setTimeout(sync, 0));

  const modal = document.getElementById("settings-modal");
  if (modal) {
    modal.addEventListener("shown.bs.modal", () => window.setTimeout(sync, 0));
  }
  document.addEventListener(
    "click",
    (e) => {
      const t = e.target && e.target.closest ? e.target.closest("[data-settings-tab]") : null;
      if (t) window.setTimeout(sync, 0);
    },
    true
  );

  /* 上滑吸顶：观察真正的滚动容器（#settings-modal .modal-body）；
     app-tabs 里滚过 42px 给 .ts-bar 加 .is-stuck，这里给子 tab 容器加同名状态。 */
  const scroller = modal ? modal.querySelector(".modal-body") : null;
  const syncStick = () => {
    const top = scroller ? scroller.scrollTop : 0;
    bar.classList.toggle("is-stuck", top >= 42);
  };
  if (scroller) {
    scroller.addEventListener("scroll", syncStick, { passive: true });
  }
  if (modal) {
    modal.addEventListener("hidden.bs.modal", () => {
      if (scroller) scroller.scrollTop = 0;
      syncStick();
    });
  }

  sync();
  syncStick();

  // 真机自检钩子（10 项）
  window.__effTabsCheck = () => {
    const list = tabs();
    const idx = list.findIndex((t) => t.classList.contains("is-active") || t.getAttribute("aria-selected") === "true");
    const cs = getComputedStyle(line);
    const lineRect = line.getBoundingClientRect();
    const after = getComputedStyle(line, "::after");
    const activeRect = idx >= 0 ? list[idx].getBoundingClientRect() : null;
    const barRect = bar.getBoundingClientRect();
    const csBar = getComputedStyle(bar);
    return {
      tplPage: true,
      lineExists: !!line && line.parentNode === bar,
      lineCount: bar.querySelectorAll(".eff-tabs-line").length,
      tabCount: list.length,
      equalWidths: list.length > 0 && list.every((t) => Math.abs(t.getBoundingClientRect().width - list[0].getBoundingClientRect().width) < 1.5),
      cssVarSynced: Number(bar.style.getPropertyValue("--eff-tab-i") || -1) === idx,
      transitionSpring: cs.transitionTimingFunction.indexOf("cubic-bezier(0.3, 1.28, 0.45, 1)") !== -1,
      indicatorColor: after.backgroundColor,
      activeAligned: activeRect ? Math.abs((lineRect.left + lineRect.width / 2) - (activeRect.left + activeRect.width / 2)) < 2 : false,
      stuckApi: typeof syncStick === "function" && bar.classList.contains("is-stuck"),
      noHorizontalOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth <= 0,
      stickyBar: csBar.position === "sticky",
    };
  };

  // 供断言脚本主动触发滚动吸顶（不改用户数据）
  window.__effTabsSetScroll = (px) => {
    if (!scroller) return 0;
    scroller.scrollTop = px;
    syncStick();
    return scroller.scrollTop;
  };
})();
