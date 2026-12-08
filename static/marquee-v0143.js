/* ============================================================
 * v0.15 · 全局临时通知跑马灯
 * ------------------------------------------------------------
 * 首页 / 登录页 / 注册页 / 管理后台共用这一份：
 *   1. 页面加载即请求 GET /api/notices/active_temp（公开接口，未登录也能取）；
 *   2. 有生效条目就在顶部渲染 #global-marquee：
 *      多条用「|」隔开；文案一屏放得下就静态显示一份（不克隆、不滚动，
 *      避免同屏出现两段相同文字），放不下才铺满并克隆做无缝循环；
 *   3. 到结束时间自动隐藏；隐藏时、服务器版本变化时、网络恢复时
 *      各触发一次全量数据刷新（页面自己暴露 window.__zhRefresh）；
 *   4. 每 60 秒再对一次时，后台改了通知不用刷新页面就能生效。
 *
 * v0.17.1（F11）· 顶部通知合并：
 *   原先「停服公告」是一条独立的白色胶囊（#service-notice），与黄条上下叠放
 *   共占 60px，用户反馈「占位置、不美观」。现在把它做成**内置常驻公告**，
 *   永远排在有效通知的最前面，跟着这条黄条一起滚动；即使后台接口挂了、
 *   或一条临时通知都没有，这条内置公告也照样显示（黄条常驻，不再隐藏）。
 *   注意：state.notices 只存后台下发的原始数据（到期/轮询逻辑依赖它），
 *   内置公告在 render() 里拼接，不污染后台数据结构。
 * ============================================================ */
