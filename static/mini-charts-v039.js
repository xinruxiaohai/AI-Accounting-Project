/* ==================================================================
 * 智汇账 · v0.18 首页迷你图表渲染器（Canvas 2D，替代首屏常驻 ECharts）
 * ------------------------------------------------------------------
 * 背景：ECharts（约 1MB JS）此前同步加载，首页只用它画两个 261×174 的小图
 *      （#chart-pie 支出分类环图 / #chart-trend 近 30 天趋势），却让每个
 *      页面常驻约 26MB 渲染进程内存。本文件只负责首页这两个迷你图，
 *      图表页 / 投资 K 线页仍在首次打开时按需加载完整 ECharts。
 *
 * 对外提供与 ECharts 实例兼容的最小子集（script.js / dashboard-v017.js /
 * mobile-viz-v036.js 无感知）：
 *   setOption(option, notMerge, lazy) / getOption() / resize() / on(event, cb)
 *   getDom() / dispose()；全局 window.__zhzMiniCharts.{init,getInstanceByDom}
 * 视觉按 ECharts 5 默认主题 + 首页现有 option 还原（环图切片/引导线/标签
 * 防重叠/图例翻页/工具栏、折线图坐标轴/网格/平滑曲线/面积渐变/图例换行/
 * 预测虚线与峰值标注/悬浮 tooltip 与坐标轴指示线）。
 * ================================================================== */
