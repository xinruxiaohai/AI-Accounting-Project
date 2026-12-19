/* v0.16.34.14（管理员端服务器监控 · 仪表盘 Speed Gauge）
   逻辑改写自 dsh-design-studio/assets/motion/chart-gauge.html 的 <script data-comp>：
   划过表盘按横向位置更新百分比、指针转角、响应耗时与阈值状态色；移开回到 74% 基准。
   只取 data-comp 逻辑，不含 data-stage 演示定时器；不新增后端请求。
   另补键盘方向键（←/→ 每次 5%，Home/End 到两端）与 aria-valuenow 同步，方便无鼠标操作。 */
(() => {
  "use strict";

  const BASE = 74;
  const C_OK = "var(--color-success, #16a34a)";
  const C_WARN = "var(--color-warning, #d97706)";
  const C_BAD = "var(--color-danger, #dc2626)";

  const gauges = document.querySelectorAll(".c-chart-gauge");
  if (!gauges.length) return;

  const instances = [];

  gauges.forEach((el) => {
    const dial = el.querySelector(".cg-dial");
    const st = el.querySelector(".cg-st");
    const num = el.querySelector(".cg-num");
    const sub = el.querySelector(".cg-sub");
    if (!dial || !st || !num || !sub) return;

    const setVal = (v) => {
      const p = Math.max(0, Math.min(100, Math.round(v)));
      el.dataset.val = String(p);
      el.style.setProperty("--gg-ang", (-90 + p * 1.8).toFixed(1) + "deg");
      const c = p < 60 ? C_OK : (p < 85 ? C_WARN : C_BAD);
      el.style.setProperty("--gg-c", c);
      const label = p < 60 ? "正常" : (p < 85 ? "偏高" : "告警");
      st.textContent = label;
      num.textContent = p + "%";
      const ms = Math.round(18 + p * 0.54);
      sub.textContent = "响应 " + ms + "ms";
      // 无障碍：读屏能听到当前百分比、状态与响应耗时
      dial.setAttribute("aria-valuenow", String(p));
      dial.setAttribute("aria-valuetext", "服务负载 " + p + "%，" + label + "，响应 " + ms + "ms");
      return p;
    };

    const valFromEvent = (e) => {
      const r = dial.getBoundingClientRect();
      const f = (e.clientX - r.left - 18) / Math.max(1, r.width - 36);
      return f * 100;
    };

    dial.addEventListener("pointermove", (e) => { setVal(valFromEvent(e)); });
    dial.addEventListener("pointerleave", () => setVal(BASE));
    dial.addEventListener("pointercancel", () => setVal(BASE));
    dial.addEventListener("keydown", (e) => {
      const cur = Number(el.dataset.val);
      const now = isFinite(cur) ? cur : BASE;
      let next = null;
      if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = now - 5;
      else if (e.key === "ArrowRight" || e.key === "ArrowUp") next = now + 5;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = 100;
      if (next === null) return;
      e.preventDefault();
      setVal(next);
    });

    el.ggSet = setVal;
    setVal(BASE);
    instances.push({ el, setVal });
  });

  // 供真机断言读取（只读状态与设置接口，不参与业务逻辑）
  window.__effGaugeV036 = {
    baseline: BASE,
    count: instances.length,
    set: (v) => instances.forEach((it) => it.setVal(v)),
    state: () => instances.map(({ el }) => ({
      val: Number(el.dataset.val),
      angle: el.style.getPropertyValue("--gg-ang"),
      color: el.style.getPropertyValue("--gg-c"),
      status: (el.querySelector(".cg-st") || {}).textContent || "",
      num: (el.querySelector(".cg-num") || {}).textContent || "",
      sub: (el.querySelector(".cg-sub") || {}).textContent || ""
    }))
  };
})();
