/* 智汇账 · v0.16.19 语音输入（A2 重构：可复用引擎 + 可见状态条；v0.18.4 降采样抗混叠）
 *
 * 原 v0.16.18 只绑定 #ai-voice-btn；本版抽成 createController，挂 window.ZHZVoice：
 *   ZHZVoice.attach({ button, input, label, status, markVoiceFilled })
 *   → 返回控制器（含 reset / state），供 AI 弹窗与聊天面板共用同一套录音/识别能力。
 *
 * 行为与 v0.16.18 完全一致的部分：
 * 1) 按住说话 → AudioContext + ScriptProcessor 录音，重采样到 16kHz 16bit 单声道 WAV
 *    （v0.18.4：44.1k/48k 降采样改为窗口取平均的抗混叠低通，减少转写错字），
 *    松开 POST /api/asr/xunfei；接口失败/404/异常/12s 超时 → 无缝切 Web Speech；
 * 2) 识别文字只写入目标 input 并置 dataset.voiceFilled='1'（仅 AI 输入框），
 *    绝不自动发送；aiQuickCommand 包装保证语音文本走 SSE 确认链路；
 * 3) 打字机 .typewriter + .v017-caret 视觉沿用；
 * 4) window.__v017Wav / window.__v017VoiceDebug 自测钩子保留。
 *
 * 新增（v0.16.19）：
 * 5) 每个入口的可见状态条：聆听（脉冲）/ 识别中 / 已识别（绿，保留 3s）/ 降级（琥珀）/ 失败（红）；
 * 6) 聊天框麦克风识别文字只填 #mascot-chat-input，不自动发送。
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

  var lastWavInfo = null;
  var controllers = [];
  var bound = false;

  function byId(id) {
    return document.getElementById(id);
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

  /* ---------- WAV 编码（与 v0.16.18 同算法） ---------- */

  /** 重采样到 16kHz 单声道。
   *  v0.18.4：降采样（44.1k/48k → 16k）改为「窗口内取平均」的盒式低通 + 线性插值兜底。
   *  原先直接线性插值不做抗混叠，高频噪声会折叠进语音频段，安静环境也可能把「三十」听成「三百」；
   *  取平均等效低通滤波，去掉混叠噪声后送讯飞，转写准确率更稳；升采样/同采样率仍走线性插值。
   */
  function resampleLinear(input, sourceRate) {
    var src = Number(sourceRate) > 0 ? Number(sourceRate) : WAV_RATE;
    var outLen = Math.max(1, Math.round(input.length * WAV_RATE / src));
    var out = new Float32Array(outLen);
    var ratio = src / WAV_RATE;
    for (var i = 0; i < outLen; i += 1) {
      var start = i * ratio;
      var value;
      if (ratio > 1.2) {
        // 降采样：每个输出点覆盖的输入窗口取平均（盒式低通，抑制混叠）
        var from = Math.floor(start);
        var to = Math.min(input.length, Math.ceil(start + ratio));
        var sum = 0;
        var count = 0;
        for (var j = from; j < to; j += 1) {
          sum += input[j];
          count += 1;
        }
        value = count > 0 ? sum / count : 0;
      } else {
        var idx = Math.floor(start);
        if (idx >= input.length - 1) {
          value = input[input.length - 1] || 0;
        } else {
          var frac = start - idx;
          value = input[idx] * (1 - frac) + input[idx + 1] * frac;
        }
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
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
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
    lastWavInfo = {
      sourceRate: Number(sourceRate) || 0,
      inputSamples: total,
      outputSamples: pcm.length,
      dataBytes: dataLen,
      totalBytes: buffer.byteLength,
    };
    return new Blob([buffer], { type: "audio/wav" });
  }

  /* ---------- 可见状态条 ---------- */

  function clearStatusTimer(c) {
    if (c.state.statusTimer) {
      window.clearTimeout(c.state.statusTimer);
      c.state.statusTimer = 0;
    }
  }

  function dismissStatus(c) {
    var el = c.status;
    if (!el || el.hidden) {
      return;
    }
    clearStatusTimer(c);
    el.classList.add("is-fade");
    c.state.statusTimer = window.setTimeout(function () {
      el.hidden = true;
      el.classList.remove("is-fade");
    }, 320);
  }

  /**
   * kind: listening | working | ok | warn | error
   * autoHideMs > 0 时到点淡出（已识别 3s、失败/降级稍长）。
   */
  function showStatus(c, kind, text, autoHideMs) {
    var el = c.status;
    if (!el) {
      return;
    }
    clearStatusTimer(c);
    el.hidden = false;
    el.className = c.statusClass + " is-" + kind;
    el.textContent = String(text || "");
    c.state.statusKind = kind;
    if (autoHideMs) {
      c.state.statusTimer = window.setTimeout(function () {
        dismissStatus(c);
      }, autoHideMs);
    }
  }

  /* ---------- 控制器 ---------- */

  function createController(config) {
    var c = {
      button: config.button,
      input: config.input,
      label: config.label || null,
      status: config.status || null,
      statusClass: config.statusClass || "voice-status",
      markVoiceFilled: config.markVoiceFilled !== false,
      notify: typeof config.notify === "function" ? config.notify : notify,
      state: {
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
        statusKind: "",
        statusTimer: 0,
      },
    };

    c.clearTimers = function () {
      if (c.state.autoStopTimer) {
        window.clearTimeout(c.state.autoStopTimer);
        c.state.autoStopTimer = null;
      }
      if (c.state.recordingTimer) {
        window.clearInterval(c.state.recordingTimer);
        c.state.recordingTimer = null;
      }
    };

    c.setButtonState = function (kind) {
      var btn = c.button;
      if (!btn) {
        return;
      }
      var label = c.label;
      btn.classList.remove("is-recording", "is-working", "is-pending");
      if (kind === "pending") {
        btn.classList.add("is-pending");
        btn.setAttribute("aria-disabled", "true");
        if (label) { label.textContent = "准备中…"; }
        showStatus(c, "listening", "🎤 正在聆听…松开结束", 0);
        return;
      }
      if (kind === "recording") {
        btn.classList.add("is-recording");
        btn.disabled = false;
        btn.setAttribute("aria-disabled", "false");
        btn.setAttribute("aria-label", "松开识别");
        btn.title = "松开结束并识别";
        if (label) { label.textContent = "松开识别"; }
        showStatus(c, "listening", "🎤 正在聆听…松开结束", 0);
        return;
      }
      if (kind === "working") {
        btn.classList.add("is-working");
        btn.disabled = true;
        btn.setAttribute("aria-disabled", "true");
        btn.setAttribute("aria-label", "语音识别中");
        btn.title = "正在识别，请稍候";
        if (label) { label.textContent = "识别中…"; }
        showStatus(c, "working", "🎤 正在识别…", 0);
        return;
      }
      btn.disabled = false;
      btn.setAttribute("aria-disabled", "false");
      btn.setAttribute("aria-label", "按住说话，松开识别");
      btn.title = "按住说话，松开识别";
      if (label) { label.textContent = "按住说话"; }
      // 只收起「聆听 / 识别中」；已识别 / 失败 / 降级由各自定时器管
      if (c.state.statusKind === "listening" || c.state.statusKind === "working") {
        c.state.statusKind = "";
        dismissStatus(c);
      }
    };

    /** 识别成功：只填框，不发送。 */
    c.commit = function (text) {
      var input = c.input;
      var value = String(text == null ? "" : text).trim();
      if (!c.status && !c.input) {
        return;
      }
      if (!value) {
        showStatus(c, "error", "⚠️ 未识别到语音，请重试", 4200);
        c.notify("没有识别到文字，请再试一次", "warn");
        return;
      }
      if (input) {
        var max = Number(input.getAttribute("maxlength")) || 200;
        input.value = value.slice(0, max);
        if (c.markVoiceFilled) {
          // 语音来源标记：sendAiQuick 里的极速无确认分支必须跳过
          input.dataset.voiceFilled = "1";
          window.__v017VoiceFilledAt = Date.now();
        }
        if (typeof input.focus === "function") {
          input.focus();
        }
      }
      showStatus(c, "ok", "✅ 已识别：" + value, 3000);
      c.notify("已识别并填入输入框，请确认内容后点击发送", "success");
    };

    c.reset = function () {
      c.state.generation += 1;
      c.clearTimers();
      if (c.state.abortController) {
        try { c.state.abortController.abort(); } catch (ignored) { /* noop */ }
        c.state.abortController = null;
      }
      if (c.state.capture) {
        c.state.capture.stopped = true;
        disposeCapture(c.state.capture);
        c.state.capture = null;
      }
      if (c.state.recognition) {
        try {
          c.state.recognition.onresult = null;
          c.state.recognition.onerror = null;
          c.state.recognition.onend = null;
          if (typeof c.state.recognition.abort === "function") { c.state.recognition.abort(); }
        } catch (ignored) {
          /* 识别器已停止 */
        }
        c.state.recognition = null;
      }
      c.state.busy = false;
      c.state.pendingCancel = false;
      c.state.pointing = false;
      c.state.pointerId = null;
      c.setButtonState("idle");
    };

    /** Web Speech 兜底：只填框 + voiceFilled，不发送。 */
    c.startSpeech = function (fromPointer, pointerId) {
      var Ctor = window.webkitSpeechRecognition || window.SpeechRecognition;
      if (typeof Ctor !== "function") {
        setMode("none");
        showStatus(c, "error", "⚠️ 当前浏览器不支持语音识别，请手动输入", 4200);
        c.notify("当前浏览器不支持语音识别，请手动输入", "warn");
        c.reset();
        return;
      }
      setMode("web_speech");
      c.state.busy = true;
      if (fromPointer) {
        c.state.pointing = true;
        c.state.pointerId = typeof pointerId === "number" ? pointerId : null;
      }
      c.setButtonState(fromPointer ? "recording" : "working");
      var recognition;
      try {
        recognition = new Ctor();
      } catch (ignored) {
        showStatus(c, "error", "⚠️ 语音识别启动失败，请手动输入", 4200);
        c.notify("语音识别启动失败，请手动输入", "warn");
        c.reset();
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
        if (c.state.recognition === recognition) { c.state.recognition = null; }
        c.reset();
      };
      recognition.onresult = function (event) {
        var result = event && event.results && event.results[0] && event.results[0][0];
        var text = result ? result.transcript : "";
        finish();
        c.commit(text);
      };
      recognition.onerror = function (event) {
        var code = event && event.error ? String(event.error) : "unknown";
        finish();
        var reason = code === "not-allowed"
          ? "麦克风权限被拒绝，请手动输入"
          : (code === "no-speech" ? "未识别到语音，请重试" : "语音识别未成功（" + code + "）");
        showStatus(c, "error", "⚠️ " + reason, 4500);
        c.notify(reason, "warn");
      };
      recognition.onend = finish;
      c.state.recognition = recognition;
      try {
        recognition.start();
        c.state.autoStopTimer = window.setTimeout(function () {
          try { recognition.stop(); } catch (ignored) { finish(); }
        }, SPEECH_LIMIT_MS);
      } catch (ignored) {
        finish();
        showStatus(c, "error", "⚠️ 语音识别启动失败，请手动输入", 4200);
        c.notify("语音识别启动失败，请手动输入", "warn");
      }
    };

    c.startWavCapture = function () {
      var AC = window.AudioContext || window.webkitAudioContext;
      var fromPointer = c.state.pointing;
      var pointerId = c.state.pointerId;
      setMode("wav");
      c.setButtonState("pending");
      navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
      }).then(function (stream) {
        if (!c.state.busy || c.state.pendingCancel) {
          stopTracks(stream);
          c.reset();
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
          c.reset();
          if (canSpeech()) { c.startSpeech(fromPointer, pointerId); }
          else { c.notify("录音启动失败，请手动输入", "warn"); }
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
        c.state.capture = cap;
        c.state.startedAt = Date.now();
        c.setButtonState("recording");
        c.state.recordingTimer = window.setInterval(function () {
          if (c.state.capture === cap && Date.now() - c.state.startedAt >= MAX_VOICE_SECONDS * 1000) {
            c.stopCaptureAndSend();
          }
        }, 500);
      }).catch(function () {
        c.reset();
        if (canSpeech()) {
          showStatus(c, "warn", "已切换到浏览器识别", 2500);
          c.notify("麦克风不可用，已切换为系统语音识别", "warn");
          // 先让「已切换」停留一下再进入聆听态，避免状态条一闪而过
          window.setTimeout(function () {
            c.startSpeech(fromPointer, pointerId);
          }, 700);
        } else {
          showStatus(c, "error", "⚠️ 无法访问麦克风，请检查权限", 4200);
          c.notify("无法访问麦克风，请检查权限或手动输入", "warn");
        }
      });
    };

    c.fallbackToSpeech = function (gen) {
      if (gen !== c.state.generation) { return; }
      var fromPointer = c.state.pointing;
      var pointerId = c.state.pointerId;
      c.reset();
      if (canSpeech()) {
        showStatus(c, "warn", "已切换到浏览器识别", 2500);
        window.setTimeout(function () {
          c.startSpeech(fromPointer, pointerId);
        }, 700);
      } else {
        showStatus(c, "error", "⚠️ 语音转写服务暂不可用，请手动输入", 4500);
        c.notify("语音转写服务暂不可用，请手动输入", "warn");
      }
    };

    c.sendWav = function (blob) {
      if (!blob || !blob.size) {
        showStatus(c, "error", "⚠️ 录音为空，请重试", 3200);
        c.notify("录音为空，请重试", "warn");
        c.reset();
        return;
      }
      setMode("wav");
      c.setButtonState("working");
      var gen = c.state.generation;
      var form = new FormData();
      form.append("audio", blob, "voice-" + Date.now() + ".wav");
      var controller = typeof AbortController === "function" ? new AbortController() : null;
      var timer = controller ? window.setTimeout(function () {
        try { controller.abort(); } catch (ignored) { /* noop */ }
      }, REQUEST_TIMEOUT_MS) : null;
      c.state.abortController = controller;
      var settle = function () {
        if (timer) { window.clearTimeout(timer); }
        if (c.state.abortController === controller) { c.state.abortController = null; }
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
            if (gen !== c.state.generation) { return; }
            var data = result.data;
            if (result.ok && data && data.ok === true && typeof data.text === "string" && data.text.trim()) {
              settle();
              c.reset();
              c.commit(data.text);
              return;
            }
            settle();
            c.fallbackToSpeech(gen);
          })
          .catch(function () {
            settle();
            c.fallbackToSpeech(gen);
          });
      } catch (ignored) {
        settle();
        c.fallbackToSpeech(gen);
      }
    };

    c.stopCaptureAndSend = function () {
      var cap = c.state.capture;
      if (!cap || cap.stopped) { return; }
      cap.stopped = true;
      c.state.pointing = false;
      c.state.pointerId = null;
      c.clearTimers();
      var chunks = cap.chunks.slice();
      var sourceRate = cap.sourceRate;
      disposeCapture(cap);
      c.state.capture = null;
      if (!chunks.length) {
        showStatus(c, "error", "⚠️ 录音为空，请重试", 3200);
        c.notify("录音为空，请重试", "warn");
        c.reset();
        return;
      }
      var blob;
      try {
        blob = encodeWav(chunks, sourceRate);
      } catch (ignored) {
        c.reset();
        if (canSpeech()) { c.startSpeech(false); }
        else { c.notify("录音编码失败，请手动输入", "warn"); }
        return;
      }
      c.sendWav(blob);
    };

    c.stopSpeech = function () {
      var recognition = c.state.recognition;
      if (!recognition) { return; }
      try { recognition.stop(); } catch (ignored) { /* 已结束 */ }
    };

    c.onPointerDown = function (event) {
      if (!c.button || c.button.disabled) { return; }
      if (event && typeof event.preventDefault === "function") { event.preventDefault(); }
      if (c.state.busy || c.state.pointing) { return; } // 防重入
      c.state.busy = true;
      c.state.pendingCancel = false;
      c.state.pointing = true;
      c.state.pointerId = event && typeof event.pointerId === "number" ? event.pointerId : null;
      c.setButtonState("pending");
      // v0.16.19.5：指针捕获。状态条/布局变化即使把按钮挤动，指针事件仍归本按钮，
      // 不会再因 pointerleave 被误判成「松手」而取消录音（AI 弹窗上半部按不住的根因）。
      if (event && typeof event.pointerId === "number" && c.button.setPointerCapture) {
        try { c.button.setPointerCapture(event.pointerId); } catch (ignored) { /* 不支持则忽略 */ }
      }
      if (canWav()) {
        c.startWavCapture();
      } else if (canSpeech()) {
        c.startSpeech(true, c.state.pointerId);
      } else {
        setMode("none");
        c.button.hidden = true;
        showStatus(c, "error", "⚠️ 当前环境不支持语音输入，请手动输入", 4200);
        c.notify("当前环境不支持语音输入，请手动输入", "warn");
        c.reset();
      }
    };

    c.onPointerEnd = function (event) {
      if (!c.state.pointing) { return; }
      if (event && typeof event.pointerId === "number" && c.state.pointerId !== null &&
          event.pointerId !== c.state.pointerId) {
        return;
      }
      c.state.pointing = false;
      c.state.pointerId = null;
      // v0.16.19.5：释放指针捕获（与 pointerdown 时的 setPointerCapture 配对）
      if (c.button && c.button.releasePointerCapture && event &&
          typeof event.pointerId === "number") {
        try { c.button.releasePointerCapture(event.pointerId); } catch (ignored) { /* 已自动释放 */ }
      }
      if (c.state.capture) {
        c.stopCaptureAndSend();
        return;
      }
      if (c.state.recognition) {
        c.stopSpeech();
        return;
      }
      // 权限弹窗尚未结束时松开：取消本次请求
      c.state.pendingCancel = true;
      c.reset();
    };

    c.info = function () {
      return {
        busy: c.state.busy,
        pointing: c.state.pointing,
        capture: Boolean(c.state.capture),
        recognition: Boolean(c.state.recognition),
        lastWavInfo: lastWavInfo,
      };
    };

    c.destroy = function () {
      c.reset();
      var idx = controllers.indexOf(c);
      if (idx >= 0) { controllers.splice(idx, 1); }
    };

    return c;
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

  function controllerFor(target) {
    if (!target || typeof target.closest !== "function") {
      return null;
    }
    for (var i = 0; i < controllers.length; i += 1) {
      var c = controllers[i];
      if (c.button && (c.button === target || c.button.contains(target))) {
        return c;
      }
    }
    return null;
  }

  function bindDocument() {
    if (bound) {
      return;
    }
    bound = true;
    // v0.16.19.5：记录「当前正按住」的控制器与指针 id。
    // 用户在按钮内按下后小幅滑出（仍在 12px 容差内）再松开时，pointerup 的
    // target 已不在按钮上，controllerFor() 找不到控制器，会导致录音既不结束
    // 也不发送（卡在"正在聆听"）。这里按 pointerId 兜底结束本次录音。
    var activeController = null;
    var activePointerId = null;
    function noteActive(c, event) {
      activeController = c;
      activePointerId = event && typeof event.pointerId === "number" ? event.pointerId : null;
    }
    function clearActive() {
      activeController = null;
      activePointerId = null;
    }
    function endByTargetOrActive(event) {
      var c = controllerFor(event.target);
      if (c) {
        c.onPointerEnd(event);
        return;
      }
      if (activeController && (activePointerId === null || event.pointerId === activePointerId)) {
        activeController.onPointerEnd(event);
      }
    }
    document.addEventListener("pointerdown", function (event) {
      var c = controllerFor(event.target);
      if (c) {
        noteActive(c, event);
        c.onPointerDown(event);
      }
    }, true);
    document.addEventListener("pointerup", function (event) {
      endByTargetOrActive(event);
      clearActive();
    }, true);
    document.addEventListener("pointercancel", function (event) {
      endByTargetOrActive(event);
      clearActive();
    }, true);
    window.addEventListener("pagehide", function () {
      controllers.slice().forEach(function (c) { c.reset(); });
    });
  }

  /** 对外接口：attach({ button, input, label, status, markVoiceFilled, statusClass }) */
  function attach(config) {
    if (!config || !config.button) {
      return null;
    }
    for (var i = 0; i < controllers.length; i += 1) {
      if (controllers[i].button === config.button) {
        return controllers[i];
      }
    }
    var c = createController(config);
    controllers.push(c);
    bindDocument();

    var btn = c.button;
    // v0.16.19.5：pointerleave 加移动阈值。布局抖动（状态条撑高把按钮下推）
    // 会让指针“看似离开”，实际用户仍按着。只有真正移出按钮 12px 才判定放手；
    // 配合上面的 setPointerCapture，双保险保证按住期间不误取消。
    var LEAVE_TOLERANCE = 12;
    btn.addEventListener("pointerleave", function (event) {
      if (!c.state.pointing) { return; }
      var r = btn.getBoundingClientRect();
      var x = event.clientX;
      var y = event.clientY;
      var outside = x < r.left - LEAVE_TOLERANCE || x > r.right + LEAVE_TOLERANCE ||
                    y < r.top - LEAVE_TOLERANCE || y > r.bottom + LEAVE_TOLERANCE;
      // 捕获生效时浏览器不该再派 pointerleave；万一派了且指针仍在容差内，就不取消。
      if (!outside && c.state.capture) { return; }
      if (!outside) { return; }
      c.onPointerEnd(event);
    }, false);
    btn.addEventListener("keydown", function (event) {
      if ((event.key === " " || event.key === "Enter") && !event.repeat) {
        c.onPointerDown({ target: btn, preventDefault: function () { event.preventDefault(); } });
      }
    });
    btn.addEventListener("keyup", function (event) {
      if (event.key === " " || event.key === "Enter") { c.onPointerEnd({}); }
    });

    if (!canWav() && !canSpeech()) {
      btn.hidden = true;
      setMode("none");
    } else if (c.state.statusKind === "" && !btn.classList.contains("is-recording")) {
      setMode(canWav() ? "wav" : "web_speech");
      c.setButtonState("idle");
    }
    return c;
  }

  function detach(controller) {
    if (controller && typeof controller.destroy === "function") {
      controller.destroy();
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
        window.runAiStream(text, false, "ai_voice");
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

  var aiController = null;
  var chatController = null;

  function init() {
    installFastPathGuard();
    installTypewriterVisual();

    var aiBtn = byId("ai-voice-btn");
    if (aiBtn) {
      aiController = attach({
        button: aiBtn,
        input: byId("ai-input"),
        label: aiBtn.querySelector(".ai-voice-label"),
        status: byId("ai-voice-status"),
        statusClass: "voice-status",
        markVoiceFilled: true,
      });
    }

    var chatBtn = byId("mascot-chat-voice");
    if (chatBtn) {
      chatController = attach({
        button: chatBtn,
        input: byId("mascot-chat-input"),
        label: null,
        status: byId("mascot-chat-voice-status"),
        statusClass: "voice-status voice-status--chat",
        markVoiceFilled: false,
      });
    }

    var modal = byId("ai-modal");
    if (modal) {
      modal.addEventListener("hidden.bs.modal", function () {
        if (aiController) { aiController.reset(); }
      });
      modal.addEventListener("click", function (event) {
        if (event && event.target && event.target.hasAttribute &&
            event.target.hasAttribute("data-bs-dismiss")) {
          if (aiController) { aiController.reset(); }
        }
      }, true);
    }

    // 聊天面板关闭 / 切换页面时，把聊天语音控制器停掉
    var panel = byId("mascot-chat");
    if (panel && typeof MutationObserver === "function") {
      var observer = new MutationObserver(function () {
        if (panel.hidden && chatController) {
          chatController.reset();
          if (chatController.status) {
            chatController.status.hidden = true;
            chatController.status.className = chatController.statusClass;
          }
          chatController.state.statusKind = "";
        }
      });
      observer.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
    }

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
        return aiController ? aiController.info() : {
          busy: false, pointing: false, capture: false, recognition: false, lastWavInfo: lastWavInfo,
        };
      },
      reset: function () {
        if (aiController) { aiController.reset(); }
      },
      infoAll: function () {
        return controllers.map(function (c) {
          return {
            id: c.button ? c.button.id : "",
            statusKind: c.state.statusKind,
            statusText: c.status ? String(c.status.textContent || "") : "",
            statusHidden: c.status ? c.status.hidden : true,
          };
        });
      },
      resetAll: function () {
        controllers.slice().forEach(function (c) { c.reset(); });
      },
      controllers: function () {
        return controllers.slice();
      },
    };
  }

  window.ZHZVoice = {
    version: "0.16.19",
    attach: attach,
    detach: detach,
    canWav: canWav,
    canSpeech: canSpeech,
    notify: notify,
    stopAll: function () {
      controllers.slice().forEach(function (c) { c.reset(); });
    },
    controller: function (id) {
      for (var i = 0; i < controllers.length; i += 1) {
        if (controllers[i].button && controllers[i].button.id === id) {
          return controllers[i];
        }
      }
      return null;
    },
    status: function (id) {
      var c = this.controller(id);
      return c && c.status ? c.status : null;
    },
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