(function () {
  "use strict";

  var FONT_FAMILY = '"Microsoft YaHei", sans-serif';
  var PI2 = Math.PI * 2;
  var registry = [];

  /* ---------------- 基础工具 ---------------- */
  function isFn(v) { return typeof v === "function"; }
  function isPlainObject(v) {
    return !!v && typeof v === "object" && !Array.isArray(v);
  }
  function toArray(v) {
    if (v === undefined || v === null) return [];
    return Array.isArray(v) ? v : [v];
  }
  function num(v, d) {
    var n = Number(v);
    return isFinite(n) ? n : d;
  }
  function pct(v, total) {
    if (typeof v === "string" && v.charAt(v.length - 1) === "%") {
      return (parseFloat(v) / 100) * total;
    }
    return num(v, 0);
  }
  function cloneValue(v) {
    if (v === null || v === undefined || typeof v !== "object") return v;
    if (Array.isArray(v)) {
      var arr = [];
      for (var i = 0; i < v.length; i += 1) arr.push(cloneValue(v[i]));
      return arr;
    }
    if (v.colorStops && v.type) {
      return {
        type: v.type,
        x: v.x, y: v.y, x2: v.x2, y2: v.y2,
        colorStops: cloneValue(v.colorStops)
      };
    }
    var out = {};
    for (var k in v) {
      if (Object.prototype.hasOwnProperty.call(v, k)) out[k] = cloneValue(v[k]);
    }
    return out;
  }
  function isGradient(v) {
    return !!v && typeof v === "object" && (v.type === "linear" || v.type === "radial") && v.colorStops;
  }
  function rgbaFrom(color, alpha) {
    if (!color) return "rgba(0,0,0," + alpha + ")";
    var c = String(color).trim();
    if (c.charAt(0) === "#") {
      var hex = c.slice(1);
      if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
      if (hex.length === 6) {
        return "rgba(" + parseInt(hex.slice(0, 2), 16) + "," +
          parseInt(hex.slice(2, 4), 16) + "," +
          parseInt(hex.slice(4, 6), 16) + "," + alpha + ")";
      }
    }
    var m = /^rgba?\(([^)]+)\)$/.exec(c);
    if (m) {
      var parts = m[1].split(",");
      return "rgba(" + parts[0].trim() + "," + parts[1].trim() + "," + parts[2].trim() + "," + alpha + ")";
    }
    return c;
  }
  var measureCanvas = null;
  function measureText(text, font) {
    if (!measureCanvas) {
      measureCanvas = document.createElement("canvas").getContext("2d");
    }
    measureCanvas.font = font;
    return measureCanvas.measureText(String(text)).width;
  }
  function fontOf(size, weight, family) {
    return (weight || "normal") + " " + size + "px " + (family || FONT_FAMILY);
  }
  function truncateText(text, font, maxWidth) {
    var str = String(text);
    if (maxWidth <= 0) return "";
    if (measureText(str, font) <= maxWidth) return str;
    var ellipsis = "...";
    var ellipsisW = measureText(ellipsis, font);
    if (ellipsisW > maxWidth) return "";
    var lo = 0;
    var hi = str.length;
    while (lo < hi) {
      var mid = Math.ceil((lo + hi) / 2);
      if (measureText(str.slice(0, mid), font) + ellipsisW <= maxWidth) lo = mid;
      else hi = mid - 1;
    }
    if (lo <= 0) return ellipsis;
    return str.slice(0, lo).replace(/\s+$/, "") + ellipsis;
  }
  function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }
  function reducedMotion() {
    try {
      return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch (e) {
      return false;
    }
  }

  /* ---------------- option 合并 ---------------- */
  var COMPONENT_KEYS = {
    series: 1, xAxis: 1, yAxis: 1, legend: 1, grid: 1, graphic: 1,
    title: 1, toolbox: 1, tooltip: 1, color: 1
  };
  function mergeComponentArray(base, inc) {
    var incArr = toArray(inc);
    var baseArr = toArray(base);
    var out = [];
    for (var i = 0; i < Math.max(baseArr.length, incArr.length); i += 1) {
      if (i < incArr.length) {
        if (isPlainObject(incArr[i]) && isPlainObject(baseArr[i])) {
          out[i] = mergeOption(baseArr[i], incArr[i]);
        } else {
          out[i] = cloneValue(incArr[i]);
        }
      } else {
        out[i] = cloneValue(baseArr[i]);
      }
    }
    return out;
  }
  function mergeOption(base, incoming) {
    if (!isPlainObject(base)) return cloneValue(incoming);
    var out = cloneValue(base);
    for (var key in incoming) {
      if (!Object.prototype.hasOwnProperty.call(incoming, key)) continue;
      var inc = incoming[key];
      if (inc === undefined) continue;
      if (key === "series") {
        var incSeries = toArray(inc);
        var baseSeries = toArray(out.series);
        var allFull = incSeries.length > 0 && incSeries.every(function (s) {
          return s && (s.type || s.data);
        });
        var next = [];
        for (var i = 0; i < Math.max(baseSeries.length, incSeries.length); i += 1) {
          if (i < incSeries.length) {
            if (isPlainObject(incSeries[i]) && isPlainObject(baseSeries[i]) &&
              (!incSeries[i].type || incSeries[i].type === baseSeries[i].type)) {
              next[i] = mergeOption(baseSeries[i], incSeries[i]);
            } else {
              next[i] = cloneValue(incSeries[i]);
            }
          } else if (!allFull) {
            next[i] = cloneValue(baseSeries[i]);
          }
        }
        out.series = next;
      } else if (COMPONENT_KEYS[key] && key !== "color" && key !== "tooltip") {
        out[key] = mergeComponentArray(out[key], inc);
      } else if (isPlainObject(inc) && isPlainObject(out[key])) {
        out[key] = mergeOption(out[key], inc);
      } else {
        out[key] = cloneValue(inc);
      }
    }
    return out;
  }

  /* ---------------- 饼图标签防重叠（移植 ECharts shiftLayoutOnY） ---------------- */
  function shiftLayoutOnY(list, minBound, maxBound, balanceShift) {
    var len = list.length;
    if (len < 2) return;
    list.sort(function (a, b) { return a.rectY - b.rectY; });
    var bound = minBound;
    var totalOverlap = 0;
    for (var i = 0; i < len; i += 1) {
      var p = list[i];
      var s = p.rectY - bound;
      if (s < 0) {
        p.rectY -= s;
        p.labelY -= s;
      }
      totalOverlap += Math.max(-s, 0);
      bound = p.rectY + p.rectH;
    }
    function shiftAll(delta, from, to) {
      if (!delta) return;
      for (var o = from; o < to; o += 1) {
        list[o].rectY += delta;
        list[o].labelY += delta;
      }
    }
    function distribute(delta, ratio) {
      var gaps = [];
      var sum = 0;
      for (var l = 1; l < len; l += 1) {
        var gap = Math.max(list[l].rectY - list[l - 1].rectY - list[l - 1].rectH, 0);
        gaps.push(gap);
        sum += gap;
      }
      if (!sum) return;
      var c = Math.min(Math.abs(delta) / sum, ratio);
      if (delta > 0) {
        for (var a = 0; a < len - 1; a += 1) shiftAll(gaps[a] * c, 0, a + 1);
      } else {
        for (var b = len - 1; b > 0; b -= 1) shiftAll(-(gaps[b - 1] * c), b, len);
      }
    }
    function balanceEvenly(delta) {
      var sign = delta < 0 ? -1 : 1;
      delta = Math.abs(delta);
      var step = Math.ceil(delta / (len - 1));
      for (var n = 0; n < len - 1; n += 1) {
        if (sign > 0) shiftAll(step, 0, n + 1);
        else shiftAll(-step, len - n - 1, len);
        delta -= step;
        if (delta <= 0) return;
      }
    }
    if (totalOverlap > 0 && balanceShift) shiftAll(-totalOverlap / len, 0, len);
    var first = list[0];
    var last = list[len - 1];
    var overflowTop = 0;
    var overflowBottom = 0;
    function measure() {
      overflowTop = first.rectY - minBound;
      overflowBottom = maxBound - last.rectY - last.rectH;
    }
    function fix(t, e, n) {
      if (t < 0) {
        var i = Math.min(e, -t);
        if (i > 0) {
          shiftAll(i * n, 0, len);
          var r = i + t;
          if (r < 0) distribute(-r * n, 1);
        } else {
          distribute(-t * n, 1);
        }
      }
    }
    measure();
    if (overflowTop < 0) distribute(-overflowTop, 0.8);
    if (overflowBottom < 0) distribute(overflowBottom, 0.8);
    measure();
    fix(overflowTop, overflowBottom, 1);
    fix(overflowBottom, overflowTop, -1);
    measure();
    if (overflowTop < 0) balanceEvenly(-overflowTop);
    if (overflowBottom < 0) balanceEvenly(overflowBottom);
  }

  /* ---------------- 工具栏图标（ECharts 内置路径，60×60 坐标系） ---------------- */
  var TOOLBOX_ICONS = {
    saveAsImage: "M4.7,22.9L29.3,45.5L54.7,23.4M4.6,43.6L4.6,58L53.8,58L53.8,43.6M29.2,45.1L29.2,0",
    restore: "M3.8,33.4 M47,18.9h9.8V8.7 M56.3,20.1 C52.1,9,40.5,0.6,26.8,2.1C12.6,3.7,1.6,16.2,2.1,30.6 M13,41.1H3.1v10.2 M3.7,39.9c4.2,11.1,15.8,19.5,29.5,18 c14.2-1.6,25.2-14.1,24.7-28.5"
  };

  /* ================================================================== */
  function MiniChart(dom) {
    this.dom = dom;
    this.canvas = document.createElement("canvas");
    this.canvas.style.cssText = "display:block;width:100%;height:100%;user-select:none;-webkit-tap-highlight-color:transparent;";
    this.canvas.setAttribute("data-zhz-mini-chart", "1");
    dom.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d");
    this.option = null;
    this.handlers = {};
    this._w = 0;
    this._h = 0;
    this._raf = 0;
    this._hover = null;
    this._hoverPending = false;
    this._tip = null;
    this._legendPage = 0;
    this._hit = { legends: [], toolbox: [], plot: null, pie: null };
    this._bind();
  }

  MiniChart.prototype._bind = function () {
    var self = this;
    this._onMove = function (ev) {
      var rect = self.canvas.getBoundingClientRect();
      var x = ev.clientX - rect.left;
      var y = ev.clientY - rect.top;
      self._pointerX = x;
      self._pointerY = y;
      if (!self._hoverPending) {
        self._hoverPending = true;
        var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
        raf(function () {
          self._hoverPending = false;
          self._updateHover();
        });
      }
    };
    this._onLeave = function () {
      self._pointerX = -1;
      self._pointerY = -1;
      if (self._hover) {
        self._hover = null;
        self._hideTip();
        self._draw(1);
      } else {
        self._hideTip();
      }
    };
    this._onClick = function (ev) {
      var rect = self.canvas.getBoundingClientRect();
      var x = ev.clientX - rect.left;
      var y = ev.clientY - rect.top;
      var i;
      for (i = 0; i < self._hit.toolbox.length; i += 1) {
        var tb = self._hit.toolbox[i];
        if (x >= tb.x && x <= tb.x + tb.w && y >= tb.y && y <= tb.y + tb.h) {
          self._toolboxAction(tb.name);
          return;
        }
      }
      for (i = 0; i < self._hit.legends.length; i += 1) {
        var lg = self._hit.legends[i];
        if (x >= lg.x && x <= lg.x + lg.w && y >= lg.y && y <= lg.y + lg.h) {
          if (lg.action === "prev" && self._legendPage > 0) {
            self._legendPage -= 1;
            self._draw(1);
          } else if (lg.action === "next" && self._legendPage < lg.pages - 1) {
            self._legendPage += 1;
            self._draw(1);
          }
          return;
        }
      }
    };
    this.canvas.addEventListener("mousemove", this._onMove);
    this.canvas.addEventListener("mouseleave", this._onLeave);
    this.canvas.addEventListener("click", this._onClick);
  };

  MiniChart.prototype._toolboxAction = function (name) {
    if (name === "restore") {
      var list = this.handlers.restore || [];
      for (var i = 0; i < list.length; i += 1) {
        try { list[i].call(this); } catch (e) { /* ignore */ }
      }
      return;
    }
    if (name === "saveAsImage") {
      this._saveImage();
    }
  };

  MiniChart.prototype._saveImage = function () {
    var tb = toArray(this.option && this.option.toolbox)[0] || {};
    var feature = (tb.feature && tb.feature.saveAsImage) || {};
    var ratio = Math.max(1, num(feature.pixelRatio, 2));
    var out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(this.canvas.width * ratio / this._dpr()));
    out.height = Math.max(1, Math.round(this.canvas.height * ratio / this._dpr()));
    var octx = out.getContext("2d");
    if (feature.backgroundColor) {
      octx.fillStyle = feature.backgroundColor;
      octx.fillRect(0, 0, out.width, out.height);
    }
    octx.drawImage(this.canvas, 0, 0, out.width, out.height);
    var name = feature.name || "chart";
    try {
      var url = out.toDataURL("image/png");
      var a = document.createElement("a");
      a.href = url;
      a.download = name + ".png";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch (e) { /* ignore */ }
  };

  MiniChart.prototype._dpr = function () {
    return Math.min(window.devicePixelRatio || 1, 2);
  };

  MiniChart.prototype.getDom = function () {
    return this.dom;
  };

  MiniChart.prototype.on = function (name, cb) {
    if (!this.handlers[name]) this.handlers[name] = [];
    this.handlers[name].push(cb);
  };

  MiniChart.prototype.off = function (name, cb) {
    var list = this.handlers[name];
    if (!list) return;
    this.handlers[name] = list.filter(function (fn) { return fn !== cb; });
  };

  MiniChart.prototype.dispose = function () {
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    this._hideTip();
    if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    registry = registry.filter(function (r) { return r.instance !== this; }, this);
  };

  MiniChart.prototype.setOption = function (option, notMerge) {
    if (!option) return;
    if (notMerge || !this.option) {
      this.option = cloneValue(option);
      this._legendPage = 0;
    } else {
      this.option = mergeOption(this.option, option);
    }
    this._hover = null;
    this._hideTip();
    this._render(true);
  };

  MiniChart.prototype.getOption = function () {
    var opt = cloneValue(this.option || {});
    if (opt.series && !Array.isArray(opt.series)) opt.series = [opt.series];
    ["xAxis", "yAxis", "legend", "grid", "title", "graphic"].forEach(function (k) {
      if (opt[k] !== undefined && opt[k] !== null && !Array.isArray(opt[k])) opt[k] = [opt[k]];
    });
    if (opt.xAxis && !Array.isArray(opt.xAxis)) opt.xAxis = [opt.xAxis];
    return opt;
  };

  MiniChart.prototype.resize = function () {
    if (!this._syncSize()) return;
    this._draw(1);
  };

  MiniChart.prototype._syncSize = function () {
    var w = Math.floor(this.dom.clientWidth || 0);
    var h = Math.floor(this.dom.clientHeight || 0);
    if (w < 2 || h < 2) return false;
    var dpr = this._dpr();
    if (this._w !== w || this._h !== h || this._dprValue !== dpr) {
      this._w = w;
      this._h = h;
      this._dprValue = dpr;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    return true;
  };

  MiniChart.prototype._render = function (animate) {
    if (this._raf) {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
    }
    if (!this._syncSize()) return;
    var self = this;
    var opt = this.option || {};
    var useAnim = animate && opt.animation !== false && !reducedMotion();
    if (!useAnim) {
      this._draw(1);
      return;
    }
    var duration = Math.min(Math.max(num(opt.animationDuration, 700), 0), 1200);
    var start = 0;
    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(function () { fn(Date.now()); }, 16); };
    function step(ts) {
      if (!start) start = ts;
      var t = duration > 0 ? Math.min(1, (ts - start) / duration) : 1;
      var eased = 1 - Math.pow(1 - t, 3);
      self._draw(eased);
      if (t < 1) {
        self._raf = raf(step);
      } else {
        self._raf = 0;
      }
    }
    this._raf = raf(step);
  };

  MiniChart.prototype._draw = function (progress) {
    var ctx = this.ctx;
    var w = this._w;
    var h = this._h;
    if (!w || !h) return;
    var dpr = this._dprValue || this._dpr();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    var opt = this.option || {};
    var series = toArray(opt.series);
    var pie = null;
    for (var i = 0; i < series.length; i += 1) {
      if (series[i] && series[i].type === "pie") { pie = series[i]; break; }
    }
    if (pie) this._drawPie(ctx, opt, pie, progress);
    else this._drawLine(ctx, opt, series, progress);
  };

  /* ---------------- 公共：tooltip 容器 ---------------- */
  MiniChart.prototype._ensureTip = function () {
    if (this._tip) return this._tip;
    var tip = document.createElement("div");
    tip.style.cssText = "position:absolute;left:0;top:0;display:none;border-style:solid;" +
      "white-space:nowrap;z-index:9999999;pointer-events:none;border-radius:4px;" +
      'box-shadow:rgba(0,0,0,0.2) 1px 2px 10px;font:14px/21px "Microsoft YaHei";padding:10px;border-width:1px;';
    this.dom.appendChild(tip);
    this._tip = tip;
    return tip;
  };

  MiniChart.prototype._hideTip = function () {
    if (this._tip) this._tip.style.display = "none";
  };

  MiniChart.prototype._showTip = function (html, x, y, opt) {
    var tip = this._ensureTip();
    var tipStyle = (opt.tooltip && opt.tooltip.textStyle) || {};
    tip.style.backgroundColor = (opt.tooltip && opt.tooltip.backgroundColor) || "#fff";
    tip.style.borderColor = (opt.tooltip && opt.tooltip.borderColor) || "#ccc";
    tip.style.color = tipStyle.color || "#333";
    tip.innerHTML = html;
    tip.style.display = "block";
    var tw = tip.offsetWidth;
    var th = tip.offsetHeight;
    var cw = this._w;
    var ch = this._h;
    var tx = x + 12;
    var ty = y - th - 12;
    if (tx + tw > cw) tx = x - tw - 12;
    if (ty < 0) ty = y + 16;
    if (ty + th > ch && y - th - 12 >= 0) ty = y - th - 12;
    tip.style.transform = "translate3d(" + Math.round(tx) + "px," + Math.round(ty) + "px,0)";
  };

  /* ==================================================================
   * 饼图
   * ================================================================== */
  MiniChart.prototype._pieColors = function (opt, series, items) {
    var palette = toArray(opt.color);
    return items.map(function (item, i) {
      if (item && item.itemStyle && item.itemStyle.color) return item.itemStyle.color;
      if (series.itemStyle && series.itemStyle.color && items.length === 1) return series.itemStyle.color;
      return palette.length ? palette[i % palette.length] : "#5470c6";
    });
  };

  MiniChart.prototype._layoutPie = function (ctx, opt, series, w, h) {
    var center = toArray(series.center);
    var radius = toArray(series.radius);
    var cx = pct(center[0] !== undefined ? center[0] : "50%", w);
    var cy = pct(center[1] !== undefined ? center[1] : "50%", h);
    var base = Math.min(w, h) / 2;
    var r0 = pct(radius.length > 1 ? radius[0] : 0, base);
    var r = pct(radius.length > 1 ? radius[1] : radius[0], base);
    if (r0 > r) { var tmp = r0; r0 = r; r = tmp; }
    var raw = toArray(series.data);
    var data = [];
    var total = 0;
    raw.forEach(function (d) {
      if (d === null || d === undefined) return;
      var item = (typeof d === "object") ? d : { name: String(d), value: d };
      var v = num(item.value, 0);
      if (!(v > 0)) return;
      data.push(item);
      total += v;
    });
    var colors = this._pieColors(opt, series, data);
    var startAngle = -Math.PI / 2 + num(series.startAngle, 90) * Math.PI / 180 - Math.PI / 2;
    // ECharts startAngle=90 表示 12 点方向（canvas 角度 -PI/2）；option 默认 90
    startAngle = -Math.PI / 2;
    var clockwise = series.clockwise !== false;
    var slices = [];
    var cursor = startAngle;
    var count = data.length;
    for (var i = 0; i < count; i += 1) {
      var angle = (num(data[i].value, 0) / total) * PI2;
      var a0 = clockwise ? cursor : cursor - angle;
      var a1 = clockwise ? cursor + angle : cursor;
      slices.push({
        dataIndex: i,
        name: data[i].name !== undefined ? String(data[i].name) : "",
        value: num(data[i].value, 0),
        color: colors[i],
        a0: a0,
        a1: a1,
        angle: angle,
        percent: total > 0 ? (num(data[i].value, 0) / total) * 100 : 0
      });
      cursor = clockwise ? cursor + angle : cursor - angle;
    }
    return {
      cx: cx, cy: cy, r0: r0, r: r, slices: slices, total: total,
      empty: count === 0, itemCount: raw.length
    };
  };

  MiniChart.prototype._drawPie = function (ctx, opt, series, progress) {
    var w = this._w;
    var h = this._h;
    var geo = this._layoutPie(ctx, opt, series, w, h);
    var hoverIndex = this._hover && this._hover.type === "pie" ? this._hover.index : -1;
    this._hit.pie = { cx: geo.cx, cy: geo.cy, r0: geo.r0, r: geo.r, slices: geo.slices };
    this._hit.toolbox = [];
    this._hit.legends = [];

    var itemStyle = series.itemStyle || {};
    var borderColor = itemStyle.borderColor || "#fff";
    var borderWidth = num(itemStyle.borderWidth, 0);
    var borderRadius = num(itemStyle.borderRadius, 0);
    var labelOpt = series.label || {};
    var labelShow = labelOpt.show !== false && labelOpt.position !== "inside" && labelOpt.position !== "inner" && labelOpt.position !== "center";
    var labelColor = labelOpt.color || "#64748b";
    var labelSize = num(labelOpt.fontSize, 12);
    var labelLineOpt = series.labelLine || {};
    var lineColor = (labelLineOpt.lineStyle && labelLineOpt.lineStyle.color) || "#e6ebf2";
    var lineWidth = num(labelLineOpt.lineStyle && labelLineOpt.lineStyle.width, 1);
    var emphasis = series.emphasis || {};
    var emLabel = emphasis.label || {};
    var emItem = emphasis.itemStyle || {};

    // 图形文本（中心合计 / 笔数）
    var graphics = toArray(opt.graphic);
    if (graphics.length && graphics[0] && graphics[0].elements) graphics = graphics[0].elements;

    // 1) 空态：灰色占位环
    if (geo.empty) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(geo.cx, geo.cy, geo.r, 0, PI2);
      ctx.arc(geo.cx, geo.cy, geo.r0, PI2, 0, true);
      ctx.fillStyle = "lightgray";
      ctx.fill("evenodd");
      ctx.restore();
    } else {
      // 2) 扇区（含圆角 + 描边）
      var sweep = progress;
      for (var i = 0; i < geo.slices.length; i += 1) {
        var sl = geo.slices[i];
        if (sl.angle <= 0) continue;
        var isHover = i === hoverIndex;
        var rOut = geo.r + (isHover ? 4 : 0);
        var rIn = geo.r0 + (isHover ? 2 : 0);
        var a0 = sl.a0;
        var a1 = sl.a0 + (sl.a1 - sl.a0) * sweep;
        if (a1 - a0 <= 0.0001) continue;
        ctx.save();
        if (isHover && emItem.shadowBlur) {
          ctx.shadowBlur = num(emItem.shadowBlur, 10);
          ctx.shadowColor = emItem.shadowColor || "rgba(15,23,42,.2)";
        }
        this._pieSectorPath(ctx, geo.cx, geo.cy, rIn, rOut, a0, a1, borderRadius);
        ctx.fillStyle = sl.color;
        ctx.fill();
        if (borderWidth > 0) {
          ctx.lineWidth = borderWidth;
          ctx.strokeStyle = borderColor;
          ctx.lineJoin = "round";
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    // 3) 标签 + 引导线
    if (!geo.empty && labelShow && progress > 0.05) {
      var labelFont = fontOf(labelSize, "normal");
      var list = [];
      var len = num(labelLineOpt.length, 8);
      var len2 = num(labelLineOpt.length2, 8);
      var dist = num(labelOpt.distanceToLabelLine, 5);
      var bleed = num(labelOpt.bleedMargin, 10);
      geo.slices.forEach(function (sl) {
        if (sl.angle <= 0) return;
        var mid = (sl.a0 + sl.a1) / 2;
        var k = Math.cos(mid);
        var s = Math.sin(mid);
        var p0 = [geo.cx + geo.r * k, geo.cy + geo.r * s];
        var p1 = [p0[0] + len * k, p0[1] + len * s];
        var dir = k < 0 ? -1 : 1;
        var p2 = [p1[0] + dir * len2, p1[1]];
        var text;
        if (isFn(labelOpt.formatter)) {
          text = labelOpt.formatter({ name: sl.name, value: sl.value, percent: sl.percent, dataIndex: sl.dataIndex });
        } else {
          text = sl.name + " " + Math.round(sl.percent) + "%";
        }
        list.push({
          slice: sl, dir: dir, p0: p0, p1: p1, p2: p2,
          labelX: p2[0] + dir * dist, labelY: p1[1], text: String(text),
          height: labelSize, rectY: 0, rectH: 0
        });
      });
      // 按左右分组做纵向防重叠
      var left = [];
      var right = [];
      list.forEach(function (l) { (l.dir < 0 ? left : right).push(l); });
      [left, right].forEach(function (side) {
        if (side.length > 1) {
          side.forEach(function (l) {
            l.rectY = l.labelY - l.height / 2 - 1.05;
            l.rectH = l.height + 2.1;
          });
          shiftLayoutOnY(side, 0, h, false);
          side.forEach(function (l) {
            l.labelY = l.rectY + l.height / 2 + 1.05;
          });
        }
        var above = [];
        var below = [];
        side.forEach(function (l) { (l.labelY > geo.cy ? below : above).push(l); });
        [above, below].forEach(function (group) {
          if (!group.length) return;
          var hh = geo.r + len;
          var rB = 0;
          group.forEach(function (l) {
            var u = Math.abs(l.labelY - geo.cy);
            var c = l.labelX - geo.cx - len2 * l.dir;
            var f;
            if (Math.abs(c) < hh) f = Math.sqrt((u * u) / Math.max(1e-6, 1 - (c * c) / (hh * hh)));
            else f = hh;
            if (!isFinite(f)) f = hh;
            if (f > rB) rB = f;
          });
          if (!(rB > 0)) rB = hh;
          var aa = rB * rB;
          group.forEach(function (l) {
            var u = Math.abs(l.labelY - geo.cy);
            var p = Math.sqrt(Math.max(0, 1 - (u * u) / aa) * hh * hh);
            l.labelX = geo.cx + (p + len2) * l.dir;
            var maxW = l.dir > 0 ? w - l.labelX - bleed : l.labelX - bleed;
            if (labelOpt.width !== undefined && labelOpt.width !== null) {
              maxW = Math.min(maxW, num(labelOpt.width, maxW));
            }
            l.text = truncateText(l.text, labelFont, maxW);
          });
        });
        side.forEach(function (l) {
          l.lineP2 = [l.labelX - l.dir * dist, l.labelY];
          l.lineP1 = [l.lineP2[0] - l.dir * len2, l.labelY];
        });
      });
      ctx.save();
      ctx.globalAlpha = Math.min(1, Math.max(0, (progress - 0.05) / 0.5));
      list.forEach(function (l) {
        var isHover = l.slice.dataIndex === hoverIndex;
        var fontSize = isHover ? num(emLabel.fontSize, labelSize) : labelSize;
        var weight = isHover ? (emLabel.fontWeight || "bold") : "normal";
        var color = isHover ? (emLabel.color || labelColor) : labelColor;
        var font = fontOf(fontSize, weight);
        // 引导线
        ctx.beginPath();
        ctx.moveTo(l.p0[0], l.p0[1]);
        ctx.lineTo(l.lineP1[0], l.lineP1[1]);
        ctx.lineTo(l.lineP2[0], l.lineP2[1]);
        ctx.strokeStyle = lineColor;
        ctx.lineWidth = lineWidth;
        ctx.stroke();
        // 文本
        ctx.font = font;
        ctx.fillStyle = color;
        ctx.textAlign = l.dir > 0 ? "left" : "right";
        ctx.textBaseline = "middle";
        ctx.fillText(l.text, l.labelX, l.labelY);
      });
      ctx.restore();
    }

    // 4) 中心文本（graphic）
    if (graphics.length && progress > 0.2) {
      ctx.save();
      ctx.globalAlpha = Math.min(1, (progress - 0.2) / 0.5);
      graphics.forEach(function (g) {
        if (!g || g.type !== "text" || !g.style) return;
        var st = g.style;
        var fontSize = num(st.fontSize, 12);
        var top = g.top !== undefined ? pct(g.top, h) : 0;
        var left = g.left;
        var x;
        if (left === "center" || left === undefined) x = w / 2;
        else if (typeof left === "string" && left.charAt(left.length - 1) === "%") x = pct(left, w);
        else x = num(left, 0);
        ctx.font = fontOf(fontSize, st.fontWeight || "normal", "sans-serif");
        ctx.fillStyle = st.fill || "#333";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(st.text), x, top + fontSize / 2);
      });
      ctx.restore();
    }

    // 5) 空态标题
    var title = toArray(opt.title)[0];
    if (title && title.text) {
      var ts = title.textStyle || {};
      var tSize = num(ts.fontSize, 12);
      var ty = title.top !== undefined ? pct(title.top, h) : 0;
      ctx.save();
      ctx.font = fontOf(tSize, ts.fontWeight || "normal");
      ctx.fillStyle = ts.color || "#64748b";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(title.text), w / 2, ty + tSize / 2);
      ctx.restore();
    }

    // 6) 图例（scroll 分页）
    this._drawPieLegend(ctx, opt, series, geo);

    // 7) 工具栏
    this._drawToolbox(ctx, opt);
  };

  MiniChart.prototype._pieSectorPath = function (ctx, cx, cy, r0, r, a0, a1, borderRadius) {
    var da = a1 - a0;
    ctx.beginPath();
    if (da >= PI2 - 0.0001) {
      ctx.arc(cx, cy, r, 0, PI2);
      ctx.arc(cx, cy, r0, PI2, 0, true);
      ctx.closePath();
      return;
    }
    var br = Math.max(0, Math.min(borderRadius, (r - r0) / 2));
    if (br > 0.01 && da > 0.001) {
      var dOut = Math.min(br / r, da / 2);
      var dIn = r0 > 0.01 ? Math.min(br / Math.max(r0, 1), da / 2) : 0;
      var c1 = Math.cos(a0);
      var s1 = Math.sin(a0);
      var c2 = Math.cos(a1);
      var s2 = Math.sin(a1);
      ctx.moveTo(cx + r * Math.cos(a0 + dOut), cy + r * Math.sin(a0 + dOut));
      ctx.arc(cx, cy, r, a0 + dOut, a1 - dOut);
      ctx.quadraticCurveTo(cx + r * c2, cy + r * s2, cx + r0 * Math.cos(a1 - dIn), cy + r0 * Math.sin(a1 - dIn));
      ctx.arc(cx, cy, r0, a1 - dIn, a0 + dIn, true);
      ctx.quadraticCurveTo(cx + r0 * c1, cy + r0 * s1, cx + r * Math.cos(a0 + dOut), cy + r * Math.sin(a0 + dOut));
      ctx.closePath();
    } else {
      ctx.moveTo(cx + r * Math.cos(a0), cy + r * Math.sin(a0));
      ctx.arc(cx, cy, r, a0, a1);
      if (r0 > 0.01) {
        ctx.lineTo(cx + r0 * Math.cos(a1), cy + r0 * Math.sin(a1));
        ctx.arc(cx, cy, r0, a1, a0, true);
      } else {
        ctx.lineTo(cx, cy);
      }
      ctx.closePath();
    }
  };

  MiniChart.prototype._drawPieLegend = function (ctx, opt, series, geo) {
    var legend = toArray(opt.legend)[0];
    if (!legend || legend.show === false) return;
    var w = this._w;
    var h = this._h;
    var palette = toArray(opt.color);
    var names = [];
    var colors = [];
    if (geo.slices.length) {
      geo.slices.forEach(function (sl) { names.push(sl.name); colors.push(sl.color); });
    } else {
      names.push(series.name || "");
      colors.push((series.itemStyle && series.itemStyle.color) || palette[0] || "#5470c6");
    }
    if (legend.data && legend.data.length) {
      names = legend.data.map(function (d) { return typeof d === "object" ? d.name : String(d); });
    }
    var ts = legend.textStyle || {};
    var fontSize = num(ts.fontSize, 12);
    var textColor = ts.color || "#64748b";
    var font = fontOf(fontSize, "normal");
    var iconW = num(legend.itemWidth, 25);
    var iconH = num(legend.itemHeight, 14);
    var itemGap = num(legend.itemGap, 10);
    var padding = num(legend.padding, 5);
    var isCircle = legend.icon === "circle";
    var items = names.map(function (name, i) {
      var tw = measureText(name, font);
      return { name: name, color: colors[i % colors.length], textW: tw, width: iconW + 5 + tw + 1 };
    });
    var totalW = 0;
    items.forEach(function (it, i) { totalW += it.width + (i ? itemGap : 0); });
    var contentX0 = padding + 1;
    var availableW = w - contentX0 * 2;
    var bottom = pct(legend.bottom !== undefined ? legend.bottom : 0, h);
    var iconY = h - bottom - 16.5;
    var iconCenterY = iconY + iconH / 2;
    var isScroll = legend.type === "scroll";
    var self = this;
    function drawItem(x, item) {
      ctx.save();
      if (isCircle) {
        ctx.beginPath();
        ctx.arc(x + iconW / 2, iconCenterY, Math.min(iconW, iconH) / 2, 0, PI2);
        ctx.fillStyle = item.color;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = (legend.textStyle && legend.backgroundColor) || "#ffffff";
        ctx.stroke();
      } else {
        ctx.fillStyle = item.color;
        ctx.fillRect(x, iconY, iconW, iconH);
      }
      ctx.font = font;
      ctx.fillStyle = textColor;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(item.name, x + iconW + 5, iconCenterY);
      ctx.restore();
    }
    if (isScroll && totalW > availableW) {
      // 分页：右侧 ◀ 当前/总数 ▶
      var pageFont = fontOf(12, "normal");
      var probeW = measureText("1/9", pageFont);
      var reserve = 15 + 5 + probeW + 5 + 15;
      var itemsArea = availableW - reserve - 10;
      var perPage = 1;
      var acc = 0;
      var fit = 0;
      for (var i = 0; i < items.length; i += 1) {
        var need = items[i].width + (fit ? itemGap : 0);
        if (fit && acc + need > itemsArea) break;
        acc += need;
        fit += 1;
      }
      perPage = Math.max(1, fit);
      var pages = Math.ceil(items.length / perPage);
      var page = Math.max(0, Math.min(this._legendPage || 0, pages - 1));
      this._legendPage = page;
      var start = page * perPage;
      var x = contentX0;
      for (var j = start; j < Math.min(items.length, start + perPage); j += 1) {
        drawItem(x, items[j]);
        x += items[j].width + itemGap;
      }
      // 翻页控件
      var pageText = (page + 1) + "/" + pages;
      var pageTextW = measureText(pageText, pageFont);
      var rightCx = w - 2 - 7.5;
      var textCx = rightCx - 7.5 - 5 - pageTextW / 2;
      var leftCx = textCx - pageTextW / 2 - 5 - 7.5;
      var cy = iconCenterY;
      var pageIconColor = legend.pageIconColor || "#64748b";
      var pageTextColor = (legend.pageTextStyle && legend.pageTextStyle.color) || textColor;
      var inactive = legend.pageIconInactiveColor || "#aaa";
      ctx.save();
      // 左箭头（上一页）
      ctx.fillStyle = page > 0 ? pageIconColor : inactive;
      ctx.beginPath();
      ctx.moveTo(leftCx, cy);
      ctx.lineTo(leftCx + 9, cy - 7.5);
      ctx.lineTo(leftCx + 9, cy + 7.5);
      ctx.closePath();
      ctx.fill();
      // 右箭头（下一页）
      ctx.fillStyle = page < pages - 1 ? pageIconColor : inactive;
      ctx.beginPath();
      ctx.moveTo(rightCx, cy);
      ctx.lineTo(rightCx - 9, cy - 7.5);
      ctx.lineTo(rightCx - 9, cy + 7.5);
      ctx.closePath();
      ctx.fill();
      // 页码
      ctx.font = pageFont;
      ctx.fillStyle = pageTextColor;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(pageText, textCx, cy);
      ctx.restore();
      this._hit.legends.push(
        { x: leftCx - 10, y: cy - 10, w: 20, h: 20, action: "prev", pages: pages },
        { x: rightCx - 10, y: cy - 10, w: 20, h: 20, action: "next", pages: pages }
      );
    } else {
      var boxW = totalW + padding * 2;
      var boxLeft = (w - boxW) / 2;
      var x0 = boxLeft + contentX0;
      items.forEach(function (item) {
        drawItem(x0, item);
        x0 += item.width + itemGap;
      });
    }
    void self;
  };

  /* ---------------- 公共：工具栏 ---------------- */
  MiniChart.prototype._drawToolbox = function (ctx, opt) {
    var tb = toArray(opt.toolbox)[0];
    if (!tb || tb.show === false) return;
    var feature = tb.feature || {};
    var names = [];
    ["saveAsImage", "restore"].forEach(function (k) {
      if (feature[k] !== undefined && feature[k] !== false) names.push(k);
    });
    if (!names.length) return;
    var w = this._w;
    var itemSize = num(tb.itemSize, 15);
    var cell = itemSize * 2.083;
    var right = num(tb.right, 0);
    var top = num(tb.top, 0);
    var totalW = cell * names.length;
    var boxLeft = w - right - totalW;
    var iconColor = (tb.iconStyle && (tb.iconStyle.borderColor || tb.iconStyle.color)) || "#64748b";
    var self = this;
    names.forEach(function (name, i) {
      var cx = boxLeft + itemSize * 1.0085 + i * cell;
      var cy = top + 14;
      self._hit.toolbox.push({ name: name, x: cx - cell / 2, y: cy - 14, w: cell, h: 28 });
      var d = TOOLBOX_ICONS[name];
      if (!d) return;
      var path = new Path2D(d);
      var k = itemSize / 58;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(k, k);
      ctx.translate(-29.5, -29.5);
      ctx.lineWidth = 1 / k;
      ctx.strokeStyle = iconColor;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.stroke(path);
      ctx.restore();
    });
  };

  /* ==================================================================
   * 折线图（趋势）
   * ================================================================== */
  function niceNum(val, round) {
    if (!(val > 0)) return 1;
    var exp = Math.floor(Math.log10(val));
    var f = val / Math.pow(10, exp);
    if (round) {
      if (f < 1.5) f = 1;
      else if (f < 2.5) f = 2;
      else if (f < 4) f = 3;
      else if (f < 7) f = 5;
      else f = 10;
    } else {
      if (f <= 1) f = 1;
      else if (f <= 2) f = 2;
      else if (f <= 3) f = 3;
      else if (f <= 5) f = 5;
      else f = 10;
    }
    return f * Math.pow(10, exp);
  }
  function roundTick(v) {
    return Math.round(v * 1e10) / 1e10;
  }

  MiniChart.prototype._lineLayout = function (ctx, opt, seriesList) {
    var w = this._w;
    var h = this._h;
    var grid = toArray(opt.grid)[0] || {};
    var xAxis = toArray(opt.xAxis)[0] || {};
    var yAxis = toArray(opt.yAxis)[0] || {};
    var labels = toArray(xAxis.data).map(function (v) { return String(v); });
    var n = labels.length;
    var xLabelStyle = xAxis.axisLabel || {};
    var yLabelStyle = yAxis.axisLabel || {};
    var xFontSize = num(xLabelStyle.fontSize, 12);
    var yFontSize = num(yLabelStyle.fontSize, 12);
    var xFont = fontOf(xFontSize, "normal");
    var yFont = fontOf(yFontSize, "normal");
    var margin = num(xLabelStyle.margin, 8);
    var yMargin = num(yLabelStyle.margin, 8);

    // y 轴范围
    var dataMin = Infinity;
    var dataMax = -Infinity;
    seriesList.forEach(function (s) {
      if (!s || s.type !== "line") return;
      toArray(s.data).forEach(function (v) {
        if (v === null || v === undefined) return;
        var nv = Number(v);
        if (!isFinite(nv)) return;
        if (nv < dataMin) dataMin = nv;
        if (nv > dataMax) dataMax = nv;
      });
    });
    if (!isFinite(dataMin)) { dataMin = 0; dataMax = 0; }
    var splitNumber = Math.max(1, Math.round(num(yAxis.splitNumber, 5)));
    var min = dataMin;
    var max = dataMax;
    if (yAxis.min !== undefined && yAxis.min !== null) min = num(yAxis.min, min);
    if (yAxis.max !== undefined && yAxis.max !== null) max = num(yAxis.max, max);
    if (min === max) {
      if (min === 0) { min = 0; max = 1; }
      else { min = min - Math.abs(min) * 0.1; max = max + Math.abs(max) * 0.1; }
    }
    var interval = niceNum((max - min) / splitNumber, true);
    var niceMin = Math.floor(min / interval + 1e-9) * interval;
    var niceMax = Math.ceil(max / interval - 1e-9) * interval;
    if (yAxis.min !== undefined && yAxis.min !== null) niceMin = min;
    if (yAxis.max !== undefined && yAxis.max !== null) niceMax = max;
    var ticks = [];
    var tickCount = Math.round((niceMax - niceMin) / interval);
    for (var i = 0; i <= tickCount; i += 1) {
      ticks.push(roundTick(niceMin + i * interval));
    }
    var yFormatter = isFn(yLabelStyle.formatter) ? yLabelStyle.formatter : function (v) { return String(v); };
    var tickTexts = ticks.map(function (v) { return String(yFormatter(v)); });
    var maxYLabelW = 0;
    tickTexts.forEach(function (t) { maxYLabelW = Math.max(maxYLabelW, measureText(t, yFont)); });

    var left = num(grid.left, 10);
    var right = num(grid.right, 10);
    var top = num(grid.top, 60);
    var bottom = num(grid.bottom, 10);
    var plotLeft = left;
    var plotRight = w - right;
    var plotTop = top;
    var plotBottom = h - bottom;
    if (grid.containLabel !== false) {
      plotLeft = left + maxYLabelW + yMargin;
      plotBottom = h - bottom - xFontSize - margin;
    }
    return {
      w: w, h: h, labels: labels, n: n,
      min: niceMin, max: niceMax, interval: interval, ticks: ticks, tickTexts: tickTexts,
      xAxis: xAxis, yAxis: yAxis,
      xLabelStyle: xLabelStyle, yLabelStyle: yLabelStyle,
      xFont: xFont, yFont: yFont, xFontSize: xFontSize, yFontSize: yFontSize,
      margin: margin, yMargin: yMargin,
      plotLeft: plotLeft, plotRight: plotRight, plotTop: plotTop, plotBottom: plotBottom
    };
  };

  MiniChart.prototype._drawLine = function (ctx, opt, seriesList, progress) {
    var w = this._w;
    var h = this._h;
    var lay = this._lineLayout(ctx, opt, seriesList);
    var plotW = lay.plotRight - lay.plotLeft;
    var plotH = lay.plotBottom - lay.plotTop;
    var range = lay.max - lay.min || 1;
    var self = this;
    function xOf(i) {
      if (lay.n <= 1) return lay.plotLeft + plotW / 2;
      var boundaryGap = lay.xAxis.boundaryGap;
      if (boundaryGap === true) {
        return lay.plotLeft + ((i + 0.5) / lay.n) * plotW;
      }
      return lay.plotLeft + (i / (lay.n - 1)) * plotW;
    }
    function yOf(v) {
      return lay.plotBottom - ((v - lay.min) / range) * plotH;
    }
    function crisp(v) {
      return Math.round(v - 0.0001) + 0.5;
    }
    var hoverIndex = this._hover && this._hover.type === "trend" ? this._hover.index : -1;
    this._hit.toolbox = [];
    this._hit.legends = [];
    this._hit.plot = {
      left: lay.plotLeft, right: lay.plotRight, top: lay.plotTop, bottom: lay.plotBottom,
      n: lay.n
    };
    this._hit.pie = null;

    // 1) 网格分割线 + 0 轴线
    var splitColor = (lay.yAxis.splitLine && lay.yAxis.splitLine.lineStyle && lay.yAxis.splitLine.lineStyle.color) || "#e6ebf2";
    var splitType = (lay.yAxis.splitLine && lay.yAxis.splitLine.lineStyle && lay.yAxis.splitLine.lineStyle.type) || "solid";
    var splitShow = !(lay.yAxis.splitLine && lay.yAxis.splitLine.show === false);
    ctx.save();
    ctx.lineWidth = 1;
    ctx.strokeStyle = splitColor;
    lay.ticks.forEach(function (t) {
      if (!splitShow) return;
      var y = crisp(yOf(t));
      ctx.save();
      ctx.setLineDash(splitType === "dashed" ? [4, 3] : []);
      ctx.beginPath();
      ctx.moveTo(lay.plotLeft, y);
      ctx.lineTo(lay.plotRight, y);
      ctx.stroke();
      ctx.restore();
    });
    // 0 值基准线（实线）
    if (lay.min < 0 && lay.max > 0) {
      var y0 = crisp(yOf(0));
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(lay.plotLeft, y0);
      ctx.lineTo(lay.plotRight, y0);
      ctx.stroke();
      ctx.restore();
    }
    // x 轴线
    if (!(lay.xAxis.axisLine && lay.xAxis.axisLine.show === false)) {
      var xLineColor = (lay.xAxis.axisLine && lay.xAxis.axisLine.lineStyle && lay.xAxis.axisLine.lineStyle.color) || splitColor;
      var xLineW = num(lay.xAxis.axisLine && lay.xAxis.axisLine.lineStyle && lay.xAxis.axisLine.lineStyle.width, 1);
      var baseY = crisp(lay.plotBottom);
      ctx.save();
      ctx.strokeStyle = xLineColor;
      ctx.lineWidth = xLineW;
      ctx.beginPath();
      ctx.moveTo(lay.plotLeft, baseY);
      ctx.lineTo(lay.plotRight, baseY);
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();

    // 2) y 轴标签
    var yLabelColor = lay.yLabelStyle.color || "#64748b";
    ctx.save();
    ctx.font = lay.yFont;
    ctx.fillStyle = yLabelColor;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    lay.ticks.forEach(function (t, i) {
      if (lay.yLabelStyle.show === false) return;
      ctx.fillText(lay.tickTexts[i], lay.plotLeft - lay.yMargin, yOf(t));
    });
    ctx.restore();

    // 3) x 轴标签
    if (lay.xLabelStyle.show !== false && lay.n > 0) {
      var intervalOpt = lay.xLabelStyle.interval;
      var step;
      if (typeof intervalOpt === "number") {
        step = Math.max(1, Math.round(intervalOpt) + 1);
      } else if (intervalOpt === 0) {
        step = 1;
      } else {
        var maxLabelW = 0;
        var xFmtProbe = isFn(lay.xLabelStyle.formatter) ? lay.xLabelStyle.formatter : function (v) { return v; };
        lay.labels.forEach(function (l) {
          maxLabelW = Math.max(maxLabelW, measureText(String(xFmtProbe(l)), lay.xFont));
        });
        var band = lay.n > 1 ? plotW / (lay.n - 1) : plotW;
        step = Math.max(1, Math.ceil((maxLabelW + 8) / Math.max(band, 1)));
      }
      var xFmt = isFn(lay.xLabelStyle.formatter) ? lay.xLabelStyle.formatter : function (v) { return v; };
      var xLabelColor = lay.xLabelStyle.color || "#64748b";
      ctx.save();
      ctx.font = lay.xFont;
      ctx.fillStyle = xLabelColor;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      var labelTop = lay.plotBottom + lay.margin;
      for (var i = 0; i < lay.n; i += 1) {
        if (i % step !== 0) continue;
        var text = String(xFmt(lay.labels[i]));
        var cx = xOf(i);
        var tw = measureText(text, lay.xFont);
        if (cx - tw / 2 < 0 || cx + tw / 2 > w) continue;
        ctx.fillText(text, cx, labelTop);
      }
      ctx.restore();
    }

    // 4) 曲线（按 z 升序，结余在下、预测在上）
    var ordered = seriesList.map(function (s, idx) { return { s: s, idx: idx }; })
      .filter(function (o) { return o.s && o.s.type === "line"; });
    ordered.sort(function (a, b) {
      var za = num(a.s.z, 2);
      var zb = num(b.s.z, 2);
      return za !== zb ? za - zb : a.idx - b.idx;
    });
    var clipX = lay.plotLeft + plotW * progress + 1.5;
    ordered.forEach(function (o) {
      var s = o.s;
      var data = toArray(s.data);
      var lineStyle = s.lineStyle || {};
      var itemStyle = s.itemStyle || {};
      var color = lineStyle.color || itemStyle.color || "#5470c6";
      var lw = num(lineStyle.width, 2);
      var alpha = num(lineStyle.opacity, 1);
      var dash = lineStyle.type === "dashed" ? [4, 3] : (Array.isArray(lineStyle.type) ? lineStyle.type : []);
      var smooth = s.smooth === true ? 0.5 : (num(s.smooth, 0) || 0);
      // 分段（null 断开）
      var segs = [];
      var cur = [];
      for (var di = 0; di < data.length && di < lay.n; di += 1) {
        var dv = data[di];
        if (dv === null || dv === undefined || !isFinite(Number(dv))) {
          if (cur.length) { segs.push(cur); cur = []; }
          continue;
        }
        cur.push({ x: xOf(di), y: yOf(Number(dv)), index: di, value: Number(dv) });
      }
      if (cur.length) segs.push(cur);

      ctx.save();
      ctx.beginPath();
      ctx.rect(lay.plotLeft - 2, lay.plotTop - 8, Math.max(0, clipX - lay.plotLeft + 2), plotH + 16);
      ctx.clip();
      // 面积
      if (s.areaStyle && segs.length) {
        var baseVal = (lay.min <= 0 && lay.max >= 0) ? 0 : (lay.min >= 0 ? lay.min : lay.max);
        var baseY = yOf(baseVal);
        var areaColor = s.areaStyle.color;
        var areaOpacity = num(s.areaStyle.opacity, 0.7);
        segs.forEach(function (seg) {
          if (seg.length < 2) return;
          var minY = Infinity;
          var maxY = -Infinity;
          seg.forEach(function (p) { minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); });
          var top = Math.min(minY, baseY);
          var bottom = Math.max(maxY, baseY);
          var fill;
          if (isGradient(areaColor)) {
            var grad = ctx.createLinearGradient(0, top, 0, bottom);
            areaColor.colorStops.forEach(function (cs) {
              grad.addColorStop(cs.offset, cs.color);
            });
            fill = grad;
          } else if (typeof areaColor === "string") {
            fill = areaColor;
          } else {
            fill = rgbaFrom(color, 0.15);
          }
          ctx.save();
          ctx.globalAlpha = areaOpacity;
          ctx.beginPath();
          traceSmooth(ctx, seg, smooth, true);
          ctx.lineTo(seg[seg.length - 1].x, baseY);
          ctx.lineTo(seg[0].x, baseY);
          ctx.closePath();
          ctx.fillStyle = fill;
          ctx.fill();
          ctx.restore();
        });
      }
      // 线
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.globalAlpha = alpha;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.setLineDash(dash);
      segs.forEach(function (seg) {
        if (!seg.length) return;
        ctx.beginPath();
        if (seg.length === 1) {
          ctx.arc(seg[0].x, seg[0].y, Math.max(1, lw / 2), 0, PI2);
          ctx.fillStyle = color;
          ctx.fill();
          return;
        }
        traceSmooth(ctx, seg, smooth, false);
        ctx.stroke();
      });
      ctx.restore();

      // 常显 symbol（预测线）
      if (s.showSymbol === true && progress > 0.4) {
        var symSize = num(s.symbolSize, 4);
        ctx.save();
        ctx.globalAlpha = num(itemStyle.opacity, 1) * Math.min(1, (progress - 0.4) / 0.4);
        ctx.fillStyle = itemStyle.color || color;
        segs.forEach(function (seg) {
          seg.forEach(function (p) {
            if (p.index >= hoverIndex && hoverIndex >= 0) return;
            ctx.beginPath();
            ctx.arc(p.x, p.y, symSize / 2, 0, PI2);
            ctx.fill();
          });
        });
        ctx.restore();
      }

      // 峰值 markPoint
      var markPoint = s.markPoint;
      if (markPoint && progress > 0.8 && toArray(markPoint.data).length) {
        var mpColor = (markPoint.itemStyle && markPoint.itemStyle.color) || color;
        var mpLabel = markPoint.label || {};
        var mpFontSize = num(mpLabel.fontSize, 12);
        var mpFont = fontOf(mpFontSize, "normal");
        toArray(markPoint.data).forEach(function (mp) {
          if (!mp) return;
          var idx = lay.labels.indexOf(String(mp.xAxis));
          if (idx < 0) idx = lay.n - 1;
          var px = xOf(idx);
          var py = yOf(num(mp.yAxis, lay.max));
          ctx.save();
          ctx.globalAlpha = Math.min(1, (progress - 0.8) / 0.2);
          ctx.fillStyle = mpColor;
          ctx.beginPath();
          ctx.arc(px, py, 3, 0, PI2);
          ctx.fill();
          var text = isFn(mpLabel.formatter) ? mpLabel.formatter({ name: mp.name || "", value: mp.value || mp.yAxis, dataIndex: idx }) : String(mpLabel.formatter || "");
          if (text && mpLabel.show !== false) {
            ctx.font = mpFont;
            var tw = measureText(text, mpFont);
            var padH = 3;
            var padV = 1;
            var boxW = tw + padH * 2;
            var boxH = mpFontSize + padV * 2;
            var dist = num(mpLabel.distance, 5);
            var toRight = mpLabel.position === "right" || (mpLabel.position !== "left" && idx <= lay.n * 0.7);
            var bx = toRight ? px + dist : px - dist - boxW;
            var by = py - boxH / 2;
            ctx.fillStyle = mpLabel.backgroundColor || "#fff";
            roundRect(ctx, bx, by, boxW, boxH, num(mpLabel.borderRadius, 3));
            ctx.fill();
            ctx.fillStyle = mpLabel.color || "#1e293b";
            ctx.textAlign = "left";
            ctx.textBaseline = "middle";
            ctx.fillText(text, bx + padH, by + boxH / 2 + 0.5);
          }
          ctx.restore();
        });
      }
    });

    // 5) 图例（换行）
    this._drawLineLegend(ctx, opt, seriesList);

    // 6) 工具栏
    this._drawToolbox(ctx, opt);

    // 7) 空态标题
    var title = toArray(opt.title)[0];
    if (title && title.text) {
      var ts = title.textStyle || {};
      var tSize = num(ts.fontSize, 12);
      var ty = title.top !== undefined ? pct(title.top, h) : 0;
      ctx.save();
      ctx.font = fontOf(tSize, ts.fontWeight || "normal");
      ctx.fillStyle = ts.color || "#64748b";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(title.text), w / 2, ty + tSize / 2);
      ctx.restore();
    }

    // 8) 悬浮：坐标轴指示线 + 数据点高亮
    if (hoverIndex >= 0 && hoverIndex < lay.n && progress >= 1) {
      var hx = xOf(hoverIndex);
      ctx.save();
      ctx.strokeStyle = rgbaFrom(yLabelColor, 0.45);
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(crisp(hx), lay.plotTop);
      ctx.lineTo(crisp(hx), lay.plotBottom);
      ctx.stroke();
      ctx.restore();
      ordered.forEach(function (o) {
        var s = o.s;
        var data = toArray(s.data);
        if (hoverIndex >= data.length) return;
        var v = data[hoverIndex];
        if (v === null || v === undefined || !isFinite(Number(v))) return;
        var itemStyle = s.itemStyle || {};
        var lineStyle = s.lineStyle || {};
        var color = itemStyle.color || lineStyle.color || "#5470c6";
        var isFilled = s.symbol === "circle";
        var symSize = num(s.symbolSize, 6);
        var px = xOf(hoverIndex);
        var py = yOf(Number(v));
        ctx.save();
        ctx.globalAlpha = num(itemStyle.opacity, 1);
        ctx.beginPath();
        ctx.arc(px, py, symSize / 2, 0, PI2);
        if (isFilled) {
          ctx.fillStyle = color;
          ctx.fill();
        } else {
          ctx.fillStyle = "#ffffff";
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = color;
          ctx.stroke();
        }
        ctx.restore();
      });
    }
  };

  function traceSmooth(ctx, seg, smooth, forArea) {
    if (!seg.length) return;
    ctx.moveTo(seg[0].x, seg[0].y);
    if (!smooth || seg.length < 3) {
      for (var k = 1; k < seg.length; k += 1) ctx.lineTo(seg[k].x, seg[k].y);
      return;
    }
    var len = seg.length;
    for (var i = 0; i < len - 1; i += 1) {
      var p0 = seg[i > 0 ? i - 1 : i];
      var p1 = seg[i];
      var p2 = seg[i + 1];
      var p3 = seg[i + 2 < len ? i + 2 : i + 1];
      var c1x = p1.x + ((p2.x - p0.x) * smooth) / 3;
      var c1y = p1.y + ((p2.y - p0.y) * smooth) / 3;
      var c2x = p2.x - ((p3.x - p1.x) * smooth) / 3;
      var c2y = p2.y - ((p3.y - p1.y) * smooth) / 3;
      // smoothConstraint：控制点不越过相邻两点的纵向范围，避免尖峰处过冲
      var lo = Math.min(p1.y, p2.y);
      var hi = Math.max(p1.y, p2.y);
      if (c1y < lo) c1y = lo; else if (c1y > hi) c1y = hi;
      if (c2y < lo) c2y = lo; else if (c2y > hi) c2y = hi;
      if (c1x < p1.x) c1x = p1.x; else if (c1x > p2.x) c1x = p2.x;
      if (c2x < p1.x) c2x = p1.x; else if (c2x > p2.x) c2x = p2.x;
      ctx.bezierCurveTo(c1x, c1y, c2x, c2y, p2.x, p2.y);
    }
    void forArea;
  }

  MiniChart.prototype._drawLineLegend = function (ctx, opt, seriesList) {
    var legend = toArray(opt.legend)[0];
    if (!legend || legend.show === false) return;
    var w = this._w;
    var ts = legend.textStyle || {};
    var fontSize = num(ts.fontSize, 12);
    var textColor = ts.color || "#64748b";
    var font = fontOf(fontSize, "normal");
    var itemW = num(legend.itemWidth, 25);
    var itemH = num(legend.itemHeight, 14);
    var itemGap = num(legend.itemGap, 10);
    var padding = num(legend.padding, 5);
    var palette = toArray(opt.color);
    var names = legend.data && legend.data.length
      ? legend.data.map(function (d) { return typeof d === "object" ? d.name : String(d); })
      : seriesList.filter(function (s) { return s && s.type === "line" && s.name; }).map(function (s) { return String(s.name); });
    var items = [];
    names.forEach(function (name, i) {
      var s = null;
      for (var k = 0; k < seriesList.length; k += 1) {
        if (seriesList[k] && String(seriesList[k].name) === name) { s = seriesList[k]; break; }
      }
      var lineStyle = (s && s.lineStyle) || {};
      var itemStyle = (s && s.itemStyle) || {};
      var color = itemStyle.color || lineStyle.color || palette[i % Math.max(1, palette.length)] || "#5470c6";
      var tw = measureText(name, font);
      items.push({
        name: name,
        color: color,
        lineColor: lineStyle.color || color,
        lineDash: lineStyle.type === "dashed" ? [3, 3] : [],
        lineOpacity: num(lineStyle.opacity, 1),
        itemOpacity: num(itemStyle.opacity, 1),
        lineWidth: num(lineStyle.width, 2),
        filled: s && s.symbol === "circle",
        width: itemW + 5 + tw + 1
      });
    });
    if (!items.length) return;
    var right = legend.right !== undefined && legend.right !== null && legend.right !== "auto" ? pct(legend.right, w) : null;
    var left = legend.left !== undefined && legend.left !== null && legend.left !== "auto" ? pct(legend.left, w) : null;
    var top = legend.top !== undefined && legend.top !== null ? pct(legend.top, this._h) : 0;
    var maxRowW = w - (right || 0) - (left || 0) - padding * 2;
    var rows = [];
    var row = [];
    var rowW = 0;
    items.forEach(function (it) {
      var add = (row.length ? itemGap : 0) + it.width;
      if (row.length && rowW + add > maxRowW) {
        rows.push({ items: row, width: rowW });
        row = [];
        rowW = 0;
        add = it.width;
      }
      row.push(it);
      rowW += add;
    });
    if (row.length) rows.push({ items: row, width: rowW });
    var boxW = 0;
    rows.forEach(function (r) { boxW = Math.max(boxW, r.width); });
    boxW += padding * 2;
    var boxLeft = left !== null ? left : (right !== null ? w - right - boxW : (w - boxW) / 2);
    var rowH = fontSize + 10;
    var startX = boxLeft + padding + 1;
    rows.forEach(function (r, ri) {
      var x = startX;
      var cy = top + padding + 1 + ri * rowH + fontSize / 2;
      r.items.forEach(function (it) {
        // 折线图例图标：14px 线段 + 中间 6.4px 圆点
        var iconX = x;
        var iconY = cy - itemH / 2;
        var midY = iconY + itemH / 2;
        ctx.save();
        ctx.globalAlpha = it.lineOpacity;
        ctx.strokeStyle = it.lineColor;
        ctx.lineWidth = 2;
        ctx.setLineDash(it.lineDash);
        ctx.beginPath();
        ctx.moveTo(iconX, midY);
        ctx.lineTo(iconX + itemW, midY);
        ctx.stroke();
        ctx.restore();
        ctx.save();
        ctx.globalAlpha = it.itemOpacity;
        var cr = Math.min(itemW, itemH) * 0.4;
        ctx.beginPath();
        ctx.arc(iconX + itemW / 2, midY, cr, 0, PI2);
        if (it.filled) {
          ctx.fillStyle = it.color;
          ctx.fill();
        } else {
          ctx.fillStyle = "#ffffff";
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = it.color;
          ctx.stroke();
        }
        ctx.restore();
        ctx.save();
        ctx.font = font;
        ctx.fillStyle = textColor;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(it.name, x + itemW + 5, cy);
        ctx.restore();
        x += it.width + itemGap;
      });
    });
  };

  /* ---------------- 悬浮交互 ---------------- */
  MiniChart.prototype._updateHover = function () {
    if (!this.option) return;
    var x = this._pointerX;
    var y = this._pointerY;
    var series = toArray(this.option.series);
    var hasPie = series.some(function (s) { return s && s.type === "pie"; });
    var changed = false;
    if (hasPie) {
      var pie = this._hit.pie;
      if (!pie) return;
      var dx = x - pie.cx;
      var dy = y - pie.cy;
      var dist = Math.sqrt(dx * dx + dy * dy);
      var hit = -1;
      if (dist >= pie.r0 - 2 && dist <= pie.r + 6) {
        var ang = Math.atan2(dy, dx);
        while (ang < -Math.PI / 2) ang += PI2;
        while (ang >= -Math.PI / 2 + PI2) ang -= PI2;
        for (var i = 0; i < pie.slices.length; i += 1) {
          var sl = pie.slices[i];
          if (ang >= sl.a0 && ang <= sl.a1) { hit = i; break; }
        }
      }
      var prev = this._hover && this._hover.type === "pie" ? this._hover.index : -1;
      if (hit !== prev) {
        this._hover = hit >= 0 ? { type: "pie", index: hit } : null;
        changed = true;
      }
      if (hit >= 0) {
        var slice = pie.slices[hit];
        var tipOpt = this.option.tooltip || {};
        var marker = '<span style="display:inline-block;margin-right:4px;border-radius:10px;width:10px;height:10px;background-color:' + slice.color + ';"></span>';
        var html;
        if (isFn(tipOpt.formatter)) {
          html = tipOpt.formatter({
            marker: marker, name: slice.name, value: slice.value,
            percent: Math.round(slice.percent * 100) / 100,
            dataIndex: slice.dataIndex, seriesName: (series[0] && series[0].name) || ""
          });
        } else {
          html = marker + slice.name + "：" + slice.value;
        }
        this._showTip(html, x, y, this.option);
      } else {
        this._hideTip();
      }
      if (changed) this._draw(1);
      return;
    }
    // 折线图
    var plot = this._hit.plot;
    if (!plot) return;
    var idx = -1;
    if (plot.n > 0 && x >= plot.left - 6 && x <= plot.right + 6 && y >= plot.top - 6 && y <= plot.bottom + 10) {
      if (plot.n === 1) idx = 0;
      else {
        idx = Math.round(((x - plot.left) / Math.max(1, plot.right - plot.left)) * (plot.n - 1));
        idx = Math.max(0, Math.min(plot.n - 1, idx));
      }
    }
    var prevIdx = this._hover && this._hover.type === "trend" ? this._hover.index : -1;
    if (idx !== prevIdx) {
      this._hover = idx >= 0 ? { type: "trend", index: idx } : null;
      changed = true;
    }
    if (idx >= 0) {
      var tipOpt2 = this.option.tooltip || {};
      var xAxis = toArray(this.option.xAxis)[0] || {};
      var labels = toArray(xAxis.data);
      var params = [];
      series.forEach(function (s, si) {
        if (!s || s.type !== "line") return;
        var data = toArray(s.data);
        var raw = data[idx];
        var value = (raw === null || raw === undefined) ? null : Number(raw);
        var color = (s.itemStyle && s.itemStyle.color) || (s.lineStyle && s.lineStyle.color) || "#5470c6";
        params.push({
          seriesName: s.name, name: s.name, seriesIndex: si, dataIndex: idx,
          axisValue: labels[idx], value: value,
          color: color,
          marker: '<span style="display:inline-block;margin-right:4px;border-radius:10px;width:10px;height:10px;background-color:' + color + ';"></span>'
        });
      });
      var html2;
      if (isFn(tipOpt2.formatter)) html2 = tipOpt2.formatter(params);
      else html2 = String(labels[idx] !== undefined ? labels[idx] : "");
      this._showTip(html2, x, y, this.option);
    } else {
      this._hideTip();
    }
    if (changed) this._draw(1);
  };

  /* ---------------- 注册表 ---------------- */
  function getInstanceByDom(dom) {
    for (var i = 0; i < registry.length; i += 1) {
      if (registry[i].dom === dom) return registry[i].instance;
    }
    return null;
  }

  function init(dom) {
    if (!dom) return null;
    var exist = getInstanceByDom(dom);
    if (exist) return exist;
    var inst = new MiniChart(dom);
    registry.push({ dom: dom, instance: inst });
    return inst;
  }

  window.__zhzMiniCharts = {
    version: "v039",
    init: init,
    getInstanceByDom: getInstanceByDom
  };
})();
