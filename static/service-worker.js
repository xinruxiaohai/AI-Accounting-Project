/* 智汇账 · Service Worker（v0.15）
 *
 * 目标：装到桌面后是真正的全屏独立窗口，断网也能打开完整界面。
 * 策略：
 *   - 页面导航：network-first，请求失败回退缓存的首页（离线打开还能看上次的看板）
 *   - 静态资源：stale-while-revalidate，先用缓存秒开，后台顺手更新
 *   - /api/ 与后台页面：完全不缓存，避免把旧余额当成新数据
 *
 * v0.15.0 修复：预缓存清单原先只列了不带版本号的 /static/style.css 等裸路径，
 * 而模板实际请求的是 ?v=... 的带参 URL，于是「添加到桌面」后首次离线打开
 * 样式与 auth/charts/invest 三个脚本全部落空、只剩一个空壳页面。
 * 现在按模板真实 URL 精确预缓存，并同步 bump CACHE_NAME 与模板 ?v=。
 */
const CACHE_NAME = "ai-accounting-v0.16.27.1";
const CACHE_PREFIX = "ai-accounting-";
const ASSET_VERSION = "0.16.27.1";
const PRECACHE_URLS = [
  "/",
  "/manifest.json",
  "/manifest.json?v=" + ASSET_VERSION,
  "/static/style.css",
  "/static/style.css?v=" + ASSET_VERSION,
  "/static/v0142.css",
  "/static/v0142.css?v=" + ASSET_VERSION,
  "/static/v0143.css",
  "/static/v0143.css?v=" + ASSET_VERSION,
  // v0.15：手机号绑定弹窗 / 找回密码弹窗的磨砂样式
  "/static/v01432.css",
  "/static/v01432.css?v=" + ASSET_VERSION,
  // v0.15：移动端 UI 优化末尾覆盖层（头像入口 / 筛选折叠 / 暖色强调）
  "/static/v01435.css",
  "/static/v01435.css?v=" + ASSET_VERSION,
  // v0.15.4：设置弹窗定尺 + 最近登录设备列表样式
  "/static/settings-v0152.css?v=" + ASSET_VERSION,
  "/static/marquee-v0143.js?v=" + ASSET_VERSION,
  "/static/admin-v0142.js?v=" + ASSET_VERSION,
  "/static/user-feedback-v0142.js?v=" + ASSET_VERSION,
  // v0.15.4：设置页「最近登录设备」面板
  "/static/login-devices-v0154.js?v=" + ASSET_VERSION,
  // v0.15.4：移动端资产页搜索浮层
  "/static/mobile-assets-v0154.js?v=" + ASSET_VERSION,
  "/static/script.js",
  "/static/script.js?v=" + ASSET_VERSION,
  "/static/auth-v012.js?v=" + ASSET_VERSION,
  "/static/access-guard.js?v=" + ASSET_VERSION,
  "/static/charts-v013.js?v=" + ASSET_VERSION,
  "/static/invest-v0133.js?v=" + ASSET_VERSION,
  "/static/vendor/bootstrap.min.css",
  "/static/vendor/bootstrap.bundle.min.js",
  "/static/vendor/math.min.js",
  "/static/vendor/echarts.min.js",
  "/static/vendor/sortable.min.js",
  "/static/images/logo-main.png",
  "/static/images/logo-main.png?v=" + ASSET_VERSION,
  // v0.16 木桶补短板：标签 / 预算 / 分账 / 分期 / 合并 / 首页卡片自定义
  "/static/mutong-v0156.css?v=" + ASSET_VERSION,
  "/static/mutong-v0156.js?v=" + ASSET_VERSION,
  // v0.16.27.1：语音输入 + 气泡打字视觉 + 高级看板（独立资源，不改版本号）
  "/static/voice-v017.css?v=" + ASSET_VERSION,
  "/static/voice-v017.js?v=" + ASSET_VERSION,
  "/static/dashboard-v017.css?v=" + ASSET_VERSION,
  "/static/dashboard-v017.js?v=" + ASSET_VERSION,
  "/static/ai-prefs-v019.js?v=" + ASSET_VERSION,
  // v0.16.27.1：金额数字字体（Barlow，OFL 开源），离线也要保持同款观感
  "/static/fonts/Barlow-400.woff2?v=" + ASSET_VERSION,
  "/static/fonts/Barlow-600.woff2?v=" + ASSET_VERSION,
  "/static/fonts/Barlow-700.woff2?v=" + ASSET_VERSION,
  // v0.16.27.1：我的专属月度结单（F10 独立资源）+ 导出用 html2canvas（本地 vendor）
  "/static/monthly-report-v020.css?v=" + ASSET_VERSION,
  "/static/monthly-report-v020.js?v=" + ASSET_VERSION,
  "/static/vendor/html2canvas.min.js?v=" + ASSET_VERSION,
  // v0.16.27.1：卡片封面系统（C1，官方封面 + 自定义上传）
  "/static/cover-picker-v023.css?v=" + ASSET_VERSION,
  "/static/cover-picker-v023.js?v=" + ASSET_VERSION,
  // v0.24（D1）：资产明细浮层（只加预缓存路径，不 bump 版本号）
  "/static/asset-detail-v024.css?v=" + ASSET_VERSION,
  "/static/asset-detail-v024.js?v=" + ASSET_VERSION,
  // v0.16.27.1：黄金每日金价（A2，独立资源，只加预缓存路径，不 bump 版本号）
  "/static/gold-v024.css?v=" + ASSET_VERSION,
  "/static/gold-v024.js?v=" + ASSET_VERSION,
  // v0.16.27.1（B2）：订阅管理（自动扣款 + 扣款前 5 天提醒），只加路径不 bump 版本号
  "/static/subscription-v024.css?v=" + ASSET_VERSION,
  "/static/subscription-v024.js?v=" + ASSET_VERSION,
  // v0.16.27.1（C2）：日程提醒 + 农历换算库（只加预缓存路径，不 bump 版本号）
  "/static/schedule-v024.css?v=" + ASSET_VERSION,
  "/static/schedule-v024.js?v=" + ASSET_VERSION,
  "/static/vendor/lunar-calendar.min.js?v=" + ASSET_VERSION,
  // v0.16.27.1（E1）：账户管理 / 三类型账户表单（只加预缓存路径，不 bump 版本号）
  "/static/account-manager-v024.css?v=" + ASSET_VERSION,
  "/static/account-manager-v024.js?v=" + ASSET_VERSION,
  // v0.16.27.1（I1）：投资收益（入口卡 + 收益小窗口，只加预缓存路径，不 bump 版本号）
  "/static/invest-return-v024.css?v=" + ASSET_VERSION,
  "/static/invest-return-v024.js?v=" + ASSET_VERSION,
  // v0.16.27.1（M1）：手机端布局重排。
  // ⚠️ 必须写字面量 ?v=0.16.27.1，与 templates/index.html 的引用完全一致；
  //    用 ASSET_VERSION（当前 0.16.27.1）拼出来的 URL 与模板请求不同 → 预缓存永不命中，
  //    PWA 离线会缺这个样式（v0.15.0 踩过同一个坑）。主控 bump 版本号时这行要一起改。
  "/static/mobile-layout-v025.css?v=0.16.27.1",
  // v0.16.27.1（W1）：卡片视觉修复（只加预缓存路径，不 bump 版本号）。
  // 注意：模板请求的是 ?v=0.16.27.1，与 ASSET_VERSION(0.16.27.1) 不同，
  // 用 ASSET_VERSION 拼出来的 URL 永不命中预缓存，故这里写字面量对齐模板。
  "/static/card-visual-fix-v025.css?v=0.16.27.1",
  // v0.16.27.1（S1）：日历格农历 / 节日叠加层（只加预缓存路径，不 bump 版本号）。
  // 同样写字面量 ?v=0.16.27.1，与 templates/index.html 的引用逐字一致。
  "/static/calendar-lunar-v025.css?v=0.16.27.1",
  "/static/calendar-lunar-v025.js?v=0.16.27.1",
  // v0.16.27.1（D2）：多币种适配层。必须写字面量 ?v=0.16.27.1，与 templates/index.html 逐字符相同。
  "/static/currency-v027.css?v=0.16.27.1",
  "/static/currency-v027.js?v=0.16.27.1",
  // v0.16.27.1（P1b）：我的页顶部账户概览。字面量 ?v=0.16.27.1 与模板引用逐字符一致。
  "/static/profile-hero-v027.css?v=0.16.27.1",
  "/static/profile-hero-v027.js?v=0.16.27.1",
  // v0.16.27.1（Q1）：手机端导航 / 日历独立页 / 账户详情页视觉（字面量 ?v=0.16.27.1，与模板逐字符相同）
  "/static/account-detail-v027.css?v=0.16.27.1",
  "/static/calendar-page-v027.css?v=0.16.27.1",
  "/static/mobile-nav-v027.js?v=0.16.27.1"
];