(function () {
  "use strict";

  /* 内置常驻公告：不依赖任何接口，任何页面、任何登录态都会显示 */
  var BUILTIN_NOTICES = [
    { content: "《智汇账》暂停线上服务 · v0.17 预计 12/20 发布 · 客户端仍可离线使用 · 详情见公告页" }
  ];

  var POLL_MS = 60000;
  var DESKTOP_SPEED = 68;   // px / 秒
  var MOBILE_SPEED = 42;    // 手机慢一点，看得清
  var VERSION_KEY = "zh_app_version";

  var state = {
    notices: [],
    serverOffset: 0,
    hideTimer: 0,
    pollTimer: 0,
    refreshing: false,
    booted: false,
    emptyRefreshDone: false
  };

  function isMobile() {
    return window.matchMedia("(max-width: 640px)").matches;
  }

  function parseServerTime(text) {
    var value = String(text || "").trim().replace(" ", "T");
    if (!value) {
      return 0;
    }
    var stamp = Date.parse(value);
    return isNaN(stamp) ? 0 : stamp;
  }

  function ensureNode() {
    var node = document.getElementById("global-marquee");
    if (node) {
      // 模板里已静态注入；极端情况下（老模板缓存）缺 track 就补一个
      if (!node.querySelector(".global-marquee-track")) {
        var fallbackTrack = document.createElement("div");
        fallbackTrack.className = "global-marquee-track";
        node.appendChild(fallbackTrack);
      }
      return node;
    }
    node = document.createElement("div");
    node.id = "global-marquee";
    node.className = "global-marquee";
    node.setAttribute("role", "status");
    node.setAttribute("aria-live", "polite");
    node.hidden = true;

    var track = document.createElement("div");
    track.className = "global-marquee-track";
    node.appendChild(track);

    if (document.body) {
      document.body.insertBefore(node, document.body.firstChild);
    } else {
      document.addEventListener("DOMContentLoaded", function () {
        document.body.insertBefore(node, document.body.firstChild);
      });
    }
    return node;
  }

  /* ---------- 渲染 ---------- */

  /* 真正要显示的列表 = 内置常驻公告 + 后台下发通知（内置的永远排最前面） */
  function composeNotices(notices) {
    var list = BUILTIN_NOTICES.map(function (item) {
      return { content: item.content, builtin: true };
    });
    (notices || []).forEach(function (notice) {
      if (notice && notice.content) {
        list.push(notice);
      }
    });
    return list;
  }

  /* 每一组 = 所有生效通知 + 竖线分隔 + 组首/组尾的大段留白。
     留白放在 group 上而不是单条 item 上，复制多份做无缝循环时
     「上一组最后一句 → 下一组第一句」之间才不会黏在一起。 */
  function buildGroup(notices) {
    var group = document.createElement("span");
    group.className = "global-marquee-group";
    notices.forEach(function (notice, index) {
      if (index > 0) {
        var sep = document.createElement("span");
        sep.className = "global-marquee-sep";
        sep.textContent = "|";
        group.appendChild(sep);
      }
      var item = document.createElement("span");
      item.className = "global-marquee-item";
      item.textContent = notice.content;
      group.appendChild(item);
    });
    return group;
  }

  var STATIC_PADDING = 12;  // 静态单份时的左右留白（px）

  /* 量「纯文案宽度」：group 自带 0 56px（手机 0 32px）的左右留白，
     直接拿 rect.width 会把这部分算进去，短文案会被误判成「放不下」。 */
  function measureContentWidth(group) {
    var width = group.getBoundingClientRect().width;
    if (!width) {
      width = group.scrollWidth || 0;
    }
    var padding = 0;
    try {
      var style = window.getComputedStyle(group);
      if (style) {
        padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      }
    } catch (error) {
      padding = 0;
    }
    return Math.max(0, Math.round(width - padding));
  }

  /* 回到 CSS 基线（长文案滚动前，把静态模式塞的 inline 样式清干净） */
  function resetTrackLayout(track, group) {
    track.style.animation = "";
    track.style.animationDuration = "";
    track.style.margin = "";
    track.style.willChange = "";
    if (group) {
      group.style.padding = "";
    }
  }

  /* 短文案：一屏装得下 → 只渲染一份，不克隆、不滚动，静态居中 */
  function renderStatic(track, group) {
    group.style.padding = "0 " + STATIC_PADDING + "px";
    track.style.animation = "none";   // 干掉 CSS 里的 animation-name
    track.style.animationDuration = "";
    track.style.margin = "0 auto";    // 容器 flex 下等价于水平居中
    track.style.willChange = "auto";  // 不滚动就不占合成层
    applyPlayState();
  }

  function render(notices) {
    var node = ensureNode();
    var track = node.querySelector(".global-marquee-track");
    if (!track) {
      return;
    }
    // 内置常驻公告永远在场：有后台通知就接在后面，没通知也照样显示
    notices = composeNotices(notices);
    track.textContent = "";

    // 必须先显示再量宽度：#global-marquee[hidden] 是 display:none，
    // 隐藏状态下 scrollWidth 恒为 0，量不到就直接退化了。
    node.hidden = false;
    document.body.classList.add("has-global-marquee");

    // 先铺一份，量出这一组到底有多宽
    var firstGroup = buildGroup(notices);
    track.appendChild(firstGroup);
    resetTrackLayout(track, null);

    var viewport = node.clientWidth || window.innerWidth || 360;
    var contentWidth = measureContentWidth(firstGroup);
    if (!contentWidth) {
      hide();
      return;
    }

    // ① 短文案：一屏放得下 → 同屏只留一份，不克隆、不滚动
    if (contentWidth <= viewport) {
      renderStatic(track, firstGroup);
      return;
    }

    // ② 长文案：必须滚动 → 先铺满一屏，再整份克隆做无缝循环
    var groupWidth = firstGroup.getBoundingClientRect().width || track.scrollWidth;
    if (!groupWidth) {
      hide();
      return;
    }
    // 内容偏短时多铺几份，保证滚起来不会留一大片空白
    var copies = Math.max(1, Math.ceil(viewport / groupWidth));
    if (copies > 8) {
      copies = 8;
    }
    var placed = 1;
    while (placed < copies) {
      var extra = buildGroup(notices);
      extra.setAttribute("aria-hidden", "true");  // 重复内容不重复朗读
      track.appendChild(extra);
      placed += 1;
    }

    // 再整份复制一次：translateX(-50%) 正好回到同一个起点，无缝衔接
    var originals = Array.prototype.slice.call(track.childNodes);
    originals.forEach(function (child) {
      var copy = child.cloneNode(true);
      copy.setAttribute("aria-hidden", "true");
      track.appendChild(copy);
    });

    var speed = isMobile() ? MOBILE_SPEED : DESKTOP_SPEED;
    var distance = track.scrollWidth / 2;
    var duration = Math.max(8, Math.round(distance / speed));

    track.style.animation = "none";
    void track.offsetWidth;  // 强制回流，让动画从头开始
    track.style.animation = "";
    track.style.animationDuration = duration + "s";
    applyPlayState();
  }

  function hide() {
    var node = document.getElementById("global-marquee");
    if (node) {
      node.hidden = true;
    }
    document.body.classList.remove("has-global-marquee");
  }

  /* ---------- 不可见就停摆 ---------- */

  /* 容器真的看得见吗：切到后台标签、hidden 属性、display:none / 零尺寸都算不可见 */
  function isMarqueeVisible() {
    if (document.visibilityState === "hidden") {
      return false;
    }
    var node = document.getElementById("global-marquee");
    if (!node || node.hidden) {
      return false;
    }
    var rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /* 不可见时暂停滚动动画，回来继续跑（CSS 动画交给合成器，暂停即零开销） */
  function applyPlayState() {
    var node = document.getElementById("global-marquee");
    if (!node) {
      return;
    }
    var track = node.querySelector(".global-marquee-track");
    if (!track) {
      return;
    }
    track.style.animationPlayState = isMarqueeVisible() ? "running" : "paused";
  }

  /* 后台标签不轮询接口；回到前台立刻补一次，保证通知不过期也不白跑请求。
     注意：只跟页面可见性联动——跑马灯自身 hidden（当前没通知）时必须继续
     轮询，否则新通知永远起不来。 */
  function startPoll() {
    if (state.pollTimer || document.visibilityState === "hidden") {
      return;
    }
    state.pollTimer = window.setInterval(load, POLL_MS);
  }

  function stopPoll() {
    if (!state.pollTimer) {
      return;
    }
    window.clearInterval(state.pollTimer);
    state.pollTimer = 0;
  }

  /* ---------- 刷新联动 ---------- */

  function notifyDataRefresh(reason) {
    if (state.refreshing) {
      return;
    }
    state.refreshing = true;
    window.setTimeout(function () {
      state.refreshing = false;
    }, 5000);

    // 首页 / 登录后的看板：script.js 暴露的一次性全量刷新
    if (typeof window.__zhRefresh === "function") {
      try {
        window.__zhRefresh(reason);
      } catch (error) {
        // 刷新失败不影响跑马灯本身
      }
    }
    // 管理后台 / 其它模块可以监听这个事件重拉自己的面板
    try {
      document.dispatchEvent(new CustomEvent("zh:data-refresh", { detail: { reason: reason } }));
    } catch (error) {
      // 老浏览器没有 CustomEvent 构造器时忽略
    }
  }

  function checkVersion(version) {
    if (!version) {
      return;
    }
    var last = "";
    try {
      last = window.sessionStorage.getItem(VERSION_KEY) || "";
      window.sessionStorage.setItem(VERSION_KEY, version);
    } catch (error) {
      return;
    }
    if (last && last !== version) {
      notifyDataRefresh("version");
    }
  }

  /* ---------- 数据 ---------- */

  function scheduleExpiry(notices) {
    window.clearTimeout(state.hideTimer);
    var now = Date.now() + state.serverOffset;
    var next = 0;
    notices.forEach(function (notice) {
      var end = parseServerTime(notice.end_time);
      if (end && end > now && (!next || end < next)) {
        next = end;
      }
    });
    if (!next) {
      return;
    }
    var delay = Math.min(Math.max(next - now + 1500, 1000), 2147000000);
    state.hideTimer = window.setTimeout(function () {
      load();
    }, delay);
  }

  function apply(data) {
    var notices = (data && data.notices) || [];
    var hadNotices = state.notices.length > 0;
    state.notices = notices;
    if (data && data.server_time) {
      var serverStamp = parseServerTime(data.server_time);
      if (serverStamp) {
        state.serverOffset = serverStamp - Date.now();
      }
    }
    checkVersion(data && data.version);

    if (!notices.length) {
      // v0.17.1（F11）：后台没有生效的临时通知时，黄条不再整条藏起来——
      // 里面还有内置常驻公告要显示，所以这里改成「只渲染内置公告」。
      window.clearTimeout(state.hideTimer);
      render([]);
      // 「一旦获取不到生效的通知」就补一次全量刷新：
      //   * 由有变无（维护结束）→ 用户在离线期间盯着的旧数据要重拉；
      //   * 首屏本来就没有通知 → 同样对齐一次服务端最新账本。
      // 用 emptyRefreshDone 保证「一次」，恢复播放时复位，下次结束还能再刷。
      if (hadNotices || !state.emptyRefreshDone) {
        state.emptyRefreshDone = true;
        notifyDataRefresh(hadNotices ? "marquee-ended" : "marquee-empty");
      }
      return;
    }
    state.emptyRefreshDone = false;
    render(notices);
    scheduleExpiry(notices);
  }

  function load() {
    return fetch("/api/notices/active_temp", {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      cache: "no-store"
    })
      .then(function (response) {
        if (!response.ok) {
          throw new Error("HTTP " + response.status);
        }
        return response.json();
      })
      .then(apply)
      .catch(function () {
        // 接口挂了就保持现状，下一轮再试；不要把跑马灯抖没
      });
  }

  /* ---------- 启动 ---------- */

  function boot() {
    if (state.booted) {
      return;
    }
    state.booted = true;
    ensureNode();
    // 先把内置常驻公告画出来（不等接口），避免首屏出现「黄条迟迟不出现」的空档
    render([]);
    load();
    startPoll();

    // 切后台就停轮询 + 停动画，回前台补一次数据再继续
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") {
        stopPoll();
        applyPlayState();
        return;
      }
      startPoll();
      load();
      applyPlayState();
    });

    // 容器的 hidden / class 变化（有通知 ↔ 没通知）同步暂停或恢复动画
    var marqueeNode = document.getElementById("global-marquee");
    if (marqueeNode && window.MutationObserver) {
      new MutationObserver(applyPlayState).observe(marqueeNode, {
        attributes: true,
        attributeFilter: ["hidden", "class", "style"]
      });
    }
    window.addEventListener("resize", applyPlayState);

    // 网络恢复：纯在线系统，没有本地待同步账单，直接拉一次最新数据
    window.addEventListener("online", function () {
      load();
      notifyDataRefresh("online");
    });

    // 手机 / 桌面切换时重新量宽度，滚动速度跟着变
    var query = window.matchMedia("(max-width: 640px)");
    var onChange = function () {
      // 内置公告常驻，任何情况下都要重量一次宽度（手机/桌面滚动速度不同）
      render(state.notices);
    };
    if (query.addEventListener) {
      query.addEventListener("change", onChange);
    } else if (query.addListener) {
      query.addListener(onChange);
    }
  }

  window.zhMarqueeRefresh = load;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();