/* v0.16.34.14（滚轮选择器 Wheel Picker）
   落点：账单页 #page-bills 筛选面板的「开始日期 / 结束日期」输入。
   script 逻辑改写自 m-wheel.html 的 <script data-comp>：三列独立拖拽与越界橡皮筋阻尼，
   松手按速度投射并以小步积分弹簧吸附整格；日期列随年月给 28–31 天。
   确认后把 YYYY-MM-DD 写回原筛选输入框并派发 change，触发现有的 applyBillsFilter，
   不改 script.js / 后端 / 其他筛选控件。
   滚轮选择器：三列独立拖拽与越界橡皮筋阻尼，松手按速度投射并以小步积分弹簧吸附整格。支持一页多实例。 */
(() => {
  "use strict";

  const H = 34, K = 165, C = 22;
  const YEAR_START = 2020, YEAR_END = 2035;
  const FIELDS = ["bills-date-from", "bills-date-to"];

  const parseDate = (s) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ""));
    if (!m) return null;
    const y = +m[1], mo = +m[2] - 1, d = +m[3];
    if (y < YEAR_START || y > YEAR_END || mo < 0 || mo > 11 || d < 1 || d > 31) return null;
    return { y, m: mo, d };
  };
  const pad2 = (n) => String(n).padStart(2, "0");
  const fmt = (y, mo, d) => y + "-" + pad2(mo + 1) + "-" + pad2(d);
  const reduced = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;

  const COLS = () => [
    Array.from({ length: YEAR_END - YEAR_START + 1 }, (_, i) => (YEAR_START + i) + "年"),
    Array.from({ length: 12 }, (_, i) => pad2(i + 1) + "月"),
    Array.from({ length: 31 }, (_, i) => pad2(i + 1) + "日"),
  ];

  let layer = null, el = null, wheels = null, out = null, flashT = 0, activeField = null;

  // ---------- 模块级工具（操作模块级 wheels/out，供 build 与公开 API 共用） ----------
  const syncOut = () => {
    if (!wheels || !out) return;
    const s = wheels.map((w) => w.items[w.idx]).join(" ");
    out.textContent = s;
    el.dataset.val = s;
  };
  const clamp = (w, x) => Math.max(0, Math.min(w.hi, x));
  const snap = (w, x) => Math.round(clamp(w, x) / H) * H;

  const fitDays = () => {
    if (!wheels) return;
    const [y, m, d] = wheels;
    const n = new Date(YEAR_START + y.idx, m.idx + 1, 0).getDate();
    d.hi = (n - 1) * H;
    d.nodes.forEach((node, j) => { node.style.visibility = j < n ? "" : "hidden"; });
    if (d.goal > d.hi) { d.goal = d.hi; run(d); }
    if (d.pos > d.hi) { d.pos = d.hi; paint(d); }
  };
  const paint = (w) => {
    w.list.style.transform = "translateY(" + (-w.pos).toFixed(2) + "px)";
    const i = Math.max(0, Math.min(w.items.length - 1, Math.round(w.pos / H)));
    if (i !== w.idx) {
      w.idx = i; w.col.dataset.idx = i;
      w.col.setAttribute("aria-valuetext", w.items[i]);
      if (w !== wheels[2]) fitDays();
      syncOut();
    }
    w.nodes.forEach((n, j) => {
      const dist = Math.abs(j * H - w.pos) / H;
      n.classList.toggle("on", j === w.idx);
      n.style.opacity = dist >= 1.55 ? 0 : (1 - Math.max(0, dist - 0.45) * 0.55).toFixed(2);
    });
  };
  const tick = (w) => (t) => {
    const dt = Math.min(0.032, (t - (w.last || t)) / 1000) || 0.016; w.last = t;
    for (let s = 0, n = Math.ceil(dt / 0.002), h = dt / n; s < n; s++) { w.vel += (-K * (w.pos - w.goal) - C * w.vel) * h; w.pos += w.vel * h; }
    if (Math.abs(w.pos - w.goal) < 0.05 && Math.abs(w.vel) < 2) { w.pos = w.goal; w.vel = 0; w.raf = 0; w.last = 0; } else w.raf = requestAnimationFrame(tick(w));
    paint(w);
  };
  const run = (w) => { if (reduced) { w.pos = w.goal; w.vel = 0; paint(w); } else if (!w.raf) w.raf = requestAnimationFrame(tick(w)); };
  const fling = (w, v) => { w.vel = v; w.goal = snap(w, w.pos + v * 0.2); run(w); };
  const pull = (w, x) => { const c = clamp(w, x); w.pos = c + (x - c) * 0.3; paint(w); };

  // ---------- 惰性地建立一套弹层 DOM（复用一个实例，点哪个字段就为哪个服务） ----------
  function build() {
    const wrap = document.createElement("div");
    wrap.className = "eff-wheel-layer";
    wrap.setAttribute("role", "dialog");
    wrap.setAttribute("aria-modal", "true");
    wrap.setAttribute("aria-label", "日期选择");
    wrap.innerHTML =
      '<div class="c-m-wheel" data-comp="m-wheel" data-val="">' +
        '<div class="wh-hd"><span class="wh-cap">筛选日期</span>' +
          '<strong class="wh-out" aria-live="polite"></strong>' +
          '<button class="wh-ok" type="button">确定</button></div>' +
        '<div class="wh-bd"><i class="wh-ind" aria-hidden="true"></i>' +
          '<div class="wh-col" tabindex="0" role="spinbutton" aria-label="年份" data-idx="0"></div>' +
          '<div class="wh-col" tabindex="0" role="spinbutton" aria-label="月份" data-idx="0"></div>' +
          '<div class="wh-col" tabindex="0" role="spinbutton" aria-label="日期" data-idx="0"></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(wrap);
    layer = wrap;
    el = wrap.querySelector(".c-m-wheel");
    out = el.querySelector(".wh-out");
    const ok = el.querySelector(".wh-ok");

    const colEls = [...el.querySelectorAll(".wh-col")];
    const items = COLS();
    wheels = colEls.map((col, ci) => {
      const arr = items[ci], hi = (arr.length - 1) * H;
      const list = document.createElement("div");
      list.className = "wh-list";
      list.innerHTML = arr.map((t, i) => '<div class="wh-item" data-i="' + i + '">' + t + "</div>").join("");
      col.replaceChildren(list);
      const nodes = [...list.children];
      const init = Math.max(0, Math.min(arr.length - 1, Number(col.dataset.idx) || 0));
      return { col, list, nodes, items: arr, hi, idx: init, pos: init * H, goal: init * H, vel: 0, raf: 0, last: 0, drag: null, drag0: 0 };
    });

    wheels.forEach((w) => {
      w.col.addEventListener("pointerdown", (e) => {
        cancelAnimationFrame(w.raf); w.raf = 0; w.last = 0;
        try { w.col.setPointerCapture(e.pointerId); } catch (_) {}
        w.col.classList.add("is-drag");
        const r = el.getBoundingClientRect();
        w.drag = { y: e.clientY, p: w.pos, k: r.height / el.offsetHeight || 1, moved: false, item: e.target.closest(".wh-item"), s: [[e.timeStamp, w.pos]] };
      });
      w.col.addEventListener("pointermove", (e) => {
        if (!w.drag) return;
        const dy = (e.clientY - w.drag.y) / w.drag.k;
        if (Math.abs(dy) > 3) w.drag.moved = true;
        const raw = w.drag.p - dy; pull(w, raw); w.drag.s.push([e.timeStamp, raw]);
        while (w.drag.s.length > 2 && e.timeStamp - w.drag.s[0][0] > 80) w.drag.s.shift();
      });
      const end = (e) => {
        if (!w.drag) return;
        const d = w.drag, s = d.s, a = s[0], b = s[s.length - 1];
        w.drag = null; w.col.classList.remove("is-drag");
        if (!d.moved) {
          if (d.item) { w.goal = clamp(w, Number(d.item.dataset.i) * H); w.vel = 0; return run(w); }
        }
        const v = b[0] - a[0] > 8 && e.timeStamp - b[0] < 70 ? (b[1] - a[1]) / (b[0] - a[0]) * 1000 : 0;
        fling(w, Math.max(-2200, Math.min(2200, v)));
      };
      w.col.addEventListener("pointerup", end);
      w.col.addEventListener("pointercancel", end);
      w.col.addEventListener("keydown", (e) => {
        const d = { ArrowDown: 1, ArrowUp: -1 }[e.key];
        if (!d) return; e.preventDefault();
        w.goal = snap(w, w.goal + d * H); w.vel = 0; run(w);
      });
      paint(w);
    });

    // 确定：写回筛选输入 → 派发 change → 走 script.js 的 applyBillsFilter
    ok.addEventListener("click", () => {
      clearTimeout(flashT); out.classList.add("is-flash");
      flashT = setTimeout(() => out.classList.remove("is-flash"), 450);
      if (activeField) {
        const value = fmt(YEAR_START + wheels[0].idx, wheels[1].idx, wheels[2].idx + 1);
        const input = document.getElementById(activeField);
        if (input) {
          input.value = value;
          const native = document.querySelector('.date-native[data-date-for="' + activeField + '"]');
          if (native) native.value = value;
          input.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
      close();
    });

    layer.addEventListener("pointerdown", (e) => { if (e.target === layer) close(); });

    fitDays();
    syncOut();
  }

  function setTo(arr) {
    arr.forEach((idx, ci) => {
      const w = wheels[ci];
      cancelAnimationFrame(w.raf); w.raf = 0; w.last = 0; w.vel = 0;
      w.pos = w.goal = clamp(w, idx * H); paint(w);
    });
    fitDays(); syncOut();
  }

  function open(fieldId) {
    if (!layer) build();
    activeField = fieldId;
    const input = document.getElementById(fieldId);
    let v = input && input.value;
    if (!v) {
      const native = document.querySelector('.date-native[data-date-for="' + fieldId + '"]');
      v = native && native.value;
    }
    const p = parseDate(v) || (() => { const t = new Date(); return { y: t.getFullYear(), m: t.getMonth(), d: t.getDate() }; })();
    setTo([p.y - YEAR_START, p.m, p.d - 1]);
    layer.classList.add("is-open");
    layer.dataset.effWheelOpen = fieldId;
    layer.dataset.effWheelState = "open";
  }

  function close() {
    if (!layer) return;
    wheels.forEach((w) => { cancelAnimationFrame(w.raf); w.raf = 0; w.last = 0; w.vel = 0; w.col.classList.remove("is-drag"); });
    layer.classList.remove("is-open");
    layer.dataset.effWheelState = "closed";
    activeField = null;
  }

  function bind() {
    FIELDS.forEach((id) => {
      const visible = document.getElementById(id);
      if (!visible) return;
      const native = document.querySelector('.date-native[data-date-for="' + id + '"]');
      if (native) native.setAttribute("tabindex", "-1");
      visible.addEventListener("click", (e) => { e.preventDefault(); open(id); });
      if (native) native.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); open(id); });
    });
  }

  window.__effWheelV036 = {
    installed: () => !!window.__effWheelV036,
    open,
    close,
    fields: () => FIELDS.slice(),
    state: () => (layer ? layer.dataset.effWheelState : "none"),
    current: () => (wheels ? wheels.map((w) => w.idx) : []),
    value: () => (el ? el.dataset.val : ""),
    whSet: (arr) => { if (wheels) setTo(arr); },
    whGrab: (ci) => { const w = wheels[ci]; cancelAnimationFrame(w.raf); w.raf = 0; w.last = 0; w.vel = 0; w.drag0 = w.pos; w.col.classList.add("is-drag"); },
    whPull: (ci, dy) => { const w = wheels[ci]; const raw = w.drag0 + dy; const c = clamp(w, raw); w.pos = c + (raw - c) * 0.3; paint(w); },
    whFling: (ci, v) => { const w = wheels[ci]; w.col.classList.remove("is-drag"); fling(w, v); },
    whFreeze: () => { wheels.forEach((w) => { cancelAnimationFrame(w.raf); w.raf = 0; w.last = 0; w.vel = 0; w.col.classList.remove("is-drag"); w.pos = w.goal = snap(w, w.pos); paint(w); }); syncOut(); },
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bind);
  else bind();
})();
