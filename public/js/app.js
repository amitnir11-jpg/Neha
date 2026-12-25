(function () {
  function storageGet(key) {
    try {
      const sessionValue = window.sessionStorage ? sessionStorage.getItem(key) : null;
      if (sessionValue !== null) return sessionValue;
      return window.localStorage ? localStorage.getItem(key) : null;
    } catch (error) {
      console.warn('Browser storage read failed:', key, error);
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      if (window.localStorage) localStorage.setItem(key, value);
    } catch (error) {
      console.warn('Local browser storage write failed:', key, error);
    }
  }

  function sessionStorageSet(key, value) {
    try {
      if (window.sessionStorage) sessionStorage.setItem(key, value);
    } catch (error) {
      console.warn('Session storage write failed:', key, error);
    }
  }

  function updateRotatedAuthToken(token) {
    const value = String(token || '').trim();
    if (!value) return;
    state.token = value;
    if (storageGet('dakshSessionPersistence') === 'session') {
      sessionStorageSet('dakshToken', value);
    } else {
      storageSet('dakshToken', value);
    }
  }

  function storageRemove(key) {
    try {
      if (window.localStorage) localStorage.removeItem(key);
      if (window.sessionStorage) sessionStorage.removeItem(key);
    } catch (error) {
      console.warn('Browser storage remove failed:', key, error);
    }
  }

  function apiBaseUrl() {
    return String((window.DAKSH_CONFIG && window.DAKSH_CONFIG.apiBaseUrl) || window.DAKSH_API_BASE_URL || '').trim().replace(/\/+$/, '');
  }

  function apiUrl(path) {
    const text = String(path || '');
    if (/^https?:\/\//i.test(text)) return text;
    const base = apiBaseUrl();
    if (!base || !text.startsWith('/api')) return text;
    return `${base}${text}`;
  }

  function storageJson(key) {
    const raw = storageGet(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (error) {
      console.warn('Local browser storage JSON was invalid and has been reset:', key, error);
      storageRemove(key);
      return null;
    }
  }

  const ACTIVE_DEALER_KEY = 'dakshActiveDealerId';

  function userScopedStorageKey(baseKey, user = null) {
    const currentUser = arguments.length > 1 ? (user || {}) : (state.user || storageJson('dakshUser') || {});
    const keyPart = String(currentUser.id || currentUser.username || currentUser.email || currentUser.name || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_');
    return keyPart ? `${baseKey}:${keyPart}` : baseKey;
  }

  const storedUser = storageJson('dakshUser');

  const state = {
    token: storageGet('dakshToken') || '',
    user: storedUser,
    assignedDealers: storageJson('dakshAssignedDealers') || [],
    pendingDealerLogin: null,
    dealers: [],
    audits: [],
    recentScans: [],
    deleteAction: null,
    lastReportRows: [],
    reportFilterSettings: {},
    reportAutoLoadTimer: null,
    license: null
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  function clean(value) {
    return String(value ?? '').trim();
  }
  if (typeof window.clean !== 'function') window.clean = clean;
  const REPORT_FILTER_DEFAULTS = ['dealer', 'dateRange', 'scanType', 'scanStatus', 'userName', 'syncStatus'];
  const REPORT_FILTER_OPTIONS = [
    ['dealer', 'Dealer'],
    ['dateRange', 'Date / Scan Time Range'],
    ['scanType', 'Scan Type'],
    ['scanStatus', 'Scan Status'],
    ['userName', 'User Name'],
    ['syncStatus', 'Sync Status'],
    ['audit', 'Audit'],
    ['productGroup', 'Product Group'],
    ['productSubGroup', 'Product Sub Group'],
    ['upiRawQr', 'UPI Raw / QR'],
    ['role', 'Role'],
    ['deviceName', 'Device Name'],
    ['deviceId', 'Device ID'],
    ['entryMode', 'Entry Mode'],
    ['entryChannel', 'Entry Channel'],
    ['entrySource', 'Entry Source'],
    ['binLocation', 'Bin Location'],
    ['partNumber', 'Part Number'],
    ['productCategory', 'Product Category'],
    ['model', 'Model']
  ];

  function page() {
    return document.body.dataset.page;
  }

  function currency(value) {
    return Number(value || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }

  function dateTime(value) {
    if (!value) return '';
    if (typeof value === 'string' && /^\d{2}-[A-Za-z]{3}-\d{4}\s+\d{2}:\d{2}:\d{2}\s+(AM|PM)$/i.test(value.trim())) {
      return value.trim().replace(/\s+(am|pm)$/i, (match) => match.toUpperCase());
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const parts = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    }).formatToParts(date).reduce((acc, part) => {
      if (part.type !== 'literal') acc[part.type] = part.value;
      return acc;
    }, {});
    return `${parts.day}-${parts.month}-${parts.year} ${parts.hour}:${parts.minute}:${parts.second} ${String(parts.dayPeriod || '').toUpperCase()}`;
  }

  function escapeHtml(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function selectedLegacyReportFilterKeys() {
    return new Set((state.reportFilterSettings['legacy-final-report'] || REPORT_FILTER_DEFAULTS).filter(Boolean));
  }

  function applyLegacyReportFilterVisibility() {
    const selected = selectedLegacyReportFilterKeys();
    $$('[data-report-filter-key]', $('#reportFilterForm')).forEach((node) => {
      const visible = selected.has(node.dataset.reportFilterKey);
      node.classList.toggle('hidden', !visible);
      if (!visible) {
        $$('input, select, textarea', node).forEach((field) => {
          if (field.type === 'checkbox' || field.type === 'radio') field.checked = false;
          else field.value = '';
        });
      }
    });
  }

  function renderLegacyReportFilterSettingsList() {
    const list = $('#legacyReportFilterSettingsList');
    if (!list) return;
    const selected = selectedLegacyReportFilterKeys();
    list.innerHTML = REPORT_FILTER_OPTIONS.map(([key, label]) => `
      <label>
        <input type="checkbox" value="${escapeHtml(key)}" ${selected.has(key) ? 'checked' : ''}>
        <span>${escapeHtml(label)}</span>
      </label>
    `).join('');
  }

  async function loadLegacyReportFilterSettings() {
    try {
      const data = await api('/api/report-filter-settings/legacy-final-report');
      state.reportFilterSettings['legacy-final-report'] = Array.isArray(data.selectedFilters) ? data.selectedFilters : REPORT_FILTER_DEFAULTS;
    } catch (error) {
      state.reportFilterSettings['legacy-final-report'] = REPORT_FILTER_DEFAULTS;
      console.warn('Report filter settings load failed', error);
    }
    applyLegacyReportFilterVisibility();
  }

  async function saveLegacyReportFilterSettings(selectedFilters) {
    const data = await api('/api/report-filter-settings/legacy-final-report', {
      method: 'POST',
      body: { selectedFilters }
    });
    state.reportFilterSettings['legacy-final-report'] = Array.isArray(data.selectedFilters) ? data.selectedFilters : selectedFilters;
    applyLegacyReportFilterVisibility();
    toast('Report filter settings saved');
  }

  function dashboardHref(params = {}) {
    const query = new URLSearchParams();
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null && String(value).trim() !== '') query.set(key, String(value).trim());
    });
    const qs = query.toString();
    return qs ? `/dashboard?${qs}` : '/dashboard';
  }

  function isExternalHref(href) {
    try {
      return new URL(href, window.location.origin).origin !== window.location.origin;
    } catch (error) {
      return false;
    }
  }

  function enterpriseLink(value, href, options = {}) {
    const text = String(value === undefined || value === null || value === '' ? '-' : value);
    if (text === '-' || !href) return escapeHtml(text);
    const external = options.external ?? isExternalHref(href);
    const className = ['enterprise-link', options.className || ''].filter(Boolean).join(' ');
    return `<a class="${escapeHtml(className)}" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" aria-label="${escapeHtml(options.label || `Open ${text} in a new tab`)}" data-external="${external ? 'true' : 'false'}">${escapeHtml(text)}</a>`;
  }

  async function copyTextValue(value, label = 'Value') {
    if (!value) throw new Error(`${label} is not available`);
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return;
    }
    const input = document.createElement('input');
    input.value = value;
    document.body.appendChild(input);
    input.select();
    document.execCommand('copy');
    input.remove();
  }

  function partActionButtonHtml(kind, part, options = {}) {
    const isCopy = kind === 'copy';
    const removeMode = String(options.removeMode || options.deleteMode || '').trim().toLowerCase();
    const disabled = !isCopy && !removeMode;
    const classes = ['part-action-btn', isCopy ? 'copy-part-btn' : 'remove-part-btn'].join(' ');
    const attrs = [
      'type="button"',
      `class="${classes}"`,
      `data-part="${escapeHtml(part)}"`,
      `title="${escapeHtml(isCopy ? 'Copy part number' : options.removeTitle || 'Remove part number')}"`,
      `aria-label="${escapeHtml(isCopy ? `Copy part number ${part}` : options.removeLabel || `Remove part number ${part}`)}"`
    ];
    if (isCopy) {
      attrs.push(`data-copy-label="${escapeHtml(options.copyLabel || 'Part number')}"`);
    } else {
      if (removeMode) attrs.push(`data-delete-mode="${escapeHtml(removeMode)}"`);
      if (options.scanId) attrs.push(`data-scan-id="${escapeHtml(options.scanId)}"`);
      if (options.dealerCode) attrs.push(`data-dealer-code="${escapeHtml(options.dealerCode)}"`);
      if (options.auditId) attrs.push(`data-audit-id="${escapeHtml(options.auditId)}"`);
      if (options.partNumber) attrs.push(`data-part-number="${escapeHtml(options.partNumber)}"`);
      if (disabled) {
        attrs.push('disabled');
        attrs.push('aria-disabled="true"');
      }
    }
    return `<button ${attrs.join(' ')}>${isCopy ? '⧉' : '✕'}</button>`;
  }

  function partLink(partNumber, className = 'table-link', options = {}) {
    const part = String(partNumber || '').trim();
    if (!part) return escapeHtml('-');
    const extraClasses = String(className || '')
      .split(/\s+/)
      .map((cls) => cls.trim())
      .filter((cls) => cls && cls !== 'table-link');
    const classes = ['part-link-copy-group', 'part-link-static', ...extraClasses].join(' ');
    return `<span class="${escapeHtml(classes)}"><span class="part-number-selectable">${escapeHtml(part)}</span></span>`;
  }

  function deviceLink(deviceId) {
    const id = String(deviceId || '').trim();
    return id ? enterpriseLink(id, dashboardHref({ view: 'devices', deviceId: id }), { className: 'table-link', label: `Open device ${id} in a new tab` }) : escapeHtml('-');
  }

  function secureNewTabLinks(root = document) {
    root.querySelectorAll('a[href]').forEach((link) => {
      const href = link.getAttribute('href') || '';
      if (!href || href === '#' || href.startsWith('javascript:')) return;
      link.target = '_blank';
      const rel = new Set(String(link.rel || '').split(/\s+/).filter(Boolean));
      rel.add('noopener');
      rel.add('noreferrer');
      link.rel = Array.from(rel).join(' ');
      if (isExternalHref(link.href)) link.dataset.external = 'true';
    });
  }

  function toast(message, type = 'success') {
    const node = $('#toast');
    if (!node) return;
    node.textContent = message;
    node.className = `toast active ${type}`;
    setTimeout(() => node.classList.remove('active'), 3800);
  }

  async function parseApiResponse(response) {
    const contentType = response.headers.get('content-type') || '';
    const text = await response.text();
    if (!text) return null;
    if (!contentType.includes('application/json')) return text;

    try {
      return JSON.parse(text);
    } catch (error) {
      return {
        invalidJson: true,
        success: false,
        message: 'Server returned an invalid JSON response.',
        raw: text
      };
    }
  }

  function apiErrorMessage(data, fallback) {
    if (data && typeof data === 'object' && data.message) return data.message;
    if (typeof data === 'string' && data.trim()) return data.trim().slice(0, 240);
    return fallback || 'Request failed';
  }

  async function api(path, options = {}) {
    const headers = options.headers ? { ...options.headers } : {};
    const isFormData = options.body instanceof FormData;
    if (!isFormData) headers['Content-Type'] = 'application/json';
    if (state.token) headers.Authorization = `Bearer ${state.token}`;

    const response = await fetch(apiUrl(path), {
      ...options,
      cache: options.cache || 'no-store',
      headers,
      body: isFormData ? options.body : options.body ? JSON.stringify(options.body) : undefined
    });

    const data = await parseApiResponse(response);
    if (data && data.invalidJson) {
      const error = new Error(data.message);
      error.status = response.status;
      error.data = data;
      throw error;
    }
    if (!response.ok) {
      const error = new Error(apiErrorMessage(data, response.statusText));
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  function setLicenseLocked(locked) {
    $('#licenseActivationPanel')?.classList.toggle('hidden', !locked);
    $('.login-tabs')?.classList.toggle('hidden', locked);
    $('.login-panel-body')?.classList.toggle('hidden', locked);
  }

  function renderLicenseStatus(license, message = '') {
    const statusText = $('#licenseStatusText');
    const deviceInput = $('#licenseDeviceId');
    if (deviceInput) deviceInput.value = license?.deviceId || '';
    if (!statusText) return;

    if (message) {
      statusText.className = license?.runAllowed ? 'form-message success' : 'form-message error';
      statusText.textContent = message;
      return;
    }

    statusText.className = license?.runAllowed ? 'form-message success' : 'form-message error';
    statusText.textContent = license?.message || (license?.required ? 'Activation required for this PC.' : '');
  }

  async function refreshLicenseStatus() {
    const data = await api('/api/license/status');
    state.license = data.license || {};
    const locked = Boolean(state.license.required && !state.license.runAllowed);
    setLicenseLocked(locked);
    if (locked) renderLicenseStatus(state.license);
    return state.license;
  }

  function initLicenseActivation() {
    const form = $('#licenseActivationForm');
    if (!form || form.dataset.bound === 'true') return;
    form.dataset.bound = 'true';
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = form.querySelector('button[type="submit"]');
      const originalText = button?.querySelector('span')?.textContent || 'Activate';
      try {
        if (button) {
          button.disabled = true;
          const label = button.querySelector('span');
          if (label) label.textContent = 'Activating';
        }
        const data = await api('/api/license/activate', { method: 'POST', body: formValues(form) });
        state.license = data.license || {};
        renderLicenseStatus(state.license, data.message || 'Activation successful.');
        setTimeout(() => window.location.reload(), 700);
      } catch (error) {
        renderLicenseStatus(state.license || {}, error.message);
      } finally {
        if (button) {
          button.disabled = false;
          const label = button.querySelector('span');
          if (label) label.textContent = originalText;
        }
      }
    });
  }

  async function fetchBlob(path, fileName) {
    const response = await fetch(apiUrl(path), {
      cache: 'no-store',
      headers: state.token ? { Authorization: `Bearer ${state.token}` } : {}
    });
    if (!response.ok) {
      let message = response.statusText;
      try {
        const data = await parseApiResponse(response);
        message = apiErrorMessage(data, message);
      } catch (error) {
        message = response.statusText;
      }
      throw new Error(message);
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function requireSession() {
    if (!state.token) {
      navigateTo('/', { replace: true });
      return false;
    }
    return true;
  }

  function clearSession() {
    const scopedActiveDealerKey = userScopedStorageKey(ACTIVE_DEALER_KEY);
    state.token = '';
    state.user = null;
    state.assignedDealers = [];
    state.pendingDealerLogin = null;
    storageRemove('dakshToken');
    storageRemove('dakshUser');
    storageRemove('dakshAssignedDealers');
    storageRemove(ACTIVE_DEALER_KEY);
    storageRemove(scopedActiveDealerKey);
    try {
      if (window.sessionStorage) sessionStorage.clear();
    } catch (error) {
      console.warn('Session storage clear failed:', error);
    }
  }

  function saveSession(payload, dealerCode = '', rememberMe = false) {
    state.token = payload.token;
    state.user = payload.user;
    state.assignedDealers = payload.assignedDealers || payload.activeDealers || state.assignedDealers || [];
    storageRemove('dakshToken');
    storageRemove('dakshUser');
    storageRemove('dakshSessionPersistence');
    const persist = rememberMe ? storageSet : sessionStorageSet;
    persist('dakshToken', payload.token);
    persist('dakshUser', JSON.stringify(payload.user));
    if (rememberMe) storageSet('dakshSessionPersistence', 'remember');
    else sessionStorageSet('dakshSessionPersistence', 'session');
    storageSet('dakshAssignedDealers', JSON.stringify(state.assignedDealers));
    const selectedDealer = cleanDealerCode(dealerCode || payload.activeDealerId || payload.dealerCode || '');
    if (selectedDealer) {
      storageSet(ACTIVE_DEALER_KEY, selectedDealer);
      storageSet(userScopedStorageKey(ACTIVE_DEALER_KEY, payload.user), selectedDealer);
    }
  }

  async function logout() {
    try {
      await fetch(apiUrl('/api/auth/logout'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
        body: JSON.stringify({ token: state.token })
      });
    } catch (_) {
      // Clear the browser copy even when the server is unreachable.
    } finally {
      clearSession();
      navigateTo('/', { replace: true });
    }
  }

  // Maintain the server-side single-login lease while this authenticated
  // browser page is open. The server expires the lease if these heartbeats
  // stop, so a closed/crashed browser cannot reserve the User ID forever.
  let sessionHeartbeatTimer = null;
  let sessionHeartbeatInFlight = false;
  async function sendSessionHeartbeat() {
    if (!state.token || sessionHeartbeatInFlight || document.visibilityState === 'prerender') return;
    sessionHeartbeatInFlight = true;
    try {
      const response = await fetch(apiUrl('/api/auth/heartbeat'), {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${state.token}`
        },
        body: '{}'
      });
      if (response.ok) {
        const data = await response.json().catch(() => ({}));
        updateRotatedAuthToken(data.token);
      } else if (response.status === 401) {
        clearSession();
        window.location.replace('/?sessionExpired=1');
      }
    } catch (error) {
      // A temporary network interruption must not erase the user's local login.
      console.warn('Session heartbeat could not reach the server:', error);
    } finally {
      sessionHeartbeatInFlight = false;
    }
  }

  function startSessionHeartbeat() {
    if (sessionHeartbeatTimer || !state.token || page() === 'login') return;
    sendSessionHeartbeat();
    sessionHeartbeatTimer = window.setInterval(sendSessionHeartbeat, 15000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) sendSessionHeartbeat();
    });
  }

  function appUrl(path) {
    return new URL(path, window.location.origin).href;
  }

  function navigateTo(path, options = {}) {
    const href = appUrl(path);
    try {
      if (options.replace) window.location.replace(href);
      else window.location.assign(href);
    } catch (error) {
      console.warn('Browser blocked navigation; showing direct link instead.', { href, error });
      const message = $('#loginMessage');
      if (message) {
        const label = path === '/dashboard' ? 'Open dashboard' : 'Open login';
        const text = path === '/dashboard' ? 'Login successful.' : 'Session changed.';
        message.className = 'form-message success';
        message.innerHTML = `${text} <a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
      }
    }
  }

  function setUserChrome() {
    const badge = $('#userBadge');
    if (badge && state.user) badge.textContent = `${state.user.name || state.user.username} - ${state.user.role}`;
    $$('.admin-only').forEach((node) => node.classList.toggle('hidden', !state.user || state.user.role !== 'admin'));
    const logoutButton = $('#logoutButton');
    if (logoutButton) logoutButton.addEventListener('click', () => window.DAKSH_NAV ? window.DAKSH_NAV.confirmLeave(logout) : logout());
  }

  function formValues(form) {
    return Object.fromEntries(new FormData(form).entries());
  }

  function cleanDealerCode(value) {
    const text = String(value || '').trim();
    if (text.toLowerCase() === 'all') return 'ALL';
    const match = text.match(/\(([^()]+)\)\s*$/);
    if (match) return match[1].trim().toUpperCase();
    const dashMatch = text.match(/^([A-Za-z0-9_]{3,})\s+-\s+.+$/);
    return (dashMatch ? dashMatch[1] : text).trim().toUpperCase();
  }

  function selectedOptionText(select) {
    if (!select) return '';
    const option = select.options && select.options[select.selectedIndex];
    return option ? String(option.textContent || option.label || option.value || '').trim() : '';
  }

  function activeDealerCode() {
    return cleanDealerCode(storageGet(userScopedStorageKey(ACTIVE_DEALER_KEY)) || storageGet(ACTIVE_DEALER_KEY) || '');
  }

  function resolveReportDealerCode() {
    const select = $('#reportDealerFilter');
    const candidates = [
      select?.value || '',
      selectedOptionText(select),
      $('#dashboardDealerFilter')?.value || '',
      activeDealerCode()
    ];
    const resolved = candidates.map(cleanDealerCode).find((code) => code && code !== 'ALL');
    const dealer = state.dealers.find((item) => cleanDealerCode(item.dealerCode || item.code || item.id || '') === resolved);
    return cleanDealerCode(dealer?.dealerCode || resolved || '');
  }

  function syncReportDealerFilter() {
    const dealerCode = resolveReportDealerCode();
    const select = $('#reportDealerFilter');
    if (select && dealerCode && cleanDealerCode(select.value || '') !== dealerCode) {
      const match = Array.from(select.options || []).find((option) => cleanDealerCode(option.value) === dealerCode);
      if (match) select.value = match.value;
    }
    return dealerCode;
  }

  function dealerLabel(dealer = {}) {
    const code = cleanDealerCode(dealer.dealerCode || dealer.code || dealer.id || '');
    const name = String(dealer.dealerName || dealer.name || '').trim();
    return code && name ? `${code} - ${name}` : code || name || 'Dealer';
  }

  function showDealerSelection(payload) {
    state.pendingDealerLogin = payload;
    const dealers = payload.assignedDealers || payload.activeDealers || [];
    const form = $('#dealerSelectLoginForm');
    const select = $('#loginDealerSelect');
    if (!form || !select || !dealers.length) return false;
    select.innerHTML = '<option value="">Select Dealer</option>' + dealers.map((dealer) => (
      `<option value="${escapeHtml(dealer.dealerCode || dealer.code || dealer.id || '')}">${escapeHtml(dealerLabel(dealer))}</option>`
    )).join('');
    $$('.login-form').forEach((item) => item.classList.remove('active'));
    $$('.reset-flow > form').forEach((item) => item.classList.remove('active'));
    $$('.tab-button').forEach((item) => {
      item.classList.remove('active');
      item.setAttribute('aria-selected', 'false');
    });
    form.classList.add('active');
    return true;
  }

  function finishLogin(payload, dealerCode = '', rememberMe = false) {
    saveSession(payload, dealerCode, rememberMe);
    navigateTo('/dashboard', { replace: true });
  }

  function handleLoginSuccess(data, message, rememberMe = false) {
    const dealers = data.assignedDealers || data.activeDealers || [];
    if (data.activeDealerId || data.dealerCode || dealers.length <= 1 || data.user?.role === 'admin') {
      finishLogin(data, data.activeDealerId || data.dealerCode || (dealers[0] && (dealers[0].dealerCode || dealers[0].id)) || '', rememberMe);
      return;
    }
    if (showDealerSelection({ ...data, rememberMe })) {
      message.className = 'form-message success';
      message.textContent = 'Select dealer';
      return;
    }
    finishLogin(data, '', rememberMe);
  }

  function queryFromForm(form) {
    const params = new URLSearchParams();
    Object.entries(formValues(form)).forEach(([key, value]) => {
      if (value === undefined || value === null || String(value).trim() === '') return;
      params.set(key, key === 'dealerCode' ? cleanDealerCode(value) : String(value).trim());
    });
    return params.toString();
  }

  function clientDeviceId() {
    let id = storageGet('dakshDeviceId');
    if (!id) {
      id = `WEB-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      storageSet('dakshDeviceId', id);
    }
    return id;
  }

  async function validateStoredLogin() {
    if (!state.token) return false;
    try {
      const data = await api('/api/auth/me');
      state.user = data.user || state.user;
      state.assignedDealers = data.assignedDealers || data.activeDealers || state.assignedDealers || [];
      storageSet('dakshUser', JSON.stringify(state.user));
      storageSet('dakshAssignedDealers', JSON.stringify(state.assignedDealers));
      let selectedDealer = cleanDealerCode(storageGet(userScopedStorageKey(ACTIVE_DEALER_KEY)) || storageGet(ACTIVE_DEALER_KEY) || '');
      const canUseSelectedDealer = !selectedDealer || state.assignedDealers.some((dealer) => (
        cleanDealerCode(dealer.dealerCode || dealer.code || dealer.id || '') === selectedDealer
      ));
      if (!canUseSelectedDealer) {
        storageRemove(ACTIVE_DEALER_KEY);
        storageRemove(userScopedStorageKey(ACTIVE_DEALER_KEY));
        selectedDealer = '';
      }
      if (selectedDealer) storageSet(ACTIVE_DEALER_KEY, selectedDealer);
      if (state.user && state.user.role !== 'admin' && state.assignedDealers.length > 1 && !selectedDealer) {
        showDealerSelection({ token: state.token, user: state.user, assignedDealers: state.assignedDealers });
        return false;
      }
      return true;
    } catch (error) {
      // A network failure or a Back visit to login must not revoke a session.
      // Expired credentials remain subject to server authentication checks.
      return ![401,403].includes(error.status) && Boolean(state.token && state.user);
    }
  }

  async function initLogin() {
    const persistence = storageGet('dakshSessionPersistence');
    // Validate existing credentials even for sessions created before the
    // persistence preference was introduced.
    initLicenseActivation();
    const params = new URLSearchParams(window.location.search);
    if (params.get('logout') === '1' || params.get('forceLogin') === '1') {
      window.history.replaceState({}, document.title, '/');
    }

    const license = await refreshLicenseStatus().catch((error) => {
      const fallback = {
        required: Boolean(window.DAKSH_CONFIG && window.DAKSH_CONFIG.licenseRequired),
        runAllowed: false,
        message: error.message
      };
      state.license = fallback;
      setLicenseLocked(fallback.required);
      if (fallback.required) renderLicenseStatus(fallback);
      return fallback;
    });
    if (license.required && !license.runAllowed) return;

    if (await validateStoredLogin()) {
      navigateTo('/dashboard', { replace: true });
      return;
    }

    const recoveryState = { purpose: 'username', email: '', challengeId: '', accounts: [], grant: '', selectedUserId: '', sharedQuestion: false };
    const recoveryScreens = ['recoveryMenuScreen', 'recoveryStartScreen', 'recoveryQuestionScreen', 'recoveryAccountsScreen', 'recoveryResetScreen', 'recoverySuccessScreen'];
    const showRecoveryScreen = (id) => {
      recoveryScreens.forEach((screenId) => $(`#${screenId}`)?.classList.toggle('active', screenId === id));
      $('#resetPasswordForm')?.classList.toggle('active', id === 'resetPasswordForm');
    };
    const activateLoginTab = (tab) => {
      if (!tab) return;
      $$('.tab-button').forEach((item) => {
        const active = item.dataset.loginTab === tab;
        item.classList.toggle('active', active);
        item.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      $$('.login-form').forEach((form) => form.classList.remove('active'));
      $$('.reset-flow > form').forEach((form) => form.classList.remove('active'));
      recoveryScreens.forEach((screenId) => $(`#${screenId}`)?.classList.remove('active'));

      const message = $('#loginMessage');
      if (message) {
        message.className = 'form-message';
        message.textContent = '';
      }

      if (tab === 'reset') {
        const resetFlow = $('#resetLoginForm');
        if (resetFlow) resetFlow.classList.add('active');
        const tokenInput = $('#resetTokenInput');
        const targetForm = tokenInput && tokenInput.value ? $('#resetPasswordForm') : $('#recoveryMenuScreen');
        if (targetForm) targetForm.classList.add('active');
        return;
      }

      const form = $(`#${tab}LoginForm`);
      if (form) form.classList.add('active');
    };

    $$('[data-login-tab]').forEach((button) => {
      button.addEventListener('click', () => activateLoginTab(button.dataset.loginTab));
    });

    if (params.get('resetToken')) {
      const tokenInput = $('#resetTokenInput');
      if (tokenInput) tokenInput.value = params.get('resetToken') || '';
      const resetButton = $('[data-login-tab="reset"]');
      if (resetButton) resetButton.click();
      window.history.replaceState({}, document.title, `${window.location.pathname}${window.location.hash}`);
    }

    $$('[data-password-toggle]').forEach((button) => {
      button.addEventListener('click', () => {
        const input = button.closest('.input-wrap')?.querySelector('input');
        if (!input) return;
        const showSecret = input.type === 'password';
        input.type = showSecret ? 'text' : 'password';
        button.classList.toggle('is-visible', showSecret);
        button.setAttribute('aria-label', `${showSecret ? 'Hide' : 'Show'} ${input.name === 'pin' ? 'PIN' : 'password'}`);
      });
    });

    $('#emailLoginButton')?.addEventListener('click', () => {
      activateLoginTab('admin');
      const username = $('#adminLoginForm input[name="username"]');
      if (username) {
        username.placeholder = 'Enter email or user ID';
        username.focus();
      }
    });

    function showLoginFailure(message, error, form) {
      message.className = 'form-message error';
      if (error.data?.code !== 'ACTIVE_SESSION_EXISTS') {
        message.textContent = error.message;
        return;
      }
      const warning = `Login Not Allowed\n\nThis user is already logged in on another device.\n\nCurrent device: ${error.data.deviceType || 'Another device'}\nSession status: Active\n\nPlease log out from the existing device or contact your administrator.`;
      message.textContent = warning;
      message.style.whiteSpace = 'pre-line';
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'text-link';
      copy.textContent = 'Copy Message';
      copy.addEventListener('click', () => navigator.clipboard.writeText(warning));
      message.append(document.createElement('br'), copy);
      const release = document.createElement('button');
      release.type = 'button';
      release.className = 'text-link';
      release.textContent = 'Log out active session';
      release.addEventListener('click', async () => {
        const values = formValues(form);
        const credentials = {
          username: values.username || values.userId || values.login || values.email,
          password: values.password || '',
          pin: values.pin || values.passwordOrPin || ''
        };
        release.disabled = true;
        try {
          const result = await api('/api/auth/logout-active-session', { method: 'POST', body: credentials });
          message.className = 'form-message success';
          message.textContent = result.message || 'The active session was logged out. You can now log in here.';
        } catch (logoutError) {
          message.className = 'form-message error';
          message.textContent = logoutError.message || 'Could not log out the active session.';
        } finally {
          release.disabled = false;
        }
      });
      message.append(document.createElement('br'), release);
    }

    $('#adminLoginForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const message = $('#loginMessage');
      const form = event.currentTarget;
      try {
        const payload = { ...formValues(form), deviceId: clientDeviceId() };
        const data = await api('/api/auth/login', { method: 'POST', body: payload });
        handleLoginSuccess(data, message, payload.rememberMe === 'on');
      } catch (error) {
        showLoginFailure(message, error, form);
      }
    });

    $('#staffLoginForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const message = $('#loginMessage');
      const form = event.currentTarget;
      try {
        const payload = { ...formValues(form), deviceId: clientDeviceId() };
        const data = await api('/api/auth/login', { method: 'POST', body: payload });
        handleLoginSuccess(data, message, payload.rememberMe === 'on');
      } catch (error) {
        showLoginFailure(message, error, form);
      }
    });

    $('#dealerSelectLoginForm')?.addEventListener('submit', (event) => {
      event.preventDefault();
      const message = $('#loginMessage');
      const dealerCode = cleanDealerCode($('#loginDealerSelect')?.value || '');
      if (!dealerCode) {
        message.className = 'form-message error';
        message.textContent = 'Select dealer';
        return;
      }
      finishLogin(state.pendingDealerLogin || {}, dealerCode, Boolean(state.pendingDealerLogin?.rememberMe));
    });

    $('#registerLoginForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const message = $('#loginMessage');
      try {
        const payload = formValues(event.currentTarget);
        const data = await api('/api/auth/register', { method: 'POST', body: payload });
        event.currentTarget.reset();
        message.className = 'form-message success';
        message.textContent = data.message || 'User request created. Wait for admin approval.';
      } catch (error) {
        message.className = 'form-message error';
        message.textContent = error.message;
      }
    });

    function recoveryMessage(text, error = false) {
      const message = $('#loginMessage');
      if (!message) return;
      message.className = `form-message ${error ? 'error' : 'success'}`;
      message.textContent = !navigator.onLine ? 'Recovery requires an internet connection. Connect and try again.' : text;
    }
    function populateRecoveryQuestions(questions) {
      const select = $('#recoveryQuestionSelect');
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.disabled = true;
      placeholder.selected = true;
      placeholder.defaultSelected = true;
      placeholder.textContent = 'Select your security question';
      select.replaceChildren(placeholder, ...(questions || []).map((item) => {
        const option = document.createElement('option'); option.value = item.key; option.textContent = item.question; return option;
      }));
    }
    $$('[data-recovery-purpose]').forEach((button) => button.addEventListener('click', async () => {
      recoveryState.purpose = button.dataset.recoveryPurpose;
      if (recoveryState.purpose === 'choose') {
        const choice = window.prompt('What do you need to recover? Enter 1 for User ID or 2 for Password.');
        if (!choice) return;
        recoveryState.purpose = ['1', 'user id', 'userid', 'username'].includes(String(choice).trim().toLowerCase()) ? 'username' : 'password';
      }
      recoveryState.challengeId = '';
      recoveryState.grant = '';
      recoveryState.accounts = [];
      recoveryState.selectedUserId = '';
      if (recoveryState.purpose === 'username' || recoveryState.purpose === 'password') {
        if (!navigator.onLine) return recoveryMessage('Recovery requires an internet connection. Connect and try again.', true);
        recoveryMessage('Loading your recovery questions…');
        try {
          const endpoint = recoveryState.purpose === 'username' ? '/api/auth/recovery/username/start' : '/api/auth/recovery/password/start';
          const data = await api(endpoint, { method: 'POST', body: {} });
          recoveryState.challengeId = data.challengeId;
          recoveryState.sharedQuestion = Boolean(data.sharedQuestion);
          $('#recoveryQuestionScreen').reset();
          populateRecoveryQuestions(data.questions);
          $('#recoveryQuestionDescription').textContent = recoveryState.purpose === 'password'
            ? recoveryState.sharedQuestion
              ? 'Answer the shared security question set by the Super Admin to choose an account and reset its password.'
              : 'Select the security question saved for your account and enter its answer to reset your password.'
            : 'Select the security question you saved for your account, then enter its answer.';
          showRecoveryScreen('recoveryQuestionScreen');
          recoveryMessage(recoveryState.purpose === 'password' ? 'Verify your saved security answer to continue to password reset.' : 'Select your saved security question and enter the answer.');
        } catch (error) { recoveryMessage(error.message, true); }
        return;
      }
      $('#recoveryStartTitle').textContent = 'Forgot Username';
      $('#recoveryStartDescription').textContent = 'Enter your registered email. You may add a username to narrow the account list.';
      $('#recoveryEmailField').classList.remove('hidden');
      $('#recoveryEmailField input').required = true;
      $('#recoveryUsernameField').classList.toggle('hidden', recoveryState.purpose !== 'password');
      $('#recoveryUsernameField input').required = false;
      $('#recoveryCodeField').classList.add('hidden');
      $('#recoveryStartSubmit').textContent = 'Send Verification Code';
      $('#recoveryStartScreen').reset();
      showRecoveryScreen('recoveryStartScreen');
    }));
    $('#recoveryStartScreen').addEventListener('submit', async (event) => {
      event.preventDefault();
      const values = formValues(event.currentTarget);
      try {
        if (!recoveryState.challengeId) {
          recoveryState.email = String(values.email || '').trim();
          const data = await api('/api/auth/recovery/start', { method: 'POST', body: { ...values, purpose: recoveryState.purpose } });
          recoveryState.challengeId = data.challengeId;
          $('#recoveryCodeField').classList.remove('hidden');
          $('#recoveryCodeField input').required = true;
          $('#recoveryStartSubmit').textContent = 'Verify Email';
          recoveryMessage(data.message || 'If the account can be recovered, a verification code has been sent.');
          $('#recoveryCodeField input').focus();
          return;
        }
        const data = await api('/api/auth/recovery/verify-email', { method: 'POST', body: { challengeId: recoveryState.challengeId, code: values.code } });
        populateRecoveryQuestions(data.questions);
        $('#recoveryQuestionDescription').textContent = 'Email verified. Choose your saved question and enter its answer.';
        showRecoveryScreen('recoveryQuestionScreen');
        recoveryMessage('Email verified. Answer the selected security question.');
      } catch (error) { recoveryMessage(error.message, true); }
    });
    $('#recoveryQuestionScreen').addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        const data = await api('/api/auth/recovery/verify-answer', { method: 'POST', body: { challengeId: recoveryState.challengeId, ...formValues(event.currentTarget) } });
        recoveryState.grant = data.grant;
        recoveryState.accounts = data.accounts || [];
        const resettingPassword = recoveryState.purpose === 'password';
        $('#recoveryAccountsTitle').textContent = resettingPassword ? 'Select Account to Reset Password' : 'Select Your Username';
        $('#recoveryAccountsDescription').textContent = resettingPassword
          ? `${recoveryState.accounts.length} verified account${recoveryState.accounts.length === 1 ? '' : 's'} available. Select the account whose password you need to reset.`
          : 'Verified accounts for this recovery request:';
        $('#copyRecoveryUsername').textContent = resettingPassword ? 'Copy User ID' : 'Copy Username';
        $('#continueRecoveryAccount').textContent = resettingPassword ? 'Continue to Password Reset' : 'Continue';
        const list = $('#recoveryAccountsList');
        list.replaceChildren(...recoveryState.accounts.map((account, index) => {
          const label = document.createElement('label'); label.className = 'recovery-account-option';
          const radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'recoveryAccount'; radio.value = account.userId; radio.checked = index === 0;
          const details = document.createElement('span');
          const username = document.createElement('strong'); username.textContent = account.username;
          const summary = document.createElement('small');
          summary.textContent = `${account.name && account.name !== account.username ? `${account.name} · ` : ''}Role: ${account.role}`;
          details.append(username, summary); label.append(radio, details); return label;
        }));
        showRecoveryScreen('recoveryAccountsScreen');
        recoveryMessage('Identity verified. Choose the account to continue.');
      } catch (error) { recoveryMessage(error.message, true); }
    });
    function selectedRecoveryAccount() {
      const userId = $('#recoveryAccountsList input[name="recoveryAccount"]:checked')?.value || '';
      return recoveryState.accounts.find((account) => account.userId === userId) || null;
    }
    $('#copyRecoveryUsername').addEventListener('click', async () => {
      const account = selectedRecoveryAccount();
      if (!account) return recoveryMessage('Select a username first.', true);
      try { await navigator.clipboard.writeText(account.username); recoveryMessage('Username copied.'); }
      catch (_) { recoveryMessage(`Username: ${account.username}`, true); }
    });
    $('#continueRecoveryAccount').addEventListener('click', () => {
      const account = selectedRecoveryAccount();
      if (!account) return recoveryMessage('Select an account first.', true);
      recoveryState.selectedUserId = account.userId;
      if (recoveryState.purpose === 'username') {
        $('#recoverySuccessMessage').textContent = `Username recovered: ${account.username} · ${account.role}. You can now return to login.`;
        showRecoveryScreen('recoverySuccessScreen');
      } else showRecoveryScreen('recoveryResetScreen');
    });
    $('#recoveryResetScreen').addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const values = formValues(form);
      if (values.newPassword !== values.confirmPassword) return recoveryMessage('New password and confirmation must match.', true);
      try {
        const data = await api('/api/auth/recovery/complete', { method: 'POST', body: { ...values, userId: recoveryState.selectedUserId, grant: recoveryState.grant } });
        form.reset();
        $('#recoverySuccessMessage').textContent = data.message || 'Password reset. Please log in with your new password.';
        showRecoveryScreen('recoverySuccessScreen');
        recoveryMessage('Password reset completed.');
      } catch (error) { recoveryMessage(error.message, true); }
    });
    $('#recoveryNewPassword')?.addEventListener('input', (event) => {
      const value = event.currentTarget.value;
      const valid = value.length >= 8 && /[A-Z]/.test(value) && /[a-z]/.test(value) && /[0-9]/.test(value) && /[^A-Za-z0-9]/.test(value);
      $('#recoveryPasswordStrength').textContent = valid ? 'Password meets all requirements.' : 'Use 8+ characters with uppercase, lowercase, a number, and a special character.';
      $('#recoveryPasswordStrength').classList.toggle('is-valid', valid);
    });
    $('#recoveryGoToLogin').addEventListener('click', () => $('[data-login-tab="admin"]')?.click());

    const resetPasswordInput = $('#newResetPassword');
    const strength = $('#resetPasswordStrength');
    resetPasswordInput?.addEventListener('input', () => {
      const value = resetPasswordInput.value;
      const checks = [value.length >= 8, /[A-Z]/.test(value), /[a-z]/.test(value), /[0-9]/.test(value), /[^A-Za-z0-9]/.test(value)];
      const score = checks.filter(Boolean).length;
      if (strength) {
        strength.textContent = score === 5 ? 'Password meets all requirements.' : `${score < 3 ? 'Weak' : score < 5 ? 'Almost there' : 'Strong'} · ${checks.map((ok, i) => ok ? '' : ['8+ characters', 'uppercase letter', 'lowercase letter', 'number', 'special character'][i]).filter(Boolean).join(', ')}`;
        strength.classList.toggle('is-valid', score === 5);
      }
    });

    $('#resetPasswordForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const message = $('#loginMessage');
      const form = event.currentTarget;
      const password = form.elements.newPassword.value;
      if (password !== form.elements.confirmPassword.value) {
        message.className = 'form-message error';
        message.textContent = 'New password and confirmation must match.';
        return;
      }
      if (password.length < 8 || !/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
        message.className = 'form-message error';
        message.textContent = 'Use at least 8 characters with an uppercase letter, lowercase letter, number, and special character.';
        return;
      }
      try {
        const data = await api('/api/auth/reset-password', { method: 'POST', body: {
          token: form.elements.token.value, newPassword: password, confirmPassword: form.elements.confirmPassword.value
        } });
        form.reset();
        form.classList.remove('active');
        $('#recoverySuccessMessage').textContent = data.message || 'Password reset successfully. Please login again using your new password.';
        showRecoveryScreen('recoverySuccessScreen');
        $('.reset-back-login')?.classList.add('hidden');
        message.className = 'form-message success';
        message.textContent = data.message || 'Password reset successfully. Please login again using your new password.';
      } catch (error) {
        message.className = 'form-message error';
        message.textContent = error.message;
      }
    });
    $('#resetGoToLogin')?.addEventListener('click', () => $('[data-login-tab="admin"]')?.click());
  }

  function selectOptions(dealers, selected = '') {
    return '<option value="all">All dealers</option>' + dealers.map((dealer) => {
      const isSelected = cleanDealerCode(selected) === cleanDealerCode(dealer.dealerCode) ? 'selected' : '';
      return `<option value="${escapeHtml(dealer.dealerCode)}" ${isSelected}>${escapeHtml(dealer.dealerName)} (${escapeHtml(dealer.dealerCode)})</option>`;
    }).join('');
  }

  async function loadDealers() {
    const data = await api('/api/dealers');
    state.dealers = data.dealers || [];
    state.audits = data.audits || [];

    $$('.dealer-select').forEach((select) => {
      const current = select.value;
      const first = select.id === 'scanDealerSelect' ? '<option value="">Select dealer</option>' : '<option value="">All dealers</option>';
      select.innerHTML = first + state.dealers.map((dealer) => {
        const isSelected = current === dealer.dealerCode ? 'selected' : '';
        return `<option value="${escapeHtml(dealer.dealerCode)}" ${isSelected}>${escapeHtml(dealer.dealerName)} (${escapeHtml(dealer.dealerCode)})</option>`;
      }).join('');
    });

    renderDealerTable();
  }

  function renderDealerTable() {
    const body = $('#dealerTableBody');
    if (!body) return;
    body.innerHTML = state.dealers.map((dealer) => `
      <tr>
        <td>${escapeHtml(dealer.dealerName)}</td>
        <td>${escapeHtml(dealer.dealerCode)}</td>
        <td>${escapeHtml(dealer.brand)}</td>
        <td>${escapeHtml(dealer.location)}</td>
        <td>${escapeHtml(dealer.currentAuditId)}</td>
        <td>${escapeHtml(dealer.auditorName)}</td>
        <td>${escapeHtml(dealer.generalManager)}</td>
        <td>${escapeHtml(dealer.spmName)}</td>
      </tr>
    `).join('');
  }

  function dashboardQuery() {
    const params = new URLSearchParams();
    const dealerCode = $('#dashboardDealerFilter') ? $('#dashboardDealerFilter').value : '';
    const auditId = $('#dashboardAuditFilter') ? $('#dashboardAuditFilter').value.trim() : '';
    if (dealerCode) params.set('dealerCode', dealerCode);
    if (auditId) params.set('auditId', auditId);
    params.set('limit', '300');
    return params.toString();
  }

  async function loadInventory() {
    const data = await api(`/api/inventory/list?${dashboardQuery()}`);
    renderStats(data.stats || {});
    renderRecentScans(data.records || []);
  }

  function renderStats(stats) {
    const map = {
      statToday: stats.totalScannedToday,
      statInward: stats.totalInward,
      statOutward: stats.totalOutward,
      statFitted: stats.fittedCount,
      statDamage: stats.damageCount,
      statDevices: stats.activeDevices,
      statPending: stats.pendingSync,
      statDuplicates: stats.duplicateCount,
      statMismatch: stats.mismatchCount,
      statValue: currency(stats.totalScannedValue)
    };
    Object.entries(map).forEach(([id, value]) => {
      const node = $(`#${id}`);
      if (node) node.textContent = value || 0;
    });
  }

  function scanStatus(scan) {
    const warnings = scan.warnings || [];
    if (warnings.length) return `<span class="status-warning">${escapeHtml(warnings.join(', '))}</span>`;
    return `<span class="status-ok">${scan.synced ? 'Synced' : 'OK'}</span>`;
  }

  function recentScanRow(scan) {
    return `
      <tr>
        <td><input class="scan-checkbox" type="checkbox" value="${escapeHtml(scan._id)}"></td>
        <td>${escapeHtml(dateTime(scan.timestamp))}</td>
        <td>${partLink(scan.part, 'table-link', {
          removeMode: 'scan',
          scanId: scan._id,
          dealerCode: scan.dealerCode,
          copyLabel: 'Part number'
        })}</td>
        <td>${escapeHtml(scan.partDescription || scan.partName)}</td>
        <td>${escapeHtml(scan.qty)}</td>
        <td>${escapeHtml(scan.type)}</td>
        <td>${escapeHtml(scan.bin)}</td>
        <td>${escapeHtml(scan.dealerName || scan.dealerCode)}</td>
        <td>${deviceLink(scan.deviceId)}</td>
        <td>${scanStatus(scan)}</td>
        <td class="raw-cell" title="${escapeHtml(scan.rawScan)}">${escapeHtml(scan.rawScan)}</td>
        <td class="admin-only ${state.user && state.user.role === 'admin' ? '' : 'hidden'}">
          <button class="danger-light-button single-delete-button" data-id="${escapeHtml(scan._id)}" type="button">Delete</button>
        </td>
      </tr>
    `;
  }

  function bindRecentScanDeleteButtons(root = document) {
    $$('.single-delete-button', root).forEach((button) => {
      if (button.dataset.deleteBound === 'true') return;
      button.dataset.deleteBound = 'true';
      button.addEventListener('click', () => openDeleteModal('Delete Record', 'Type DELETE to delete this scan.', async (confirmText) => {
        const details = deleteReasonDetails();
        if (!details) return;
        await api('/api/inventory/delete-selected', { method: 'POST', body: { ids: [button.dataset.id], confirmText, ...details } });
        toast('Record deleted');
        await loadInventory();
      }));
    });
  }

  function renderRecentScans(records) {
    const body = $('#recentScanBody');
    if (!body) return;
    state.recentScans = records.slice(0, 300);
    $('#scanCountLabel').textContent = `${state.recentScans.length} records`;
    body.innerHTML = state.recentScans.map(recentScanRow).join('');
    bindRecentScanDeleteButtons(body);
  }

  function prependRecentScan(scan = {}) {
    const id = clean(scan._id || scan.scanId || scan.uniqueScanId);
    if (!id || state.recentScans.some((record) => clean(record._id || record.scanId || record.uniqueScanId) === id)) return;

    const selectedDealer = clean($('#dashboardDealerFilter')?.value);
    const selectedAudit = clean($('#dashboardAuditFilter')?.value);
    if (selectedDealer && clean(scan.dealerCode).toUpperCase() !== selectedDealer.toUpperCase()) return;
    if (selectedAudit && clean(scan.auditId) !== selectedAudit) return;

    const body = $('#recentScanBody');
    if (!body) return;
    if (body.querySelector('.muted')) body.innerHTML = '';
    body.insertAdjacentHTML('afterbegin', recentScanRow({ ...scan, _id: id }));
    state.recentScans = [{ ...scan, _id: id }, ...state.recentScans].slice(0, 300);
    while (body.children.length > 300) body.removeChild(body.lastElementChild);
    $('#scanCountLabel').textContent = `${state.recentScans.length} records`;
    bindRecentScanDeleteButtons(body.firstElementChild || body);
  }

  function deleteScanById(scanId) {
    if (!scanId) {
      toast('Scan is not available', 'error');
      return;
    }
    openDeleteModal('Delete Part', 'Type DELETE to remove this scan record.', async (confirmText) => {
      const details = deleteReasonDetails();
      if (!details) return;
      await api('/api/inventory/delete-selected', { method: 'POST', body: { ids: [scanId], confirmText, ...details } });
      toast('Scan deleted');
      await loadInventory();
    });
  }

  function deleteReportPartByNumber(partNumber, dealerCodeOrOptions = '') {
    const options = typeof dealerCodeOrOptions === 'object' && dealerCodeOrOptions !== null
      ? dealerCodeOrOptions
      : { dealerCode: dealerCodeOrOptions };
    const part = String(partNumber || '').trim();
    const dealer = String(options.dealerCode || '').trim();
    if (!part) {
      toast('Part number is not available', 'error');
      return;
    }
    if (!dealer) {
      toast('Select a dealer first', 'error');
      return;
    }
    openDeleteModal('Delete Part', `Type DELETE to remove all scan records for part ${part}.`, async (confirmText) => {
      const details = deleteReasonDetails();
      if (!details) return;
      await api('/api/admin/scans/delete-by-parts', {
        method: 'POST',
        body: {
          dealerCode: dealer,
          parts: part,
          deleteType: 'single-part',
          ...(options.auditId ? { auditId: String(options.auditId).trim() } : {}),
          confirmText,
          ...details
        }
      });
      toast('Part deleted');
      await loadReportPreview().catch(() => {});
    });
  }

  async function loadDevices() {
    const data = await api('/api/devices/list');
    const list = $('#deviceList');
    if (!list) return;
    $('#deviceCountLabel').textContent = `${data.activeCount || 0} active`;
    $('#statDevices').textContent = data.activeCount || 0;
    list.innerHTML = (data.devices || []).map((device) => `
      <div class="device-item">
        <strong>${enterpriseLink(device.deviceName || device.deviceId, dashboardHref({ view: 'devices', deviceId: device.deviceId }), { className: 'table-link', label: `Open scanner ${(device.deviceName || device.deviceId)} in a new tab` })}</strong>
        <span class="muted">${deviceLink(device.deviceId)}</span>
        <span>Status: <b>${escapeHtml(device.status)}</b></span>
        <span>IP: ${escapeHtml(device.ipAddress)}</span>
        <span>Last seen: ${escapeHtml(dateTime(device.lastSeen))}</span>
        <button class="danger-light-button admin-only disconnect-device ${state.user && state.user.role === 'admin' ? '' : 'hidden'}" data-id="${escapeHtml(device.deviceId)}" type="button">Disconnect</button>
      </div>
    `).join('');

    $$('.disconnect-device').forEach((button) => {
      button.addEventListener('click', async () => {
        try {
          await api('/api/devices/disconnect', { method: 'POST', body: { deviceId: button.dataset.id } });
          toast('Device disconnected');
          await loadDevices();
        } catch (error) {
          toast(error.message, 'error');
        }
      });
    });
  }

  function openDeleteModal(title, text, action) {
    state.deleteAction = action;
    $('#deleteModalTitle').textContent = title;
    $('#deleteModalText').textContent = text;
    $('#deleteConfirmInput').value = '';
    if ($('#deleteReasonInput')) $('#deleteReasonInput').value = '';
    if ($('#deleteRemarksInput')) $('#deleteRemarksInput').value = '';
    $('#deleteModal').classList.add('active');
    $('#deleteConfirmInput').focus();
  }

  function deleteReasonDetails() {
    const reason = String($('#deleteReasonInput')?.value || '').trim();
    const remarks = String($('#deleteRemarksInput')?.value || '').trim();
    if (!reason) {
      toast('Select a deletion reason', 'error');
      return null;
    }
    if (reason.toLowerCase() === 'other' && !remarks) {
      toast('Remarks are required when the reason is Other', 'error');
      return null;
    }
    return { reason, remarks };
  }

  function closeDeleteModal() {
    state.deleteAction = null;
    $('#deleteModal').classList.remove('active');
  }

  async function submitScan(form, override = false) {
    const payload = formValues(form);
    payload.override = override;
    payload.deviceId = clientDeviceId();
    if (!payload.staffName && state.user) payload.staffName = state.user.name || state.user.username;
    if (String(payload.type || payload.scanType || '').toUpperCase() === 'VERIFICATION') {
      const data = await api('/api/inventory/verify', { method: 'POST', body: payload });
      toast(data.message || (data.found ? 'Part Found' : 'Part Not Found'), data.found ? 'success' : 'error');
      form.reset();
      $('#rawScanInput').focus();
      return;
    }
    const data = await api('/api/inventory/scan', { method: 'POST', body: payload });
    toast(data.warnings && data.warnings.length ? 'Scan saved with admin override' : 'Scan saved');
    form.reset();
    $('#rawScanInput').focus();
    await loadInventory();
  }


  async function loadMasterSearch() {
    const q = $('#masterSearchInput').value.trim();
    const data = await api(`/api/master/search?q=${encodeURIComponent(q)}&limit=100`);
    const body = $('#masterTableBody');
    body.innerHTML = (data.parts || []).map((part) => `
      <tr>
        <td>${partLink(part.partNo || part.partNumber)}</td>
        <td>${escapeHtml(part.partDescription || part.partName)}</td>
        <td>${escapeHtml(part.model || '')}</td>
        <td>${escapeHtml(part.manufacturingYear || part.year || '')}</td>
        <td>${escapeHtml(part.productCategory || part.category)}</td>
        <td>${escapeHtml(part.mrp)}</td>
        <td>${escapeHtml(part.dlc)}</td>
        <td>${escapeHtml(part.bin || part.binLocation)}</td>
        <td>${escapeHtml(part.dealerCode || part.dealerName)}</td>
        <td>${escapeHtml(part.openingStockQty || part.quantity || part.qty || 0)}</td>
      </tr>
    `).join('');
  }

  async function loadVerification() {
    const params = dashboardQuery();
    const data = await api(`/api/reports/data?${params}`);
    const body = $('#verifyTableBody');
    if (!body) return;
    const reportDealerCode = $('#dashboardDealerFilter')?.value || '';
    const reportAuditId = $('#dashboardAuditFilter')?.value || '';
    body.innerHTML = (data.finalRows || []).map((row) => `
      <tr>
        <td>${partLink(row.partNo, 'table-link', {
          removeMode: 'part',
          dealerCode: row.dealerCode || reportDealerCode,
          auditId: row.auditId || reportAuditId,
          partNumber: row.partNo,
          copyLabel: 'Part number'
        })}</td>
        <td>${escapeHtml(row.partDescription || row.partName)}</td>
        <td>${escapeHtml(row.systemQty)}</td>
        <td>${escapeHtml(row.physicalQty)}</td>
        <td>${escapeHtml(row.differenceQty)}</td>
        <td>${escapeHtml(row.status)}</td>
        <td>${escapeHtml(row.mrp)}</td>
      </tr>
    `).join('');
  }

  async function loadPartIntelligence(partNo) {
    const dealerCode = cleanDealerCode($('#dashboardDealerSelect')?.value || activeDealerCode());
    const data = await api(`/api/master/intelligence/${encodeURIComponent(partNo)}?${new URLSearchParams({ dealerCode })}`);
    const master = data.master || {};
    const result = $('#partIntelResult');
    result.innerHTML = `
      <div class="intel-grid">
        <div class="intel-cell"><span>Part Number</span>${partLink(master.partNumber || master.partNo || partNo)}</div>
        <div class="intel-cell"><span>Part Description</span>${escapeHtml(master.partDescription || master.partName || '')}</div>
        <div class="intel-cell"><span>Model</span>${escapeHtml(master.model || '')}</div>
        <div class="intel-cell"><span>Year</span>${escapeHtml(master.year || '')}</div>
        <div class="intel-cell"><span>Category</span>${escapeHtml(master.category || '')}</div>
        <div class="intel-cell"><span>MRP</span>${escapeHtml(master.mrp || 0)}</div>
        <div class="intel-cell"><span>DLC</span>${escapeHtml(master.dlc || 0)}</div>
        <div class="intel-cell"><span>Opening Stock</span>${escapeHtml(master.openingStockQty || 0)}</div>
        <div class="intel-cell"><span>Current Scanned Qty</span>${escapeHtml(data.currentScannedQty || 0)}</div>
        <div class="intel-cell"><span>Last Scanned Date</span>${escapeHtml(dateTime(data.lastScannedDate))}</div>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Dealer</th><th>Type</th><th>Qty</th><th>Last Seen</th></tr></thead>
          <tbody>${(data.dealerWiseMovement || []).map((item) => `
            <tr>
              <td>${escapeHtml((item._id && (item._id.dealerName || item._id.dealerCode)) || '')}</td>
              <td>${escapeHtml(item._id ? item._id.type : '')}</td>
              <td>${escapeHtml(item.qty)}</td>
              <td>${escapeHtml(dateTime(item.lastScannedDate))}</td>
            </tr>
          `).join('')}</tbody>
        </table>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Time</th><th>Dealer</th><th>Qty</th><th>Type</th><th>Bin</th><th>Raw Scan History</th></tr></thead>
          <tbody>${(data.rawScanHistory || []).map((scan) => `
            <tr>
              <td>${escapeHtml(dateTime(scan.time))}</td>
              <td>${escapeHtml(scan.dealerName || scan.dealerCode)}</td>
              <td>${escapeHtml(scan.qty)}</td>
              <td>${escapeHtml(scan.type)}</td>
              <td>${escapeHtml(scan.bin)}</td>
              <td class="raw-cell" title="${escapeHtml(scan.rawScan)}">${escapeHtml(scan.rawScan)}</td>
            </tr>
          `).join('')}</tbody>
        </table>
      </div>
    `;
  }

  async function downloadBackup(params, fileName) {
    const query = params ? `?${params}` : '';
    await fetchBlob(`/api/backup/download${query}`, fileName);
  }

  async function connectThisDevice() {
    try {
      const isMobile = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
      await api('/api/devices/connect', {
        method: 'POST',
        body: {
          deviceId: clientDeviceId(),
          deviceName: isMobile ? 'Mobile Scanner' : 'Dashboard Browser'
        }
      });
    } catch (error) {
      console.warn(error.message);
    }
  }

  function initDashboardEvents() {
    document.addEventListener('click', (event) => {
      const copyButton = event.target.closest('.copy-part-btn');
      if (copyButton) {
        event.preventDefault();
        event.stopPropagation();
        const partNumber = String(copyButton.dataset.part || '').trim();
        copyTextValue(partNumber, copyButton.dataset.copyLabel || 'Part number')
          .then(() => toast(`Copied: ${partNumber}`, 'success'))
          .catch((error) => toast(error.message, 'error'));
        return;
      }
      const removeButton = event.target.closest('.remove-part-btn');
      if (removeButton) {
        event.preventDefault();
        event.stopPropagation();
        if (removeButton.disabled) return;
        const deleteMode = String(removeButton.dataset.deleteMode || '').toLowerCase();
        const partNumber = String(removeButton.dataset.part || removeButton.dataset.partNumber || '').trim();
        if (deleteMode === 'scan') {
          deleteScanById(removeButton.dataset.scanId || '').catch((error) => toast(error.message, 'error'));
          return;
        }
        deleteReportPartByNumber(partNumber, {
          dealerCode: removeButton.dataset.dealerCode || $('#reportDealerFilter')?.value || $('#dashboardDealerFilter')?.value || '',
          auditId: removeButton.dataset.auditId || $('#dashboardAuditFilter')?.value || ''
        })
          .catch((error) => toast(error.message, 'error'));
      }
    }, true);

    const activateView = viewId => {
        const normalized = viewId === 'dashboard' ? 'dashboardView' : viewId;
        const button = $$('.nav-link[data-view]').find(item => item.dataset.view === normalized);
        if (!button) return;
        if (window.DAKSH_NAV?.guardView(normalized, () => activateView(normalized))) return;
        window.DAKSH_NAV?.commitView(normalized, activateView);
        $$('.nav-link').forEach((item) => item.classList.remove('active'));
        button.classList.add('active');
        $$('.view').forEach((view) => view.classList.remove('active'));
        $(`#${button.dataset.view}`).classList.add('active');
        $('#pageTitle').textContent = button.textContent;
        if (button.dataset.view === 'masterView') loadRequiredColumns().catch(() => {});
        if (button.dataset.view === 'verifyView') loadVerification().catch((error) => toast(error.message, 'error'));
    };
    $$('.nav-link[data-view]').forEach(button => button.addEventListener('click', () => activateView(button.dataset.view)));
    window.DAKSH_NAV?.commitView('dashboardView', activateView);

    $('#refreshButton')?.addEventListener('click', async () => {
      await Promise.all([loadDealers(), loadInventory(), loadDevices()]);
      toast('Dashboard refreshed');
    });
    $('#loadDashboardButton').addEventListener('click', loadInventory);
    $('#loadDealersButton').addEventListener('click', loadDealers);
    $('#loadVerifyButton').addEventListener('click', loadVerification);

    $('#scanDealerSelect').addEventListener('change', (event) => {
      const dealer = state.dealers.find((item) => item.dealerCode === event.target.value);
      $('#scanAuditId').value = dealer ? dealer.currentAuditId || '' : '';
    });

    $('#scanForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        await submitScan(event.currentTarget);
      } catch (error) {
        if (error.status === 409 && error.data && error.data.requiresOverride) {
          const warnings = (error.data.warnings || []).join('\n');
          if (state.user && state.user.role === 'admin' && window.confirm(`Warnings:\n${warnings}\n\nOverride and save this scan?`)) {
            try {
              await submitScan(event.currentTarget, true);
            } catch (overrideError) {
              toast(overrideError.message, 'error');
            }
          } else {
            toast(`Scan blocked: ${warnings}`, 'error');
          }
        } else {
          toast(error.message, 'error');
        }
      }
    });

    $('#rawScanInput').addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        $('#scanForm').requestSubmit();
      }
    });

    window.SmartPartSearch.bind($('#partInput'), {
      getScope: () => `${state.token}|${$('#scanDealerSelect')?.value || ''}`,
      fetchSuggestions: (q, options) => api(`/api/parts/suggestions?${new URLSearchParams({ q, dealerCode: $('#scanDealerSelect')?.value || '', limit: '10' })}`, options),
      onSelect: (part) => {
        for (const [id, value] of Object.entries({ partNameInput: part.partDescription, modelInput: part.model, yearInput: part.year, categoryInput: part.category, mrpInput: part.mrp, dlcInput: part.dlc })) {
          if ($('#' + id)) $('#' + id).value = value ?? '';
        }
      }
    });
    window.SmartPartSearch.bind($('#masterSearchInput'), {
      getScope: () => `${state.token}|${$('#dashboardDealerFilter')?.value || ''}`,
      fetchSuggestions: (q, options) => api(`/api/parts/suggestions?${new URLSearchParams({ q, dealerCode: $('#dashboardDealerFilter')?.value || '', limit: '10' })}`, options),
      onSelect: () => loadMasterSearch().catch(error => toast(error.message, 'error'))
    });

    $('#auditForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        await api('/api/dealers', { method: 'POST', body: formValues(event.currentTarget) });
        toast('Audit setup saved');
        event.currentTarget.reset();
        await loadDealers();
      } catch (error) {
        toast(error.message, 'error');
      }
    });

    // Dealer Search Functionality
    $('#dealerSearchButton').addEventListener('click', async () => {
      const dealerCode = $('#dealerSearchCode').value.trim();
      if (!dealerCode) {
        toast('Please enter dealer code', 'error');
        return;
      }

      try {
        const dealer = state.dealers.find(d => d.dealerCode === dealerCode);
        if (!dealer) {
          toast('Dealer not found', 'error');
          return;
        }

        const audit = state.audits.find(a => a.dealerCode === dealerCode);
        const startDate = audit?.auditStartDate ? new Date(audit.auditStartDate).toLocaleDateString() : 'N/A';
        const status = audit?.status || 'No Active Audit';

        const resultsDiv = $('#dealerSearchResults');
        const table = $('#dealerSearchResultsTable');
        table.innerHTML = `
          <tr>
            <td>${escapeHtml(dealer.dealerName)}</td>
            <td>${escapeHtml(dealer.dealerCode)}</td>
            <td>${startDate}</td>
            <td>${escapeHtml(status)}</td>
            <td>
              <select id="auditAction_${escapeHtml(dealer.dealerCode)}" class="dealer-action-select" data-dealer-code="${escapeHtml(dealer.dealerCode)}">
                <option value="">-- Select Action --</option>
                <option value="close">Close Audit</option>
                <option value="open">Open Audit</option>
                <option value="reopen">Reopen Audit</option>
                <option value="delete">Delete Dealer</option>
              </select>
            </td>
          </tr>
        `;
        resultsDiv.style.display = 'block';
      } catch (error) {
        toast(error.message, 'error');
      }
    });

    // Handle Dealer Action Selection
    document.addEventListener('change', async (event) => {
      if (event.target.classList.contains('dealer-action-select')) {
        const action = event.target.value;
        const dealerCode = event.target.dataset.dealerCode;

        if (!action) return;

        try {
          if (action === 'close') {
            const audit = state.audits.find(a => a.dealerCode === dealerCode);
            if (!audit) {
              toast('No active audit found', 'error');
              return;
            }
            const response = await api(`/api/audit/${audit.auditId}/close`, { method: 'POST' });
            toast('Audit closed successfully. Completed by: ' + (response.completedBy || 'Unknown'));
            $('#dealerSearchCode').value = '';
            $('#dealerSearchResults').style.display = 'none';
            await loadDealers();
          } else if (action === 'open') {
            const dealer = state.dealers.find(d => d.dealerCode === dealerCode);
            if (!dealer) return toast('Dealer not found', 'error');
            await api('/api/dealers', {
              method: 'POST',
              body: {
                dealerName: dealer.dealerName,
                dealerCode: dealer.dealerCode,
                brand: dealer.brand,
                location: dealer.location,
                auditStartDate: new Date().toISOString(),
                auditStatus: 'Active'
              }
            });
            toast('Audit opened successfully');
            $('#dealerSearchCode').value = '';
            $('#dealerSearchResults').style.display = 'none';
            await loadDealers();
          } else if (action === 'reopen') {
            const audit = state.audits.find(a => a.dealerCode === dealerCode);
            if (!audit) {
              toast('No audit found', 'error');
              return;
            }
            await api('/api/dealers', {
              method: 'POST',
              body: {
                auditId: audit.auditId,
                dealerName: audit.dealerName,
                dealerCode: audit.dealerCode,
                brand: audit.brand,
                location: audit.location,
                auditStartDate: audit.auditStartDate,
                auditStatus: 'Active'
              }
            });
            toast('Audit reopened successfully');
            $('#dealerSearchCode').value = '';
            $('#dealerSearchResults').style.display = 'none';
            await loadDealers();
          } else if (action === 'delete') {
            if (confirm('Are you sure you want to delete this dealer? This action cannot be undone.')) {
              await api(`/api/dealers/${dealerCode}`, { method: 'DELETE' });
              toast('Dealer deleted successfully');
              $('#dealerSearchCode').value = '';
              $('#dealerSearchResults').style.display = 'none';
              await loadDealers();
            }
          }

          // Reset dropdown
          event.target.value = '';
        } catch (error) {
          toast(error.message, 'error');
          event.target.value = '';
        }
      }
    });

    async function loadRequiredColumns() {
      try {
        const data = await api('/api/master/required-columns');
        const columns = data.columns || [];
        const body = $('#requiredColumnsBody');
        if (!body) return;
        body.innerHTML = columns.map((col) => `
          <tr>
            <td style="padding: 8px 10px; border-bottom: 1px solid #e2e6ef; font-weight: 500; color: #344054;">${escapeHtml(col.label)}</td>
            <td style="padding: 8px 10px; border-bottom: 1px solid #e2e6ef; color: #475467; font-family: monospace; font-size: 11px;">
              ${col.aliases.map((a) => escapeHtml(a)).join(', ')}
            </td>
            <td style="padding: 8px 10px; border-bottom: 1px solid #e2e6ef;">${col.mandatory ? '<span style="color: #c24132; font-weight: 600;">Yes</span>' : '<span style="color: #667085;">No</span>'}</td>
            <td style="padding: 8px 10px; border-bottom: 1px solid #e2e6ef; color: #667085; font-size: 11px;">${escapeHtml(col.description)}</td>
          </tr>
        `).join('');
      } catch (error) {
        const body = $('#requiredColumnsBody');
        if (body) body.innerHTML = '<tr><td colspan="4" style="padding: 8px; color: #c24132;">Failed to load column reference</td></tr>';
      }
    }

    $('#masterUploadForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const resultDiv = $('#masterUploadResult');
      resultDiv.style.display = 'none';
      resultDiv.className = 'form-message';
      resultDiv.innerHTML = '';
      const btn = event.currentTarget.querySelector('button[type="submit"]');
      const originalText = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Uploading...';
      try {
        const dealerCode = activeDealerCode();
        if (!dealerCode || dealerCode === 'ALL') throw new Error('Select one dealer before uploading master parts.');
        const data = await api(`/api/master/upload?dealerCode=${encodeURIComponent(dealerCode)}`, { method: 'POST', body: new FormData(event.currentTarget) });
        resultDiv.className = 'form-message success';
        let msg = `${data.imported} master parts uploaded`;
        if (data.clearedMasterRows) msg += `, cleared ${data.clearedMasterRows} old master rows`;
        if (data.duplicateCount) msg += `, ${data.duplicateCount} duplicates updated`;
        if (data.failedCount) msg += `, ${data.failedCount} rows failed`;
        resultDiv.textContent = msg;
        resultDiv.style.display = 'block';
        toast(msg);
        await loadMasterSearch();
      } catch (error) {
        resultDiv.className = 'form-message error';
        // Show detected headers and required columns if the API returned them
        if (error.data && error.data.detectedHeaders) {
          const headers = error.data.detectedHeaders || [];
          const cols = error.data.requiredColumns || [];
          const hint = error.data.hint || 'Column headers do not match expected format.';
          let html = `<div style="margin-bottom: 8px;"><strong>${escapeHtml(error.message)}</strong></div>`;
          if (headers.length) {
            html += `<div style="margin-bottom: 6px; font-size: 12px;"><strong>Your file headers (row 1):</strong> <span style="font-family: monospace; color: #c24132;">${headers.map((h) => escapeHtml(h || '(empty)')).join(' &middot; ')}</span></div>`;
          }
          html += `<div style="font-size: 12px; color: #667085; margin-bottom: 8px;">${escapeHtml(hint)}</div>`;
          if (cols.length) {
            html += '<div style="font-size: 12px; font-weight: 500; margin-bottom: 4px;">Required Columns (use any of the accepted headers):</div>';
            html += '<table style="width: 100%; border-collapse: collapse; font-size: 11px;">';
            html += '<thead><tr style="background: #fee;"><th style="padding: 4px 6px; border: 1px solid #fcd; text-align: left;">Column</th><th style="padding: 4px 6px; border: 1px solid #fcd; text-align: left;">Accepted Headers</th></tr></thead>';
            html += '<tbody>';
            cols.forEach((col) => {
              html += `<tr><td style="padding: 4px 6px; border: 1px solid #fcd; font-weight: 500;">${escapeHtml(col.label)}${col.mandatory ? ' <span style="color:#c24132;">*</span>' : ''}</td><td style="padding: 4px 6px; border: 1px solid #fcd; font-family: monospace; font-size: 10px;">${col.aliases.map((a) => escapeHtml(a)).join(', ')}</td></tr>`;
            });
            html += '</tbody></table>';
          }
          resultDiv.innerHTML = html;
        } else {
          resultDiv.textContent = error.message;
        }
        resultDiv.style.display = 'block';
      } finally {
        btn.disabled = false;
        btn.textContent = originalText;
      }
    });

    $('#masterSearchButton').addEventListener('click', () => loadMasterSearch().catch((error) => toast(error.message, 'error')));
    $('#partIntelForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        await loadPartIntelligence($('#partIntelInput').value.trim());
      } catch (error) {
        toast(error.message, 'error');
      }
    });

    $('#selectAllScans').addEventListener('change', (event) => {
      $$('.scan-checkbox').forEach((box) => {
        box.checked = event.target.checked;
      });
    });

    $('#deleteSelectedButton').addEventListener('click', () => {
      const ids = $$('.scan-checkbox:checked').map((box) => box.value);
      if (!ids.length) return toast('Select records first', 'error');
      openDeleteModal('Delete Selected Records', 'Type DELETE to delete selected scans.', async (confirmText) => {
        const details = deleteReasonDetails();
        if (!details) return;
        await api('/api/inventory/delete-selected', { method: 'POST', body: { ids, confirmText, ...details } });
        toast('Selected records deleted');
        await loadInventory();
      });
    });

    $('#deleteDealerButton').addEventListener('click', () => {
      const dealerCode = $('#dashboardDealerFilter').value;
      if (!dealerCode) return toast('Choose a dealer filter first', 'error');
      openDeleteModal('Delete Dealer Records', 'Type DELETE to delete all records for the selected dealer.', async (confirmText) => {
        const details = deleteReasonDetails();
        if (!details) return;
        await api('/api/inventory/delete-all', { method: 'POST', body: { scope: 'dealer', dealerCode, confirmText, ...details } });
        toast('Dealer records deleted');
        await loadInventory();
      });
    });

    $('#deleteSystemButton').addEventListener('click', () => {
      openDeleteModal('Delete All System Records', 'Type DELETE to delete all scan records in the system.', async (confirmText) => {
        const details = deleteReasonDetails();
        if (!details) return;
        await api('/api/inventory/delete-all', { method: 'POST', body: { scope: 'system', confirmText, ...details } });
        toast('All scan records deleted');
        await loadInventory();
      });
    });

    const deleteOldBtn = $('#deleteOldButton');
    if (deleteOldBtn) {
      deleteOldBtn.addEventListener('click', () => {
        const dateStr = window.prompt('Enter date (YYYY-MM-DD) to delete records before:');
        if (!dateStr) return;
        const dateBefore = new Date(dateStr);
        if (Number.isNaN(dateBefore.getTime())) return toast('Invalid date format', 'error');
        openDeleteModal('Delete Old Records', `Type DELETE to delete all scans before ${dateBefore.toLocaleDateString()}.`, async (confirmText) => {
          const details = deleteReasonDetails();
          if (!details) return;
          await api('/api/inventory/delete-all', { method: 'POST', body: { scope: 'date', dateBefore: dateBefore.toISOString(), confirmText, ...details } });
          toast('Old scan records deleted');
          await loadInventory();
        });
      });
    }

    const deleteCategoryBtn = $('#deleteCategoryButton');
    if (deleteCategoryBtn) {
      deleteCategoryBtn.addEventListener('click', () => {
        const category = window.prompt('Enter exact category name to delete:');
        if (!category) return;
        openDeleteModal('Delete Category Records', `Type DELETE to delete all scans in category "${category}".`, async (confirmText) => {
          const details = deleteReasonDetails();
          if (!details) return;
          await api('/api/inventory/delete-all', { method: 'POST', body: { scope: 'category', category, confirmText, ...details } });
          toast(`Category "${category}" records deleted`);
          await loadInventory();
        });
      });
    }

    const deleteBinBtn = $('#deleteBinButton');
    if (deleteBinBtn) {
      deleteBinBtn.addEventListener('click', () => {
        const bin = window.prompt('Enter exact bin location to delete:');
        if (!bin) return;
        openDeleteModal('Delete Bin Records', `Type DELETE to delete all scans in bin "${bin}".`, async (confirmText) => {
          const details = deleteReasonDetails();
          if (!details) return;
          await api('/api/inventory/delete-all', { method: 'POST', body: { scope: 'bin', bin, confirmText, ...details } });
          toast(`Bin "${bin}" records deleted`);
          await loadInventory();
        });
      });
    }

    const mergeBinBtn = $('#mergeBinButton');
    if (mergeBinBtn) {
      mergeBinBtn.addEventListener('click', async () => {
        const sourceBin = window.prompt('Enter the exact SOURCE bin location to move items FROM:');
        if (!sourceBin) return;
        const destBin = window.prompt('Enter the exact DESTINATION bin location to move items INTO:');
        if (!destBin) return;
        if (sourceBin === destBin) return toast('Source and destination cannot be the same', 'error');

        if (window.confirm(`Are you sure you want to merge "${sourceBin}" into "${destBin}"? This will update all master parts and scan records.`)) {
          try {
            const data = await api('/api/master/bins/merge', { method: 'POST', body: { sourceBin, destBin } });
            toast(`Merged successfully! ${data.masterUpdated} parts and ${data.inventoryUpdated} scans moved.`);
            await loadInventory();
          } catch (error) {
            toast(error.message, 'error');
          }
        }
      });
    }

    const migrateDataButton = $('#migrateDataButton');
    if (migrateDataButton) {
      migrateDataButton.addEventListener('click', async () => {
        if (!window.confirm('This will normalize old field names (like partNumber -> partNo) in your master parts data. This operation is safe to run multiple times but should only be needed once. Continue?')) {
          return;
        }
        try {
          const data = await api('/api/master/migrate', { method: 'POST' });
          toast(`Migration complete. ${data.migrated} documents updated.`);
          await loadMasterSearch();
        } catch (error) {
          toast(error.message, 'error');
        }
      });
    }

    $('#cancelDeleteButton').addEventListener('click', closeDeleteModal);
    $('#confirmDeleteButton').addEventListener('click', async () => {
      const confirmText = $('#deleteConfirmInput').value;
      if (confirmText !== 'DELETE') return toast('Type DELETE to confirm', 'error');
      try {
        if (state.deleteAction) await state.deleteAction(confirmText);
        closeDeleteModal();
      } catch (error) {
        toast(error.message, 'error');
      }
    });

    $('#downloadBackupButton').addEventListener('click', () => {
      downloadBackup('', 'Daksh_Inventory_Backup.json').catch((error) => toast(error.message, 'error'));
    });
    $('#downloadDealerBackupButton').addEventListener('click', () => {
      const dealerCode = $('#dashboardDealerFilter').value;
      if (!dealerCode) return toast('Choose a dealer filter first', 'error');
      downloadBackup(`dealerCode=${encodeURIComponent(dealerCode)}`, `Daksh_Dealer_${dealerCode}_Backup.json`).catch((error) => toast(error.message, 'error'));
    });
    $('#downloadDateBackupButton').addEventListener('click', () => {
      const today = new Date().toISOString().slice(0, 10);
      downloadBackup(`from=${today}&to=${today}`, `Daksh_Date_${today}_Backup.json`).catch((error) => toast(error.message, 'error'));
    });
    $('#restoreBackupForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        await api('/api/backup/restore', { method: 'POST', body: new FormData(event.currentTarget) });
        toast('Backup restored');
        await Promise.all([loadDealers(), loadInventory(), loadDevices()]);
      } catch (error) {
        toast(error.message, 'error');
      }
    });

  }

  async function initDashboard() {
    if (!requireSession()) return;
    setUserChrome();
    $('#staffNameInput').value = state.user ? state.user.name || state.user.username || '' : '';
    const mobileUrlNode = $('#mobileUrl');
    if (mobileUrlNode) mobileUrlNode.textContent = 'Mobile scanner: checking...';
    api('/api/health')
      .then((health) => {
        const mobileScannerUrl = health.mobileWebUrl || health.mobileScannerUrl || health.scanUrl || (health.serverUrl ? `${String(health.serverUrl).replace(/\/+$/, '')}/mobile-web` : `${window.location.origin.replace(/\/+$/, '')}/mobile-web`);
        if (mobileUrlNode) mobileUrlNode.textContent = `Mobile scanner: ${mobileScannerUrl}`;
      })
      .catch(() => {
        if (mobileUrlNode) mobileUrlNode.textContent = `Mobile scanner: ${window.location.origin.replace(/\/+$/, '')}/mobile-web`;
      });
    initDashboardEvents();
    await connectThisDevice();
    await Promise.all([loadDealers(), loadInventory(), loadDevices(), loadMasterSearch()]);

    if (window.io) {
      const socketOptions = { auth: { token: state.token } };
      const socket = apiBaseUrl() ? window.io(apiBaseUrl(), socketOptions) : window.io(socketOptions);
      socket.on('connect', () => socket.emit('device:hello', { deviceId: clientDeviceId(), deviceName: 'Dashboard Browser' }));
      socket.on('scan:new', (scan = {}) => prependRecentScan(scan));
      socket.on('scan:saved', (scan = {}) => prependRecentScan(scan));
      socket.on('scan:deleted', () => loadInventory().catch(console.warn));
      socket.on('stats:update', () => loadInventory().catch(console.warn));
      socket.on('inventory:update', () => loadInventory().catch(console.warn));
      socket.on('dashboard:update', () => loadInventory().catch(console.warn));
      socket.on('reports:update', () => loadInventory().catch(console.warn));
      socket.on('scan:last10:update', (payload = []) => {
        const scans = Array.isArray(payload) ? payload : (payload.recent || []);
        scans.slice(0, 10).forEach((scan) => prependRecentScan(scan));
      });
      socket.on('devices:update', () => loadDevices().catch(console.warn));
      socket.on('dealers:update', () => loadDealers().catch(console.warn));
      socket.on('master:update', () => loadMasterSearch().catch(console.warn));
      socket.on('backup:restored', () => Promise.all([loadDealers(), loadInventory(), loadDevices()]).catch(console.warn));
    }
  }

  function renderReport(data) {
    const summary = data.summary || {};
    const reportDealerCode = $('#reportDealerFilter')?.value || $('#dashboardDealerFilter')?.value || '';
    $('#reportSystemQty').textContent = summary.totalSystemQty || 0;
    $('#reportPhysicalQty').textContent = summary.totalPhysicalQty || 0;
    $('#reportMatched').textContent = summary.matched || 0;
    $('#reportShort').textContent = summary.short || 0;
    $('#reportExcess').textContent = summary.excess || 0;
    $('#reportNotScanned').textContent = summary.notScanned || 0;

    state.lastReportRows = data.finalRows || [];
    $('#reportRowsLabel').textContent = `${state.lastReportRows.length} rows`;
    
    // Calculate count summary for filtered data
    calculateAndDisplayCountSummary(state.lastReportRows);
    
    $('#reportTableBody').innerHTML = state.lastReportRows.map((row) => `
      <tr data-part-number="${escapeHtml(row.partNo ?? row.partNumber)}">
        <td>${partLink(row.partNo ?? row.partNumber, 'table-link', {
          removeMode: 'part',
          dealerCode: row.dealerCode || reportDealerCode,
          auditId: row.auditId || $('#dashboardAuditFilter')?.value || '',
          partNumber: row.partNo ?? row.partNumber,
          copyLabel: 'Part number'
        })}</td>
        <td>${escapeHtml(row.partDescription ?? row.partName)}</td>
        <td>${escapeHtml(row.model || '')}</td>
        <td>${escapeHtml(row.manufacturingYear || row.year || '')}</td>
        <td>${escapeHtml(row.category ?? row.productCategory)}</td>
        <td>${escapeHtml(row.scanUPIMRP || '')}</td>
        <td>${escapeHtml(currency(row.currentCatalogueMRP || 0))}</td>
        <td>${escapeHtml(currency(row.averageScannedMRP || 0))}</td>
        <td>${escapeHtml(row.pricePeriod || '')}</td>
        <td>${escapeHtml(row.priceAgeingDays || 0)}</td>
        <td>${escapeHtml(row.dlc)}</td>
        <td>${escapeHtml(row.productGroup || '')}</td>
        <td>${escapeHtml(row.partSubGroup ?? row.productSubGroup ?? '')}</td>
        <td>${escapeHtml(row.systemQty)}</td>
        <td>${escapeHtml(row.physicalQty)}</td>
        <td>${escapeHtml(row.differenceQty ?? row.difference)}</td>
        <td>${escapeHtml(currency(row.finalInventoryValue || row.physicalMrpValue || 0))}</td>
        <td>${escapeHtml(row.status)}</td>
      </tr>
    `).join('');
    
    // Add event listeners for part number copy and row click
    initReportTableEvents();
  }
  
  function calculateAndDisplayCountSummary(rows) {
    if (!rows || rows.length === 0) {
      $('#reportCountSummary').style.display = 'none';
      return;
    }
    
    // Show the summary section
    $('#reportCountSummary').style.display = 'block';
    
    // Calculate totals from filtered data
    let totalRecords = rows.length;
    let totalQty = 0;
    let totalPhysicalQty = 0;
    let totalValue = 0;
    let totalVariance = 0;
    let mrpPendingCount = 0;
    
    rows.forEach((row) => {
      totalQty += Number(row.systemQty || 0);
      totalPhysicalQty += Number(row.physicalQty || 0);
      totalValue += Number(row.finalInventoryValue || row.physicalMrpValue || 0);
      totalVariance += Number(row.differenceQty || row.difference || 0);
      
      // Count MRP Pending records (assuming status field contains 'MRP_PENDING')
      if (String(row.status || '').includes('MRP') || row.mrpStatus === 'PENDING') {
        mrpPendingCount++;
      }
    });
    
    // Update the summary display
    $('#countTotalRecords').textContent = totalRecords.toLocaleString();
    $('#countTotalQty').textContent = totalQty.toLocaleString();
    $('#countPhysicalQty').textContent = totalPhysicalQty.toLocaleString();
    $('#countMRPPending').textContent = mrpPendingCount.toLocaleString();
    $('#countTotalValue').textContent = '₹' + totalValue.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    $('#countVariance').textContent = totalVariance.toLocaleString();
  }
  
  function initReportTableEvents() {
    // Row click handler to open part in master view
    $$('#reportTableBody tr').forEach((row) => {
      row.addEventListener('click', (e) => {
        // Don't navigate if clicking on copy button
        if (e.target.closest('.copy-part-btn') || e.target.closest('.remove-part-btn')) return;
        // Don't navigate if selecting text
        if (window.getSelection().toString()) return;
        
        const partNumber = row.getAttribute('data-part-number');
        if (partNumber) {
          const href = dashboardHref({ view: 'master', partNumber });
          window.open(href, '_blank', 'noopener,noreferrer');
        }
      });
    });
  }

  function cancelReportPreviewTimer() {
    clearTimeout(state.reportAutoLoadTimer);
    state.reportAutoLoadTimer = null;
  }

  function setLegacyReportMessage(message, className = 'form-message') {
    const box = $('#legacyReportMessage');
    if (!box) return;
    box.className = className;
    box.textContent = message;
  }

  function scheduleReportPreview(delay = 350, pendingMessage = 'Applying filters...') {
    cancelReportPreviewTimer();
    const params = Object.fromEntries(new URLSearchParams(queryFromForm($('#reportFilterForm'))).entries());
    const resolvedDealerCode = syncReportDealerFilter();
    if (!resolvedDealerCode) {
      renderReport({ summary: {}, finalRows: [] });
      setLegacyReportMessage('Select dealer code first to load report automatically.', 'form-message error');
      return;
    }
    params.dealerCode = resolvedDealerCode;
    const hasFilter = Object.values(params).some((value) => String(value || '').trim());
    if (!hasFilter) {
      renderReport({ summary: {}, finalRows: [] });
      setLegacyReportMessage('Select filters to load report automatically.');
      return;
    }
    setLegacyReportMessage(pendingMessage, 'form-message loading');
    state.reportAutoLoadTimer = setTimeout(() => {
      state.reportAutoLoadTimer = null;
      loadReportPreview().catch((error) => toast(error.message, 'error'));
    }, delay);
  }

  async function loadReportPreview() {
    cancelReportPreviewTimer();
    const dealerCode = syncReportDealerFilter();
    if (!dealerCode) {
      renderReport({ summary: {}, finalRows: [] });
      const message = $('#legacyReportMessage');
      if (message) {
        message.className = 'form-message error';
        message.textContent = 'Select dealer code first to load report automatically.';
      }
      return;
    }
    const params = Object.fromEntries(new URLSearchParams(queryFromForm($('#reportFilterForm'))).entries());
    params.dealerCode = dealerCode;
    const hasFilter = Object.values(params).some((value) => String(value || '').trim());
    if (!hasFilter) {
      renderReport({ summary: {}, finalRows: [] });
      setLegacyReportMessage('Select filters to load report automatically.');
      return;
    }
    params.page = params.page || '1';
    params.limit = params.limit || '250';
    const query = new URLSearchParams(params).toString();
    const url = `/api/reports/data?${query}`;
    const message = $('#legacyReportMessage');
    if (message) {
      message.className = 'form-message loading';
      message.textContent = 'Loading report...';
    }
    const data = await api(url);
    renderReport(data);
    if (message) {
      const rows = data.finalRows || [];
      const totalRows = Number(data.totalRows || rows.length || 0);
      message.className = rows.length ? 'form-message success' : 'form-message error';
      message.textContent = rows.length
        ? `Report loaded${totalRows > rows.length ? ` - showing ${rows.length.toLocaleString('en-IN')} of ${totalRows.toLocaleString('en-IN')} rows` : ` - ${rows.length.toLocaleString('en-IN')} rows`}.`
        : 'No report data found for selected filter';
    }
  }

  async function loadReportDealers() {
    const data = await api('/api/dealers');
    state.dealers = data.dealers || [];
    $('#reportDealerFilter').innerHTML = selectOptions(state.dealers);
    syncReportDealerFilter();
  }

  function initReportEvents() {
    const reportFilterForm = $('#reportFilterForm');
    reportFilterForm?.addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        await loadReportPreview();
      } catch (error) {
        toast(error.message, 'error');
      }
    });
    reportFilterForm?.addEventListener('input', (event) => {
      const field = event.target;
      if (!field || field.disabled) return;
      if (field.type === 'checkbox' || field.type === 'radio' || field.type === 'button' || field.type === 'submit' || field.type === 'reset' || field.type === 'file') return;
      if (!field.name) return;
      scheduleReportPreview(field.type === 'date' || field.type === 'datetime-local' ? 220 : 450);
    });
    reportFilterForm?.addEventListener('change', (event) => {
      const field = event.target;
      if (!field || field.disabled) return;
      if (field.type === 'submit' || field.type === 'button' || field.type === 'reset') return;
      scheduleReportPreview(220, 'Loading report...');
    });
    $('#resetReportFilterButton')?.addEventListener('click', () => {
      cancelReportPreviewTimer();
      $('#reportFilterForm').reset();
      renderReport({ summary: {}, finalRows: [] });
      setLegacyReportMessage('Select filters to load report automatically.');
    });
    $('#legacyReportFilterSettingsOpen')?.addEventListener('click', () => {
      renderLegacyReportFilterSettingsList();
      $('#legacyReportFilterSettingsModal')?.classList.remove('hidden');
    });
    $('#legacyReportFilterSettingsClose')?.addEventListener('click', () => $('#legacyReportFilterSettingsModal')?.classList.add('hidden'));
    $('#legacyReportFilterSettingsModal')?.addEventListener('click', (event) => {
      if (event.target.id === 'legacyReportFilterSettingsModal') $('#legacyReportFilterSettingsModal')?.classList.add('hidden');
    });
    $('#legacyReportFilterSettingsDefault')?.addEventListener('click', () => {
      $$('#legacyReportFilterSettingsList input[type="checkbox"]').forEach((box) => {
        box.checked = REPORT_FILTER_DEFAULTS.includes(box.value);
      });
    });
    $('#legacyReportFilterSettingsSave')?.addEventListener('click', async () => {
      const selected = $$('#legacyReportFilterSettingsList input[type="checkbox"]:checked').map((box) => box.value);
      try {
        await saveLegacyReportFilterSettings(selected);
        $('#legacyReportFilterSettingsModal')?.classList.add('hidden');
        renderReport({ summary: {}, finalRows: [] });
        setLegacyReportMessage('Report filters updated. Changes will load automatically.');
        scheduleReportPreview(200, 'Loading report...');
      } catch (error) {
        toast(error.message, 'error');
      }
    });

    $('#downloadFullReportButton').addEventListener('click', () => {
      const query = queryFromForm($('#reportFilterForm'));
      fetchBlob(`/api/reports/full?${query}`, 'Daksh_Inventory_Full_Report.xlsx').catch((error) => toast(error.message, 'error'));
    });

    $('#downloadCsvReportButton')?.addEventListener('click', () => {
      const query = queryFromForm($('#reportFilterForm'));
      fetchBlob(`/api/reports/full.csv?${query}`, 'Daksh_Inventory_Full_Report.csv').catch((error) => toast(error.message, 'error'));
    });

    $('#downloadPartsRefreshTemplateButton')?.addEventListener('click', () => {
      const query = queryFromForm($('#reportFilterForm'));
      fetchBlob(`/api/reports/parts-inventory-refresh-template.csv?${query}`, 'Parts_Inventory_Refresh_Template.csv').catch((error) => toast(error.message, 'error'));
    });

    $('#downloadPdfButton').addEventListener('click', () => {
      const query = queryFromForm($('#reportFilterForm'));
      fetchBlob(`/api/reports/pdf?${query}`, 'Daksh_Inventory_Report.pdf').catch((error) => toast(error.message, 'error'));
    });

    $('#printReportButton').addEventListener('click', () => window.print());

    $('#emailReportButton').addEventListener('click', async () => {
      const email = window.prompt('Enter dealer email');
      if (!email) return;
      try {
        const filters = formValues($('#reportFilterForm'));
        await api('/api/reports/email', { method: 'POST', body: { email, filters } });
        toast('Report email sent');
      } catch (error) {
        toast(error.message, 'error');
      }
    });
    if (syncReportDealerFilter()) {
      scheduleReportPreview(150, 'Loading report...');
    }
  }

  async function initReport() {
    if (!requireSession()) return;
    setUserChrome();
    window.SmartPartSearch.bind($('#reportFilterForm input[name="partNumber"]'), {
      getScope: () => `${state.token}|${$('#reportDealerFilter')?.value || ''}`,
      fetchSuggestions: (q, options) => api(`/api/parts/suggestions?${new URLSearchParams({ q, dealerCode: $('#reportDealerFilter')?.value || '', limit: '10' })}`, options)
    });
    initReportEvents();
    await loadReportDealers();
    await loadLegacyReportFilterSettings();
    if (window.io) {
      const socketOptions = { auth: { token: state.token } };
      const socket = apiBaseUrl() ? window.io(apiBaseUrl(), socketOptions) : window.io(socketOptions);
      socket.on('scan:new', () => {});
      socket.on('scan:deleted', () => {});
      socket.on('stats:update', () => {});
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    startSessionHeartbeat();
    secureNewTabLinks();
    if (page() === 'login') initLogin().catch((error) => toast(error.message, 'error'));
    if (page() === 'dashboard') initDashboard().catch((error) => toast(error.message, 'error'));
    if (page() === 'report') initReport().catch((error) => toast(error.message, 'error'));
  });
})();
