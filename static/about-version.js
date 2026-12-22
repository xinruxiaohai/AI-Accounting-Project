(() => {
  const REMOTE_ORIGIN = 'https://8.148.195.195';
  const REMOTE_UPDATE_URL = REMOTE_ORIGIN + '/api/app-update';
  const CHECK_TIMEOUT_MS = 8000;

  const versionLabel = document.getElementById('about-app-version');
  const editionLabel = document.getElementById('about-app-edition');
  const pane = document.getElementById('settings-pane-about');
  const checkBtn = document.getElementById('about-check-update-btn');
  const statusLabel = document.getElementById('about-update-status');
  const resultBox = document.getElementById('about-update-result');
  const notesLabel = document.getElementById('about-update-notes');
  const downloadLink = document.getElementById('about-update-link');
  const windowsLink = document.getElementById('about-update-windows-link');
  const androidLink = document.getElementById('about-update-android-link');

  if (!versionLabel && !pane && !checkBtn) return;

  function detectPlatform() {
    if (window.__ZHZ_PLATFORM__ === 'android-preview') return 'android-preview';
    if (window.__ZHZ_DESKTOP__ === true || window.pywebview) return 'desktop';
    return 'web';
  }

  function getPlatform() {
    return detectPlatform();
  }

  function editionText(platform) {
    if (platform === 'android-preview') return '手机端预览版';
    if (platform === 'desktop') return 'Windows 桌面端';
    return '';
  }

  function applyEdition(platform) {
    if (!editionLabel) return;
    const text = editionText(platform);
    editionLabel.textContent = text;
    editionLabel.hidden = !text;
  }

  function setVersionText(version) {
    if (!versionLabel) return;
    if (version) versionLabel.textContent = version;
  }

  function readInjectedVersion() {
    const injected = window.__ZHZ_APP_VERSION__;
    return typeof injected === 'string' ? injected.trim() : '';
  }

  async function fetchJson(url) {
    const options = { cache: 'no-store' };
    let controller = null;
    let timer = null;
    if (typeof AbortController === 'function') {
      controller = new AbortController();
      options.signal = controller.signal;
      timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
    }
    try {
      const response = await fetch(url, options);
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return await response.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function resolveCurrentVersion(platform) {
    const injected = readInjectedVersion();
    if (injected) return injected;
    try {
      const data = await fetchJson('/api/version');
      if (data && typeof data.version === 'string' && data.version.trim()) {
        return data.version.trim();
      }
    } catch (err) {
      // 本地版本接口不可用时保持「暂不可用」
    }
    return '';
  }

  function parseVersion(raw) {
    const text = String(raw || '').trim().replace(/^v/i, '');
    const parts = text.split('-');
    const core = parts[0] || '';
    const nums = core.split('.').map((segment) => {
      const match = /^\d+/.exec(segment.trim());
      return match ? parseInt(match[0], 10) : 0;
    });
    while (nums.length < 3) nums.push(0);
    return { nums, prerelease: parts.length > 1 };
  }

  // 只比较数字段（1.2.3 语义）；-preview 等预发布后缀不视为更高版本
  function compareVersions(a, b) {
    const left = parseVersion(a).nums;
    const right = parseVersion(b).nums;
    const length = Math.max(left.length, right.length);
    for (let i = 0; i < length; i += 1) {
      const x = left[i] || 0;
      const y = right[i] || 0;
      if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
  }

  function resolveUrl(href, remote) {
    if (typeof href !== 'string' || !href.trim()) return '';
    const value = href.trim();
    if (/^https?:\/\//i.test(value)) return value;
    if (!remote) return value;
    return REMOTE_ORIGIN + (value.charAt(0) === '/' ? value : '/' + value);
  }

  function setLink(link, href, visible) {
    if (!link) return;
    if (visible && href) {
      link.href = href;
      link.hidden = false;
    } else {
      link.hidden = true;
    }
  }

  function hideResult() {
    if (resultBox) resultBox.hidden = true;
    setLink(downloadLink, '', false);
    setLink(windowsLink, '', false);
    setLink(androidLink, '', false);
  }

  function showResult(latest, remote) {
    if (!resultBox) return;
    const downloads = (latest && latest.downloads) || {};
    const pageUrl = resolveUrl(downloads.downloads_page || '/static/downloads.html', remote);
    setLink(downloadLink, pageUrl, true);
    setLink(windowsLink, resolveUrl(downloads.windows_exe || '', remote), !!downloads.windows_exe);
    setLink(androidLink, resolveUrl(downloads.android_preview || '', remote), !!downloads.android_preview);
    if (notesLabel) {
      const notes = typeof latest.notes === 'string' ? latest.notes.trim() : '';
      notesLabel.textContent = notes;
      notesLabel.hidden = !notes;
    }
    resultBox.hidden = false;
  }

  function setStatus(text) {
    if (statusLabel) statusLabel.textContent = text;
  }

  function setBusy(busy) {
    if (!checkBtn) return;
    checkBtn.disabled = busy;
    checkBtn.textContent = busy ? '检查中…' : '检查更新';
    checkBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  let loading = false;

  async function checkForUpdate() {
    if (loading) return;
    loading = true;
    const platform = getPlatform();
    const remote = platform !== 'web';
    applyEdition(platform);
    setBusy(true);
    setStatus('正在检查更新…');
    hideResult();
    try {
      const current = await resolveCurrentVersion(platform);
      setVersionText(current);
      if (!current) {
        setStatus('无法获取当前版本，请稍后重试');
        return;
      }
      const latest = await fetchJson(remote ? REMOTE_UPDATE_URL : '/api/app-update');
      if (!latest || typeof latest.version !== 'string' || !latest.version.trim()) {
        setStatus('检查更新失败，请稍后重试');
        return;
      }
      const latestVersion = latest.version.trim();
      const cmp = compareVersions(latestVersion, current);
      if (cmp > 0) {
        setStatus('发现新版本 ' + latestVersion);
        showResult(latest, remote);
        return;
      }
      const currentInfo = parseVersion(current);
      if (platform === 'android-preview' && currentInfo.prerelease) {
        setStatus('已是最新（手机端预览版）');
      } else {
        setStatus('已是最新版本');
      }
    } catch (err) {
      setStatus('检查更新失败，请检查网络后重试');
    } finally {
      setBusy(false);
      loading = false;
    }
  }

  // 初始化：先展示当前端版本（不触发远程检查）
  async function initVersion() {
    const platform = getPlatform();
    applyEdition(platform);
    const current = await resolveCurrentVersion(platform);
    if (current) setVersionText(current);
  }

  let autoChecked = false;
  function maybeAutoCheck() {
    if (autoChecked) return;
    if (!pane || pane.hidden) return;
    autoChecked = true;
    checkForUpdate();
  }

  if (checkBtn) {
    checkBtn.addEventListener('click', () => {
      checkForUpdate();
    });
  }

  document.addEventListener('click', (event) => {
    const tab = event.target && event.target.closest
      ? event.target.closest('[data-settings-tab="about"]')
      : null;
    if (!tab) return;
    setTimeout(maybeAutoCheck, 0);
  });

  if (pane && typeof MutationObserver === 'function') {
    const observer = new MutationObserver(() => {
      maybeAutoCheck();
    });
    observer.observe(pane, { attributes: true, attributeFilter: ['hidden'] });
  }

  window.addEventListener('pywebviewready', () => {
    applyEdition(getPlatform());
  });

  initVersion();
  maybeAutoCheck();
})();
