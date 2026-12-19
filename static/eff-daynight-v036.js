/* v0.16.34.14（日夜开关 Day Night Toggle · 联动层）
   只负责把 data-comp 的 checkbox 本体插进两处宿主，并把 checkbox 状态与现有主题系统同步：
   - 设置界面：checkbox 变化 -> window.__zhzTheme.apply(skin, mode, true)（唯一写入口，
     双写 data-mode / data-theme、localStorage ai-accounting-theme 与 v0151 两把键、
     回写服务端、重绘图表一次搞定）。旧两枚 pill 的 DOM 和 bindGroup 监听都保留，
     只是隐藏，切页/主题功能不受影响。
   - 主界面顶栏 #theme-toggle：按钮本体、捕获阶段的 toggleMode() 一个字不改；
     内部塞一份只读同款视觉，由 CSS 读 html[data-mode] 显示夜空态，点击仍走原逻辑。
   纯 DOM 挂载 + 事件转发，不新起主题系统、不改 script.js / style.css。 */
(() => {
  "use strict";

  const SVG_NS = "http://www.w3.org/2000/svg";
  const svg = (attrs, child) => {
    const e = document.createElementNS(SVG_NS, "svg");
    Object.keys(attrs).forEach((k) => e.setAttribute(k, attrs[k]));
    if (child) {
      const p = document.createElementNS(SVG_NS, child.tag);
      Object.keys(child.attrs || {}).forEach((k) => p.setAttribute(k, child.attrs[k]));
      e.appendChild(p);
    }
    return e;
  };

  /** 造一份完整的 data-comp 本体；interactive=true 时才带可点击 checkbox。 */
  function makeToggle(interactive) {
    const label = document.createElement("label");
    label.className = "c-day-night";
    label.setAttribute("data-comp", "day-night");

    let input = null;
    if (interactive) {
      input = document.createElement("input");
      input.type = "checkbox";
      input.id = "eff-daynight-checkbox";
      input.setAttribute("aria-label", "切换日夜模式");
      label.appendChild(input);
    } else {
      // 顶栏是只读视觉，input 只是 :checked 钩子，不给交互入口。
      input = document.createElement("input");
      input.type = "checkbox";
      input.tabIndex = -1;
      input.setAttribute("aria-hidden", "true");
      input.style.display = "none";
      label.appendChild(input);
    }

    const track = document.createElement("span");
    track.className = "dn-track";
    const night = document.createElement("span"); night.className = "dn-night"; night.setAttribute("aria-hidden", "true");
    const clouds = document.createElement("span"); clouds.className = "dn-clouds"; clouds.setAttribute("aria-hidden", "true");
    clouds.appendChild(svg({ viewBox: "0 0 82 44" }, null));
    const cloudSvg = clouds.firstChild;
    [["rgba(255,255,255,.45)", "M12 44a12 12 0 0 1 11-12 14 14 0 0 1 25-5 11 11 0 0 1 18 4 10 10 0 0 1 16 13z"],
     ["rgba(255,255,255,.88)", "M22 44a9 9 0 0 1 8-9 11 11 0 0 1 20-3 9 9 0 0 1 15 3 8 8 0 0 1 13 9z"]]
      .forEach(([fill, d]) => {
        const p = document.createElementNS(SVG_NS, "path");
        p.setAttribute("fill", fill); p.setAttribute("d", d);
        cloudSvg.appendChild(p);
      });
    const stars = document.createElement("span"); stars.className = "dn-stars"; stars.setAttribute("aria-hidden", "true");
    [["s1", "star4"], ["s2", "circle"], ["s3", "circle"], ["s4", "star4"], ["s5", "star4"]].forEach(([cls, kind]) => {
      const s = svg({ class: "dn-star " + cls, viewBox: "0 0 12 12" });
      const path = document.createElementNS(SVG_NS, kind === "circle" ? "circle" : "path");
      if (kind === "circle") {
        path.setAttribute("cx", "6"); path.setAttribute("cy", "6");
        path.setAttribute("r", cls === "s2" ? "3.4" : "3.2");
      } else {
        path.setAttribute("d", cls === "s1"
          ? "M6 0 7.4 4.6 12 6 7.4 7.4 6 12 4.6 7.4 0 6 4.6 4.6z"
          : cls === "s4"
            ? "M6 0 7.3 4.7 12 6 7.3 7.3 6 12 4.7 7.3 0 6 4.7 4.7z"
            : "M6 0 7.2 4.8 12 6 7.2 7.2 6 12 4.8 7.2 0 6 4.8 4.8z");
      }
      path.setAttribute("fill", "currentColor");
      s.appendChild(path); stars.appendChild(s);
    });
    const mover = document.createElement("span"); mover.className = "dn-mover"; mover.setAttribute("aria-hidden", "true");
    const halo = document.createElement("span"); halo.className = "dn-halo";
    const orb = document.createElement("span"); orb.className = "dn-orb";
    const sun = document.createElement("span"); sun.className = "dn-sun-face";
    const moon = document.createElement("span"); moon.className = "dn-moon-face";
    const moonSvg = svg({ viewBox: "0 0 52 52" });
    [[20, 31, 6.5, .36], [33, 18, 4.2, .3], [34, 34, 3.2, .26]].forEach(([cx, cy, r, a]) => {
      const c = document.createElementNS(SVG_NS, "circle");
      c.setAttribute("cx", cx); c.setAttribute("cy", cy); c.setAttribute("r", r);
      c.setAttribute("fill", "rgba(120,136,168," + a + ")");
      moonSvg.appendChild(c);
    });
    moon.appendChild(moonSvg);
    orb.appendChild(sun); orb.appendChild(moon);
    halo.appendChild(orb); mover.appendChild(halo);
    track.appendChild(night); track.appendChild(clouds); track.appendChild(stars); track.appendChild(mover);
    label.appendChild(track);
    return { label, input };
  }

  const isDark = () => document.documentElement.getAttribute("data-mode") === "dark"
    || document.documentElement.getAttribute("data-theme") === "dark";

  // ---------- 落点 1：设置界面外观模式 ----------
  function mountSettings() {
    const group = document.getElementById("theme-mode");
    if (!group || group.dataset.effDaynightMounted) return;
    const { label, input } = makeToggle(true);
    label.classList.add("eff-dn-settings");
    group.classList.add("is-eff-daynight");
    group.dataset.effDaynightMounted = "1";
    group.appendChild(label);
    const tip = document.createElement("span");
    tip.className = "eff-dn-settings-tip";
    tip.setAttribute("aria-live", "polite");
    group.appendChild(tip);
    const paintTip = () => { tip.innerHTML = isDark() ? "当前：<b>夜晚</b>" : "当前：<b>晴天</b>"; };

    // 首次进入读当前 mode；外部（顶栏按钮 / 跟随系统 / 服务端）切换也跟随。
    input.checked = isDark();
    paintTip();
    if (typeof MutationObserver === "function") {
      new MutationObserver(() => {
        if (input.checked !== isDark()) input.checked = isDark();
        paintTip();
      }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode", "data-theme"] });
    }

    input.addEventListener("change", () => {
      const target = input.checked ? "dark" : "light";
      const api = window.__zhzTheme;
      if (api && typeof api.apply === "function") {
        // 复用唯一写入口：双写 + localStorage + 服务端回写 + 图表重绘，不另起一套。
        api.apply(api.state().skin, target, true);
      } else {
        // 兜底：控制器还没就绪时只做属性/存储双写，MutationObserver 会接管后续。
        document.documentElement.setAttribute("data-mode", target);
        document.documentElement.setAttribute("data-theme", target);
        try { localStorage.setItem("ai-accounting-theme", target); } catch (e) { /* ignore */ }
      }
      paintTip();
    });
    // 供真机断言
    group.dataset.effDaynight = "on";
  }

  // ---------- 落点 2：主界面顶栏（保持原按钮功能） ----------
  function mountTopbar() {
    const btn = document.getElementById("theme-toggle");
    if (!btn || btn.dataset.effDaynightMounted) return;
    btn.dataset.effDaynightMounted = "1";
    const wrap = document.createElement("span");
    wrap.className = "eff-dn-top";
    wrap.setAttribute("aria-hidden", "true");
    wrap.appendChild(makeToggle(false).label);
    btn.appendChild(wrap);
  }

  // ---------- 真机自检钩子（10 项） ----------
  window.__effDaynightCheck = () => {
    const group = document.getElementById("theme-mode");
    const input = document.getElementById("eff-daynight-checkbox");
    const top = document.getElementById("theme-toggle");
    const root = document.documentElement;
    const mode = root.getAttribute("data-mode");
    const theme = root.getAttribute("data-theme");
    let stored = null;
    try { stored = localStorage.getItem("ai-accounting-theme"); } catch (e) { /* ignore */ }
    const comp = input ? input.closest(".c-day-night") : null;
    const track = comp ? comp.querySelector(".dn-track") : null;
    return {
      settingsMounted: !!group && group.dataset.effDaynight === "on" && !!input,
      topbarMounted: !!top && !!top.querySelector(".eff-dn-top .c-day-night"),
      checkboxSynced: !!input && input.checked === (mode === "dark"),
      dualWrite: mode === theme && (mode === "dark" || mode === "light"),
      localStorageWritten: stored === mode,
      themeApi: !!window.__zhzTheme && typeof window.__zhzTheme.apply === "function",
      componentIntact: !!track && !!comp.querySelector(".dn-mover") && comp.querySelectorAll(".dn-star").length === 5,
      oldPillsKept: !!group && group.querySelectorAll(".theme-mode-pill").length === 2,
      topbarButtonKept: !!top && top.id === "theme-toggle",
      noHorizontalOverflow: root.scrollWidth - root.clientWidth <= 0,
    };
  };

  const mount = () => { mountSettings(); mountTopbar(); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount, true);
  else mount();
})();
