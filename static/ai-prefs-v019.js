/*
 * v0.16.19 · AI 功能设置（A2 独立文件，不改 script.js / dashboard-v017.js 主体）
 *
 * 职责：
 *   1) 读写 localStorage["zhz_ai_prefs_v1"]，6 个布尔开关（master / text / shot / voice / mascot / profile）
 *   2) 把开关翻译成真实生效点：入口置灰 / 隐藏 / 只读 + 点击与快捷键拦截 + toast
 *   3) 页面初始化即应用（不等用户打开设置），切换后立即生效
 *   4) profile 关闭时接管 dashboard-v017 的两个输出节点（人格标签 / 今日建议文案）
 *
 * 红线：不碰记账 CRUD、看板基础统计、预算环；吉祥物本体 / 表情 / 拖拽保留。
 */
(function () {
  "use strict";

  var KEY = "zhz_ai_prefs_v1";
  var FIELDS = ["master", "text", "shot", "voice", "mascot", "profile"];
  var DEFAULTS = { master: true, text: true, shot: true, voice: true, mascot: true, profile: true };
  var CHECKBOX = {
    master: "ai-pref-master",
    text: "ai-pref-text",
    shot: "ai-pref-shot",
    voice: "ai-pref-voice",
    mascot: "ai-pref-mascot",
    profile: "ai-pref-profile"
  };
  var LABELS = {
    master: "全部 AI 功能",
    text: "文字 AI 记账",
    shot: "截图 AI 记账",
    voice: "语音 AI 记账",
    mascot: "账小幽 AI 记账",
    profile: "AI 个性化建议与画像"
  };
  var ADVICE_PLACEHOLDER = "AI 个性化建议已在设置中关闭";

  var prefs = readPrefs();
  var applying = false;
  var profileWasOff = null;
  var observer = null;

  function byId(id) {
    return document.getElementById(id);
  }

  function readPrefs() {
    var out = {};
    var i;
    for (i = 0; i < FIELDS.length; i += 1) {
      out[FIELDS[i]] = DEFAULTS[FIELDS[i]];
    }
    var raw = null;
    try {
      raw = localStorage.getItem(KEY);
    } catch (error) {
      raw = null;
    }
    if (!raw) {
      return out;
    }
    var parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      parsed = null;
    }
    if (!parsed || typeof parsed !== "object") {
      return out;
    }
    for (i = 0; i < FIELDS.length; i += 1) {
      if (typeof parsed[FIELDS[i]] === "boolean") {
        out[FIELDS[i]] = parsed[FIELDS[i]];
      }
    }
    return out;
  }

  function savePrefs() {
    try {
      localStorage.setItem(KEY, JSON.stringify(prefs));
    } catch (error) {
      /* 存不下只影响本次会话 */
    }
  }

  /** 有效状态：总开关关闭时，所有细分能力一律视为关闭（但各自的值仍保留在 prefs 里） */
  function enabled(field) {
    if (field === "master") {
      return !!prefs.master;
    }
    return !!prefs.master && !!prefs[field];
  }

  function toast(message) {
    try {
      if (typeof window.toast === "function") {
        window.toast(message, "info", { exclusive: true, duration: 2200 });
        return;
      }
    } catch (error) {
      /* 没有 toast 就静默 */
    }
  }

  function reasonFor(field) {
    if (!prefs.master) {
      return "已在设置中关闭全部 AI 功能";
    }
    if (!prefs[field]) {
      return "已在设置中关闭" + LABELS[field];
    }
    return "";
  }

  /* ---------- 入口标记 ---------- */

  function setGate(el, reason) {
    if (!el) {
      return;
    }
    if (!reason) {
      if (el.getAttribute("data-zhz-ai-off") === null) {
        return;
      }
      el.removeAttribute("data-zhz-ai-off");
      el.removeAttribute("aria-disabled");
      el.classList.remove("zhz-ai-off");
      if (el.hasAttribute("data-zhz-ai-prev-title")) {
        var prev = el.getAttribute("data-zhz-ai-prev-title");
        if (prev === "") {
          el.removeAttribute("title");
        } else {
          el.setAttribute("title", prev);
        }
        el.removeAttribute("data-zhz-ai-prev-title");
      }
      return;
    }
    if (el.getAttribute("data-zhz-ai-off") === null) {
      el.setAttribute("data-zhz-ai-prev-title", el.getAttribute("title") || "");
    }
    el.setAttribute("data-zhz-ai-off", reason);
    el.setAttribute("aria-disabled", "true");
    el.setAttribute("title", reason);
    el.classList.add("zhz-ai-off");
  }

  function setReadOnly(el, on, placeholderOn, placeholderOff) {
    if (!el) {
      return;
    }
    if (on) {
      if (!el.hasAttribute("data-zhz-ai-ro")) {
        el.setAttribute("data-zhz-ai-ro", "1");
        el.setAttribute("data-zhz-ai-prev-ph", el.getAttribute("placeholder") || "");
      }
      el.readOnly = true;
      el.classList.add("zhz-ai-off-input");
      if (placeholderOn) {
        el.setAttribute("placeholder", placeholderOn);
      }
      return;
    }
    if (!el.hasAttribute("data-zhz-ai-ro")) {
      return;
    }
    el.removeAttribute("data-zhz-ai-ro");
    el.readOnly = false;
    el.classList.remove("zhz-ai-off-input");
    if (placeholderOff !== undefined) {
      var prev = el.getAttribute("data-zhz-ai-prev-ph");
      el.setAttribute("placeholder", prev || placeholderOff);
      el.removeAttribute("data-zhz-ai-prev-ph");
    }
  }

  /** 只停指定入口的录音/识别（避免误停另一个入口正在进行的录音） */
  function stopVoice(id) {
    try {
      var V = window.ZHZVoice;
      if (V && typeof V.controller === "function") {
        var c = V.controller(id);
        if (c && typeof c.reset === "function") {
          var info = typeof c.info === "function" ? c.info() : null;
          if (!info || info.busy || info.pointing || info.capture || info.recognition) {
            c.reset();
          }
        }
        return;
      }
      var dbg = window.__v017VoiceDebug;
      if (id === "ai-voice-btn" && dbg && typeof dbg.reset === "function") {
        var ai = typeof dbg.info === "function" ? dbg.info() : null;
        if (!ai || ai.busy || ai.pointing || ai.capture || ai.recognition) {
          dbg.reset();
        }
      }
    } catch (error) {
      /* 语音模块不在也不影响其它开关 */
    }
  }

  /** 语音按钮：关闭时隐藏（记住原 hidden 态，重开恢复） */
  function applyVoiceButton(id, off) {
    var btn = byId(id);
    if (!btn) {
      return;
    }
    if (off) {
      if (!btn.hasAttribute("data-zhz-ai-prev-hidden")) {
        btn.setAttribute("data-zhz-ai-prev-hidden", btn.hidden ? "1" : "0");
      }
      btn.hidden = true;
      return;
    }
    if (btn.hasAttribute("data-zhz-ai-prev-hidden")) {
      btn.hidden = btn.getAttribute("data-zhz-ai-prev-hidden") === "1";
      btn.removeAttribute("data-zhz-ai-prev-hidden");
    }
  }

  function hideStatus(id) {
    var el = byId(id);
    if (el) {
      el.hidden = true;
    }
  }

  /* ---------- 真实生效 ---------- */

  function applyEntries() {
    var textReason = reasonFor("text");
    var shotReason = reasonFor("shot");
    var voiceReason = reasonFor("voice");
    var mascotReason = reasonFor("mascot");

    /* 顶部 AI 快记 + AI 弹窗（文字链路） */
    setGate(byId("ai-open-btn"), textReason);
    setGate(byId("ai-send-btn"), textReason);
    setReadOnly(byId("ai-input"), !!textReason, "已在设置中关闭文字 AI 记账，可在设置里重新开启", "");
    setGate(byId("ai-input"), textReason);

    /* FAB 文本 / 截图 */
    setGate(document.querySelector('[data-fab-action="ai"]'), textReason);
    setGate(document.querySelector('[data-fab-action="shot"]'), shotReason);

    /* AI 弹窗里的截图入口 */
    setGate(byId("ai-image-btn"), shotReason);
    var aiImageFile = byId("ai-image-file");
    if (aiImageFile) {
      aiImageFile.disabled = !!shotReason;
    }
    var fabShotFile = byId("fab-shot-file");
    if (fabShotFile) {
      fabShotFile.disabled = !!shotReason;
    }

    /* 语音：隐藏，且正在录音时先停（AI 弹窗 + 聊天框两个入口） */
    applyVoiceButton("ai-voice-btn", !!voiceReason);
    applyVoiceButton("mascot-chat-voice", !!(voiceReason || mascotReason));
    if (voiceReason) {
      stopVoice("ai-voice-btn");
      hideStatus("ai-voice-status");
    }
    if (voiceReason || mascotReason) {
      stopVoice("mascot-chat-voice");
      hideStatus("mascot-chat-voice-status");
    }

    /* 账小幽：入口 / 传图 / 输入 / 发送；本体与拖拽不动 */
    setGate(byId("fab-chat-entry"), mascotReason);
    setGate(byId("mascot-chat-send"), mascotReason);
    setGate(byId("mascot-chat-img"), shotReason);
    setReadOnly(byId("mascot-chat-input"), !!mascotReason,
      "AI 对话已在设置中关闭", "说说你想记的账…");
    setGate(byId("mascot-chat-input"), mascotReason);
    var mascotFile = byId("mascot-chat-file");
    if (mascotFile) {
      mascotFile.disabled = !!shotReason;
    }

    var note = byId("ai-prefs-master-note");
    if (note) {
      note.hidden = !!prefs.master;
    }
  }

  function refreshDashboard() {
    try {
      if (typeof window.renderCharts === "function") {
        window.renderCharts();
        return;
      }
    } catch (error) {
      /* 图表失败再退回预算卡 */
    }
    try {
      if (typeof window.renderBudget === "function") {
        window.renderBudget();
      }
    } catch (error) {
      /* 单项失败不影响开关本身 */
    }
  }

  function applyProfile() {
    var off = !enabled("profile");
    var persona = byId("v017-persona");
    var advice = byId("v017-daily-advice");

    if (!off) {
      if (persona && persona.getAttribute("data-zhz-ai-off") === "1") {
        persona.removeAttribute("data-zhz-ai-off");
        if (!persona.hidden) {
          persona.hidden = true;
        }
        if (persona.textContent) {
          persona.textContent = "";
        }
      }
      if (advice && advice.getAttribute("data-zhz-ai-off") === "1") {
        advice.removeAttribute("data-zhz-ai-off");
        advice.classList.remove("is-off");
        advice.textContent = "";
      }
      if (profileWasOff === true) {
        refreshDashboard();
      }
      profileWasOff = false;
      return;
    }

    if (persona) {
      if (persona.getAttribute("data-zhz-ai-off") !== "1") {
        persona.setAttribute("data-zhz-ai-off", "1");
      }
      if (!persona.hidden) {
        persona.hidden = true;
      }
      if (persona.textContent) {
        persona.textContent = "";
      }
      if (persona.className !== "v017-persona") {
        persona.className = "v017-persona";
      }
    }
    if (advice && advice.textContent !== ADVICE_PLACEHOLDER) {
      advice.setAttribute("data-zhz-ai-off", "1");
      advice.textContent = ADVICE_PLACEHOLDER;
      advice.classList.remove("is-ready", "is-over");
      advice.classList.add("is-off");
    }
    profileWasOff = true;
  }

  function syncUI() {
    var i;
    for (i = 0; i < FIELDS.length; i += 1) {
      var box = byId(CHECKBOX[FIELDS[i]]);
      if (box) {
        box.checked = !!prefs[FIELDS[i]];
      }
    }
    for (i = 0; i < FIELDS.length; i += 1) {
      if (FIELDS[i] === "master") {
        continue;
      }
      var sub = byId(CHECKBOX[FIELDS[i]]);
      if (!sub) {
        continue;
      }
      sub.disabled = !prefs.master;
      var row = sub.closest ? sub.closest(".ai-pref-row") : null;
      if (row) {
        row.classList.toggle("is-disabled", !prefs.master);
      }
    }
  }

  function applyAll() {
    applying = true;
    try {
      syncUI();
      applyEntries();
      applyProfile();
    } finally {
      applying = false;
    }
  }

  /* ---------- 设置面板交互 ---------- */

  function bindUI() {
    FIELDS.forEach(function (field) {
      var box = byId(CHECKBOX[field]);
      if (!box || box.getAttribute("data-zhz-ai-bound") === "1") {
        return;
      }
      box.setAttribute("data-zhz-ai-bound", "1");
      box.addEventListener("change", function () {
        if (applying) {
          return;
        }
        prefs[field] = !!box.checked;
        savePrefs();
        applyAll();
        if (field === "master") {
          toast(prefs.master
            ? "已开启全部 AI 功能"
            : "已关闭全部 AI 功能，记账与统计不受影响");
        } else {
          toast((prefs[field] ? "已开启" : "已关闭") + "「" + LABELS[field] + "」");
        }
      });
    });
  }

  /* ---------- 拦截：点击 / 回车 / Alt+A / 表单提交 ---------- */

  function isFormField(el) {
    var tag = el && el.tagName ? el.tagName.toUpperCase() : "";
    return tag === "TEXTAREA" || tag === "INPUT";
  }

  function blockEvent(event) {
    var target = event.target;
    if (!target || !target.closest) {
      return;
    }
    var el = target.closest("[data-zhz-ai-off]");
    if (!el) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.stopImmediatePropagation) {
      event.stopImmediatePropagation();
    }
    toast(el.getAttribute("data-zhz-ai-off"));
  }

  function blockKey(event) {
    if (event.altKey && !event.ctrlKey && !event.metaKey
        && (event.key === "a" || event.key === "A") && !enabled("text")) {
      event.preventDefault();
      event.stopPropagation();
      if (event.stopImmediatePropagation) {
        event.stopImmediatePropagation();
      }
      toast(reasonFor("text"));
      return;
    }
    var target = event.target;
    if (!target || !target.closest) {
      return;
    }
    var el = target.closest("[data-zhz-ai-off]");
    if (!el) {
      return;
    }
    var key = event.key;
    var enter = key === "Enter";
    var space = key === " " || key === "Spacebar";
    if (isFormField(target)) {
      if (!enter) {
        return;
      }
    } else if (!enter && !space) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.stopImmediatePropagation) {
      event.stopImmediatePropagation();
    }
    toast(el.getAttribute("data-zhz-ai-off"));
  }

  function blockSubmit(event) {
    var form = event.target;
    if (!form || form.id !== "mascot-chat-form" || enabled("mascot")) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.stopImmediatePropagation) {
      event.stopImmediatePropagation();
    }
    toast(reasonFor("mascot"));
  }

  /* ---------- 包装 script.js 的打开入口（键盘 / 长按等非点击路径） ---------- */

  function wrapGlobal(name, guard, message) {
    var original = window[name];
    if (typeof original !== "function" || original.__zhzAiWrapped) {
      return;
    }
    var wrapped = function () {
      if (!guard()) {
        toast(message());
        return undefined;
      }
      return original.apply(this, arguments);
    };
    wrapped.__zhzAiWrapped = true;
    try {
      window[name] = wrapped;
    } catch (error) {
      /* 不可写就只靠 DOM 拦截 */
    }
  }

  function wrapOpeners() {
    wrapGlobal("openAiModal", function () {
      return enabled("text");
    }, function () {
      return reasonFor("text");
    });
    wrapGlobal("mascotOpenChat", function () {
      return enabled("mascot");
    }, function () {
      return reasonFor("mascot");
    });
    /* initMascot 在更早的 DCL 监听里就把原函数存进了 window.__zhzMascot.openChat，
       这里补一层，保证通过该只读 API 打开聊天同样受开关约束。 */
    try {
      var api = window.__zhzMascot;
      if (api && typeof api.openChat === "function" && !api.openChat.__zhzAiWrapped) {
        var original = api.openChat;
        var wrapped = function () {
          if (!enabled("mascot")) {
            toast(reasonFor("mascot"));
            return undefined;
          }
          return original.apply(this, arguments);
        };
        wrapped.__zhzAiWrapped = true;
        api.openChat = wrapped;
      }
    } catch (error) {
      /* 没有该 API 就跳过 */
    }
  }

  /* ---------- dashboard-v017 输出节点：包一层，渲染完再套一次偏好 ---------- */

  function wrapRender(name) {
    var original = window[name];
    if (typeof original !== "function" || original.__zhzAiWrapped) {
      return;
    }
    var wrapped = function () {
      var result = original.apply(this, arguments);
      try {
        applyProfile();
      } catch (error) {
        /* 包装层绝不能影响原渲染 */
      }
      return result;
    };
    wrapped.__zhzAiWrapped = true;
    try {
      window[name] = wrapped;
    } catch (error) {
      /* 只靠 MutationObserver */
    }
  }

  function watchDashboard() {
    if (typeof MutationObserver !== "function") {
      return;
    }
    var host = byId("home-budget-card") || byId("v017-budget-footer");
    if (!host) {
      return;
    }
    if (observer) {
      observer.disconnect();
    }
    observer = new MutationObserver(function () {
      if (applying) {
        return;
      }
      applyProfile();
    });
    observer.observe(host, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden"]
    });
  }

  /* ---------- 启动 ---------- */

  function init() {
    bindUI();
    applyAll();
  }

  function late() {
    wrapRender("renderBudget");
    wrapRender("renderCharts");
    wrapOpeners();
    watchDashboard();
    applyAll();
  }

  window.addEventListener("storage", function (event) {
    if (event.key !== KEY) {
      return;
    }
    prefs = readPrefs();
    applyAll();
  });

  document.addEventListener("click", blockEvent, true);
  document.addEventListener("keydown", blockKey, true);
  document.addEventListener("submit", blockSubmit, true);

  /* 只读接口：给验收 / 其它模块判断用，不暴露写方法 */
  window.__zhzAiPrefs = {
    version: "0.16.19",
    storageKey: KEY,
    get: function () {
      var out = {};
      FIELDS.forEach(function (field) {
        out[field] = !!prefs[field];
      });
      return out;
    },
    effective: function () {
      var out = {};
      FIELDS.forEach(function (field) {
        out[field] = enabled(field);
      });
      return out;
    },
    isEnabled: enabled,
    isOff: function (field) {
      return !enabled(field);
    },
    apply: applyAll
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
    document.addEventListener("DOMContentLoaded", late, { once: true });
  } else if (document.readyState === "interactive") {
    init();
    document.addEventListener("DOMContentLoaded", late, { once: true });
  } else {
    init();
    late();
  }
})();
