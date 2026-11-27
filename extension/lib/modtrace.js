'use strict';

/**
 * ModTrace content-script helper (v1.0.0).
 * Every router call goes through the background worker and degrades silently.
 * The existing download path never depends on these helpers.
 */
(() => {
  const send = (message) => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) return resolve({ ok: false, offline: true });
        resolve(response || { ok: false, offline: true });
      });
    } catch (_) {
      resolve({ ok: false, offline: true });
    }
  });

  function modSnapshot() {
    const path = location.pathname || '';
    const match = path.match(/\/mods\/(\d+)/);
    const meta = (name) => {
      const el = document.querySelector('meta[name="' + name + '"], meta[property="og:' + name + '"]');
      return el ? String(el.getAttribute('content') || '').trim() : '';
    };
    let version = '';
    const fileWidget = document.querySelector('mod-file-download[file], mod-download-buttons[main-file]');
    if (fileWidget) {
      try {
        const payload = JSON.parse(fileWidget.getAttribute('file') || fileWidget.getAttribute('main-file') || '{}');
        version = String(payload.version || '').trim();
      } catch (_) { /* ignore malformed page JSON */ }
    }
    if (!version) {
      const found = (document.title || '').match(/\bv?(\d+(?:\.\d+){1,3})\b/);
      version = found ? found[1] : '';
    }
    const authorEl = document.querySelector('meta[name="author"], .author a, [class*="author"] a');
    const U = globalThis.NexusDownloader;
    return {
      modId: match ? match[1] : '',
      name: meta('title') || document.title || '',
      game: U && typeof U.gameDomainFromPath === 'function' ? U.gameDomainFromPath(path) : '',
      author: (authorEl && (authorEl.textContent || authorEl.getAttribute('content') || '').trim()) || meta('author'),
      version,
      url: location.href,
      visitAt: Date.now()
    };
  }

  globalThis.ModTrace = {
    checkDuplicate(payload) {
      return send(Object.assign({ type: 'nd:modtraceCheck' }, payload || {}));
    },
    reportVisit(payload) {
      return send(Object.assign({ type: 'nd:modtraceVisit' }, payload || {}));
    },
    status() {
      return send({ type: 'nd:modtraceStatus' });
    },
    syncCollection(payload) {
      return send(Object.assign({ type: 'nd:modtraceCollectionSync' }, payload || {}));
    },
    syncTask(payload) {
      return send(Object.assign({ type: 'nd:modtraceTask' }, payload || {}));
    },
    modSnapshot
  };
})();
