(() => {
  const versionLabel = document.getElementById('about-app-version');
  if (!versionLabel) return;
  fetch('/api/version')
    .then(response => response.ok ? response.json() : null)
    .then(data => {
      if (data && typeof data.version === 'string' && data.version.trim()) {
        versionLabel.textContent = data.version;
      }
    })
    .catch(() => {});
})();
