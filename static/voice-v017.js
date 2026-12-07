/* 智汇账 · v0.16.17 语音输入 + AI 气泡打字视觉增强
 *
 * 独立挂载层：不改 script.js 主体，也不改后端接口。
 * 1) 麦克风按钮只写入 #ai-input.value，绝不自动发送 / 自动入账；
 *    主路径是 Web Speech API（S1 提醒：百度短语音不收 webm/ogg，MediaRecorder 录音大概率降级）；
 *    MediaRecorder + /api/records/ai/asr 作为无 Web Speech 时的兼容路径保留；
 * 2) 语音填入的文本打 voiceFilled 标记，包装 aiQuickCommand 让极速无确认分支失效，
 *    强制走 /api/records/ai/stream 的 AI 确认链路（含重复检测）；
 * 3) AI 气泡的逐字输出由 script.js 现有 bubbleWriteText 定时器完成，
 *    本文件只加 .typewriter 类与光标视觉，不重复渲染文本、不重复入账。
 */
(function () {
  "use strict";

  var ASR_URL = "/api/records/ai/asr";
  var SPEECH_LIMIT_MS = 8000;
  var MAX_VOICE_SECONDS = 30;

  var state = {
    busy: false,
    pendingCancel: false,
    recorder: null,
    stream: null,
    chunks: [],
    recognition: null,
    autoStopTimer: null,
    recordingTimer: null,
    startedAt: 0,
  };

  function byId(id) {
    return document.getElementById(id);
  }

  function button() {
    return byId("ai-voice-btn");
  }

  function inputEl() {
    return byId("ai-input");
  }

  /** 错误只提示，不 console.error、不抛全局异常。 */
  function notify(message, type) {
    var text = String(message || "语音输入暂不可用，请手动输入");
    if (typeof window.toast === "function") {
      try {
        window.toast(text, type || "error");
        return;
      } catch (ignored) {
        /* 落到自建轻量提示 */
      }
    }
    var box = byId("v017-toast");
    if (!box) {
      box = document.createElement("div");
      box.id = "v017-toast";
      box.className = "v017-toast";
      box.setAttribute("role", "status");
      (document.body || document.documentElement).appendChild(box);
    }
    box.textContent = text;
    box.className = "v017-toast is-show" + (type === "success" ? " is-ok" : "");
    window.clearTimeout(box.__v017Timer);
    box.__v017Timer = window.setTimeout(function () {
      box.className = "v017-toast";
    }, 2600);
  }

  function setMode(mode) {
    document.documentElement.setAttribute("data-v017-voice-mode", mode);
  }

  function setButtonState(kind) {
    var btn = button();
    if (!btn) {
      return;
    }
    btn.classList.remove("is-recording", "is-working");
    if (kind === "recording") {
      btn.classList.add("is-recording");
      btn.setAttribute("aria-label", "停止录音");
      btn.title = "正在录音，点击停止";
    } else if (kind === "working") {
      btn.classList.add("is-working");
      btn.setAttribute("aria-label", "语音识别中");
      btn.title = "正在识别，请稍候";
    } else {
      btn.setAttribute("aria-label", "语音输入");
      btn.title = "语音输入";
    }
  }

  function clearTimers() {
    if (state.autoStopTimer) {
      window.clearTimeout(state.autoStopTimer);
      state.autoStopTimer = null;
    }
    if (state.recordingTimer) {
      window.clearInterval(state.recordingTimer);
      state.recordingTimer = null;
    }
  }

  function releaseStream() {
    var stream = state.stream;
    state.stream = null;
    if (stream && typeof stream.getTracks === "function") {
      stream.getTracks().forEach(function (track) {
        try {
          track.stop();
        } catch (ignored) {
          /* 轨道已结束 */
        }
      });
    }
  }

  /** 所有路径统一复位按钮态与录音指示；不触碰输入框内容。 */
  function reset() {
    clearTimers();
    if (state.recorder && state.recorder.state !== "inactive") {
      try {
        state.recorder.stop();
      } catch (ignored) {
        /* 已经停止 */
      }
    }
    state.recorder = null;
    state.chunks = [];
    releaseStream();
    if (state.recognition) {
      try {
        state.recognition.onresult = null;
        state.recognition.onerror = null;
        state.recognition.onend = null;
        state.recognition.abort();
      } catch (ignored) {
        /* 识别器已停止 */
      }
      state.recognition = null;
    }
    state.busy = false;
    state.pendingCancel = false;
    setButtonState("idle");
  }

  function canRecorder() {
    return Boolean(
      window.isSecureContext &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === "function" &&
      typeof window.MediaRecorder === "function"
    );
  }

  function canSpeech() {
    return typeof window.webkitSpeechRecognition === "function" ||
      typeof window.SpeechRecognition === "function";
  }

  function fillInput(text) {
    var input = inputEl();
    var value = String(text == null ? "" : text).trim();
    if (!input) {
      return;
    }
    if (!value) {
      notify("没有识别到文字，请再试一次", "warn");
      return;
    }
    var max = Number(input.getAttribute("maxlength")) || 200;
    input.value = value.slice(0, max);
    // 语音来源标记：sendAiQuick 里的极速无确认分支必须跳过
    input.dataset.voiceFilled = "1";
    window.__v017VoiceFilledAt = Date.now();
    if (typeof input.focus === "function") {
      input.focus();
    }
    notify("已填入输入框，请确认内容后点击发送", "success");
  }

  function startSpeech() {
    var Ctor = window.webkitSpeechRecognition || window.SpeechRecognition;
    if (typeof Ctor !== "function") {
      setMode("none");
      notify("当前浏览器不支持语音识别，请手动输入", "warn");
      reset();
      return;
    }
    setMode("web_speech");
    state.busy = true;
    setButtonState("working");
    var recognition;
    try {
      recognition = new Ctor();
    } catch (ignored) {
      notify("语音识别启动失败，请手动输入", "warn");
      reset();
      return;
    }
    recognition.lang = "zh-CN";
    recognition.continuous = false;
    recognition.interimResults = false;
    if ("maxAlternatives" in recognition) {
      recognition.maxAlternatives = 1;
    }
    var settled = false;
    var finish = function () {
      if (settled) {
        return;
      }
      settled = true;
      if (state.recognition === recognition) {
        state.recognition = null;
      }
      reset();
    };
    recognition.onresult = function (event) {
      var result = event && event.results && event.results[0] && event.results[0][0];
      var text = result ? result.transcript : "";
      finish();
      fillInput(text);
    };
    recognition.onerror = function (event) {
      var code = event && event.error ? String(event.error) : "unknown";
      finish();
      notify(code === "not-allowed" ? "麦克风权限被拒绝，请手动输入" : "语音识别未成功（" + code + "），请手动输入", "warn");
    };
    recognition.onend = function () {
      finish();
    };
    state.recognition = recognition;
    try {
      recognition.start();
      setButtonState("recording");
      state.autoStopTimer = window.setTimeout(function () {
        try {
          recognition.stop();
        } catch (ignored) {
          finish();
        }
      }, SPEECH_LIMIT_MS);
    } catch (ignored) {
      finish();
      notify("语音识别启动失败，请手动输入", "warn");
    }
  }

  function pickMimeType() {
    if (typeof MediaRecorder.isTypeSupported !== "function") {
      return "";
    }
    var candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
    for (var i = 0; i < candidates.length; i += 1) {
      if (MediaRecorder.isTypeSupported(candidates[i])) {
        return candidates[i];
      }
    }
    return "";
  }

  function sendAudio(blob) {
    if (!blob || !blob.size) {
      notify("录音为空，请重试", "warn");
      return;
    }
    setButtonState("working");
    var form = new FormData();
    var ext = String(blob.type || "").indexOf("mp4") >= 0 ? "m4a" : "webm";
    form.append("audio", blob, "voice-" + Date.now() + "." + ext);
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = controller ? window.setTimeout(function () { controller.abort(); }, 20000) : null;
    var done = function () {
      if (timer) {
        window.clearTimeout(timer);
      }
      reset();
    };
    // fetch 已被 auth-v012.js 包装，自动补 Authorization: Bearer <token>
    fetch(ASR_URL, {
      method: "POST",
      body: form,
      signal: controller ? controller.signal : undefined,
    })
      .then(function (response) {
        return response.json().catch(function () { return null; }).then(function (data) {
          return { ok: response.ok, data: data };
        });
      })
      .then(function (result) {
        var data = result.data;
        var fallback = !result.ok || !data || data.ok === false || data.fallback === "web_speech";
        if (fallback) {
          done();
          if (canSpeech()) {
            startSpeech();
          } else {
            notify("语音转写服务暂不可用，请手动输入", "warn");
          }
          return;
        }
        if (typeof data.text === "string") {
          done();
          fillInput(data.text);
        } else {
          notify("没有识别到文字，请手动输入", "warn");
          done();
        }
      })
      .catch(function () {
        done();
        if (canSpeech()) {
          startSpeech();
        } else {
          notify("语音转写失败，请手动输入", "warn");
        }
      });
  }

  function startRecorder() {
    if (!canRecorder()) {
      startSpeech();
      return;
    }
    setMode("media_recorder");
    state.busy = true;
    state.pendingCancel = false;
    setButtonState("working");
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      if (!state.busy || state.pendingCancel) {
        // 用户在权限弹窗期间再次点击 / 关闭弹窗
        stream.getTracks().forEach(function (track) {
          try { track.stop(); } catch (ignored) { /* noop */ }
        });
        reset();
        return;
      }
      state.stream = stream;
      var recorder;
      try {
        var mime = pickMimeType();
        recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      } catch (ignored) {
        releaseStream();
        reset();
        startSpeech();
        return;
      }
      state.recorder = recorder;
      state.chunks = [];
      recorder.ondataavailable = function (event) {
        if (event && event.data && event.data.size) {
          state.chunks.push(event.data);
        }
      };
      recorder.onerror = function () {
        notify("录音失败，请重试或手动输入", "warn");
        reset();
      };
      recorder.onstop = function () {
        var chunks = state.chunks.slice();
        var type = recorder.mimeType || "audio/webm";
        releaseStream();
        state.recorder = null;
        state.chunks = [];
        clearTimers();
        sendAudio(new Blob(chunks, { type: type }));
      };
      recorder.start();
      state.startedAt = Date.now();
      setButtonState("recording");
      // 最长 30s：后端契约上限，到点自动停止并转写
      state.recordingTimer = window.setInterval(function () {
        if (state.recorder === recorder && Date.now() - state.startedAt >= MAX_VOICE_SECONDS * 1000) {
          try { recorder.stop(); } catch (ignored) { /* 已停止 */ }
        }
      }, 500);
    }).catch(function () {
      reset();
      if (canSpeech()) {
        notify("麦克风不可用，已切换为系统语音识别", "warn");
        startSpeech();
      } else {
        notify("无法访问麦克风，请检查权限或手动输入", "warn");
      }
    });
  }

  function stopRecorder() {
    var recorder = state.recorder;
    if (recorder && recorder.state !== "inactive") {
      setButtonState("working");
      try {
        recorder.stop();
      } catch (ignored) {
        reset();
      }
      return;
    }
    // 权限弹窗尚未结束时再次点击：取消本次请求
    state.pendingCancel = true;
    reset();
  }

  function onVoiceClick(event) {
    var target = event && event.target;
    var btn = target && typeof target.closest === "function" ? target.closest("#ai-voice-btn") : button();
    var activeRecorder = Boolean(state.recorder && state.recorder.state !== "inactive");
    var activeSpeech = Boolean(state.recognition);
    if (!btn || (state.busy && !activeRecorder && !activeSpeech)) {
      return;
    }
    if (event && typeof event.preventDefault === "function") {
      event.preventDefault();
    }
    // 再次点击 = 停止当前录音 / 识别（录音/识别期间 busy=true，不能在这里早退）
    if (activeRecorder) {
      stopRecorder();
      return;
    }
    if (activeSpeech) {
      reset();
      notify("已停止语音输入", "info");
      return;
    }
    // S1 提醒：百度 ASR 不收 MediaRecorder 默认 webm/ogg，因此 Web Speech 为主路径；
    // MediaRecorder 只在浏览器无 Web Speech 时启用，拿到 fallback 后仍会尝试 Web Speech。
    if (canSpeech()) {
      setMode("web_speech");
      startSpeech();
    } else if (canRecorder()) {
      startRecorder();
    } else {
      setMode("none");
      btn.hidden = true;
      notify("当前环境不支持语音输入，请手动输入", "warn");
    }
  }

  /** 语音文本不得走 aiQuickCommand → runFastRecord 的极速写库分支。 */
  function installFastPathGuard() {
    var quick = window.aiQuickCommand;
    if (typeof quick === "function" && !quick.__v017Wrapped) {
      var wrapped = function () {
        var field = byId("ai-input");
        if (field && field.dataset.voiceFilled === "1") {
          delete field.dataset.voiceFilled;
          window.__v017VoiceGuardHit = (window.__v017VoiceGuardHit || 0) + 1;
          // 返回 null 后 sendAiQuick 会调用 runAiStream(text) → /api/records/ai/stream
          return null;
        }
        return quick.apply(this, arguments);
      };
      wrapped.__v017Wrapped = true;
      window.aiQuickCommand = wrapped;
      window.__v017QuickGuardInstalled = true;
    }

    // 捕获阶段标记：即使 aiQuickCommand 包装失败，也能识别这次点击来自语音文本
    var sendBtn = byId("ai-send-btn");
    if (sendBtn) {
      sendBtn.addEventListener("click", function () {
        var field = byId("ai-input");
        if (field && field.dataset.voiceFilled === "1") {
          window.__v017VoiceSendMarked = true;
        }
      }, true);
    }

    // 兜底：若全局函数被重写导致上面的包装失效，捕获阶段直接改走 AI 确认链路
    if (!window.__v017QuickGuardInstalled && sendBtn) {
      sendBtn.addEventListener("click", function (event) {
        var field = byId("ai-input");
        if (!field || field.dataset.voiceFilled !== "1" || typeof window.runAiStream !== "function") {
          return;
        }
        var text = String(field.value || "").trim();
        if (!text) {
          return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        delete field.dataset.voiceFilled;
        field.value = "";
        window.__v017VoiceGuardHit = (window.__v017VoiceGuardHit || 0) + 1;
        window.runAiStream(text);
      }, true);
    }
  }

  /**
   * 气泡打字视觉增强：script.js 的 bubbleWriteText 已有 16ms 定时器逐字 append，
   * 这里只在文本节点上挂光标和 .typewriter 类；定时器仍由原函数/removeBubble 取消。
   */
  function installTypewriterVisual() {
    var original = window.bubbleWriteText;
    if (typeof original !== "function" || original.__v017Wrapped) {
      return;
    }
    var wrapped = function (bubble, text, thinking) {
      var result = original.apply(this, arguments);
      try {
        var element = bubble && bubble.element;
        if (element && element.isConnected) {
          var typed = element.querySelector(".bubble-typed");
          if (typed) {
            element.classList.add("typewriter");
            typed.classList.add("v017-caret");
            var tick = function () {
              if (!element.isConnected || !bubble.typingTimer || bubble.removed) {
                element.classList.remove("typewriter");
                typed.classList.remove("v017-caret");
                return;
              }
              window.setTimeout(tick, 90);
            };
            window.setTimeout(tick, 90);
          }
        }
      } catch (ignored) {
        /* 视觉增强不得影响记账主链路 */
      }
      return result;
    };
    wrapped.__v017Wrapped = true;
    window.bubbleWriteText = wrapped;
    window.__v017TypewriterInstalled = true;
  }

  function init() {
    document.addEventListener("click", onVoiceClick, true);

    var modal = byId("ai-modal");
    if (modal) {
      modal.addEventListener("hidden.bs.modal", function () {
        if (state.recorder || state.recognition || state.busy) {
          reset();
        }
      });
      modal.addEventListener("click", function (event) {
        if (event && event.target && event.target.hasAttribute &&
            event.target.hasAttribute("data-bs-dismiss")) {
          if (state.recorder || state.recognition || state.busy) {
            reset();
          }
        }
      }, true);
    }

    window.addEventListener("pagehide", reset);

    installFastPathGuard();
    installTypewriterVisual();

    var btn = button();
    if (btn && !canSpeech() && !canRecorder()) {
      btn.hidden = true;
      setMode("none");
    } else if (btn && canSpeech()) {
      setMode("web_speech");
    } else {
      setMode("media_recorder");
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
