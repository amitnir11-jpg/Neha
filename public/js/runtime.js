(function () {
  const APP_VERSION = '2.0.125';
  const SERVICE_WORKER_VERSION = APP_VERSION;
  const VERSION_RELOAD_KEY = 'dakshVersionReloadAttempt';
  const PRESERVED_LOCAL_KEYS = new Set([
    'dakshToken',
    'dakshUser',
    'dakshDeviceId',
    'dakshRememberMe',
    'dakshSessionPersistence',
    'dakshAssignedDealers',
    'dakshActiveDealerId',
    VERSION_RELOAD_KEY
  ]);
  const PRESERVED_LOCAL_PREFIXES = ['dakshInventorySyncQueue', 'dakshActiveDealerId'];

  function clean(value) {
    return String(value === undefined || value === null ? '' : value).trim();
  }

  function serverVersion() {
    const config = window.DAKSH_CONFIG || {};
    return clean(config.appVersion || config.webScannerBuild || config.mobileAppVersion || config.version || '');
  }

  function storageGet(key) {
    try {
      return window.localStorage ? localStorage.getItem(key) || '' : '';
    } catch (_) {
      return '';
    }
  }

  function storageSet(key, value) {
    try {
      if (window.localStorage) localStorage.setItem(key, value);
    } catch (_) {}
  }

  function storageRemove(key) {
    try {
      if (window.localStorage) localStorage.removeItem(key);
    } catch (_) {}
  }

  function versionReloadSignature(build) {
    return `${APP_VERSION}->${clean(build)}`;
  }

  async function clearBrowserCacheStorage() {
    if (!window.caches || typeof caches.keys !== 'function') return;
    const keys = await caches.keys().catch(() => []);
    await Promise.all(keys.map((key) => caches.delete(key).catch(() => false)));
  }

  async function unregisterServiceWorkers() {
    if (!navigator.serviceWorker || typeof navigator.serviceWorker.getRegistrations !== 'function') return;
    const registrations = await navigator.serviceWorker.getRegistrations().catch(() => []);
    await Promise.all(registrations.map((registration) => registration.unregister().catch(() => false)));
  }

  function clearLocalBrowserStorage() {
    try {
      if (!window.localStorage) return;
      const keys = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        const preserve = key && (
          PRESERVED_LOCAL_KEYS.has(key) ||
          PRESERVED_LOCAL_PREFIXES.some((prefix) => key === prefix || key.startsWith(`${prefix}:`))
        );
        if (key && key.startsWith('daksh') && !preserve) keys.push(key);
      }
      keys.forEach((key) => localStorage.removeItem(key));
    } catch (_) {}
  }

  function clearSessionBrowserStorage() {
    try {
      if (!window.sessionStorage) return;
      const keys = [];
      for (let i = 0; i < sessionStorage.length; i += 1) {
        const key = sessionStorage.key(i);
        const preserve = key && (PRESERVED_LOCAL_KEYS.has(key)
          || PRESERVED_LOCAL_PREFIXES.some(prefix => key === prefix || key.startsWith(`${prefix}:`)));
        if (key && key.startsWith('daksh') && !preserve) keys.push(key);
      }
      keys.forEach(key => sessionStorage.removeItem(key));
    } catch (_) {}
  }

  async function clearClientCaches() {
    await clearBrowserCacheStorage();
    clearLocalBrowserStorage();
    clearSessionBrowserStorage();
    await unregisterServiceWorkers();
  }

  async function refreshForVersionMismatch(serverBuild = '') {
    const build = clean(serverBuild);
    if (!build) return false;
    if (build === APP_VERSION) {
      storageRemove(VERSION_RELOAD_KEY);
      return false;
    }
    const signature = versionReloadSignature(build);
    if (storageGet(VERSION_RELOAD_KEY) === signature) {
      console.warn('[DAKSH_RUNTIME] Version mismatch remained after reload; continuing without another reload.', {
        appVersion: APP_VERSION,
        serverBuild: build
      });
      return false;
    }
    storageSet(VERSION_RELOAD_KEY, signature);
    await clearClientCaches().catch(() => undefined);
    window.location.reload();
    return true;
  }

  async function clearCacheAndReload() {
    await clearClientCaches().catch(() => undefined);
    window.location.reload();
  }

  async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return null;
    if (window.location.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1'].includes(window.location.hostname)) return null;
    try {
      return await navigator.serviceWorker.register(`/sw.js?v=${encodeURIComponent(SERVICE_WORKER_VERSION)}`, { scope: '/' });
    } catch (error) {
      console.warn('Service worker registration failed', error);
      return null;
    }
  }

  window.DAKSH_APP_VERSION = APP_VERSION;
  window.DAKSH_RUNTIME = {
    APP_VERSION,
    SERVICE_WORKER_VERSION,
    clearClientCaches,
    clearCacheAndReload,
    refreshForVersionMismatch,
    registerServiceWorker
  };

  const initialServerVersion = serverVersion();
  if (initialServerVersion) {
    Promise.resolve().then(() => refreshForVersionMismatch(initialServerVersion).catch(() => undefined));
  }

  window.addEventListener('load', () => {
    registerServiceWorker().catch(() => undefined);
  });
})();
