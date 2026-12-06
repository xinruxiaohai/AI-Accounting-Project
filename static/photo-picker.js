/* 智汇账 · 应用内图片导入面板
 * 只增强「账单截图」业务入口（显式 id 白名单 + data-photo-picker 标记）：
 * 拦截原生点击，改为拖拽 / 粘贴 / 预览面板，确认时用 DataTransfer 回填原 input 并触发 change。
 * 其它 image input（头像 / 背景图 / 反馈附件等）一律放行原生行为。
 * 无外部依赖；不修改任何业务脚本。
 */
(function () {
  'use strict';

  // H2：显式白名单，避免按 accept*=image 宽泛拦截单图入口
  var ALLOWED_INPUT_IDS = ['fab-shot-file', 'mascot-chat-file'];
  // createObjectURL 失败时的占位缩略图（不丢文件，仍可确认回填）
  var PLACEHOLDER_SRC = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80">' +
      '<rect width="80" height="80" fill="#eef2f7"/>' +
      '<path d="M12 58l14-14 10 10 10-9 22 21" fill="none" stroke="#94a3b8" stroke-width="4"/>' +
      '<circle cx="28" cy="26" r="6" fill="#94a3b8"/>' +
      '<text x="40" y="74" text-anchor="middle" font-size="9" fill="#64748b">预览不可用</text>' +
    '</svg>');

  var bypassed = new WeakSet();
  var initialized = false;
  var observer = null;
  var state = {
    target: null,
    trigger: null,
    overlay: null,
    panel: null,
    files: [], // { file: File, url: string|null }
    boundInputs: []
  };

  var supportsDataTransfer = (function () {
    try {
      return typeof DataTransfer === 'function' && !!new DataTransfer();
    } catch (err) {
      return false;
    }
  })();

  function slice(list) {
    return Array.prototype.slice.call(list || []);
  }

  function isImage(file) {
    if (!file) return false;
    return /^image\//i.test(file.type || '') ||
      /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(file.name || '');
  }

  function pickImages(list) {
    return slice(list).filter(isImage);
  }

  // H2：只有显式 id 白名单或 data-photo-picker 标记的 file input 才被增强。
  function isPhotoInput(input) {
    if (!input || input.tagName !== 'INPUT') return false;
    if (String(input.type || '').toLowerCase() !== 'file') return false;
    if (input.hasAttribute('data-photo-picker')) return true;
    return ALLOWED_INPUT_IDS.indexOf(input.id || '') >= 0;
  }

  function findInputs() {
    return slice(document.querySelectorAll('input[type="file"]')).filter(isPhotoInput);
  }

  function bindInputs() {
    findInputs().forEach(function (input) {
      if (state.boundInputs.indexOf(input) >= 0) return;
      state.boundInputs.push(input);
      input.addEventListener('click', onInputClick, true);
    });
  }

  // H2：动态插入的白名单 input 也补绑（普通 image input 仍不被拦截）
  function watchDom() {
    if (typeof MutationObserver !== 'function') return;
    observer = new MutationObserver(function (records) {
      var found = false;
      records.forEach(function (record) {
        slice(record.addedNodes).forEach(function (node) {
          if (!node || node.nodeType !== 1) return;
          if (isPhotoInput(node)) found = true;
          if (node.querySelectorAll && node.querySelectorAll('input[type="file"]').length) found = true;
        });
      });
      if (found) bindInputs();
    });
    observer.observe(document.documentElement || document, { childList: true, subtree: true });
  }

  function init() {
    if (initialized) return;
    initialized = true;
    function start() {
      bindInputs();
      watchDom();
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  }

  function onInputClick(event) {
    if (bypassed.has(event.currentTarget)) return;
    event.preventDefault();
    event.stopPropagation();
    openPanel(event.currentTarget);
  }

  function buildPanel() {
    var overlay = document.createElement('div');
    overlay.className = 'pp-overlay';
    overlay.setAttribute('data-photo-picker', '');
    overlay.innerHTML = '' +
      '<section class="pp-dialog" role="dialog" aria-modal="true" aria-labelledby="pp-title" tabindex="-1">' +
        '<header class="pp-header">' +
          '<div class="pp-heading">' +
            '<span class="pp-heading-icon" aria-hidden="true">' +
              '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
                '<rect x="3" y="4" width="18" height="16" rx="3"></rect><circle cx="8.5" cy="9.5" r="1.6"></circle>' +
                '<path d="M4 17.5l4.8-4.4 3.4 3 3-2.6 4.8 4"></path>' +
              '</svg>' +
            '</span>' +
            '<div><h2 id="pp-title">添加账单截图</h2><p>拖拽、粘贴或多选，一次导入更轻松</p></div>' +
          '</div>' +
          '<button type="button" class="pp-close" data-pp-close aria-label="关闭导入面板">×</button>' +
        '</header>' +

        '<div class="pp-body">' +
          '<div class="pp-dropzone" data-pp-drop tabindex="0" role="button" aria-label="拖入图片或点击从本地选择">' +
            '<span class="pp-drop-icon" aria-hidden="true">' +
              '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
                '<path d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5"></path>' +
                '<path d="M4 15v3a2 2 0 002 2h12a2 2 0 002-2v-3"></path>' +
              '</svg>' +
            '</span>' +
            '<strong>把截图拖到这里，或 Ctrl+V 粘贴</strong>' +
            '<span class="pp-drop-hint">也可以点击此区域，从本地文件选择 · 支持 JPG / PNG / WEBP</span>' +
          '</div>' +

          '<div class="pp-preview" data-pp-preview hidden>' +
            '<div class="pp-preview-head">' +
              '<span>已选择 <b data-pp-count>0</b> 张截图</span>' +
              '<button type="button" class="pp-text-button" data-pp-clear>清空</button>' +
            '</div>' +
            '<div class="pp-grid" data-pp-grid></div>' +
            '<p class="pp-more" data-pp-more hidden></p>' +
          '</div>' +

          '<p class="pp-status" data-pp-status role="status" hidden></p>' +
        '</div>' +

        '<footer class="pp-footer">' +
          '<button type="button" class="pp-secondary" data-pp-native>从本地文件选择</button>' +
          '<button type="button" class="pp-primary" data-pp-confirm disabled>确认导入 0 张</button>' +
        '</footer>' +
      '</section>';
    return overlay;
  }

  function openPanel(input) {
    if (!input) return;
    if (state.overlay) closePanel();

    state.target = input;
    state.trigger = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
    state.files = [];
    state.overlay = buildPanel();
    state.panel = state.overlay.querySelector('.pp-dialog');
    document.body.appendChild(state.overlay);
    document.body.classList.add('pp-open');

    wirePanelEvents();
    state.panel.focus({ preventScroll: true });
  }

  function wirePanelEvents() {
    var overlay = state.overlay;
    var dropzone = overlay.querySelector('[data-pp-drop]');

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) closePanel();
    });
    overlay.querySelector('[data-pp-close]').addEventListener('click', closePanel);
    overlay.querySelector('[data-pp-clear]').addEventListener('click', clearFiles);
    overlay.querySelector('[data-pp-confirm]').addEventListener('click', confirmImport);
    overlay.querySelector('[data-pp-native]').addEventListener('click', useNativePicker);

    dropzone.addEventListener('click', useNativePicker);
    dropzone.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        useNativePicker();
      }
    });

    dropzone.addEventListener('dragenter', function (event) {
      event.preventDefault();
      dropzone.classList.add('is-dragover');
    });
    dropzone.addEventListener('dragover', function (event) {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      dropzone.classList.add('is-dragover');
    });
    dropzone.addEventListener('dragleave', function (event) {
      if (!dropzone.contains(event.relatedTarget)) dropzone.classList.remove('is-dragover');
    });
    dropzone.addEventListener('drop', function (event) {
      event.preventDefault();
      event.stopPropagation();
      dropzone.classList.remove('is-dragover');
      addFiles(event.dataTransfer && event.dataTransfer.files);
    });

    document.addEventListener('keydown', onDocumentKeyDown, true);
    document.addEventListener('dragover', onDocumentDragOver);
    document.addEventListener('drop', onDocumentDrop);
    document.addEventListener('paste', onDocumentPaste);
  }

  function onDocumentKeyDown(event) {
    if (!state.overlay) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePanel();
      return;
    }
    if (event.key !== 'Tab' || !state.panel) return;
    var focusable = slice(state.panel.querySelectorAll('button:not([disabled]), [tabindex="0"]')).filter(function (el) {
      return el.offsetParent !== null;
    });
    if (!focusable.length) return;
    var first = focusable[0];
    var last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function onDocumentDragOver(event) {
    if (state.overlay) event.preventDefault();
  }

  function onDocumentDrop(event) {
    if (state.overlay) event.preventDefault();
  }

  function onDocumentPaste(event) {
    if (!state.overlay) return;
    var clipboard = event.clipboardData || window.clipboardData;
    var candidates = [];
    if (clipboard && clipboard.items && clipboard.items.length) {
      slice(clipboard.items).forEach(function (item) {
        if (item && item.kind === 'file') {
          var file = item.getAsFile && item.getAsFile();
          if (file) candidates.push(file);
        }
      });
    } else if (clipboard && clipboard.files) {
      candidates = slice(clipboard.files);
    }
    var images = pickImages(candidates);
    if (!images.length) return;
    event.preventDefault();
    addFiles(images);
  }

  function addFiles(list) {
    var images = pickImages(list);
    if (!images.length) {
      setStatus('只识别图片文件，请拖入 JPG / PNG / WEBP 截图。', true);
      return;
    }

    // H2：尊重目标 input 的 multiple 属性；单选型只保留第一张并提示
    var singleMode = !!(state.target && !state.target.multiple);
    var truncated = singleMode && images.length > 1;
    if (singleMode) {
      revokeAll();
      state.files = [];
      images = images.slice(0, 1);
    }

    setStatus('');
    var previewFailed = false;
    images.forEach(function (file) {
      var url = null;
      try {
        url = URL.createObjectURL(file);
      } catch (err) {
        // H2：预览失败不丢文件，保留 file 并用占位图，仍可确认回填
        previewFailed = true;
      }
      state.files.push({ file: file, url: url });
    });
    render();

    if (truncated) {
      setStatus('只能选 1 张，已保留第 1 张。', true);
    } else if (previewFailed) {
      setStatus('部分截图预览不可用，但文件已保留，可正常确认导入。', true);
    }
  }

  function clearFiles() {
    revokeAll();
    state.files = [];
    setStatus('');
    render();
  }

  function revokeAll() {
    state.files.forEach(function (item) {
      if (!item.url) return; // H2：占位图项没有 objectURL
      try { URL.revokeObjectURL(item.url); } catch (err) { /* 忽略重复释放 */ }
    });
  }

  function setStatus(text, isError) {
    if (!state.overlay) return;
    var status = state.overlay.querySelector('[data-pp-status]');
    status.textContent = text || '';
    status.hidden = !text;
    status.classList.toggle('is-error', !!isError);
  }

  function render() {
    if (!state.overlay) return;
    var grid = state.overlay.querySelector('[data-pp-grid]');
    var preview = state.overlay.querySelector('[data-pp-preview]');
    var count = state.overlay.querySelector('[data-pp-count]');
    var more = state.overlay.querySelector('[data-pp-more]');
    var confirm = state.overlay.querySelector('[data-pp-confirm]');
    var total = state.files.length;

    grid.textContent = '';
    state.files.slice(0, 6).forEach(function (item, index) {
      var tile = document.createElement('div');
      tile.className = 'pp-tile';

      var img = document.createElement('img');
      img.src = item.url || PLACEHOLDER_SRC; // H2：createObjectURL 失败时给占位图
      img.alt = item.url ? '截图预览 ' + (index + 1) : '截图预览不可用 ' + (index + 1);
      if (!item.url) img.classList.add('is-placeholder');
      tile.appendChild(img);

      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'pp-tile-remove';
      remove.setAttribute('data-pp-remove', String(index));
      remove.setAttribute('aria-label', '移除第 ' + (index + 1) + ' 张截图');
      remove.textContent = '×';
      remove.addEventListener('click', function () { removeAt(index); });
      tile.appendChild(remove);

      var name = document.createElement('span');
      name.className = 'pp-tile-name';
      name.textContent = item.file.name || '截图';
      tile.appendChild(name);
      grid.appendChild(tile);
    });

    count.textContent = String(total);
    confirm.disabled = total === 0;
    confirm.textContent = '确认导入 ' + total + ' 张';
    preview.hidden = total === 0;
    if (total > 6) {
      more.hidden = false;
      more.textContent = '还有 ' + (total - 6) + ' 张未显示，将一并导入';
    } else {
      more.hidden = true;
      more.textContent = '';
    }
  }

  function removeAt(index) {
    var item = state.files[index];
    if (!item) return;
    if (item.url) {
      try { URL.revokeObjectURL(item.url); } catch (err) { /* 忽略 */ }
    }
    state.files.splice(index, 1);
    render();
  }

  function confirmImport() {
    if (!state.target || !state.files.length) return;
    var target = state.target;
    if (!supportsDataTransfer) {
      useNativePicker();
      return;
    }
    try {
      var transfer = new DataTransfer();
      state.files.forEach(function (item) { transfer.items.add(item.file); });
      target.files = transfer.files;
      target.dispatchEvent(new Event('change', { bubbles: true }));
    } finally {
      closePanel();
    }
  }

  function useNativePicker() {
    var target = state.target;
    if (!target) return;
    closePanel();
    bypassed.add(target);
    try {
      target.click();
    } finally {
      setTimeout(function () { bypassed.delete(target); }, 0);
    }
  }

  function closePanel() {
    if (!state.overlay) return;
    document.removeEventListener('keydown', onDocumentKeyDown, true);
    document.removeEventListener('dragover', onDocumentDragOver);
    document.removeEventListener('drop', onDocumentDrop);
    document.removeEventListener('paste', onDocumentPaste);
    document.body.classList.remove('pp-open');

    revokeAll();
    state.files = [];
    if (state.overlay.parentNode) state.overlay.parentNode.removeChild(state.overlay);
    state.overlay = null;
    state.panel = null;
    state.target = null;

    if (state.trigger && document.contains(state.trigger) && state.trigger.focus) {
      state.trigger.focus({ preventScroll: true });
    }
    state.trigger = null;
  }

  window.zhzPhotoPicker = {
    isOpen: function () { return !!state.overlay; },
    open: function (input) { openPanel(input || state.target); },
    close: closePanel
  };

  init();
})();
