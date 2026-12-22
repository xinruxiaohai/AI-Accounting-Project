/* 智汇账 · 账小幽 真 3D WebGL 渲染
 * 依赖：本地 static/three.min.js（three.js r160 UMD）
 * 仅暴露 window.Mascot3D，供 F-胸标与菜单集成；不改动页面其它 DOM。
 *
 * 造型来源：templates/index.html #fab .fab-mascot 的 body path
 *           / static/script.js mascotSvgHtml() 同一条定稿路径。
 * 做实体：THREE.Shape + ExtrudeGeometry（depth=22 viewBox 单位，带小倒角）。
 */
(function (global) {
  'use strict';

  var BODY_D =
    'M 90.7 104 C 100.7 101.6 112 62 136 54 C 148 54 152 88 160 88 ' +
    'C 168 92 192 92 200 88 C 208 88 212 54 224 54 C 248 62 259.3 101.6 269.3 104 ' +
    'C 279.3 106.4 300 130 314 170 C 319 192 326 212 329 234 ' +
    'C 330 243 343 243 349 249 C 354 256 354 262 349 270 C 343 275 330 273 330 282 ' +
    'C 330 302 327 325 324 348 C 310 368 296 376 274 374 C 244 371 212 338 180 338 ' +
    'C 148 338 116 371 86 374 C 64 376 50 368 36 348 C 33 325 30 302 30 282 ' +
    'C 30 273 17 275 11 270 C 6 262 6 256 11 249 C 17 243 30 243 31 234 ' +
    'C 34 214 41 192 46 170 C 60 130 80.7 106.4 90.7 104 Z';

  // design/zhangxiaoyou/mascot.svg 的 #z4mark：完整 Z+4 组合字形
  var Z4_SHAPES = [
    'M 0 0 H 433 L 364 79 H 0 Z',
    'M 470 0 H 615 V 660 H 530 V 366 H 323 L 380 291 H 530 V 58 L 529 58 L 106 582 H 347 L 369 595 V 502 H 213 L 268 430 H 448 V 660 H 0 V 570 Z',
    'M 347 582 L 369 595 L 448 660 H 400 Z',
    'M 344 586 L 347 582 L 369 595 L 366 599 Z'
  ];

  var VIEW_CX = 180;      // viewBox -18 0 396 410 的图形中心 x
  var VIEW_CY = 214;      // 图形中心 y（SVG y 向下）
  var DEPTH = 22;         // 挤出厚度：真 3D 侧壁
  var MAX_DEG = 24;
  var DEFAULT_PERIOD = 7000;
  var ASPECT_H = 1.0354;  // 410 / 396

  var state = {
    supported: null,
    host: null,
    canvas: null,
    renderer: null,
    scene: null,
    camera: null,
    root: null,
    raf: 0,
    running: false,
    visible: true,
    mounted: false,
    size: 64,
    period: DEFAULT_PERIOD,
    reduced: false,
    disposables: [],
    lastAngle: 0,
    lastW: 0,
    lastH: 0,
    lastDpr: 0
  };

  function safe(fn, fallback) {
    try { return fn(); } catch (e) { return fallback; }
  }

  function testCanvas() {
    var c = document.createElement('canvas');
    var gl = null;
    try {
      gl = c.getContext('webgl2') || c.getContext('webgl') ||
           c.getContext('experimental-webgl');
    } catch (e) { gl = null; }
    // 允许 demo 注入失败标志模拟 WebGL 不可用
    if (global.__M3D_FORCE_FAIL__ === true) gl = null;
    if (gl && gl.getExtension && gl.getExtension('WEBGL_lose_context')) {
      safe(function () { gl.getExtension('WEBGL_lose_context').loseContext(); }, null);
    }
    return !!gl;
  }

  function isSupported() {
    if (state.supported !== null) return state.supported;
    state.supported = safe(function () {
      return !!(global.THREE && global.THREE.WebGLRenderer && testCanvas());
    }, false);
    return state.supported;
  }

  /* ---------- 几何工具 ---------- */

  // 解析本设计稿用到的 SVG 指令：M/L/H/V/C/Z（含相对写法），y 取反以适配 three.js。
  // 一条 d 里可以有多个 M 子轮廓（Z+4 字形就是），分别返回 Shape。
  function shapesFromSvgPath(d) {
    var tokens = d.match(/[A-Za-z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || [];
    var shapes = [];
    var shape = null;
    var i = 0;
    var cmd = null;
    function n() { return parseFloat(tokens[i++]); }
    function fresh() { shape = new global.THREE.Shape(); shapes.push(shape); }
    while (i < tokens.length) {
      var t = tokens[i];
      if (/^[A-Za-z]$/.test(t)) {
        cmd = t;
        i++;
        if (cmd === 'M' || cmd === 'm') fresh();
        continue;
      }
      if (!shape) { i++; continue; }
      if (cmd === 'M' || cmd === 'm') {
        var mx = n(), my = n();
        shape.moveTo(cmd === 'M' ? mx : shape.currentPoint.x + mx,
                     cmd === 'M' ? -my : shape.currentPoint.y - my);
        cmd = cmd === 'M' ? 'L' : 'l';
      } else if (cmd === 'L' || cmd === 'l') {
        var lx = n(), ly = n();
        shape.lineTo(cmd === 'L' ? lx : shape.currentPoint.x + lx,
                     cmd === 'L' ? -ly : shape.currentPoint.y - ly);
      } else if (cmd === 'H' || cmd === 'h') {
        var hx = n(), cp = shape.currentPoint;
        shape.lineTo(cmd === 'H' ? hx : cp.x + hx, cp.y);
      } else if (cmd === 'V' || cmd === 'v') {
        var vy = n(), vp = shape.currentPoint;
        shape.lineTo(vp.x, cmd === 'V' ? -vy : vp.y - vy);
      } else if (cmd === 'C' || cmd === 'c') {
        if (cmd === 'C') {
          shape.bezierCurveTo(n(), -n(), n(), -n(), n(), -n());
        } else {
          var q = shape.currentPoint;
          var x1 = q.x + n(), y1 = q.y - n();
          var x2 = q.x + n(), y2 = q.y - n();
          var x3 = q.x + n(), y3 = q.y - n();
          shape.bezierCurveTo(x1, y1, x2, y2, x3, y3);
        }
      } else if (cmd === 'Z' || cmd === 'z') {
        shape.closePath();
        cmd = null;
      } else {
        i++;
      }
    }
    return shapes;
  }

  // 颜色工具：把设计稿渐变烘到顶点色上，避免运行时依赖贴图。
  function hexToRgb(hex) {
    return new global.THREE.Color(hex);
  }
  function lerpColor(a, b, t) {
    return new global.THREE.Color(a).lerp(new global.THREE.Color(b), Math.max(0, Math.min(1, t)));
  }
  function paintVertices(geo, fn) {
    var pos = geo.getAttribute('position');
    var colors = new Float32Array(pos.count * 3);
    var c = new global.THREE.Color();
    for (var i = 0; i < pos.count; i++) {
      fn(c, pos.getX(i), pos.getY(i), pos.getZ(i));
      colors[i * 3] = c.r;
      colors[i * 3 + 1] = c.g;
      colors[i * 3 + 2] = c.b;
    }
    geo.setAttribute('color', new global.THREE.BufferAttribute(colors, 3));
    return geo;
  }

  function roundedRect(w, h, r) {
    var s = new global.THREE.Shape();
    var x = -w / 2, y = -h / 2;
    s.moveTo(x + r, y);
    s.lineTo(x + w - r, y);
    s.quadraticCurveTo(x + w, y, x + w, y + r);
    s.lineTo(x + w, y + h - r);
    s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    s.lineTo(x + r, y + h);
    s.quadraticCurveTo(x, y + h, x, y + h - r);
    s.lineTo(x, y + r);
    s.quadraticCurveTo(x, y, x + r, y);
    s.closePath();
    return s;
  }

  function extrude(shape, depth, bevelSize, bevelThickness) {
    return new global.THREE.ExtrudeGeometry(shape, {
      depth: depth,
      steps: 1,
      curveSegments: 16,
      bevelEnabled: bevelSize > 0,
      bevelThickness: bevelThickness,
      bevelSize: bevelSize,
      bevelSegments: 3
    });
  }

  function track(geo) { state.disposables.push(geo); return geo; }
  function mat(color, opts) {
    var m = new global.THREE.MeshStandardMaterial(Object.assign({
      color: color, roughness: 0.62, metalness: 0.0
    }, opts || {}));
    state.disposables.push(m);
    return m;
  }
  function basicMat(color, opts) {
    var m = new global.THREE.MeshBasicMaterial(Object.assign({
      color: color, transparent: true, depthWrite: false
    }, opts || {}));
    state.disposables.push(m);
    return m;
  }

  // 身体：上白 ↓ #F7FAFC，底部裙摆叠青绿洗色（对应 design/zhangxiaoyou/mascot.svg 的
  // bodyFill + hemWash）。y 为 three.js 坐标：顶 ≈160，底 ≈-160。
  function bodyGradient(c, y) {
    var t = Math.max(0, Math.min(1, (y + 160) / 320));
    var base = lerpColor(0xf7fafc, 0xffffff, Math.min(1, t / 0.3));
    var w = Math.max(0, Math.min(1, (-66 - y) / 110)); // svg y 280→390
    if (w > 0) {
      var stops = [
        [0, 0x0d6e8c, 0], [0.42, 0x0d6e8c, 0.06],
        [0.68, 0x0a9e93, 0.16], [0.86, 0x00d98a, 0.34],
        [1, 0x00e08a, 0.62]
      ];
      for (var i = 1; i < stops.length; i++) {
        if (w <= stops[i][0]) {
          var a = stops[i - 1], b = stops[i];
          var k = (w - a[0]) / (b[0] - a[0]);
          base.lerp(lerpColor(a[1], b[1], k), a[2] + (b[2] - a[2]) * k);
          break;
        }
      }
    }
    c.copy(base);
  }

  // Z+4 字形：沿 x 从深蓝 → 青绿，复刻 z4Grad。
  function z4Gradient(c, x) {
    var t = Math.max(0, Math.min(1, (x + 18) / 37));
    if (t < 0.1) c.copy(lerpColor(0x041e5b, 0x0b3a6b, t / 0.1));
    else if (t < 0.47) c.copy(lerpColor(0x0b3a6b, 0x0d6e8c, (t - 0.1) / 0.37));
    else c.copy(lerpColor(0x0d6e8c, 0x00e08a, (t - 0.47) / 0.53));
  }

  function buildMascot() {
    var T = global.THREE;
    var root = new T.Group();
    var bodyShape = shapesFromSvgPath(BODY_D)[0];
    var frontZ = DEPTH / 2;

    // 脚下淡青绿柔光：两层半透明椭圆叠出模糊感，放在身体/脚后面。
    var glowGeo = track(new T.CircleGeometry(1, 48));
    [[116, 15, 0.20], [132, 22, 0.09]].forEach(function (g) {
      var glow = new T.Mesh(glowGeo, basicMat(0x35f0b0, { opacity: g[2] }));
      glow.scale.set(g[0], g[1], 1);
      glow.position.set(0, -172, -DEPTH / 2 - 3);
      glow.renderOrder = -1;
      root.add(glow);
    });

    // 深墨蓝细壳：描边细、侧壁仍可辨；前沿略靠后，避免盖住白身体。
    var shellGeo = track(extrude(bodyShape, DEPTH, 2.8, 3.0));
    shellGeo.translate(-VIEW_CX, VIEW_CY, -DEPTH / 2 - 2.0);
    shellGeo.scale(1.006, 1.006, 1.02);
    var shell = new T.Mesh(shellGeo, mat(0x0a1420, { roughness: 0.8 }));
    shell.renderOrder = 0;
    root.add(shell);

    // 身体：上白下浅灰并叠青绿裙摆洗色（顶点色），倒角产生边缘高光。
    var bodyGeo = track(extrude(bodyShape, DEPTH, 2.4, 2.2));
    bodyGeo.translate(-VIEW_CX, VIEW_CY, -DEPTH / 2);
    paintVertices(bodyGeo, function (c, x, y) { bodyGradient(c, y); });
    var faceMat = mat(0xffffff, { vertexColors: true, roughness: 0.54 });
    var sideMat = mat(0xffffff, { vertexColors: true, roughness: 0.72 });
    var body = new T.Mesh(bodyGeo, [faceMat, sideMat]);
    body.renderOrder = 1;
    root.add(body);

    var darkMat = mat(0x0a1420, { roughness: 0.35 });

    // 耳内淡薄荷椭圆（design mascot.svg line 48-51）。
    var earGeo = track(new T.SphereGeometry(1, 24, 12));
    var earMat = basicMat(0x00e08a, { opacity: 0.18 });
    [-47, 47].forEach(function (x) {
      var ear = new T.Mesh(earGeo, earMat);
      ear.scale.set(10, 6.5, 0.3);
      // 身体正面倒角顶点约在 z=frontZ+2.2；耳内片须抬到该面之前才不会被遮住。
      ear.position.set(x, 135, frontZ + 3.6);
      ear.renderOrder = 2;
      root.add(ear);
    });

    // 眼睛：深墨蓝圆点；嘴：细微笑弧（stroke 4.4、opacity .78）。
    var eyeGeo = track(new T.SphereGeometry(15.5, 28, 18));
    [-27.5, 27.5].forEach(function (x) {
      var eye = new T.Mesh(eyeGeo, darkMat);
      eye.scale.set(1, 1, 0.24);
      eye.position.set(x, 46, frontZ + 1.1);
      eye.renderOrder = 2;
      root.add(eye);
    });
    var mouthCurve = new T.CatmullRomCurve3([
      new T.Vector3(-22, 20, frontZ + 1.6),
      new T.Vector3(0, 8, frontZ + 1.6),
      new T.Vector3(22, 20, frontZ + 1.6)
    ]);
    var mouthGeo = track(new T.TubeGeometry(mouthCurve, 24, 2.2, 8, false));
    var mouth = new T.Mesh(mouthGeo, mat(0x0a1420, {
      roughness: 0.6, transparent: true, opacity: 0.78
    }));
    mouth.renderOrder = 2;
    root.add(mouth);

    // 小脚：圆角矩形挤出，露出身体下缘一点。
    var footGeo = track(extrude(roundedRect(31, 40, 15.5), 8, 1.2, 1));
    footGeo.translate(-15.5, -20, frontZ - 2);
    [-54.5, 54.5].forEach(function (x) {
      var foot = new T.Mesh(footGeo, darkMat);
      foot.position.set(x, -152, 0);
      foot.renderOrder = 2;
      root.add(foot);
    });

    // 胸口完整 Z+4 浮雕品牌标：直接用 design 的 z4mark 路径挤出，
    // 顶点色复刻深蓝→青绿渐变；不再是绿点，也不是绿底白 Z。
    var zScale = 37 / 615;
    var markMat = mat(0xffffff, {
      vertexColors: true, roughness: 0.46, metalness: 0.08,
      emissive: 0x001a16, emissiveIntensity: 0.12
    });
    Z4_SHAPES.forEach(function (d, idx) {
      var shape = shapesFromSvgPath(d)[0];
      var highlight = idx >= 2;
      var g = track(extrude(shape, highlight ? 0.8 : 3.2,
                            highlight ? 0.2 : 0.35, highlight ? 0.15 : 0.3));
      g.scale(zScale, zScale, 1);
      g.translate(-18, -2, frontZ + (highlight ? 3.8 : 0.6));
      if (!highlight) paintVertices(g, function (c, x) { z4Gradient(c, x); });
      var m = highlight
        ? basicMat(idx === 2 ? 0x8df3ce : 0xd9f2e9, { opacity: idx === 2 ? 0.35 : 0.85 })
        : markMat;
      var mesh = new T.Mesh(g, m);
      mesh.renderOrder = highlight ? 4 : 3;
      root.add(mesh);
    });

    return root;
  }

  function buildScene() {
    var T = global.THREE;
    var scene = new T.Scene();
    var camera = new T.PerspectiveCamera(28, 1 / ASPECT_H, 1, 3000);
    // 让 viewBox 高度 410 刚好填满视口：distance = (410/2)/tan(fov/2)
    camera.position.set(0, 0, (410 / 2) / Math.tan((camera.fov * Math.PI / 180) / 2));
    camera.lookAt(0, 0, 0);

    scene.add(new T.AmbientLight(0xffffff, 0.86));
    var key = new T.DirectionalLight(0xfff3e4, 2.05);
    key.position.set(-190, 230, 360);
    scene.add(key);
    var fill = new T.DirectionalLight(0xbfd8ff, 0.42);
    fill.position.set(240, -90, -160);
    scene.add(fill);

    var root = buildMascot();
    scene.add(root);
    return { scene: scene, camera: camera, root: root };
  }

  /* ---------- 动画 ---------- */

  function ease(t) { return t * t * (3 - 2 * t); }

  function angleAt(now) {
    var p = ((now % state.period) + state.period) % state.period / state.period;
    var v;
    if (p < 0.25) v = -ease(p / 0.25);
    else if (p < 0.5) v = -ease((0.5 - p) / 0.25);
    else if (p < 0.75) v = ease((p - 0.5) / 0.25);
    else v = ease((1 - p) / 0.25);
    return v * MAX_DEG * Math.PI / 180;
  }

  function renderNow() {
    if (!state.renderer || !state.scene || !state.camera) return;
    state.renderer.render(state.scene, state.camera);
  }

  function frame() {
    if (!state.running) return;
    try {
      var forced = global.__M3D_TEST_PHASE__;
      var angle;
      if (typeof forced === 'number' && isFinite(forced)) {
        angle = Math.max(-MAX_DEG, Math.min(MAX_DEG, forced)) * Math.PI / 180;
      } else if (state.reduced) {
        angle = 0;
      } else {
        angle = angleAt(performance.now());
      }
      if (state.root) state.root.rotation.y = angle;
      state.lastAngle = angle * 180 / Math.PI;
      global.__M3D_ANGLE__ = state.lastAngle;
      global.__M3D_PHASE__ = typeof forced === 'number' && isFinite(forced)
        ? (forced / (2 * MAX_DEG) + 0.5)
        : (((performance.now() % state.period) + state.period) % state.period) / state.period;
      renderNow();
    } catch (e) { /* 静默降级：单帧失败不影响页面 */ }
    state.raf = global.requestAnimationFrame(frame);
  }

  function start() {
    if (!state.mounted || !state.visible || state.running || document.hidden) return;
    state.running = true;
    state.raf = global.requestAnimationFrame(frame);
  }

  function stop() {
    state.running = false;
    if (state.raf) global.cancelAnimationFrame(state.raf);
    state.raf = 0;
  }

  function applySize() {
    if (!state.renderer || !state.canvas) return;
    var w = Math.max(1, Math.round(state.size));
    var h = Math.round(state.size * ASPECT_H * 100) / 100;
    var dpr = Math.min(global.devicePixelRatio || 1, 2);
    /* v0.16.66：尺寸未变不重复 setSize —— 每次调用都会重置 canvas 宽高属性与绘制缓冲 */
    if (state.lastW === w && state.lastH === h && state.lastDpr === dpr) return;
    state.lastW = w;
    state.lastH = h;
    state.lastDpr = dpr;
    state.renderer.setPixelRatio(dpr);
    state.renderer.setSize(w, h, false);
    state.canvas.style.width = w + 'px';
    state.canvas.style.height = h + 'px';
    if (state.camera) {
      state.camera.aspect = w / h;
      state.camera.updateProjectionMatrix();
    }
  }

  function onVisibility() {
    if (document.hidden) stop();
    else if (state.visible) { applySize(); start(); }
  }

  function onResize() { safe(applySize, null); }

  function cleanup() {
    stop();
    document.removeEventListener('visibilitychange', onVisibility);
    global.removeEventListener('resize', onResize);
    state.disposables.forEach(function (d) {
      safe(function () { if (d && d.dispose) d.dispose(); }, null);
    });
    state.disposables = [];
    safe(function () { if (state.renderer) state.renderer.dispose(); }, null);
    if (state.canvas && state.canvas.parentNode) {
      safe(function () { state.canvas.parentNode.removeChild(state.canvas); }, null);
    }
    state.renderer = state.scene = state.camera = state.root = null;
    state.canvas = state.host = null;
    state.lastW = 0;
    state.lastH = 0;
    state.lastDpr = 0;
    state.mounted = false;
  }

  var api = {
    isSupported: function () { return safe(isSupported, false); },

    mount: function (host, opts) {
      try {
        opts = opts || {};
        if (!host || !host.appendChild || !api.isSupported()) return api;
        if (state.mounted && state.canvas && state.host === host) return api;
        if (state.mounted) cleanup();

        var size = Number(opts.size);
        if (isFinite(size) && size > 0) state.size = size;
        var period = Number(opts.periodMs);
        if (isFinite(period) && period > 0) state.period = period;
        global.__M3D_PERIOD__ = state.period;

        state.reduced = !!(global.matchMedia &&
          global.matchMedia('(prefers-reduced-motion: reduce)').matches);

        var canvas = document.createElement('canvas');
        canvas.id = 'fab-mascot-3d';
        canvas.setAttribute('aria-hidden', 'true');
        canvas.style.cssText =
          'display:block;grid-area:1/1;width:' + Math.round(state.size) + 'px;height:' +
          Math.round(state.size * ASPECT_H * 100) / 100 + 'px;pointer-events:none;' +
          'user-select:none;z-index:1;';
        canvas.__m3dOwner = api;

        var renderer = new global.THREE.WebGLRenderer({
          canvas: canvas, alpha: true, antialias: true, premultipliedAlpha: true,
          preserveDrawingBuffer: true
        });
        renderer.setClearColor(0x000000, 0);
        if (renderer.outputColorSpace !== undefined) {
          renderer.outputColorSpace = global.THREE.SRGBColorSpace;
        }

        var built = buildScene();
        state.host = host;
        state.canvas = canvas;
        state.renderer = renderer;
        state.scene = built.scene;
        state.camera = built.camera;
        state.root = built.root;
        state.mounted = true;

        // 已在 host 里的同名 canvas（重复 mount / 外部残留）先移除，保证只有一个。
        safe(function () {
          var old = host.querySelector('#fab-mascot-3d');
          if (old && old !== canvas && old.parentNode) old.parentNode.removeChild(old);
        }, null);
        host.appendChild(canvas);
        applySize();

        document.addEventListener('visibilitychange', onVisibility);
        global.addEventListener('resize', onResize);
        if (!state.visible) canvas.style.display = 'none';
        renderNow();
        start();
      } catch (e) {
        safe(cleanup, null);
        state.supported = false;
      }
      return api;
    },

    setSize: function (px) {
      try {
        var n = Number(px);
        if (isFinite(n) && n > 0) {
          state.size = n;
          if (state.mounted) applySize();
        }
      } catch (e) {}
      return api;
    },

    setPeriod: function (ms) {
      try {
        var n = Number(ms);
        if (isFinite(n) && n > 0) {
          state.period = n;
          global.__M3D_PERIOD__ = n;
        }
      } catch (e) {}
      return api;
    },

    setVisible: function (on) {
      try {
        state.visible = !!on;
        if (state.canvas) state.canvas.style.display = state.visible ? '' : 'none';
        if (!state.visible) stop();
        else if (state.mounted) { applySize(); start(); }
      } catch (e) {}
      return api;
    },

    destroy: function () {
      try { cleanup(); } catch (e) {}
      return api;
    }
  };

  global.Mascot3D = api;
})(window);
