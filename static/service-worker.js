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
const CACHE_NAME = "ai-accounting-v0.16.63";
const CACHE_PREFIX = "ai-accounting-";
const ASSET_VERSION = "0.16.63";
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
  "/static/action-controls.css?v=0.16.63",
  "/static/overview-water.css?v=0.16.63",
  "/static/mobile-assets-v0154.js?v=0.16.63&ui=nav4",
  "/static/record-keypad-v031.js?v=0.16.63&ui=entry-options-01661",
  "/static/script.js",
  "/static/script.js?v=" + ASSET_VERSION,
  "/static/auth-v012.js?v=" + ASSET_VERSION + "-mobile2",
  "/static/mobile-finish.css?v=2",
  "/static/home-assets-refresh.css?v=4",
  "/static/ledger-review.css?v=5",
  "/static/surface-refinement.css?v=1",
  "/static/chat-polish.css?v=2",
  "/static/onboarding-v036.js?v=" + ASSET_VERSION + "-notice1",
  "/static/script.js?v=" + ASSET_VERSION + "&ui=release-01658",
  "/static/settings-layout-preview.css?v=3",
  "/static/profile-launcher.css?v=1",
  "/static/about-version.js?v=1",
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
  // v0.16.31：语音输入 + 气泡打字视觉 + 高级看板（独立资源，不改版本号）
  "/static/voice-v017.css?v=" + ASSET_VERSION,
  "/static/voice-v017.js?v=" + ASSET_VERSION,
  "/static/dashboard-v017.css?v=" + ASSET_VERSION,
  "/static/dashboard-v017.js?v=" + ASSET_VERSION,
  "/static/ai-prefs-v019.js?v=" + ASSET_VERSION,
  // v0.16.31：金额数字字体（Barlow，OFL 开源），离线也要保持同款观感
  "/static/fonts/Barlow-400.woff2?v=" + ASSET_VERSION,
  "/static/fonts/Barlow-600.woff2?v=" + ASSET_VERSION,
  "/static/fonts/Barlow-700.woff2?v=" + ASSET_VERSION,
  // v0.16.31：我的专属月度结单（F10 独立资源）+ 导出用 html2canvas（本地 vendor）
  "/static/monthly-report-v020.css?v=" + ASSET_VERSION,
  "/static/monthly-report-v020.js?v=" + ASSET_VERSION,
  "/static/vendor/html2canvas.min.js?v=" + ASSET_VERSION,
  // v0.16.31：卡片封面系统（C1，官方封面 + 自定义上传）
  "/static/cover-picker-v023.css?v=" + ASSET_VERSION,
  "/static/cover-picker-v023.js?v=" + ASSET_VERSION,
  // v0.24（D1）：资产明细浮层（只加预缓存路径，不 bump 版本号）
  "/static/asset-detail-v024.css?v=" + ASSET_VERSION,
  "/static/asset-detail-v024.js?v=" + ASSET_VERSION,
  // v0.16.31：黄金每日金价（A2，独立资源，只加预缓存路径，不 bump 版本号）
  "/static/gold-v024.css?v=" + ASSET_VERSION,
  "/static/gold-v024.js?v=" + ASSET_VERSION,
  // v0.16.31（B2）：订阅管理（自动扣款 + 扣款前 5 天提醒），只加路径不 bump 版本号
  "/static/subscription-v024.css?v=" + ASSET_VERSION,
  "/static/subscription-v024.js?v=" + ASSET_VERSION,
  // v0.16.31（C2）：日程提醒 + 农历换算库（只加预缓存路径，不 bump 版本号）
  "/static/schedule-v024.css?v=" + ASSET_VERSION,
  "/static/schedule-v024.js?v=" + ASSET_VERSION,
  "/static/vendor/lunar-calendar.min.js?v=" + ASSET_VERSION,
  // v0.16.31（E1）：账户管理 / 三类型账户表单（只加预缓存路径，不 bump 版本号）
  "/static/account-manager-v024.css?v=" + ASSET_VERSION,
  "/static/account-manager-v024.js?v=" + ASSET_VERSION,
  // v0.16.31（I1）：投资收益（入口卡 + 收益小窗口，只加预缓存路径，不 bump 版本号）
  "/static/invest-return-v024.css?v=" + ASSET_VERSION,
  "/static/invest-return-v024.js?v=" + ASSET_VERSION,
  // 响应式布局、日历和移动记账。版本参数与首页模板保持一致。
  "/static/mobile-layout-v025.css?v=" + ASSET_VERSION,
  "/static/card-visual-fix-v025.css?v=" + ASSET_VERSION,
  "/static/calendar-lunar-v026.css?v=" + ASSET_VERSION,
  "/static/calendar-lunar-v026.js?v=" + ASSET_VERSION,
  "/static/currency-v027.css?v=" + ASSET_VERSION,
  "/static/currency-v027.js?v=" + ASSET_VERSION,
  "/static/profile-hero-v027.css?v=" + ASSET_VERSION,
  "/static/profile-hero-v027.js?v=" + ASSET_VERSION,
  "/static/account-detail-v027.css?v=" + ASSET_VERSION,
  "/static/calendar-page-v027.css?v=" + ASSET_VERSION,
  "/static/mobile-nav-v027.js?v=" + ASSET_VERSION,
  "/static/record-keypad-v031.css?v=" + ASSET_VERSION,
  "/static/record-keypad-v031.js?v=" + ASSET_VERSION,
  // v0.16.33（B4）：补齐模板已引用但此前漏配的 21 个 /static 资源。
  // 这些 URL 与 templates/index.html 逐字符一致（含 ?v=），否则离线冷启动命中不到。
  "/static/v0151-theme.css?v=" + ASSET_VERSION,
  "/static/entity-icons-v0152.css?v=" + ASSET_VERSION,
  "/static/mobile-stack-v0152.css?v=" + ASSET_VERSION,
  "/static/mobile-stack-v0152.js?v=" + ASSET_VERSION,
  "/static/photo-picker.css?v=" + ASSET_VERSION,
  "/static/photo-picker.js?v=" + ASSET_VERSION,
  "/static/foreign-currency-v028.css?v=" + ASSET_VERSION,
  "/static/foreign-currency-v028.js?v=" + ASSET_VERSION,
  "/static/hero-cover-v028.css?v=" + ASSET_VERSION,
  "/static/profile-settings-v028.css?v=" + ASSET_VERSION,
  "/static/chart-compact-v029.css?v=" + ASSET_VERSION,
  "/static/touch-target-v031.css?v=" + ASSET_VERSION,
  "/static/touch-extra-v031.css?v=" + ASSET_VERSION,
  "/static/zhz-subpage-v031.css?v=" + ASSET_VERSION,
  "/static/zhz-subpage-v031.js?v=" + ASSET_VERSION,
  "/static/subpage-cards-v031.css?v=" + ASSET_VERSION,
  "/static/subpage-cards-v031.js?v=" + ASSET_VERSION,
  "/static/fab-stack-v031.css?v=" + ASSET_VERSION,
  "/static/fab-stack-v031.js?v=" + ASSET_VERSION,
  "/static/account-page-v031.css?v=" + ASSET_VERSION,
  "/static/account-page-v031.js?v=" + ASSET_VERSION,
  // v0.16.34.13：商业级 UI 统一层（最后加载的增量覆盖层）
  "/static/ui-v032.css?v=" + ASSET_VERSION
  // 体积权衡（B4 实测）：/static/three.min.js = 669,884 B（≈654 KiB），是本批唯一的重量级；
  // 与 mascot3d.js（19,924 B）合计 689,808 B ≈ 674 KiB，占「本批资源总量」的 68%。
  // 加入后预缓存清单体积将从 8.53 MiB 涨到 9.19 MiB（+674 KiB，+7.9%）——虽未越过 800 KiB
  // 判定线，但 script.js 的 mascot3dShouldShow() 当前永久 return false（F7 定稿），
  // 3D 画布本就不显示，为一处不显示的渲染器付 674 KiB 首装成本不划算。
  // 故 three.min.js 与 mascot3d.js 都不进预缓存清单：3D 吉祥物按需运行时缓存，
  // 离线走 2D 兜底（script.js 的 mascotSvgHtml，FAB / 气泡头像 / 聊天头像共用）。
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
