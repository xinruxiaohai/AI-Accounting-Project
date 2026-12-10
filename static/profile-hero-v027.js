/* v0.16.27（P1b）我的页顶部账户概览卡 —— 纯增量脚本。
 * 数据源：window.dshAuth.user()（与 auth-v012.js 同一份本地会话）、
 *         #profile-nickname / #profile-uid（auth-v012.js 已填的同一用户）、
 *         GET /api/accounts/net-worth（accountCount + totalCNY）。
 * 不改 script.js / style.css；桌面端只替换原四槽位文案，不新增可见盒。
 */
(function () {
  "use strict";

  var MOBILE = window.matchMedia ? window.matchMedia("(max-width: 768px)") : null;
  var nameEl = document.getElementById("p1b-profile-name");
  var uidEl = document.getElementById("p1b-profile-uid");
  var uidTextEl = document.getElementById("p1b-profile-uid-text");
  var metaEl = document.getElementById("p1b-profile-meta");
  var netEl = document.getElementById("p1b-profile-networth");
  var panelEl = document.querySelector("#page-profile .profile-grid > .panel.profile-card");
  var avatarEl = panelEl ? panelEl.querySelector(".profile-avatar") : null;
  if (!nameEl || !uidEl || !netEl || !panelEl) { return; }

  var lastUserKey = "";
  var lastUid = "";
  var netTries = 0;
  var netDone = false;

  function auth() {
    try {
      return (window.dshAuth && typeof window.dshAuth.user === "function" && window.dshAuth.user()) || null;
    } catch (e) { return null; }
  }

  function token() {
    try {
      return (window.dshAuth && typeof window.dshAuth.token === "function" && window.dshAuth.token()) || "";
    } catch (e) { return ""; }
  }

  function displayName(user) {
    var nick = (user && user.nickname) ? String(user.nickname) : "";
    if (!nick && user && user.email) { nick = String(user.email).split("@")[0]; }
    return nick || "智汇账";
  }

  function modalText(id) {
    var el = document.getElementById(id);
    return el ? String(el.textContent || "").trim() : "";
  }

  function uidOf(user) {
    var fromModal = modalText("profile-uid");
    if (/^\d+$/.test(fromModal)) { return fromModal; }
    var id = user && user.id;
    return (id === undefined || id === null || id === "") ? "—" : String(id);
  }

  function initialOf(user) {
    var text = displayName(user).trim();
    return (text ? text.slice(0, 1) : "A").toUpperCase();
  }

  function avatarUrlOf(user) {
    var raw = user && user.avatar ? String(user.avatar) : "";
    if (!raw) { return ""; }
    if (/^https?:\/\//i.test(raw) || raw.charAt(0) === "/") { return raw; }
    return "/" + raw.replace(/^\.\//, "");
  }

  function cssUrl(url) {
    return 'url("' + String(url).replace(/"/g, "%22").replace(/\)/g, "%29") + '")';
  }

  function letterAvatar(letter) {
    var safe = String(letter).replace(/[<>&"']/g, "");
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 72 72">' +
      '<rect width="72" height="72" rx="36" fill="#D97706"/>' +
      '<text x="36" y="47" text-anchor="middle" font-size="30" font-family="sans-serif" fill="#FFFFFF">' +
      safe + "</text></svg>";
    return 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")';
  }

  function money(value, code) {
    var num = Number(value);
    if (!isFinite(num)) { num = 0; }
    var symbol = "¥";
    try {
      var cur = String(code || "CNY");
      if (cur !== "CNY" && window.__curV027 && typeof window.__curV027.meta === "function") {
        symbol = window.__curV027.meta(cur).symbol || (cur + " ");
      }
    } catch (e) { /* 元数据未就绪时保持 ¥ 兜底 */ }
    try {
      return symbol + num.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    } catch (e) {
      return symbol + num.toFixed(2);
    }
  }

  function isMobile() {
    return MOBILE ? MOBILE.matches : (window.innerWidth <= 768);
  }

  function syncViewport() {
    // 桌面端保持原 DOM：hidden 属性不会改变任何盒模型；手机端才放出第三行。
    if (!metaEl) { return; }
    if (isMobile()) { metaEl.removeAttribute("hidden"); }
    else { metaEl.setAttribute("hidden", ""); }
  }

  function applyUser(force) {
    var user = auth() || {};
    var name = displayName(user);
    var uid = uidOf(user);
    var key = name + "|" + uid + "|" + (user.avatar || "");
    if (!force && key === lastUserKey) { return; }
    lastUserKey = key;
    lastUid = uid;

    nameEl.textContent = name;
    if (uidTextEl) { uidTextEl.textContent = "UID " + uid + " · 点击复制"; }
    uidEl.setAttribute("title", "点击复制 UID " + uid);
    uidEl.setAttribute("aria-label", "点击复制 UID " + uid);

    var letter = initialOf(user);
    var url = avatarUrlOf(user);
    if (avatarEl) {
      if (url) {
        avatarEl.textContent = "";
        avatarEl.style.backgroundImage = cssUrl(url);
        avatarEl.style.backgroundSize = "cover";
        avatarEl.style.backgroundPosition = "center";
      } else {
        avatarEl.style.backgroundImage = "";
        avatarEl.style.backgroundSize = "";
        avatarEl.style.backgroundPosition = "";
        avatarEl.textContent = letter;
      }
    }
    // 手机端 72px 白圆用的是 M1 的 --m1-icon；这里只换它引用的图片变量。
    panelEl.style.setProperty("--p1b-avatar-icon", url ? cssUrl(url) : letterAvatar(letter));
    // 有真实头像时让 ::before 用 cover 铺满 72px 圆；无头像时保持 44px 字母/书本图标。
    panelEl.classList.toggle("p1b-has-avatar", !!url);
    window.__p1bProfile = window.__p1bProfile || {};
    window.__p1bProfile.name = name;
    window.__p1bProfile.uid = uid;
  }

  function applyNet() {
    var headers = { Accept: "application/json" };
    var tk = token();
    if (tk) { headers.Authorization = "Bearer " + tk; }
    fetch("/api/accounts/net-worth", { headers: headers, credentials: "same-origin" })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (data) {
        if (!data || !data.ok) { throw new Error("net-worth unavailable"); }
        var count = Number(data.accountCount);
        var total = Number(data.totalCNY !== undefined && data.totalCNY !== null ? data.totalCNY : data.netWorth);
        var code = String(data.currency || "CNY");
        var text = (isFinite(count) ? count : 0) + " 个账户 · 净资产 " + money(total, code);
        netEl.textContent = text;
        if (metaEl) { metaEl.textContent = text; }
        netDone = true;
        window.__p1bProfile = window.__p1bProfile || {};
        window.__p1bProfile.accountCount = data.accountCount;
        window.__p1bProfile.totalCNY = data.totalCNY;
        window.__p1bProfile.netWorth = data.netWorth;
        window.__p1bProfile.text = text;
      })
      .catch(function () {
        netTries += 1;
        if (!netDone && netTries < 3) {
          setTimeout(applyNet, 1200 * netTries);
        } else if (!netDone) {
          netEl.textContent = "账户信息暂不可用";
          if (metaEl) { metaEl.textContent = "账户信息暂不可用"; }
        }
      });
  }

  function legacyCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  function copyUid() {
    var text = lastUid && lastUid !== "—" ? lastUid : modalText("profile-uid");
    if (!text || text === "—") { return Promise.resolve(false); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () {
        return legacyCopy(text);
      });
    }
    return Promise.resolve(legacyCopy(text));
  }

  function onCopy() {
    copyUid().then(function (ok) {
      if (typeof window.toast === "function") {
        window.toast(ok ? "UID 已复制" : "复制失败，请手动选择", ok ? "success" : "error");
      }
      window.__p1bProfile = window.__p1bProfile || {};
      window.__p1bProfile.lastCopy = ok ? "ok" : "fail";
    });
  }

  uidEl.addEventListener("click", onCopy);
  uidEl.addEventListener("keydown", function (event) {
    if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
      event.preventDefault();
      onCopy();
    }
  });

  if (MOBILE && MOBILE.addEventListener) { MOBILE.addEventListener("change", syncViewport); }
  else if (MOBILE && MOBILE.addListener) { MOBILE.addListener(syncViewport); }
  window.addEventListener("resize", syncViewport, { passive: true });

  applyUser();
  syncViewport();
  applyNet();

  // auth-v012.js 的 /api/auth/me 异步回填昵称/UID，跟随重绘直到稳定或 12 秒。
  var ticks = 0;
  var timer = setInterval(function () {
    ticks += 1;
    applyUser();
    syncViewport();
    if (ticks >= 24 || (netDone && lastUid && lastUid !== "—" && nameEl.textContent !== "我的账本")) {
      clearInterval(timer);
    }
  }, 500);

  window.addEventListener("currency:pref-changed", function () {
    netDone = false;
    netTries = 0;
    applyNet();
  });

  window.__p1bProfile = window.__p1bProfile || {};
  window.__p1bProfile.copyUid = copyUid;
  window.__p1bProfile.apply = function () { applyUser(true); };
  window.__p1bProfile.applyNet = applyNet;
})();