self.addEventListener("install", function (event) {
  event.waitUntil(
    // 版本串退回旧值时浏览器里可能残留同名旧缓存，install 先删同名缓存再重建，
    // 避免强刷后仍拿到上一轮旧 CSS / JS。
    caches.delete(CACHE_NAME)
      .then(function () { return caches.open(CACHE_NAME); })
      .then(function (cache) {
        // 逐个 add：某一个文件 404 不应该让整个安装失败
        return Promise.all(
          PRECACHE_URLS.map(function (url) {
            return cache.add(new Request(url, { cache: "reload" })).catch(function () {});
          })
        );
      }).then(function () {
        return self.skipWaiting();
      })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      // 清掉所有旧版本缓存，保证升级后不会继续命中上一版的旧 style.css / script.js
      return Promise.all(
        keys
          .filter(function (key) {
            return key.indexOf(CACHE_PREFIX) === 0 && key !== CACHE_NAME;
          })
          .map(function (key) {
            return caches.delete(key);
          })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

// 新版本发布后，页面可主动 postMessage({type:"SKIP_WAITING"}) 让独立窗口立刻吃到新资源，
// 不必等所有已打开的 PWA 窗口都关掉。
self.addEventListener("message", function (event) {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", function (event) {
  const request = event.request;
  if (request.method !== "GET") {
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  // 接口、健康检查、开发者后台：永远走网络，不缓存
  if (
    url.pathname.indexOf("/api/") === 0 ||
    url.pathname === "/health" ||
    url.pathname === "/admin"
  ) {
    return;
  }

  // 页面：先网络，断网再回退首页缓存
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then(function (response) {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then(function (cache) {
              cache.put("/", copy);
            }).catch(function () {});
          }
          return response;
        })
        .catch(function () {
          return caches.match("/").then(function (cached) {
            return cached || caches.match(request);
          });
        })
    );
    return;
  }

  // 静态资源：缓存优先，后台更新
  event.respondWith(
    caches.match(request).then(function (cached) {
      const network = fetch(request)
        .then(function (response) {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then(function (cache) {
              cache.put(request, copy);
            }).catch(function () {});
          }
          return response;
        })
        .catch(function () {
          return cached;
        });
      return cached || network;
    })
  );
});
