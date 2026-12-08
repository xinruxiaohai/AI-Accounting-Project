/* 智汇账 · v0.16.18 语音输入：按住说话 + 16kHz WAV + 讯飞 ASR
 *
 * 独立挂载层：不改 script.js / index.html / 后端接口。
 * 1) 按住麦克风开始录音（AudioContext + ScriptProcessorNode），设备采样率线性插值重采样到
 *    16kHz，生成 16bit 单声道 WAV，松开后 POST 到 /api/asr/xunfei；
 * 2) 接口返回 fallback / 404 / 异常 / 12s 超时 → 无缝切 webkitSpeechRecognition；
 * 3) 识别文字只写入 #ai-input.value 并置 dataset.voiceFilled='1'，绝不自动发送/入账；
 *    aiQuickCommand 包装让极速无确认分支失效，强制走 SSE 确认链路；
 * 4) 打字机 .typewriter + .v017-caret 视觉沿用 v0.16.17，错误只 toast 不 console.error。
 */
(function () {
  "use strict";

  var ASR_URL = "/api/asr/xunfei";
  var WAV_RATE = 16000;
  var WAV_CHANNELS = 1;
  var WAV_BITS = 16;
  var PROCESSOR_BUFFER = 4096;
  var REQUEST_TIMEOUT_MS = 12000;
  var SPEECH_LIMIT_MS = 8000;
  var MAX_VOICE_SECONDS = 30;

  var state = {
    busy: false,
    pendingCancel: false,
    pointing: false,
    pointerId: null,
    capture: null,
    recognition: null,
    autoStopTimer: null,
    recordingTimer: null,
    startedAt: 0,
    abortController: null,
    generation: 0,
    lastWavInfo: null,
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

  function labelEl() {
    var btn = button();
    return btn ? btn.querySelector(".ai-voice-label") : null;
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
    var label = labelEl();
    btn.classList.remove("is-recording", "is-working", "is-pending");
    if (kind === "pending") {
      btn.classList.add("is-pending");
      btn.setAttribute("aria-disabled", "true");
      if (label) { label.textContent = "准备中…"; }
      return;
    }
    if (kind === "recording") {
      btn.classList.add("is-recording");
      btn.disabled = false;
      btn.setAttribute("aria-disabled", "false");
      btn.setAttribute("aria-label", "松开识别");
      btn.title = "松开识别";
      if (label) { label.textContent = "松开识别"; }
      return;
    }
    if (kind === "working") {
      btn.classList.add("is-working");
      btn.disabled = true;
      btn.setAttribute("aria-disabled", "true");
      btn.setAttribute("aria-label", "语音识别中");
      btn.title = "正在识别，请稍候";
      if (label) { label.textContent = "识别中…"; }
      return;
    }
    btn.disabled = false;
    btn.setAttribute("aria-disabled", "false");
    btn.setAttribute("aria-label", "按住说话，松开识别");
    btn.title = "按住说话，松开识别";
    if (label) { label.textContent = "按住说话"; }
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

  function stopTracks(stream) {
    if (stream && typeof stream.getTracks === "function") {
      stream.getTracks().forEach(function (track) {
        try { track.stop(); } catch (ignored) { /* 轨道已结束 */ }
      });
    }
  }

  function disposeCapture(cap) {
    if (!cap) {
      return;
    }
    try { if (cap.processor) { cap.processor.onaudioprocess = null; cap.processor.disconnect(); } } catch (ignored) { /* noop */ }
    try { if (cap.source) { cap.source.disconnect(); } } catch (ignored) { /* noop */ }
    try { if (cap.gain) { cap.gain.disconnect(); } } catch (ignored) { /* noop */ }
    try { if (cap.ctx && cap.ctx.close) { var p = cap.ctx.close(); if (p && p.catch) { p.catch(function () {}); } } } catch (ignored) { /* noop */ }
    stopTracks(cap.stream);
  }

  /** 所有路径统一复位按钮态；不触碰输入框内容。 */
  function reset() {
    state.generation += 1;
    clearTimers();
    if (state.abortController) {
      try { state.abortController.abort(); } catch (ignored) { /* noop */ }
      state.abortController = null;
    }
    if (state.capture) {
      state.capture.stopped = true;
      disposeCapture(state.capture);
      state.capture = null;
    }
    if (state.recognition) {
      try {
        state.recognition.onresult = null;
        state.recognition.onerror = null;
        state.recognition.onend = null;
        if (typeof state.recognition.abort === "function") { state.recognition.abort(); }
      } catch (ignored) {
        /* 识别器已停止 */
      }
      state.recognition = null;
    }
    state.busy = false;
    state.pendingCancel = false;
    state.pointing = false;
    state.pointerId = null;
    setButtonState("idle");
  }

  function canWav() {
    var AC = window.AudioContext || window.webkitAudioContext;
    return Boolean(
      window.isSecureContext &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === "function" &&
      AC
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

  /** 线性插值重采样：任意设备采样率 → 16kHz 单声道。 */
  function resampleLinear(input, sourceRate) {
    var src = Number(sourceRate) > 0 ? Number(sourceRate) : WAV_RATE;
    var outLen = Math.max(1, Math.round(input.length * WAV_RATE / src));
    var out = new Float32Array(outLen);
    for (var i = 0; i < outLen; i += 1) {
      var pos = i * src / WAV_RATE;
      var idx = Math.floor(pos);
      var value;
      if (idx >= input.length - 1) {
        value = input[input.length - 1] || 0;
      } else {
        var frac = pos - idx;
        value = input[idx] * (1 - frac) + input[idx + 1] * frac;
      }
      var clamped = Math.max(-1, Math.min(1, value));
      out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    }
    return out;
  }

  function writeAscii(view, offset, text) {
    for (var i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  }

  /** 拼 44 字节 RIFF/WAVE 头 + 16bit PCM，返回 audio/wav Blob。 */
  function encodeWav(chunks, sourceRate) {
    var total = 0;
    var i;
    for (i = 0; i < chunks.length; i += 1) {
      total += chunks[i].length;
    }
    var merged = new Float32Array(Math.max(1, total));
    var offset = 0;
    for (i = 0; i < chunks.length; i += 1) {
      merged.set(chunks[i], offset);
      offset += chunks[i].length;
    }
    var pcm = resampleLinear(merged, sourceRate);
    var dataLen = pcm.length * 2;
    var buffer = new ArrayBuffer(44 + dataLen);
    var view = new DataView(buffer);
    writeAscii(view, 0, "RIFF");
    view.setUint32(4, 36 + dataLen, true);
    writeAscii(view, 8, "WAVE");
    writeAscii(view, 12, "fmt ");
    view.setUint32(16, 16, true);          // PCM fmt chunk length
    view.setUint16(20, 1, true);           // PCM
    view.setUint16(22, WAV_CHANNELS, true);
    view.setUint32(24, WAV_RATE, true);
    view.setUint32(28, WAV_RATE * WAV_CHANNELS * WAV_BITS / 8, true);
    view.setUint16(32, WAV_CHANNELS * WAV_BITS / 8, true);
    view.setUint16(34, WAV_BITS, true);
    writeAscii(view, 36, "data");
    view.setUint32(40, dataLen, true);
    for (i = 0; i < pcm.length; i += 1) {
      view.setInt16(44 + i * 2, pcm[i], true);
    }
    state.lastWavInfo = {
      sourceRate: Number(sourceRate) || 0,
      inputSamples: total,
      outputSamples: pcm.length,
      dataBytes: dataLen,
      totalBytes: buffer.byteLength,
    };
    return new Blob([buffer], { type: "audio/wav" });
  }

  /** Web Speech 兜底：只填框 + voiceFilled，不发送。 */
  function startSpeech(fromPointer, pointerId) {
    var Ctor = window.webkitSpeechRecognition || window.SpeechRecognition;
    if (typeof Ctor !== "function") {
      setMode("none");
      notify("当前浏览器不支持语音识别，请手动输入", "warn");
      reset();
      return;
    }
    setMode("web_speech");
    state.busy = true;
    if (fromPointer) {
      state.pointing = true;
      state.pointerId = typeof pointerId === "number" ? pointerId : null;
    }
    setButtonState(fromPointer ? "recording" : "working");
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
      if (settled) { return; }
      settled = true;
      if (state.recognition === recognition) { state.recognition = null; }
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
    recognition.onend = finish;
    state.recognition = recognition;
    try {
      recognition.start();
      state.autoStopTimer = window.setTimeout(function () {
        try { recognition.stop(); } catch (ignored) { finish(); }
      }, SPEECH_LIMIT_MS);
    } catch (ignored) {
      finish();
      notify("语音识别启动失败，请手动输入", "warn");
    }
  }

  function startWavCapture() {
    var AC = window.AudioContext || window.webkitAudioContext;
    var fromPointer = state.pointing;
    var pointerId = state.pointerId;
    setMode("wav");
    setButtonState("pending");
    navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
    }).then(function (stream) {
      if (!state.busy || state.pendingCancel) {
        stopTracks(stream);
        reset();
        return;
      }
      var ctx;
      var source;
      var processor;
      var gain;
      try {
        ctx = new AC();
        source = ctx.createMediaStreamSource(stream);
        processor = ctx.createScriptProcessor(PROCESSOR_BUFFER, WAV_CHANNELS, WAV_CHANNELS);
        gain = ctx.createGain();
        gain.gain.value = 0; // 静音目的地，避免麦克风回授到扬声器
      } catch (ignored) {
        stopTracks(stream);
        reset();
        if (canSpeech()) { startSpeech(fromPointer, pointerId); }
        else { notify("录音启动失败，请手动输入", "warn"); }
        return;
      }
      var cap = {
        ctx: ctx,
        source: source,
        processor: processor,
        gain: gain,
        stream: stream,
        chunks: [],
        sourceRate: ctx.sampleRate || WAV_RATE,
        stopped: false,
      };
      processor.onaudioprocess = function (event) {
        if (cap.stopped || !event || !event.inputBuffer) { return; }
        var channel = event.inputBuffer.getChannelData(0);
        if (channel && channel.length) { cap.chunks.push(new Float32Array(channel)); }
      };
      source.connect(processor);
      processor.connect(gain);
      gain.connect(ctx.destination);
      state.capture = cap;
      state.startedAt = Date.now();
      setButtonState("recording");
      state.recordingTimer = window.setInterval(function () {
        if (state.capture === cap && Date.now() - state.startedAt >= MAX_VOICE_SECONDS * 1000) {
          stopCaptureAndSend();
        }
      }, 500);
    }).catch(function () {
      reset();
      if (canSpeech()) {
        notify("麦克风不可用，已切换为系统语音识别", "warn");
        startSpeech(fromPointer, pointerId);
      } else {
        notify("无法访问麦克风，请检查权限或手动输入", "warn");
      }
    });
  }

  function fallbackToSpeech(gen) {
    if (gen !== state.generation) { return; }
    var fromPointer = state.pointing;
    var pointerId = state.pointerId;
    reset();
    if (canSpeech()) {
      startSpeech(fromPointer, pointerId);
    } else {
      notify("语音转写服务暂不可用，请手动输入", "warn");
    }
  }

  function sendWav(blob) {
    if (!blob || !blob.size) {
      notify("录音为空，请重试", "warn");
      reset();
      return;
    }
    setMode("wav");
    setButtonState("working");
    var gen = state.generation;
    var form = new FormData();
    form.append("audio", blob, "voice-" + Date.now() + ".wav");
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = controller ? window.setTimeout(function () {
      try { controller.abort(); } catch (ignored) { /* noop */ }
    }, REQUEST_TIMEOUT_MS) : null;
    state.abortController = controller;
    var settle = function () {
      if (timer) { window.clearTimeout(timer); }
      if (state.abortController === controller) { state.abortController = null; }
    };
    // fetch 已被 auth-v012.js 包装，自动补 Authorization: Bearer <token>
    try {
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
          if (gen !== state.generation) { return; }
          var data = result.data;
          if (result.ok && data && data.ok === true && typeof data.text === "string" && data.text.trim()) {
            settle();
            reset();
            fillInput(data.text);
            return;
          }
          settle();
          fallbackToSpeech(gen);
        })
        .catch(function () {
          settle();
          fallbackToSpeech(gen);
        });
    } catch (ignored) {
      settle();
      fallbackToSpeech(gen);
    }
  }

  function stopCaptureAndSend() {
    var cap = state.capture;
    if (!cap || cap.stopped) { return; }
    cap.stopped = true;
    state.pointing = false;
    state.pointerId = null;
    clearTimers();
    var chunks = cap.chunks.slice();
    var sourceRate = cap.sourceRate;
    var fromPointer = false;
    disposeCapture(cap);
    state.capture = null;
    if (!chunks.length) {
      notify("录音为空，请重试", "warn");
      reset();
      return;
    }
    var blob;
    try {
      blob = encodeWav(chunks, sourceRate);
    } catch (ignored) {
      reset();
      if (canSpeech()) { startSpeech(fromPointer); }
      else { notify("录音编码失败，请手动输入", "warn"); }
      return;
    }
    sendWav(blob);
  }

  function stopSpeech() {
    var recognition = state.recognition;
    if (!recognition) { return; }
    try { recognition.stop(); } catch (ignored) { /* 已结束 */ }
  }

  function onPointerDown(event) {
    var target = event && event.target;
    var btn = target && typeof target.closest === "function" ? target.closest("#ai-voice-btn") : button();
    if (!btn) { return; }
    if (event && typeof event.preventDefault === "function") { event.preventDefault(); }
    if (state.busy || state.pointing) { return; } // 防重入
    state.busy = true;
    state.pendingCancel = false;
    state.pointing = true;
    state.pointerId = event && typeof event.pointerId === "number" ? event.pointerId : null;
    setButtonState("pending");
    if (canWav()) {
      startWavCapture();
    } else if (canSpeech()) {
      startSpeech(true, state.pointerId);
    } else {
      setMode("none");
      btn.hidden = true;
      notify("当前环境不支持语音输入，请手动输入", "warn");
      reset();
    }
  }

  function onPointerEnd(event) {
    if (!state.pointing) { return; }
    if (event && typeof event.pointerId === "number" && state.pointerId !== null &&
        event.pointerId !== state.pointerId) {
      return;
    }
    state.pointing = false;
    state.pointerId = null;
    if (state.capture) {
      stopCaptureAndSend();
      return;
    }
    if (state.recognition) {
      stopSpeech();
      return;
    }
    // 权限弹窗尚未结束时松开：取消本次请求
    state.pendingCancel = true;
    reset();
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
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerEnd, true);
    document.addEventListener("pointercancel", onPointerEnd, true);
    var btn = button();
    if (btn) {
      btn.addEventListener("pointerleave", onPointerEnd, false);
      btn.addEventListener("keydown", function (event) {
        if ((event.key === " " || event.key === "Enter") && !event.repeat) {
          onPointerDown({ target: btn, preventDefault: function () { event.preventDefault(); } });
        }
      });
      btn.addEventListener("keyup", function (event) {
        if (event.key === " " || event.key === "Enter") { onPointerEnd({}); }
      });
    }

    var modal = byId("ai-modal");
    if (modal) {
      modal.addEventListener("hidden.bs.modal", function () {
        if (state.recorder || state.recognition || state.capture || state.busy) {
          reset();
        }
      });
      modal.addEventListener("click", function (event) {
        if (event && event.target && event.target.hasAttribute &&
            event.target.hasAttribute("data-bs-dismiss")) {
          if (state.recognition || state.capture || state.busy) {
            reset();
          }
        }
      }, true);
    }

    window.addEventListener("pagehide", reset);

    installFastPathGuard();
    installTypewriterVisual();

    // 自测钩子：WAV 编码器与录音状态只读观测，不改变业务逻辑
    window.__v017Wav = {
      encode: encodeWav,
      resample: resampleLinear,
      sampleRate: WAV_RATE,
      channels: WAV_CHANNELS,
      bits: WAV_BITS,
    };
    window.__v017VoiceDebug = {
      info: function () {
        return {
          busy: state.busy,
          pointing: state.pointing,
          capture: Boolean(state.capture),
          recognition: Boolean(state.recognition),
          lastWavInfo: state.lastWavInfo,
        };
      },
      reset: reset,
    };

    if (btn && !canWav() && !canSpeech()) {
      btn.hidden = true;
      setMode("none");
    } else {
      setMode(canWav() ? "wav" : "web_speech");
      setButtonState("idle");
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
